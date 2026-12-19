import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import type { RequestHandler } from 'express';

/**
 * 前端静态产物的 gzip 压缩（按需压缩 + 进程内缓存）。
 *
 * 这台服务没有全局 compression 中间件，JS chunk 之前是原样下发的 —— 一个 150KB+ 的页面
 * chunk 在慢链路上要等很久，表现就是切页面时旧页面一直不动。压缩后能小到三分之一左右。
 *
 * 只处理 `/assets/*`（带内容哈希的构建产物）与 `/vendor/*`，避免碰 API / Sonolus。
 * 文件名带哈希 → 压缩结果按 mtime/size 缓存；响应头按哈希产物给长缓存。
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
    // 精确组卡的引擎产物：WASM 约 7.5MB，gzip 后不到三分之一，是最大的一笔文件传输；
    // .glue 是 wasm-bindgen 的 JS 胶水（故意不用 .js 后缀，免得被 Vite 当模块改写）
    '.wasm': 'application/wasm',
    '.glue': 'text/javascript; charset=utf-8',
};

interface CachedGzip {
    mtimeMs: number;
    size: number;
    body: Buffer;
}

const cache = new Map<string, CachedGzip>();
const MAX_CACHE_ENTRIES = 256;

export function staticGzip(dist: string): RequestHandler {
    const root = path.resolve(dist);
    return (req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next();
        if (!/\bgzip\b/i.test(String(req.headers['accept-encoding'] ?? ''))) return next();
        if (req.path.startsWith('/api') || req.path.startsWith('/sonolus')) return next();
        let rel: string;
        try {
            rel = decodeURIComponent(req.path);
        } catch {
            return next();
        }
        if (!rel.startsWith('/assets/') && !rel.startsWith('/vendor/')) return next();
        const file = path.resolve(root, `.${rel}`);
        if (!file.startsWith(root + path.sep)) return next();
        const type = MIME[path.extname(file).toLowerCase()];
        if (!type) return next();

        void fsp
            .stat(file)
            .then(stat => {
                if (!stat.isFile()) {
                    next();
                    return;
                }
                let hit = cache.get(file);
                if (!hit || hit.mtimeMs !== stat.mtimeMs || hit.size !== stat.size) {
                    const raw = fs.readFileSync(file);
                    hit = { mtimeMs: stat.mtimeMs, size: stat.size, body: gzipSync(raw, { level: 6 }) };
                    cache.set(file, hit);
                    if (cache.size > MAX_CACHE_ENTRIES) {
                        const oldest = cache.keys().next().value;
                        if (oldest !== undefined && oldest !== file) cache.delete(oldest);
                    }
                }
                res.setHeader('Content-Encoding', 'gzip');
                res.setHeader('Vary', 'Accept-Encoding');
                res.setHeader('Content-Type', type);
                res.setHeader('Content-Length', String(hit.body.length));
                if (rel.startsWith('/assets/')) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
                else res.setHeader('Cache-Control', 'no-cache');
                res.status(200);
                res.end(req.method === 'HEAD' ? undefined : hit.body);
            })
            .catch(() => next());
    };
}
