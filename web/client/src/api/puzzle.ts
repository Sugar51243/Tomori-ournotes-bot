import { http } from './http';
import type { PostAuthor } from '@/types/api';

/** 发布到论坛的华容道关卡。一篇帖子对应一个关卡。 */
export interface PuzzleLevel {
    id: number;
    title: string;
    description: string;
    /** 边长 n(3~9) */
    size: number;
    /** n² 个 0..n²-1 的排列, 0 为空格 */
    board: number[];
    imageUrl?: string;
    postId: number;
    author: PostAuthor;
    createdAt?: number;
}

export interface PublishPuzzleInput {
    title: string;
    description?: string;
    size: number;
    board: number[];
    /** 可直接访问的图片地址(上传图先走 forumMediaApi.uploadImage 换成 /api/forum/media/...) */
    imageUrl?: string;
}

export const puzzleApi = {
    get: (id: number) => http.get<{ level: PuzzleLevel }>(`/api/puzzles/${id}`),

    /** 按论坛帖子查关联关卡; 普通帖子返回 null */
    byPost: (postId: number) => http.get<{ level: PuzzleLevel | null }>(`/api/puzzles/by-post/${postId}`),

    publish: (input: PublishPuzzleInput) =>
        http.post<{ level: PuzzleLevel; postId: number }>('/api/puzzles', { ...input }),
};
