/**
 * 客户端上报的「消息时间」统一归一到毫秒。
 * 移植自 bot 的 src/features/types/Station.ts: OneBot 生态给秒, 也有客户端直接给毫秒,
 * 只按一种单位理解另一种就会画成「497000 小时前」。秒级时间戳远小于 1e11(约公元 5138 年),
 * 所以按量级判断。
 */
export function normalizeStationTime(t: unknown, fallback: number = Date.now()): number {
    const n = Number(t);
    if (!Number.isFinite(n) || n <= 0) return fallback;
    return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
}

/** SQL DATETIME(3) ← JS 毫秒时间戳 */
export function toSqlDate(ms: number): Date {
    return new Date(ms);
}

export function fromSqlDate(v: unknown): number | undefined {
    if (v instanceof Date) return v.getTime();
    if (typeof v === 'string') {
        const t = Date.parse(v);
        return Number.isFinite(t) ? t : undefined;
    }
    return undefined;
}
