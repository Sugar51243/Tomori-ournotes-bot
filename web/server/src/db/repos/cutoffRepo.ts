import type { CutoffTier, Server } from '../../constants';
import type { CutoffSeries } from '../../types/models';
import { apiCall } from '../apiClient';

/**
 * 榜线的只读查询 —— 数据是 **bot 的库**里的, 我们一行都不写; 跨库直读已改为
 * 经 database/ 的 cutoff 模块(listEvents / series), 聚合口径在那边的服务端。
 *
 * 注意: bot 在数据库 API 不可用时会降级到本地 SQLite(见 bot 的 src/db/cutoff/runtime.ts),
 * 那段时间里这边读到的是"最后一次同步进库"的旧数据。所以调用方必须把
 * lastRecordedAt 一并返回给前端, 让页面能如实提示数据滞后, 而不是假装它是最新的。
 */

export interface CutoffEventSummary {
    eventId: number;
    firstBucket: number;
    lastBucket: number;
    lastRecordedAt?: number;
    lastUpstreamAt?: number;
    musicCount: number;
    /** 该活动实际有采样的档位(上游每曲榜只有前 100 名, 所以通常只有 10/100) */
    tiers: CutoffTier[];
    pointCount: number;
}

/** 有采样记录的活动, 按最近采样时间倒序 */
export async function listCutoffEvents(server: Server, limit = 30): Promise<CutoffEventSummary[]> {
    return apiCall<CutoffEventSummary[]>('cutoff', 'listEvents', { server, limit });
}

export interface CutoffLoadResult {
    series: CutoffSeries[];
    lastRecordedAt?: number;
    lastUpstreamAt?: number;
    /** 数据里出现过的档位 */
    tiers: CutoffTier[];
    /** 脏数据(值顶到 int32 极限之类)的点数, 与 bot 出图时的口径一致 */
    outlierCount: number;
    /**
     * 这批采样实际供数的上游(去重, 如 ['bdon.moe'] / ['haneoka.org', 'bdon.moe']) ——
     * bot 逐条记录在 origin 列里(回退链中途换源时会有多家); 老数据没有记录时为空数组。
     */
    origins: string[];
}

/** 单活动的完整折线序列; 返回的点按 musicId → tier → 时间升序 */
export async function loadCutoffSeries(server: Server, eventId: number, tiers?: CutoffTier[]): Promise<CutoffLoadResult> {
    return apiCall<CutoffLoadResult>('cutoff', 'series', {
        server,
        eventId,
        ...(tiers?.length ? { tiers } : {}),
    });
}
