import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import type { RequestHandler, Response } from 'express';

const gzipAsync = promisify(gzip);

/**
 * API 响应体的按需 gzip 压缩。
 *
 * 这台服务没有全局 compression 中间件，以前只有少数几个端点自己手动 gzip，其余 JSON
 * （deck-data、谱面清单/原数据、账号包导出……）都是原样传输。这里拦截 `res.send`，
 * 对可压缩的文本/JSON/WASM 响应按 `Accept-Encoding: gzip` 压缩后带
 * `Content-Encoding: gzip` 下发 —— 浏览器 `fetch` / XHR / `<audio>` 会按标准自动解压，
 * 客户端代码拿到的仍是解压后的原始字节（例如 Worker 对 deck-data 的 SHA-256 校验不受影响）。
 *
 * 跳过：流式响应（不走 res.send）、已带 Content-Encoding 的手动压缩端点（master-bundle /
 * deck-master / deck-charts / live-score-kit）、Range/部分响应、小于 1KB 的响应。
 */
const COMPRESSIBLE =
    /^(?:text\/|application\/(?:json|javascript|ecmascript|xml|wasm)\b|image\/svg\+xml)/i;
const MIN_BYTES = 1024;

function acceptsGzip(req: Parameters<RequestHandler>[0]): boolean {
    const header = String(req.headers['accept-encoding'] ?? '');
    for (const part of header.split(',')) {
        const [rawName, ...params] = part.trim().toLowerCase().split(';');
        if (rawName.trim() !== 'gzip') continue;
        const q = params.find(p => p.trim().startsWith('q='));
        if (!q) return true;
        const value = Number(q.trim().slice(2));
        if (Number.isFinite(value) && value > 0) return true;
    }
    return false;
}

function appendVary(res: Response): void {
    const cur = res.getHeader('Vary');
    const text = Array.isArray(cur) ? cur.join(', ') : cur ? String(cur) : '';
    if (/\baccept-encoding\b/i.test(text)) return;
    res.setHeader('Vary', text ? `${text}, Accept-Encoding` : 'Accept-Encoding');
}

export function responseGzip(): RequestHandler {
    return (req, res, next) => {
        if ((req.method !== 'GET' && req.method !== 'HEAD') || !acceptsGzip(req)) return next();

        const originalSend = res.send.bind(res);
        let awaitingGzip = false;
        res.send = function patchedSend(body?: unknown) {
            if (
                !awaitingGzip &&
                body !== undefined &&
                body !== null &&
                res.statusCode >= 200 &&
                res.statusCode < 300 &&
                res.statusCode !== 206 &&
                !res.getHeader('Content-Encoding') &&
                !res.getHeader('Content-Range')
            ) {
                let buf: Buffer | null = null;
                let type = res.getHeader('Content-Type');
                let typeText = type === undefined ? '' : String(type);
                if (typeof body === 'string') {
                    if (!typeText) {
                        // 与 Express res.send(string) 的默认类型一致
                        typeText = 'text/html; charset=utf-8';
                        res.setHeader('Content-Type', typeText);
                    }
                    buf = Buffer.from(body, 'utf8');
                } else if (Buffer.isBuffer(body)) {
                    buf = body;
                } else if (body instanceof Uint8Array) {
                    buf = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
                }
                if (buf && buf.length >= MIN_BYTES && COMPRESSIBLE.test(typeText)) {
                    awaitingGzip = true;
                    const status = res.statusCode;
                    gzipAsync(buf, { level: 5 })
                        .then(gz => {
                            if (res.headersSent || res.writableEnded || res.destroyed) return;
                            res.status(status);
                            res.setHeader('Content-Encoding', 'gzip');
                            appendVary(res);
                            originalSend(gz);
                        })
                        .catch(() => {
                            awaitingGzip = false;
                            if (!res.headersSent && !res.writableEnded) originalSend(body);
                        });
                    return res;
                }
            }
            return originalSend(body);
        } as typeof res.send;
        next();
    };
}
