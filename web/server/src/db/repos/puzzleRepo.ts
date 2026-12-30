import type { Role } from '../../constants';
import { apiCall } from '../apiClient';

/**
 * 华容道关卡读写 —— SQL 在 database/ 项目里(web_puzzle_levels)。
 * 关卡与论坛帖子一一对应: 查询都要求帖子仍存活(status=1), 帖子删了关卡也就不可玩。
 */

export interface PuzzleLevelItem {
    id: number;
    authorId: number;
    authorNickname: string;
    authorAvatar: string | null;
    authorRole: Role;
    title: string;
    description: string;
    /** 边长 n(3~9) */
    size: number;
    /** 排列的 JSON 字符串(n² 个 0..n²-1, 0 为空格) */
    board: string;
    imageUrl: string | null;
    postId: number;
    createdAt: Date;
}

interface RawPuzzleRow extends Omit<PuzzleLevelItem, 'id' | 'authorId' | 'size' | 'postId' | 'createdAt'> {
    id: number | string;
    authorId: number | string;
    size: number | string;
    postId: number | string;
    createdAt: Date | string;
}

function toItem(r: RawPuzzleRow): PuzzleLevelItem {
    return {
        ...r,
        id: Number(r.id),
        authorId: Number(r.authorId),
        size: Number(r.size),
        postId: Number(r.postId),
        createdAt: r.createdAt instanceof Date ? r.createdAt : new Date(r.createdAt),
    };
}

async function getOne(op: 'getById' | 'getByPostId', params: Record<string, unknown>): Promise<PuzzleLevelItem | undefined> {
    const raw = await apiCall<RawPuzzleRow | null>('puzzles', op, params);
    return raw ? toItem(raw) : undefined;
}

export async function getById(id: number): Promise<PuzzleLevelItem | undefined> {
    return getOne('getById', { id });
}

export async function getByPostId(postId: number): Promise<PuzzleLevelItem | undefined> {
    return getOne('getByPostId', { postId });
}

export async function createWithPost(input: {
    authorId: number;
    boardId: number;
    postTitle: string;
    /** 正文模板, `{{levelId}}` 会替换成新关卡的 ID */
    postContent: string;
    title: string;
    description: string;
    size: number;
    board: string;
    imageUrl: string | null;
}): Promise<{ id: number; postId: number }> {
    const res = await apiCall<{ id: number | string; postId: number | string }>('puzzles', 'createWithPost', { ...input });
    return { id: Number(res.id), postId: Number(res.postId) };
}
