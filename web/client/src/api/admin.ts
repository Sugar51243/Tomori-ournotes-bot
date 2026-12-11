import { http } from './http';
import type { Notice, Paged, Post, PublicUser, Role } from '@/types/api';

export interface AuditEntry {
    id: number;
    actor: { id: number; nickname: string; role: Role };
    action: string;
    targetType: string;
    targetId?: number;
    detail?: unknown;
    ip?: string;
    createdAt: number;
}

export interface AdminStats {
    userCount: number;
    postCount: number;
    noticeCount: number;
    boardCount: number;
    adminHighCount: number;
    adminLowCount: number;
}

export interface SensitiveWordList {
    /** 词库文件里的词 —— 可以在界面上增删 */
    fileWords: string[];
    /** .env 的 WEB_SENSITIVE_WORDS 里追加的词 —— 只读, 要改得去动 .env */
    inlineWords: string[];
    /** 词库文件路径, 展示给管理员看 */
    file: string;
    count: number;
}

export const adminApi = {
    stats: () => http.get<AdminStats>('/api/admin/stats'),

    sensitiveWords: () => http.get<SensitiveWordList>('/api/admin/sensitive-words'),
    saveSensitiveWords: (words: string[]) => http.put<{ count: number }>('/api/admin/sensitive-words', { words }),

    users: (query: { q?: string; page?: number; pageSize?: number } = {}) => http.get<Paged<PublicUser>>('/api/admin/users', { query }),

    updateUser: (
        id: number,
        input: { role?: Role; status?: 'active' | 'banned'; banReason?: string; newPassword?: string; nickname?: string }
    ) => http.patch<{ user: PublicUser | null }>(`/api/admin/users/${id}`, input),

    posts: (query: { page?: number; pageSize?: number } = {}) => http.get<Paged<Post>>('/api/admin/posts', { query }),

    notices: (query: { page?: number; pageSize?: number } = {}) => http.get<Paged<Notice>>('/api/admin/notices', { query }),

    audit: (query: { page?: number; pageSize?: number; action?: string } = {}) =>
        http.get<Paged<AuditEntry>>('/api/admin/audit', { query }),
};
