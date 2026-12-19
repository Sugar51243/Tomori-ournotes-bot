import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import type { RequestHandler, Response } from 'express';

const gzipAsync = promisify(gzip);

/**
 * 响应体按需 gzip。
 *
 * 数据库 API 的调用方（web / bot）可能在不同机器上，公网往返下大 JSON（帖子列表、
 * 账号明细、榜线序列…）原样传输很慢。这里拦截 `res.send`，在客户端声明支持 gzip
 * 时异步压缩后下发 —— Node 的 fetch 与 web 的 keepAliveFetch 都会自动解压。
 * 只压 2xx、≥1KB、可压缩类型；已带 Content-Encoding 的跳过。
 */
const COMPRESSIBLE =
    /^(?:text\/|application\/(?:json|javascript|ecmascript|xml|wasm)\b|image\/svg\+xml)/i;
const MIN_BYTES = 1024;

function acceptsGzip(header: string | string[] | undefined): boolean {
    const raw = Array.isArray(header) ? header.join(',') : header ?? '';
    for (const part of raw.split(',')) {
        const [rawName, ...params] = part.trim().toLowerCase().split(';');
        const name = rawName.trim();
        if (name !== 'gzip' && name !== 'x-gzip' && name !== '*') continue;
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
        if (!acceptsGzip(req.headers['accept-encoding'])) return next();

        const originalSend = res.send.bind(res);
        let awaitingGzip = false;
        res.send = function patchedSend(body?: unknown) {
            if (
                !awaitingGzip &&
                body !== undefined &&
                body !== null &&
                res.statusCode >= 200 &&
                res.statusCode < 300 &&
                res.statusCode !== 204 &&
                !res.getHeader('Content-Encoding') &&
                !res.getHeader('Content-Range')
            ) {
                let buf: Buffer | null = null;
                let type = res.getHeader('Content-Type');
                let typeText = type === undefined ? '' : String(type);
                if (typeof body === 'string') {
                    if (!typeText) {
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
