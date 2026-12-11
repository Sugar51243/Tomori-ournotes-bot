import { http } from './http';
import type { Friend, Post, PublicUser, StationRoom } from '@/types/api';

/** 每一组结果都带自己的类型; 用可辨识联合, 渲染时按 type 分派 */
export type SearchGroup =
    | { type: 'post'; label: string; failed: boolean; items: Post[] }
    | { type: 'user'; label: string; failed: boolean; items: PublicUser[] }
    | { type: 'friend'; label: string; failed: boolean; items: Friend[] }
    | { type: 'station'; label: string; failed: boolean; items: StationRoom[] };

export interface SearchResponse {
    query: string;
    total: number;
    /** true = 有某一类没搜成(后端对应服务不可用), 结果可能不完整 */
    partial?: boolean;
    groups: SearchGroup[];
}

export const searchApi = {
    query: (q: string, limit = 5, signal?: AbortSignal) =>
        http.get<SearchResponse>('/api/search', { query: { q, limit }, signal }),

    /**
     * 只要用户的那一版，给 `@` 选人器用。
     *
     * 选人器是**每敲一个字**都查一次的，走完整版会把交友/车站那两路 Mongo 一起拖上；
     * 这里限定 `types=user`，服务端就只跑 SQL 那一路。
     * 返回的仍然按分组包着（空分组会被服务端丢掉），所以取结果时要找 `type === 'user'` 那组。
     */
    users: (q: string, limit = 6, signal?: AbortSignal) =>
        http.get<SearchResponse>('/api/search', { query: { q, limit, types: 'user' }, signal }),
};
