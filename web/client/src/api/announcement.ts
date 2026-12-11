import { http } from './http';
import type { GameAnnouncement, GameAnnouncementDetail, Notice, Paged, ServerKey } from '@/types/api';

/** 游戏公告: 来自上游 api.bdon.moe 的结构化数据(不是出图) */
export const announcementApi = {
    list: (server: ServerKey) =>
        http.get<{ server: ServerKey; stale: boolean; items: GameAnnouncement[] }>(`/api/announcements/${server}`),

    detail: (server: ServerKey, id: string) =>
        http.get<{ server: ServerKey; announcement: GameAnnouncementDetail }>(`/api/announcements/${server}/${id}`),
};

/** 网页公告: 平台自己发的, 存 MySQL */
export const noticeApi = {
    list: (query: { page?: number; pageSize?: number } = {}) => http.get<Paged<Notice>>('/api/notices', { query }),
    detail: (id: number) => http.get<{ notice: Notice }>(`/api/notices/${id}`),

    create: (input: { title: string; content: string; publish?: boolean; pinned?: boolean }) =>
        http.post<{ id: number }>('/api/notices', input),
    update: (id: number, input: { title?: string; content?: string; publish?: boolean; pinned?: boolean }) =>
        http.patch<{ updated: boolean }>(`/api/notices/${id}`, input),
    remove: (id: number) => http.del<{ deleted: boolean }>(`/api/notices/${id}`),
};
