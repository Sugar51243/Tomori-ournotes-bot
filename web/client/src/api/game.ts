import { http } from './http';
import type { ChatFunctionsResponse, ChatMessage, ChatRoom, CutoffEventSummary, CutoffSeriesResponse, ServerKey } from '@/types/api';

/** 沙盒聊天室: 查询经后端代理到 bot */
export const chatApi = {
    functions: () => http.get<ChatFunctionsResponse>('/api/chat/functions'),
    rooms: () => http.get<{ items: ChatRoom[] }>('/api/chat/rooms'),

    messages: (roomId: number, query: { limit?: number; before?: number } = {}) =>
        http.get<{ items: ChatMessage[] }>(`/api/chat/rooms/${roomId}/messages`, { query }),

    /** 一次查询返回两条消息: 用户提问 + 机器人结果 */
    send: (
        roomId: number,
        input: { fn: string; text?: string; server?: ServerKey; options?: Record<string, unknown> },
        signal?: AbortSignal
    ) => http.post<{ userMessage: ChatMessage; resultMessage: ChatMessage }>(`/api/chat/rooms/${roomId}/messages`, input, { signal }),

    clear: (roomId: number) => http.del<{ removed: number }>(`/api/chat/rooms/${roomId}/messages`),
};

/** 榜线: 数值从后端跨库读 bot 的 MySQL */
export const cutoffApi = {
    events: (server: ServerKey, limit = 30) =>
        http.get<{ server: ServerKey; items: CutoffEventSummary[] }>('/api/cutoff/events', { query: { server, limit } }),

    series: (server: ServerKey, eventId: number, tiers?: number[]) =>
        http.get<CutoffSeriesResponse>('/api/cutoff/series', {
            query: { server, eventId, tiers: tiers?.length ? tiers.join(',') : undefined },
        }),
};

export const healthApi = {
    get: () => http.get<import('@/types/api').HealthStatus>('/api/health'),
};
