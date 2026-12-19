import { apiCall } from '../apiClient';

/** 网页使用统计(按小时聚合, 数据存在 database/ 的 web_usage_hourly 表)。 */

export type UsageKind = 'page' | 'api';

export interface UsageEntry {
    at: number;
    kind: UsageKind;
    name: string;
    hits: number;
}

export interface UsageQueryParams {
    fromMs: number;
    toMs: number;
    tzOffsetMinutes: number;
    focusKind?: UsageKind;
    focusName?: string;
}

export interface UsageQueryResult {
    daily: Array<{ day: string; kind: UsageKind; hits: number }>;
    byName: Array<{ kind: UsageKind; name: string; hits: number; todayHits: number }>;
    focusDaily: Array<{ day: string; hits: number }>;
}

export async function recordUsage(entries: UsageEntry[]): Promise<void> {
    await apiCall('usage', 'record', { entries });
}

export async function queryUsageRange(params: UsageQueryParams): Promise<UsageQueryResult> {
    // 数据库 API 的字段名是 from / to(毫秒时间戳); 这里做一次显式映射, 别改对端协议
    return apiCall<UsageQueryResult>('usage', 'query', {
        from: params.fromMs,
        to: params.toMs,
        tzOffsetMinutes: params.tzOffsetMinutes,
        ...(params.focusKind ? { focusKind: params.focusKind } : {}),
        ...(params.focusName ? { focusName: params.focusName } : {}),
    });
}
