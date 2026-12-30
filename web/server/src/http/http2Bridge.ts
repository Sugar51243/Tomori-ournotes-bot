import crypto from 'node:crypto';
import http from 'node:http';
import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import type express from 'express';
import { logger, describeError } from '../logger';

/**
 * 自带 https 监听的 HTTP/2 支持。
 *
 * 为什么不把 Express 直接挂到 http2.createSecureServer 上：Express 4 的 expressInit
 * 中间件把 req / res 的原型链整个换成它自己的（最终指向 http.IncomingMessage /
 * http.ServerResponse），Node 的 http2 兼容层对象（Http2ServerRequest / Http2ServerResponse）
 * 因此丢掉自己的 _read / socket / 头部存储 —— 一收请求就抛异常（实测 Node 22 + Express 4.22）。
 *
 * 这里的做法等价于在进程内做一层极薄的 TLS 终止反代：
 *   HTTP/2 客户端 ──TLS/h2──▶ 本模块 ──127.0.0.1 HTTP/1.1──▶ Express(回环)
 * HTTP/1.1 客户端（allowHTTP1）继续直接走 Express，不经回环。
 * 回环走长连接 Agent，本机延迟在亚毫秒级；换来的是所有现代浏览器/客户端都能多路复用
 * 同一个 TLS 连接（静态资源 + API 不再受每域名 6 连接限制，也不用为每个资源重新握手）。
 *
 * 回环请求带一个进程内随机口令头 + 真实客户端地址头，Express 侧（本模块内部服务器包装）
 * 把它们还原成 req.ip 与 X-Forwarded-Proto，保证限流、审计日志、https 引导看到真实来源；
 * 客户端自带的转发类头在进入回环前一律剥掉，不能借它伪造 IP。
 */

const HOP_BY_HOP = new Set([
    'connection',
    'keep-alive',
    'proxy-connection',
    'transfer-encoding',
    'upgrade',
    'te',
    'trailer',
]);

const SECRET_HEADER = 'x-tomori-h2-bridge';
const IP_HEADER = 'x-tomori-h2-remote';

export interface Http2Bridge {
    server: http2.Http2SecureServer;
    close(): void;
}

function normalizeRemote(addr: string | undefined): string {
    if (!addr) return '';
    return addr.startsWith('::ffff:') ? addr.slice(7) : addr;
}

function filterHeaders(
    input: NodeJS.Dict<string | string[]> | http2.IncomingHttpHeaders,
    stripPseudo: boolean
): Record<string, string | string[]> {
    const out: Record<string, string | string[]> = {};
    for (const [key, value] of Object.entries(input)) {
        if (value === undefined) continue;
        const k = key.toLowerCase();
        if (stripPseudo && k.startsWith(':')) continue;
        if (HOP_BY_HOP.has(k)) continue;
        // 这些转发头只能由本模块按真实连接写入，客户端说的一律不认
        if (
            k === 'x-forwarded-for' ||
            k === 'x-forwarded-proto' ||
            k === 'x-forwarded-host' ||
            k === 'forwarded' ||
            k === SECRET_HEADER ||
            k === IP_HEADER
        ) {
            continue;
        }
        out[k] = value;
    }
    return out;
}

export async function createHttp2Bridge(app: express.Express, tls: { key: Buffer; cert: Buffer }): Promise<Http2Bridge> {
    const secret = crypto.randomBytes(24).toString('hex');

    const internal = http.createServer((req, res) => {
        if (req.headers[SECRET_HEADER] === secret) {
            const ip = normalizeRemote(String(req.headers[IP_HEADER] ?? ''));
            if (ip) {
                Object.defineProperty(req, 'ip', { configurable: true, enumerable: false, value: ip });
            }
            req.headers['x-forwarded-proto'] = 'https';
        }
        delete req.headers[SECRET_HEADER];
        delete req.headers[IP_HEADER];
        app(req as unknown as express.Request, res as unknown as express.Response);
    });
    internal.keepAliveTimeout = 65_000;
    internal.headersTimeout = 66_000;
    await new Promise<void>((resolve, reject) => {
        internal.once('error', reject);
        internal.listen(0, '127.0.0.1', () => resolve());
    });
    const internalPort = (internal.address() as AddressInfo).port;
    const agent = new http.Agent({
        keepAlive: true,
        keepAliveMsecs: 30_000,
        maxSockets: 128,
        maxFreeSockets: 64,
        scheduling: 'lifo',
    });

    const h2 = http2.createSecureServer({
        key: tls.key,
        cert: tls.cert,
        allowHTTP1: true,
    });

    // HTTP/1.1 降级连接直接交给 Express；HTTP/2 由下面的 stream 事件转发到回环
    h2.on('request', (req, res) => {
        const major = (req as unknown as { httpVersionMajor?: number }).httpVersionMajor ?? 1;
        if (major >= 2) return;
        app(req as unknown as express.Request, res as unknown as express.Response);
    });

    h2.on('stream', (stream, headers) => {
        const method = String(headers[':method'] ?? 'GET').toUpperCase();
        const path = String(headers[':path'] ?? '/');
        const authority = typeof headers[':authority'] === 'string' ? headers[':authority'] : (headers.host ?? '');
        const remote = normalizeRemote(stream.session?.socket?.remoteAddress);

        if (method === 'CONNECT') {
            try {
                stream.respond({ ':status': 405 });
                stream.end();
            } catch {
                /* 客户端已断开 */
            }
            return;
        }

        const reqHeaders = filterHeaders(headers, true);
        reqHeaders.host = String(authority);
        reqHeaders[SECRET_HEADER] = secret;
        if (remote) {
            reqHeaders[IP_HEADER] = remote;
            reqHeaders['x-forwarded-for'] = remote;
        }
        reqHeaders['x-forwarded-proto'] = 'https';

        let completed = false;
        let proxyRes: http.IncomingMessage | undefined;
        const proxyReq = http.request(
            {
                host: '127.0.0.1',
                port: internalPort,
                method,
                path,
                headers: reqHeaders,
                agent,
            },
            pres => {
                proxyRes = pres;
                const responseHeaders = filterHeaders(pres.headers, false);
                try {
                    stream.respond({
                        ':status': pres.statusCode ?? 502,
                        ...responseHeaders,
                    });
                } catch (e) {
                    logger('tls', `HTTP/2 响应头发送失败: ${describeError(e)}`, 'debug');
                    pres.resume();
                    try {
                        stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR);
                    } catch {
                        /* 已关闭 */
                    }
                    return;
                }
                pres.on('error', () => {
                    try {
                        stream.destroy();
                    } catch {
                        /* ignore */
                    }
                });
                pres.on('end', () => {
                    completed = true;
                });
                pres.pipe(stream);
            }
        );

        proxyReq.on('error', () => {
            if (completed || stream.destroyed || stream.closed) return;
            try {
                stream.respond({ ':status': 502 });
                stream.end();
            } catch {
                try {
                    stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR);
                } catch {
                    /* 已关闭 */
                }
            }
        });

        stream.on('error', () => {
            proxyReq.destroy();
        });
        stream.on('aborted', () => {
            proxyReq.destroy();
            proxyRes?.destroy();
        });
        stream.on('close', () => {
            if (!completed) {
                proxyReq.destroy();
                proxyRes?.destroy();
            }
        });

        // 请求体（上传最大 100MB 的视频）：流式转发，不整包缓冲
        stream.pipe(proxyReq);
    });

    h2.on('sessionError', e => logger('tls', `HTTP/2 会话异常: ${describeError(e)}`, 'debug'));

    return {
        server: h2,
        close() {
            h2.close();
            internal.close();
            agent.destroy();
        },
    };
}
