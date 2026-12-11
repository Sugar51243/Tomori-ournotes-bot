import { http } from './http';
import type { Friend, ServerKey, StationRoom } from '@/types/api';

/** 交友平台: 与 QQ 机器人共用同一批数据 */
export const friendApi = {
    list: () => http.get<{ items: Friend[]; total: number }>('/api/friend/list'),
    mine: () => http.get<{ friend: Friend | null }>('/api/friend/me'),
    /** 头像不用传: 服务端直接采用当前账号的头像 */
    save: (input: { playerId: string; server: ServerKey; userName?: string }) =>
        http.put<{ friend: Friend | null }>('/api/friend/me', input),
    remove: () => http.del<{ deleted: boolean }>('/api/friend/me'),
};

/** 车站: 房号有效期很短, 页面要定时重拉 */
export const stationApi = {
    list: () => http.get<{ items: StationRoom[]; ttlSeconds: number }>('/api/station/rooms'),
    submit: (input: { number: number; message?: string }) =>
        http.post<{ items: StationRoom[]; ttlSeconds: number }>('/api/station/rooms', input),
    remove: (number: number, force = false) =>
        http.del<{ deleted: boolean }>(`/api/station/rooms/${number}`, { query: force ? { force: '1' } : undefined }),
};
