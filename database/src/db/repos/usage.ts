import { query, execute } from '../mysql';

/**
 * 网页使用统计(按小时聚合的请求次数)。
 *
 * 写入是「累加」语义: 同一个 (bucket, kind, name) 多次上报用
 * ON DUPLICATE KEY UPDATE hits = hits + VALUES(hits) 叠加, 所以消费方重试/重启
 * 不会丢也不会覆盖别人的计数。查询按调用方给的时区偏移把 UTC 整点桶换算成当地日期。
 */

export interface UsageEntry {
    /** 任意时刻(毫秒), 入库时向下取整到 UTC 整点 */
    at: number;
    kind: 'page' | 'api';
    name: string;
    hits: number;
}

function hourBucket(atMs: number): Date {
    return new Date(Math.floor(atMs / 3600_000) * 3600_000);
}

export async function record(entries: UsageEntry[]): Promise<void> {
    if (!entries.length) return;

    // 同一批里可能有多条指向同一个桶(例如补发积压), 先在进程内合并, 减少行数
    const merged = new Map<string, { bucket: Date; kind: string; name: string; hits: number }>();
    for (const e of entries) {
        const bucket = hourBucket(e.at);
        const key = `${bucket.toISOString()}|${e.kind}|${e.name}`;
        const cur = merged.get(key);
        if (cur) cur.hits += e.hits;
        else merged.set(key, { bucket, kind: e.kind, name: e.name, hits: e.hits });
    }

    const rows = [...merged.values()];
    // 单条 SQL 最多塞 400 行; 正常一次刷写远小于这个数
    const CHUNK = 400;
    for (let i = 0; i < rows.length; i += CHUNK) {
        const chunk = rows.slice(i, i + CHUNK);
        const placeholders = chunk.map(() => '(?, ?, ?, ?)').join(', ');
        const args: unknown[] = [];
        for (const r of chunk) args.push(r.bucket, r.kind, r.name, r.hits);
        await execute(
            `INSERT INTO web_usage_hourly (bucket, kind, name, hits)
             VALUES ${placeholders}
             ON DUPLICATE KEY UPDATE hits = hits + VALUES(hits)`,
            args
        );
    }
}

export interface UsageRangeParams {
    /** UTC 毫秒(含) */
    fromMs: number;
    /** UTC 毫秒(不含) */
    toMs: number;
    /** 换算当地日期用的偏移(分钟, 东八区 = 480) */
    tzOffsetMinutes: number;
    focusKind?: 'page' | 'api';
    focusName?: string;
}

export interface UsageQueryResult {
    daily: Array<{ day: string; kind: 'page' | 'api'; hits: number }>;
    byName: Array<{ kind: 'page' | 'api'; name: string; hits: number; todayHits: number }>;
    focusDaily: Array<{ day: string; hits: number }>;
}

/** 当地日期串 YYYY-MM-DD */
function localDayKey(utcMs: number, tzOffsetMinutes: number): string {
    return new Date(utcMs + tzOffsetMinutes * 60_000).toISOString().slice(0, 10);
}

export async function queryRange(p: UsageRangeParams): Promise<UsageQueryResult> {
    const offset = p.tzOffsetMinutes;
    // 给索引一个宽松的 UTC 小时范围, 再用换算后的当地日期做精确过滤 ——
    // 半小时时区(如 +5:30)下也不会把前一天的桶算进来。
    const fromBucket = new Date(Math.floor(p.fromMs / 3600_000) * 3600_000);
    const toBucket = new Date(Math.ceil(p.toMs / 3600_000) * 3600_000);
    const fromDay = localDayKey(p.fromMs, offset);
    const toDay = localDayKey(Math.max(p.fromMs, p.toMs - 1), offset);
    const today = toDay;

    const baseWhere = `bucket >= ? AND bucket < ?
        AND DATE(DATE_ADD(bucket, INTERVAL ? MINUTE)) BETWEEN ? AND ?`;
    const baseArgs: unknown[] = [fromBucket, toBucket, offset, fromDay, toDay];

    const dailyRows = await query<Array<{ day: string; kind: string; hits: number | string }>>(
        `SELECT DATE_FORMAT(DATE_ADD(bucket, INTERVAL ? MINUTE), '%Y-%m-%d') AS day,
                kind, SUM(hits) AS hits
         FROM web_usage_hourly
         WHERE ${baseWhere}
         GROUP BY day, kind`,
        [offset, ...baseArgs]
    );

    const nameRows = await query<Array<{ kind: string; name: string; hits: number | string; today_hits: number | string }>>(
        `SELECT kind, name, SUM(hits) AS hits,
                SUM(CASE WHEN DATE(DATE_ADD(bucket, INTERVAL ? MINUTE)) = ? THEN hits ELSE 0 END) AS today_hits
         FROM web_usage_hourly
         WHERE ${baseWhere}
         GROUP BY kind, name
         ORDER BY hits DESC`,
        [offset, today, ...baseArgs]
    );

    let focusDaily: Array<{ day: string; hits: number }> = [];
    if (p.focusKind && p.focusName) {
        const focusRows = await query<Array<{ day: string; hits: number | string }>>(
            `SELECT DATE_FORMAT(DATE_ADD(bucket, INTERVAL ? MINUTE), '%Y-%m-%d') AS day,
                    SUM(hits) AS hits
             FROM web_usage_hourly
             WHERE ${baseWhere} AND kind = ? AND name = ?
             GROUP BY day
             ORDER BY day`,
            [offset, ...baseArgs, p.focusKind, p.focusName]
        );
        focusDaily = focusRows.map(r => ({ day: r.day, hits: Number(r.hits) }));
    }

    return {
        daily: dailyRows.map(r => ({
            day: r.day,
            kind: r.kind === 'api' ? 'api' : 'page',
            hits: Number(r.hits),
        })),
        byName: nameRows.map(r => ({
            kind: r.kind === 'api' ? 'api' : 'page',
            name: r.name,
            hits: Number(r.hits),
            todayHits: Number(r.today_hits ?? 0),
        })),
        focusDaily,
    };
}
