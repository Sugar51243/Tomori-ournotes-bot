import type { RequestHandler } from 'express';
import { logger, describeError } from '../logger';
import { recordUsage, queryUsageRange, type UsageKind } from '../db/repos/usageRepo';
import { API_LABELS, PAGE_LABELS, apiLabel, classifyApiPath, pageLabel } from './usageCatalog';

/**
 * 网页使用统计。
 *
 * 采集:
 *  - 页面访问: 前端路由切换时 POST /api/usage/pageview 上报路由名 → recordPageView
 *  - 接口请求: 挂在 /api 上的中间件按路径归类 → recordApiCall（见 usageApiRecorder）
 *
 * 存储: 进程内按「小时桶 + 类型 + 名称」累加, 每 10 秒批量上报给 database/ 的
 * web_usage_hourly 表（累加 upsert）。数据库暂时不可用时数据留在内存里下个周期重试,
 * **永远不阻塞正常请求**；进程重启会丢掉最多 10 秒的未刷写计数（可接受的取舍）。
 */

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;
const FLUSH_INTERVAL_MS = 10_000;
const MAX_BATCH = 400;
const MAX_DAYS = 90;

/** 键 = `${bucketMs}|${kind}|${name}`; name 的取值不允许出现 `|`(见页面路由与接口归类的校验) */
const pending = new Map<string, number>();

let inFlight: Promise<void> | null = null;
let flushTimer: NodeJS.Timeout | undefined;
let lastErrorLogAt = 0;

function bump(kind: UsageKind, name: string, hits = 1): void {
    const bucket = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
    const key = `${bucket}|${kind}|${name}`;
    pending.set(key, (pending.get(key) ?? 0) + hits);
}

export function recordPageView(page: string): void {
    bump('page', page);
}

export function recordApiCall(feature: string): void {
    bump('api', feature);
}

/** 每次 /api 请求结束时按功能归类计数; 不计入的路径返回 null */
export const usageApiRecorder: RequestHandler = (req, res, next) => {
    res.on('finish', () => {
        try {
            // 这里的 baseUrl + path 不含查询串, 例如 /api/forum/media/xxx
            const feature = classifyApiPath(`${req.baseUrl}${req.path}`);
            if (feature) recordApiCall(feature);
        } catch {
            /* 统计出错不能影响请求本身 */
        }
    });
    next();
};

async function doFlush(): Promise<void> {
    try {
        const snapshot: Array<{ key: string; at: number; kind: UsageKind; name: string; hits: number }> = [];
        for (const [key, hits] of pending) {
            const [bucketStr, kind, ...rest] = key.split('|');
            const name = rest.join('|');
            snapshot.push({
                key,
                at: Number(bucketStr),
                kind: kind === 'api' ? 'api' : 'page',
                name,
                hits,
            });
        }

        for (let i = 0; i < snapshot.length; i += MAX_BATCH) {
            const batch = snapshot.slice(i, i + MAX_BATCH);
            await recordUsage(batch.map(({ at, kind, name, hits }) => ({ at, kind, name, hits })));
            // 只扣掉已经成功写进去的那部分; 等待期间新累加的计数继续留在内存
            for (const e of batch) {
                const cur = pending.get(e.key) ?? 0;
                if (cur <= e.hits) pending.delete(e.key);
                else pending.set(e.key, cur - e.hits);
            }
        }
        lastErrorLogAt = 0;
    } catch (e) {
        const now = Date.now();
        if (now - lastErrorLogAt > 60_000) {
            lastErrorLogAt = now;
            logger('usage', `上报使用统计失败, 数据先留在内存稍后重试: ${describeError(e)}`, 'warn');
        }
    }
}

/** 把内存里攒下的计数批量写入数据库。失败时不抛, 保留到下一个周期重试。 */
export function flushUsage(): Promise<void> {
    const running = inFlight;
    if (running) return running;
    if (pending.size === 0) return Promise.resolve();
    const p = doFlush().finally(() => {
        if (inFlight === p) inFlight = null;
    });
    inFlight = p;
    return p;
}

export function startUsageAnalytics(): void {
    if (flushTimer) return;
    flushTimer = setInterval(() => {
        void flushUsage();
    }, FLUSH_INTERVAL_MS);
    flushTimer.unref?.();
}

export interface UsageBreakdownItem {
    key: string;
    label: string;
    hits: number;
    today: number;
    /** 占同类(页面或接口)总次数的比例 0~1 */
    share: number;
}

export interface UsageDailyPoint {
    day: string;
    /** 当地当天 00:00 对应的 UTC 毫秒时间戳(图表横轴用) */
    at: number;
    page: number;
    api: number;
    total: number;
}

export interface UsageReport {
    days: number;
    tzOffsetMinutes: number;
    fromMs: number;
    toMs: number;
    todayStartAt: number;
    summary: {
        total: number;
        page: number;
        api: number;
        today: { total: number; page: number; api: number };
        yesterday: { total: number; page: number; api: number };
        peak: { day: string; at: number; total: number };
    };
    daily: UsageDailyPoint[];
    breakdown: { pages: UsageBreakdownItem[]; apis: UsageBreakdownItem[] };
    focus?: {
        kind: UsageKind;
        key: string;
        label: string;
        points: Array<{ day: string; at: number; hits: number }>;
    };
}

export async function getUsageReport(opts: {
    days: number;
    tzOffsetMinutes: number;
    focusKind?: UsageKind;
    focusName?: string;
}): Promise<UsageReport> {
    const days = Math.max(1, Math.min(MAX_DAYS, Math.floor(opts.days)));
    const offsetMinutes = opts.tzOffsetMinutes;
    const offsetMs = offsetMinutes * 60_000;

    // 以调用方时区的「今天 00:00」为锚点, 往前推 days-1 天
    const localNow = Date.now() + offsetMs;
    const localTodayStart = Math.floor(localNow / DAY_MS) * DAY_MS;
    const todayStartUtc = localTodayStart - offsetMs;
    const fromMs = todayStartUtc - (days - 1) * DAY_MS;
    const toMs = todayStartUtc + DAY_MS;

    const raw = await queryUsageRange({
        fromMs,
        toMs,
        tzOffsetMinutes: offsetMinutes,
        focusKind: opts.focusKind,
        focusName: opts.focusName,
    });

    const dayList: Array<{ day: string; at: number }> = [];
    for (let i = 0; i < days; i++) {
        const at = fromMs + i * DAY_MS;
        dayList.push({ day: new Date(at + offsetMs).toISOString().slice(0, 10), at });
    }

    const dailyMap = new Map<string, { page: number; api: number }>();
    for (const r of raw.daily) {
        const cur = dailyMap.get(r.day) ?? { page: 0, api: 0 };
        if (r.kind === 'api') cur.api += r.hits;
        else cur.page += r.hits;
        dailyMap.set(r.day, cur);
    }

    const daily: UsageDailyPoint[] = dayList.map(({ day, at }) => {
        const hit = dailyMap.get(day) ?? { page: 0, api: 0 };
        return { day, at, page: hit.page, api: hit.api, total: hit.page + hit.api };
    });

    let totalPage = 0;
    let totalApi = 0;
    let peak = daily[daily.length - 1] ?? { day: '', at: todayStartUtc, page: 0, api: 0, total: 0 };
    for (const d of daily) {
        totalPage += d.page;
        totalApi += d.api;
        if (d.total > peak.total) peak = d;
    }
    const todayPoint = daily[daily.length - 1] ?? { page: 0, api: 0, total: 0 };
    const yesterdayPoint = daily[daily.length - 2] ?? { page: 0, api: 0, total: 0 };

    const buildBreakdown = (kind: UsageKind, labels: Record<string, string>, labelOf: (n: string) => string, kindTotal: number): UsageBreakdownItem[] => {
        const rowsByName = new Map(raw.byName.filter(r => r.kind === kind).map(r => [r.name, r]));
        const keys = new Set<string>([...Object.keys(labels), ...rowsByName.keys()]);
        const items = [...keys].map(key => {
            const row = rowsByName.get(key);
            const hits = row?.hits ?? 0;
            return {
                key,
                label: labelOf(key),
                hits,
                today: row?.todayHits ?? 0,
                share: kindTotal > 0 ? hits / kindTotal : 0,
            };
        });
        items.sort((a, b) => b.hits - a.hits || a.label.localeCompare(b.label, 'zh-CN'));
        return items;
    };

    let focus: UsageReport['focus'];
    if (opts.focusKind && opts.focusName) {
        const focusMap = new Map(raw.focusDaily.map(r => [r.day, r.hits]));
        const key = opts.focusName;
        focus = {
            kind: opts.focusKind,
            key,
            label: opts.focusKind === 'page' ? pageLabel(key) : apiLabel(key),
            points: dayList.map(({ day, at }) => ({ day, at, hits: focusMap.get(day) ?? 0 })),
        };
    }

    return {
        days,
        tzOffsetMinutes: offsetMinutes,
        fromMs,
        toMs,
        todayStartAt: todayStartUtc,
        summary: {
            total: totalPage + totalApi,
            page: totalPage,
            api: totalApi,
            today: { total: todayPoint.total, page: todayPoint.page, api: todayPoint.api },
            yesterday: { total: yesterdayPoint.total, page: yesterdayPoint.page, api: yesterdayPoint.api },
            peak: { day: peak.day, at: peak.at, total: peak.total },
        },
        daily,
        breakdown: {
            pages: buildBreakdown('page', PAGE_LABELS, pageLabel, totalPage),
            apis: buildBreakdown('api', API_LABELS, apiLabel, totalApi),
        },
        ...(focus ? { focus } : {}),
    };
}
