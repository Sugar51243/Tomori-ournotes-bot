import { http } from './http';
import type { Notification } from '@/types/api';

/**
 * 用户通知（被艾特 / 被回复）。
 * ⚠ 与 `@/api/announcement` 的站内公告是两套东西，别混。
 *
 * 收件人身份由服务端从登录态取，前端**不传 userId** —— 传了也没用，那边根本不看。
 */
export const notificationApi = {
    list: (page = 1, pageSize = 20) =>
        http.get<{ items: Notification[]; total: number; unread: number; page: number; pageSize: number }>(
            '/api/notifications',
            { query: { page, pageSize } }
        ),

    /** 顶栏红点轮询用：只要一个数 */
    unread: () => http.get<{ unread: number }>('/api/notifications/unread'),

    read: (ids: number[]) => http.post<{ changed: number }>('/api/notifications/read', { ids }),

    readAll: () => http.post<{ changed: number }>('/api/notifications/read-all', {}),
};
