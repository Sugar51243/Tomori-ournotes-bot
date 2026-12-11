import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { config } from '../config';
import { logger } from '../logger';

/**
 * SRL（Sonolus 资源）存取。
 *
 * 约定（与 @sonolus/core 一致）：JSON 资源 = `gzip(JSON.stringify(x), {level:9})`；
 * 二进制资源（png/webp/zip/mp3）原样存。名字就是 sha1 内容寻址，客户端可长期缓存。
 */
export interface Srl {
    hash: string;
    url: string;
}

const memory = new Map<string, Buffer>();
const MEMORY_LIMIT = 64 * 1024 * 1024;
let memoryBytes = 0;

function assetDir(): string {
    return path.join(config.sonolus.cacheDir, 'assets');
}

function sha1(buf: Buffer): string {
    return createHash('sha1').update(buf).digest('hex');
}

/** 外部可达的基址：配置了就拼绝对地址，否则用根相对路径（客户端会按服务器地址解析） */
export function baseUrl(): string {
    return config.sonolus.publicUrl;
}

export function srlUrl(hash: string, ext: string): string {
    return `${baseUrl()}/sonolus/srl/${hash}.${ext}`;
}

function remember(key: string, buf: Buffer): void {
    if (memoryBytes + buf.length > MEMORY_LIMIT) return;
    memory.set(key, buf);
    memoryBytes += buf.length;
}

/** 存一个二进制资源，返回内容寻址的 SRL */
export function putAsset(buf: Buffer, ext: string): Srl {
    const hash = sha1(buf);
    const key = `${hash}.${ext}`;
    remember(key, buf);
    const file = path.join(assetDir(), key);
    if (!fs.existsSync(file)) {
        try {
            fs.mkdirSync(assetDir(), { recursive: true });
            fs.writeFileSync(file, buf);
        } catch (e) {
            logger('sonolus', `资源落盘失败 ${key}: ${e instanceof Error ? e.message : String(e)}`, 'warn');
        }
    }
    return { hash, url: srlUrl(hash, ext) };
}

/** 存一个 JSON 资源（gzip 后按 `.srl` 存） */
export function putJson(obj: unknown, ext = 'srl'): Srl {
    const m = /^[A-Za-z0-9]{1,16}$/.test(ext) ? ext : 'srl';
    return putAsset(gzipSync(JSON.stringify(obj), { level: 9 }), m);
}

export function readAsset(hash: string, ext: string): Buffer | undefined {
    if (!/^[a-f0-9]{40}$/.test(hash) || !/^[A-Za-z0-9]{1,16}$/.test(ext)) return undefined;
    const key = `${hash}.${ext}`;
    const hit = memory.get(key);
    if (hit) return hit;
    const file = path.join(assetDir(), key);
    if (!fs.existsSync(file)) return undefined;
    try {
        const buf = fs.readFileSync(file);
        remember(key, buf);
        return buf;
    } catch {
        return undefined;
    }
}

/** 资源扩展名 → Content-Type */
export function contentTypeOf(ext: string): string {
    switch (ext.toLowerCase()) {
        case 'srl':
            return 'application/octet-stream';
        case 'json':
            return 'application/json; charset=utf-8';
        case 'png':
            return 'image/png';
        case 'webp':
            return 'image/webp';
        case 'jpg':
        case 'jpeg':
            return 'image/jpeg';
        case 'mp3':
            return 'audio/mpeg';
        case 'm4a':
            return 'audio/mp4';
        case 'zip':
            return 'application/zip';
        default:
            return 'application/octet-stream';
    }
}

/**
 * 资源清理：`data/sonolus/assets` 里都是可再生的（谱面转换结果、引擎资源、默认素材），
 * 所以按"总大小上限 + 最久未用"淘汰，再顺手删掉很久没碰过的。
 */
export function startSonolusAssetCleanup(): void {
    const run = async () => {
        try {
            const dir = assetDir();
            const names = await fsPromises.readdir(dir).catch(() => [] as string[]);
            const files: Array<{ name: string; size: number; at: number }> = [];
            let total = 0;
            for (const name of names) {
                const stat = await fsPromises.stat(`${dir}/${name}`).catch(() => undefined);
                if (!stat?.isFile()) continue;
                files.push({ name, size: stat.size, at: stat.mtimeMs });
                total += stat.size;
            }
            const MAX_BYTES = 512 * 1024 * 1024;
            const MAX_AGE_MS = 30 * 24 * 3600 * 1000;
            const now = Date.now();
            let removed = 0;
            for (const file of files) {
                const tooOld = now - file.at > MAX_AGE_MS;
                const overCap = total > MAX_BYTES;
                if (!tooOld && !overCap) break;
                await fsPromises.unlink(`${dir}/${file.name}`).catch(() => undefined);
                total -= file.size;
                removed++;
            }
            for (const [key] of memory) {
                if (!fs.existsSync(`${dir}/${key}`)) {
                    memoryBytes -= memory.get(key)?.length ?? 0;
                    memory.delete(key);
                }
            }
            if (removed) logger('sonolus', `清理了 ${removed} 个久未使用的资源文件`);
        } catch (e) {
            logger('sonolus', `资源清理失败: ${e instanceof Error ? e.message : String(e)}`, 'warn');
        }
    };
    void run();
    const timer = setInterval(() => void run(), 24 * 3600 * 1000);
    timer.unref?.();
}
