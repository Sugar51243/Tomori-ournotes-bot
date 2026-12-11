import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config';
import { AppError } from '../http/errors';

/**
 * 个人头像的存储。
 *
 * 走「前端压缩后传 base64」而不是 multipart: 省掉一个上传中间件依赖,
 * 而且浏览器那边用 canvas 缩到 256px 再传, 比让用户上传 5MB 原图再由服务端处理更省事。
 *
 * 文件名是内容的 sha1 —— 同一张图重复上传只占一份, 而且内容永不改变,
 * 可以放心让浏览器长期缓存。
 */

/**
 * 头像大小上限。**必须留在 express.json 的 1MB limit 之内** ——
 * base64 会把体积撑大约 1/3, 512KB 的图编码后约 683KB, 加上 JSON 外壳还有余量。
 * 前端会先把图缩到 256px(通常 20~40KB), 这个上限只是兜底。
 */
const MAX_BYTES = 512 * 1024;
const NAME_RE = /^[a-f0-9]{40}\.(png|jpg|webp|gif)$/;

/** 按文件头判断真实类型, 不信客户端声明的 MIME */
function sniff(buf: Buffer): { ext: string; mime: string } | undefined {
    if (buf.length < 12) return undefined;
    if (buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG') return { ext: 'png', mime: 'image/png' };
    if (buf[0] === 0xff && buf[1] === 0xd8) return { ext: 'jpg', mime: 'image/jpeg' };
    if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') {
        return { ext: 'webp', mime: 'image/webp' };
    }
    if (buf.toString('latin1', 0, 3) === 'GIF') return { ext: 'gif', mime: 'image/gif' };
    return undefined;
}

export interface SavedAvatar {
    /** 文件名(存进 web_users.avatar_url 的就是 /api/avatars/<name>) */
    name: string;
    /** 对外可用的地址 */
    url: string;
}

/**
 * 保存一张 data URL 形式的头像, 返回可对外使用的地址。
 * 只做校验与落盘, 不碰数据库 —— 由调用方决定要不要立刻写进用户资料。
 */
export async function saveAvatar(dataUrl: unknown): Promise<SavedAvatar> {
    if (typeof dataUrl !== 'string') throw AppError.validation('缺少头像数据');

    const match = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl.trim());
    if (!match) throw AppError.validation('头像格式不支持，请用 PNG / JPEG / WebP / GIF');

    let buf: Buffer;
    try {
        buf = Buffer.from(match[2], 'base64');
    } catch {
        throw AppError.validation('头像数据损坏，请重新选择图片');
    }
    if (!buf.length) throw AppError.validation('头像数据为空');
    if (buf.length > MAX_BYTES) throw AppError.validation('头像不能超过 512KB');

    // 声明的类型必须和文件头一致, 否则就是伪造的
    const sniffed = sniff(buf);
    if (!sniffed) throw AppError.validation('这个文件看起来不是图片');

    const name = `${createHash('sha1').update(buf).digest('hex')}.${sniffed.ext}`;
    const file = path.join(config.avatarDir, name);
    await fs.mkdir(config.avatarDir, { recursive: true });
    // 内容哈希做文件名, 已存在就是同一张图, 不用重写
    try {
        await fs.access(file);
    } catch {
        await fs.writeFile(file, buf);
    }

    return { name, url: `/api/avatars/${name}` };
}

/** 解析文件名到绝对路径; 名字不合法(路径穿越之类)返回 undefined */
export function avatarFilePath(name: string): string | undefined {
    if (!NAME_RE.test(name)) return undefined;
    return path.join(config.avatarDir, name);
}

export function avatarMime(name: string): string {
    if (name.endsWith('.jpg')) return 'image/jpeg';
    if (name.endsWith('.webp')) return 'image/webp';
    if (name.endsWith('.gif')) return 'image/gif';
    return 'image/png';
}

/**
 * 头像是不是"本站上传的"。是的话删除旧文件时才有意义 ——
 * 外链头像(用户填的 URL)不能动。
 */
export function isLocalAvatar(url: string | null | undefined): boolean {
    return typeof url === 'string' && url.startsWith('/api/avatars/');
}
