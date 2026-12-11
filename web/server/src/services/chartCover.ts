import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from '../config';
import { AppError } from '../http/errors';
import { logger, describeError } from '../logger';
import * as chartRepo from '../db/repos/chartRepo';

/**
 * 自制谱封面: 作者自己传的图, 存成内容寻址文件。
 *
 * 与头像同一套做法 —— 前端 canvas 压到 512px 再传 data URL(省掉 multipart 中间件),
 * 服务端按文件头判定真实类型而不是信客户端声明的 MIME; 文件名是内容哈希, 所以同一张图
 * 重复上传只占一份, 而且内容永不改变, 可以放心让它长期 immutable 缓存。
 *
 * 只有「自带音源」的谱面才需要它: 基于官方曲目的谱面, 封面就是那首歌的官方封面。
 */

/** 前端已压到 512px(通常几十 KB), 这个上限只是兜底 */
const MAX_BYTES = 1024 * 1024;
/** 文件名: sha1 + 扩展名 */
const NAME_RE = /^[a-f0-9]{40}\.(png|jpg|webp)$/;

/** 按文件头判断真实类型。不收 gif —— 动图当封面没意义, 也避免客户端行为不一致 */
function sniff(buf: Buffer): { ext: string; mime: string } | undefined {
    if (buf.length < 12) return undefined;
    if (buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG') return { ext: 'png', mime: 'image/png' };
    if (buf[0] === 0xff && buf[1] === 0xd8) return { ext: 'jpg', mime: 'image/jpeg' };
    if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') {
        return { ext: 'webp', mime: 'image/webp' };
    }
    return undefined;
}

export interface SavedCover {
    /** 内容寻址文件名(存进 web_charts.cover_file 的就是它) */
    file: string;
    /** 对外地址 */
    url: string;
}

/** 封面地址只由内容哈希决定: 换封面天然破缓存, 网页与 Sonolus 共用同一个名字 */
export function chartCoverUrl(name: string): string {
    return `/api/charts/covers/${name}`;
}

/** 保存一张 data URL 形式的封面。只做校验与落盘, 不碰数据库 */
export async function saveChartCover(dataUrl: unknown): Promise<SavedCover> {
    if (typeof dataUrl !== 'string') throw AppError.validation('缺少封面数据');

    const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl.trim());
    if (!match) throw AppError.validation('封面格式不支持，请用 PNG / JPEG / WebP');

    let buf: Buffer;
    try {
        buf = Buffer.from(match[2], 'base64');
    } catch {
        throw AppError.validation('封面数据损坏，请重新选择图片');
    }
    if (!buf.length) throw AppError.validation('封面数据为空');
    if (buf.length > MAX_BYTES) throw AppError.validation('封面不能超过 1MB');

    const kind = sniff(buf);
    if (!kind) throw AppError.validation('这个文件看起来不是图片');

    const file = `${crypto.createHash('sha1').update(buf).digest('hex')}.${kind.ext}`;
    const target = path.join(config.chartCoverDir, file);
    await fs.mkdir(config.chartCoverDir, { recursive: true });
    // 内容哈希做文件名, 已存在就是同一张图, 不用重写
    try {
        await fs.access(target);
    } catch {
        await fs.writeFile(target, buf);
    }

    return { file, url: chartCoverUrl(file) };
}

/** 文件名 → 磁盘路径; 名字不合法(路径穿越之类)返回 undefined */
export function chartCoverFilePath(name: string): string | undefined {
    if (!NAME_RE.test(name)) return undefined;
    return path.join(config.chartCoverDir, name);
}

export function chartCoverMime(name: string): string {
    if (name.endsWith('.jpg')) return 'image/jpeg';
    if (name.endsWith('.webp')) return 'image/webp';
    return 'image/png';
}

/** 文件真的落盘了吗 —— 创建/更新时引用的是客户端传来的字符串, 必须核一遍 */
export async function chartCoverExists(name: string): Promise<boolean> {
    const file = chartCoverFilePath(name);
    if (!file) return false;
    return !!(await fs.stat(file).catch(() => undefined));
}

/**
 * 孤儿封面清理: 每日一次, 删除**没有任何未删除自制谱引用**且落盘超过 7 天的文件。
 * 内容寻址意味着多份谱面可能共用同一张图, 所以删谱面时不能顺手删文件。
 */
export function startChartCoverCleanup(): void {
    const run = async () => {
        try {
            const referenced = await chartRepo.listReferencedCoverFiles();
            const names = await fs.readdir(config.chartCoverDir).catch(() => [] as string[]);
            const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
            let removed = 0;
            for (const name of names) {
                if (!NAME_RE.test(name) || referenced.has(name)) continue;
                const file = path.join(config.chartCoverDir, name);
                const stat = await fs.stat(file).catch(() => undefined);
                if (!stat || stat.mtimeMs > cutoff) continue;
                await fs.unlink(file).catch(() => undefined);
                removed++;
            }
            if (removed) logger('chart', `清理了 ${removed} 张没人引用的谱面封面`);
        } catch (e) {
            logger('chart', `谱面封面清理失败: ${describeError(e)}`, 'warn');
        }
    };
    void run();
    const timer = setInterval(() => void run(), 24 * 3600 * 1000);
    timer.unref?.();
}
