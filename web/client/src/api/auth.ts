import { http } from './http';
import type { AuthState, PublicUser, UserProfile } from '@/types/api';

export const authApi = {
    me: () => http.get<AuthState>('/api/auth/me'),

    register: (input: { username: string; nickname?: string; password: string; inviteCode?: string }) =>
        http.post<{ user: PublicUser }>('/api/auth/register', input),

    login: (input: { username: string; password: string }) =>
        http.post<{ user: PublicUser }>('/api/auth/login', input),

    logout: () => http.post<{ ok: boolean }>('/api/auth/logout'),

    updateProfile: (input: { nickname?: string; avatarUrl?: string | null; profile?: UserProfile }) =>
        http.patch<{ user: PublicUser }>('/api/auth/me', input),

    /** 头像走单独接口: 前端压到 256px 后以 data URL 提交, 服务端重新判定类型并落盘 */
    uploadAvatar: (data: string) => http.post<{ user: PublicUser }>('/api/auth/avatar', { data }),

    removeAvatar: () => http.del<{ user: PublicUser }>('/api/auth/avatar'),

    changePassword: (input: { oldPassword: string; newPassword: string }) =>
        http.post<{ changed: boolean }>('/api/auth/password', input),
};

export const profileApi = {
    get: (id: number) => http.get<{ user: PublicUser }>(`/api/profile/${id}`),
    posts: (id: number, query: { page?: number; pageSize?: number } = {}) =>
        http.get<{ items: import('@/types/api').Post[]; total: number; page: number; pageSize: number }>(
            `/api/profile/${id}/posts`,
            { query }
        ),
};
