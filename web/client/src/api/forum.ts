import { http, postRawWithProgress } from './http';
import type { Board, Comment, Paged, Post, PostDetail } from '@/types/api';

export type PostSort = 'new' | 'hot' | 'top';

/** 上传成功后拿到的媒体引用; url 直接写进正文(Markdown 图片 / video 标签) */
export interface MediaRef {
    name: string;
    url: string;
    size: number;
}

/**
 * 帖子/评论里的图片与视频。**先传后引用** —— 传完拿到地址, 再写进正文。
 * 都是内容寻址文件(重复上传只占一份), 所以同一个用户编辑帖子重传同一张图没有代价。
 */
export const forumMediaApi = {
    uploadImage: (dataUrl: string) => http.post<{ media: MediaRef }>('/api/forum/media/image', { data: dataUrl }),

    /** 视频裸流直传, 带上传进度(XHR); 取消用 AbortController */
    uploadVideo: (file: File, onProgress?: (percent: number) => void, signal?: AbortSignal) =>
        postRawWithProgress<{ media: MediaRef }>('/api/forum/media/video', file, file.type || 'application/octet-stream', onProgress, signal),
};

export const forumApi = {
    boards: () => http.get<{ items: Board[] }>('/api/forum/boards'),

    posts: (query: { board?: string; sort?: PostSort; page?: number; pageSize?: number } = {}) =>
        http.get<Paged<Post>>('/api/forum/posts', { query }),

    post: (id: number) => http.get<{ post: PostDetail }>(`/api/forum/posts/${id}`),

    createPost: (input: { board: string; title: string; content: string }) =>
        http.post<{ post: PostDetail }>('/api/forum/posts', input),

    updatePost: (id: number, input: { title?: string; content?: string }) =>
        http.patch<{ post: PostDetail | null }>(`/api/forum/posts/${id}`, input),

    removePost: (id: number) => http.del<{ deleted: boolean }>(`/api/forum/posts/${id}`),

    setFlags: (id: number, flags: { pinned?: boolean; locked?: boolean }) =>
        http.post<{ updated: boolean }>(`/api/forum/posts/${id}/flags`, flags),

    comments: (postId: number) => http.get<{ items: Comment[] }>(`/api/forum/posts/${postId}/comments`),

    createComment: (postId: number, input: { content: string; parentId?: number }) =>
        http.post<{ comment: Comment }>(`/api/forum/posts/${postId}/comments`, input),

    removeComment: (id: number) => http.del<{ deleted: boolean }>(`/api/forum/comments/${id}`),

    like: (targetType: 'post' | 'comment', targetId: number) =>
        http.post<{ liked: boolean; count: number }>('/api/forum/like', { targetType, targetId }),
};
