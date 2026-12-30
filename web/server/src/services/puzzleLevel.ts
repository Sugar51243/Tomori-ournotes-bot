import { AppError } from '../http/errors';
import { oneLine } from '../utils/text';

/** 华容道关卡的入参校验与论坛帖子文案生成(纯函数, 方便单测/复用) */

export const PUZZLE_MIN_SIZE = 3;
export const PUZZLE_MAX_SIZE = 9;

/**
 * 滑块拼图可解性判定(与前端 utils/slidingPuzzle.ts 同一套逆序数判据):
 *  - 奇数阶: 逆序数为偶 ⇔ 可解
 *  - 偶数阶: 逆序数 + 空格所在行(从下往上数)为奇 ⇔ 可解
 * 服务端独立校验一遍, 不能只信客户端。
 */
export function isSolvableBoard(board: readonly number[], n: number): boolean {
    const tiles = board.filter(v => v !== 0);
    let inversions = 0;
    for (let i = 0; i < tiles.length; i++) {
        for (let j = i + 1; j < tiles.length; j++) {
            if (tiles[i] > tiles[j]) inversions++;
        }
    }
    if (n % 2 === 1) return inversions % 2 === 0;
    const blankIndex = board.indexOf(0);
    if (blankIndex < 0) return false;
    const blankRowFromBottom = n - Math.floor(blankIndex / n);
    return (inversions + blankRowFromBottom) % 2 === 1;
}

/** 校验排列: 长度 n²、恰好包含 0..n²-1 各一次、且必须可解 */
export function validatePuzzleBoard(raw: unknown, size: number): number[] {
    if (!Array.isArray(raw)) throw AppError.validation('关卡排列格式不正确');
    const total = size * size;
    if (raw.length !== total) throw AppError.validation(`关卡排列应该有 ${total} 个格子`);
    const seen = new Set<number>();
    const board: number[] = [];
    for (const v of raw) {
        if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v >= total || seen.has(v)) {
            throw AppError.validation('关卡排列不合法：必须恰好包含 0 到 n²-1 各一次');
        }
        seen.add(v);
        board.push(v);
    }
    if (!isSolvableBoard(board, size)) {
        throw AppError.validation('这个排列无解，无法通过滑动还原成顺序排列');
    }
    return board;
}

const FORUM_MEDIA_RE = /^\/api\/forum\/media\/[a-f0-9]{40}\.(?:png|jpg|webp|gif)$/;

/**
 * 底图地址: 允许本站论坛媒体(上传图片先传到 /api/forum/media/image)或 http(s) 外链
 * (比如曲绘的素材站地址)。拒绝 data:/javascript: 这类协议。
 */
export function normalizePuzzleImageUrl(raw: unknown): string | null {
    if (raw === undefined || raw === null || raw === '') return null;
    if (typeof raw !== 'string') throw AppError.validation('底图地址必须是文本');
    const url = raw.trim();
    if (!url) return null;
    if (url.length > 512) throw AppError.validation('底图地址太长了（最多 512 字符）');
    if (FORUM_MEDIA_RE.test(url)) return url;
    if (/[\u0000- "'<>\\]/.test(url)) throw AppError.validation('底图地址不合法');
    try {
        const parsed = new URL(url);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return url;
    } catch {
        /* fallthrough */
    }
    throw AppError.validation('底图地址不合法：只支持本站上传图片或 http(s) 链接');
}

/**
 * 发布关卡时自动生成的论坛帖子。
 * 正文里保留底图地址: 论坛上传图片的孤儿清理是按"文件名是否出现在帖子/评论正文里"判定的。
 * 游玩链接里的 `{{levelId}}` 由数据库事务在拿到关卡 ID 后替换。
 */
export function buildPuzzleForumContent(input: {
    title: string;
    size: number;
    description: string;
    imageUrl: string | null;
}): { title: string; content: string } {
    const desc = input.description.trim();
    const lines = [`**规格**：${input.size}×${input.size} 滑块拼图`, '', desc || '（作者没有写简介）'];
    if (input.imageUrl) lines.push('', `底图：[查看关卡底图](${input.imageUrl})`);
    lines.push('', '[▶ 打开华容道游玩本关](/game/puzzle?level={{levelId}})');
    return { title: `【华容道】${oneLine(input.title, 100)}`, content: lines.join('\n') };
}
