import { apiCall } from '../apiClient';
import type { StationDoc } from '../../types/models';

/**
 * 车站集合(与 bot 共用的 tomori.stations) —— 读写已搬去 database/ 项目。
 *
 * 字段契约(time/timeMs/expireAt 三个都不能少)与服务端 TTL 计算都在那边;
 * 本文件只剩取 TTL 给前端做倒计时, 以及把语义化请求转发出去。
 */

/** 房号有效期(秒): 唯一来源是 database/ 的 STATION_TTL_S, 这里取一次缓存 60s 供前端倒计时 */
let ttlCache: { at: number; seconds: number } | undefined;

export async function stationTtlSeconds(): Promise<number> {
    if (ttlCache && Date.now() - ttlCache.at < 60_000) return ttlCache.seconds;
    const { seconds } = await apiCall<{ seconds: number }>('misc', 'stationTtlSeconds');
    ttlCache = { at: Date.now(), seconds };
    return seconds;
}

export async function listStations(): Promise<StationDoc[]> {
    return apiCall<StationDoc[]>('stations', 'listActive');
}

/**
 * 按房号或留言搜索当前未过期的房间(社区快速搜索用)。
 * 传进来的如果是纯数字, 顺带按房号精确匹配一次 —— 用户十有八九是想找某个具体房间。
 * 正则的转义在服务端做。
 */
export async function searchStations(pattern: string, numeric: number | undefined, limit: number): Promise<StationDoc[]> {
    return apiCall<StationDoc[]>('stations', 'search', {
        pattern,
        ...(numeric !== undefined ? { numeric } : {}),
        limit,
    });
}

export interface SubmitStationFields {
    number: number;
    rawMessage: string;
    source: string;
    /** 网页身份 `web:<账号ID>` */
    userId: string;
    userName: string;
    /** 客户端上报的原始时间(保留原单位) */
    time: number;
    /** 归一到毫秒 */
    timeMs: number;
    avatarUrl?: string;
}

/**
 * 提交/刷新房号。
 *
 * 与 bot 的差别: bot 是"谁提交都覆盖", 网页端加了归属检查(claim=true) ——
 * 只能刷新自己提交的房号, 否则任何登录用户都能把别人正在招人的房号改成一段垃圾文本。
 * 房号唯一且 TTL 只有两分半, 撞号等一会儿就好(服务端把唯一索引冲突映射成 CONFLICT)。
 */
export async function submitStation(fields: SubmitStationFields): Promise<void> {
    await apiCall('stations', 'submit', {
        number: fields.number,
        rawMessage: fields.rawMessage,
        source: fields.source,
        userId: fields.userId,
        userName: fields.userName,
        time: fields.time,
        timeMs: fields.timeMs,
        ...(fields.avatarUrl ? { avatarUrl: fields.avatarUrl } : {}),
        claim: true,
    });
}

/** 只能撤下自己提交的房号; 管理员走另一条路径(带 force) */
export async function deleteStationOwned(number: number, userId: string, force = false): Promise<boolean> {
    const { deleted } = await apiCall<{ deleted: boolean }>('stations', 'deleteOwned', { number, userId, force });
    return deleted;
}
