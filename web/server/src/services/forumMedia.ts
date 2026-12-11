import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config';
import { AppError } from '../http/errors';
import { logger, describeError } from '../logger';
import * as forumRepo from '../db/repos/forumRepo';

/**
 * 论坛帖子的图片与视频。与头像/谱面封面同一套做法 —— 内容寻址文件、服务端按文件头
 * 判定真实类型而不是信客户端声明的 MIME; 图片走 data URL(浏览器先压好再传),
 * 视频是裸流直传, 不转码, 原样落盘。
 *
 * 文件名是 sha1, 内容永不改变, 所以读取时给 immutable 长缓存;
 * 视频要能拖进度条, 由路由层按 Range 分片发。
 */

/** 图片上限。普通图片前端会压到最长边 1920(通常几百 KB), 这个上限只是 GIF 与兜底的边界 */
const IMAGE_MAX_BYTES = 8 * 1024 * 1024;

const IMAGE_NAME_RE = /^[a-f0-9]{40}\.(png|jpg|webp|gif)$/;
const VIDEO_NAME_RE = /^[a-f0-9]{40}\.(mp4|webm)$/;

/** 按文件头判断真实类型(与头像同一套判定, 多要一个 gif) */
function sniffImage(buf: Buffer): { ext: string; mime: string } | undefined {
    if (buf.length < 12) return undefined;
    if (buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG') return { ext: 'png', mime: 'image/png' };
    if (buf[0] === 0xff && buf[1] === 0xd8) return { ext: 'jpg', mime: 'image/jpeg' };
    if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') {
        return { ext: 'webp', mime: 'image/webp' };
    }
    if (buf.toString('latin1', 0, 3) === 'GIF') return { ext: 'gif', mime: 'image/gif' };
    return undefined;
}

/**
 * 按文件头认视频容器。
 *  - mp4(ISO-BMFF): 偏移 4~8 是 'ftyp'; 品牌 'qt  ' 的是 .mov, 浏览器支持参差, 不收;
 *  - webm(Matroska/EBML): 魔数 1A 45 DF A3。
 * 只看容器不看编码 —— h265 的 mp4 浏览器多半也放不了, 但那要解码整段才验得出来, 不值。
 */
function sniffVideo(buf: Buffer): { ext: 'mp4' | 'webm'; mime: string } | undefined {
    if (buf.length >= 12 && buf.toString('latin1', 4, 8) === 'ftyp') {
        if (buf.toString('latin1', 8, 12).startsWith('qt')) return undefined;
        return { ext: 'mp4', mime: 'video/mp4' };
    }
    if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
        return { ext: 'webm', mime: 'video/webm' };
    }
    return undefined;
}

export interface SavedMedia {
    /** 内容寻址文件名 */
    name: string;
    /** 对外地址 */
    url: string;
    /** 落盘字节数 */
    size: number;
}

async function persist(buf: Buffer, ext: string): Promise<SavedMedia> {
    const name = `${createHash('sha1').update(buf).digest('hex')}.${ext}`;
    const file = path.join(config.forumMediaDir, name);
    await fs.mkdir(config.forumMediaDir, { recursive: true });
    // 内容哈希做文件名, 已存在就是同一份文件, 不用重写
    try {
        await fs.access(file);
    } catch {
        await fs.writeFile(file, buf);
    }
    return { name, url: `/api/forum/media/${name}`, size: buf.length };
}

/** 保存一张 data URL 形式的论坛图片。只做校验与落盘, 不碰数据库 */
export async function saveForumImage(dataUrl: unknown): Promise<SavedMedia> {
    if (typeof dataUrl !== 'string') throw AppError.validation('缺少图片数据');

    const match = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl.trim());
    if (!match) throw AppError.validation('图片格式不支持，请用 PNG / JPEG / WebP / GIF');

    let buf: Buffer;
    try {
        buf = Buffer.from(match[2], 'base64');
    } catch {
        throw AppError.validation('图片数据损坏，请重新选择图片');
    }
    if (!buf.length) throw AppError.validation('图片数据为空');
    if (buf.length > IMAGE_MAX_BYTES) throw AppError.validation('图片不能超过 8MB');

    const kind = sniffImage(buf);
    if (!kind) throw AppError.validation('这个文件看起来不是图片');

    return persist(buf, kind.ext);
}

/** 保存一段裸流上传的视频(mp4/webm) */
export async function saveForumVideo(buf: Buffer): Promise<SavedMedia> {
    if (!buf.length) throw AppError.validation('视频数据为空');
    if (buf.length > config.forumVideoMaxMb * 1024 * 1024) {
        throw AppError.validation(`视频不能超过 ${config.forumVideoMaxMb}MB`);
    }

    const kind = sniffVideo(buf);
    if (!kind) throw AppError.validation('视频格式不支持，请用 mp4 或 webm');

    return persist(buf, kind.ext);
}

/** 文件名 → 磁盘路径; 名字不合法(路径穿越之类)返回 undefined */
export function forumMediaFilePath(name: string): string | undefined {
    if (!IMAGE_NAME_RE.test(name) && !VIDEO_NAME_RE.test(name)) return undefined;
    return path.join(config.forumMediaDir, name);
}

export function forumMediaMime(name: string): string {
    if (name.endsWith('.jpg')) return 'image/jpeg';
    if (name.endsWith('.webp')) return 'image/webp';
    if (name.endsWith('.gif')) return 'image/gif';
    if (name.endsWith('.mp4')) return 'video/mp4';
    if (name.endsWith('.webm')) return 'video/webm';
    return 'image/png';
}

/**
 * 孤儿媒体清理: 每日一次, 删除**没有任何帖子/评论正文引用**且落盘超过 7 天的文件。
 * 「引用」按文件名在正文里出现判定 —— 存的正文是 Markdown/HTML 文本, 没有别的索引可用。
 * 内容寻址意味着多篇帖子可能共用同一份, 所以删帖时不能顺手删文件, 只能这么扫。
 * 数据库不可用时整轮跳过: 分不清"没人引用"还是"查不到引用", 宁可不删。
 */
export function startForumMediaCleanup(): void {
    const run = async (): Promise<void> => {
        let names: string[];
        try {
            names = await fs.readdir(config.forumMediaDir);
        } catch {
            return; // 目录还没建出来(没人传过东西)
        }
        const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
        let removed = 0;
        for (const name of names) {
            if (!IMAGE_NAME_RE.test(name) && !VIDEO_NAME_RE.test(name)) continue;
            const file = path.join(config.forumMediaDir, name);
            const stat = await fs.stat(file).catch(() => undefined);
            if (!stat || stat.mtimeMs > cutoff) continue;
            let referenced: boolean;
            try {
                referenced = await forumRepo.mediaReferenced(name);
            } catch (e) {
                logger('forum', `媒体清理跳过本轮(查询引用失败): ${describeError(e)}`, 'warn');
                return;
            }
            if (referenced) continue;
            await fs.unlink(file).catch(() => undefined);
            removed++;
        }
        if (removed) logger('forum', `清理了 ${removed} 个没人引用的论坛媒体文件`);
    };
    void run();
    const timer = setInterval(() => void run(), 24 * 3600 * 1000);
    timer.unref?.();
}
