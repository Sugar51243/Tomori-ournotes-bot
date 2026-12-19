import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { gzip, brotliCompress, constants as zlibConstants } from 'node:zlib';
import { promisify } from 'node:util';
import type { RequestHandler } from 'express';
import { negotiateEncoding, type CompressionEncoding } from './negotiate';

const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);

/**
 * 前端静态产物的压缩（预压缩 + 进程内缓存 + 条件请求）。
 *
 * 早先这层是「请求到了再 gzipSync」：大文件（7.5MB 的 WASM、270KB 的入口 JS）第一次被
 * 请求时要在主线程上同步压几百毫秒，期间整个进程的其它请求全被卡住。而且它自己直接
 * 回 200，完全无视 ETag / If-None-Match —— `/vendor/*` 是 no-cache，浏览器每次打开页面
 * 都重新把 350KB 的播放器 JS 整包下一次，304 机制形同虚设。
 *
 * 现在：
 *  - 启动后在后台（libuv 线程池，异步 zlib）把 dist 里的压缩收益大的文件预压好；
 *  - 优先 brotli（q5，比 gzip 小 10~20%），客户端不支持就退回 gzip；
 *  - 带 ETag / Last-Modified，命中缓存返回 304（带正确 Vary / Cache-Control）；
 *  - 按文件 mtime/size 校验，重新构建 dist 后自动失效。
 */

const MIME: Record<string, string> = {
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.html': 'text/html; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.wasm': 'application/wasm',
    '.glue': 'text/javascript; charset=utf-8',
};

interface CacheEntry {
    mtimeMs: number;
    size: number;
    gzip?: Buffer;
    gzipTask?: Promise<Buffer>;
    br?: Buffer;
    brTask?: Promise<Buffer>;
}

const cache = new Map<string, CacheEntry>();
const MAX_CACHE_ENTRIES = 256;
/** 太大的文件不预压（正常构建产物里没有；防误放） */
const MAX_PRIME_BYTES = 64 * 1024 * 1024;

function compress(file: string, encoding: CompressionEncoding): Promise<Buffer> {
    return fsp.readFile(file).then(raw => {
        if (encoding === 'br') {
            return brotliAsync(raw, {
                params: {
                    [zlibConstants.BROTLI_PARAM_QUALITY]: 5,
                    [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.length,
                },
            });
        }
        return gzipAsync(raw, { level: 6 });
    });
}

function entryFor(file: string, mtimeMs: number, size: number): CacheEntry {
    let entry = cache.get(file);
    if (!entry || entry.mtimeMs !== mtimeMs || entry.size !== size) {
        entry = { mtimeMs, size };
        cache.delete(file);
        cache.set(file, entry);
        // Map 保持插入序：超限时淘汰最旧的条目
        while (cache.size > MAX_CACHE_ENTRIES) {
            const oldest = cache.keys().next().value;
            if (oldest === undefined || oldest === file) break;
            cache.delete(oldest);
        }
    } else {
        // touch：命中后挪到末尾（LRU）
        cache.delete(file);
        cache.set(file, entry);
    }
    return entry;
}

async function ensureCompressed(entry: CacheEntry, file: string, encoding: CompressionEncoding): Promise<Buffer> {
    if (encoding === 'br') {
        if (entry.br) return entry.br;
        if (!entry.brTask) {
            entry.brTask = compress(file, 'br')
                .then(buf => {
                    entry.br = buf;
                    entry.brTask = undefined;
                    return buf;
                })
                .catch(err => {
                    entry.brTask = undefined;
                    throw err;
                });
        }
        return entry.brTask;
    }
    if (entry.gzip) return entry.gzip;
    if (!entry.gzipTask) {
        entry.gzipTask = compress(file, 'gzip')
            .then(buf => {
                entry.gzip = buf;
                entry.gzipTask = undefined;
                return buf;
            })
            .catch(err => {
                entry.gzipTask = undefined;
                throw err;
            });
    }
    return entry.gzipTask;
}

function etagOf(mtimeMs: number, size: number): string {
    return `W/"${size.toString(36)}-${Math.floor(mtimeMs).toString(36)}"`;
}

function isFresh(
    req: Parameters<RequestHandler>[0],
    etag: string,
    mtimeMs: number
): boolean {
    const inm = req.headers['if-none-match'];
    if (inm !== undefined) {
        const raw = Array.isArray(inm) ? inm.join(',') : inm;
        const strip = (tag: string): string => tag.trim().replace(/^W\//, '');
        const target = strip(etag);
        return raw.split(',').some(tag => {
            const t = tag.trim();
            return t === '*' || strip(t) === target;
        });
    }
    const ims = req.headers['if-modified-since'];
    if (ims) {
        const date = Date.parse(Array.isArray(ims) ? ims[0] : ims);
        if (Number.isFinite(date)) return Math.floor(mtimeMs / 1000) * 1000 <= date;
    }
    return false;
}

async function listCompressibleFiles(dir: string): Promise<string[]> {
    const out: string[] = [];
    const walk = async (current: string): Promise<void> => {
        let entries;
        try {
            entries = await fsp.readdir(current, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            const full = path.join(current, entry.name);
            if (entry.isDirectory()) {
                await walk(full);
            } else if (entry.isFile() && MIME[path.extname(entry.name).toLowerCase()]) {
                out.push(full);
            }
        }
    };
    for (const sub of ['assets', 'vendor', 'deck']) await walk(path.join(dir, sub));
    return out;
}

/** 后台把静态产物预压好（并发 2，不阻塞启动；失败静默，请求时会再按需压） */
function prewarm(root: string): void {
    void (async () => {
        const files = await listCompressibleFiles(root);
        // 大文件优先压（首次加载最痛）；小文件也一并预热，避免首批请求各压一次
        const sized: Array<{ file: string; size: number }> = [];
        for (const file of files) {
            const stat = await fsp.stat(file).catch(() => undefined);
            if (stat?.isFile() && stat.size >= 1024 && stat.size <= MAX_PRIME_BYTES) {
                sized.push({ file, size: stat.size });
            }
        }
        sized.sort((a, b) => b.size - a.size);
        let index = 0;
        const worker = async (): Promise<void> => {
            while (index < sized.length) {
                const item = sized[index++];
                if (!item) return;
                const stat = await fsp.stat(item.file).catch(() => undefined);
                if (!stat?.isFile()) continue;
                const entry = entryFor(item.file, stat.mtimeMs, stat.size);
                await Promise.all([
                    ensureCompressed(entry, item.file, 'gzip').catch(() => undefined),
                    ensureCompressed(entry, item.file, 'br').catch(() => undefined),
                ]);
            }
        };
        await Promise.all([worker(), worker()]);
    })().catch(() => undefined);
}

export function staticGzip(dist: string): RequestHandler {
    const root = path.resolve(dist);
    if (process.env.WEB_STATIC_PREWARM !== 'off') prewarm(root);

    return (req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next();
        const header = req.headers['accept-encoding'];
        const wanted = negotiateEncoding(header);
        if (!wanted) return next();
        if (req.path.startsWith('/api') || req.path.startsWith('/sonolus')) return next();
        let rel: string;
        try {
            rel = decodeURIComponent(req.path);
        } catch {
            return next();
        }
        if (!rel.startsWith('/assets/') && !rel.startsWith('/vendor/') && !rel.startsWith('/deck/')) return next();
        const file = path.resolve(root, `.${rel}`);
        if (!file.startsWith(root + path.sep)) return next();
        const type = MIME[path.extname(file).toLowerCase()];
        if (!type) return next();

        void fsp
            .stat(file)
            .then(async stat => {
                if (!stat.isFile()) {
                    next();
                    return;
                }
                const etag = etagOf(stat.mtimeMs, stat.size);
                const cacheControl = rel.startsWith('/assets/')
                    ? 'public, max-age=31536000, immutable'
                    : 'no-cache';
                res.setHeader('Content-Type', type);
                res.setHeader('ETag', etag);
                res.setHeader('Last-Modified', new Date(stat.mtimeMs).toUTCString());
                res.setHeader('Cache-Control', cacheControl);
                res.setHeader('Vary', 'Accept-Encoding');

                if (isFresh(req, etag, stat.mtimeMs)) {
                    res.status(304).end();
                    return;
                }

                const entry = entryFor(file, stat.mtimeMs, stat.size);
                let encoding: CompressionEncoding | null = wanted;
                let body: Buffer | undefined;
                try {
                    body = await ensureCompressed(entry, file, wanted);
                } catch {
                    // brotli 压失败时退回 gzip（客户端一般两种都收）
                    if (wanted === 'br' && negotiateEncoding(header, { br: false, gzip: true })) {
                        encoding = 'gzip';
                        body = await ensureCompressed(entry, file, 'gzip').catch(() => undefined);
                    }
                }
                if (!body || !encoding) {
                    // 压缩失败：把已经设的缓存头留着，交给 express.static 发原文件
                    next();
                    return;
                }
                res.setHeader('Content-Encoding', encoding);
                res.setHeader('Content-Length', String(body.length));
                res.status(200);
                res.end(req.method === 'HEAD' ? undefined : body);
            })
            .catch(() => next());
    };
}
