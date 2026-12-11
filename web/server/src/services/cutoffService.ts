import { config } from '../config';
import { logger, describeError } from '../logger';
import type { CutoffTier, Server } from '../constants';
import { callBot } from '../upstream/botClient';
import { getCachedTitle, putCachedTitles } from '../db/repos/songCacheRepo';
import { loadCutoffSeries, type CutoffLoadResult } from '../db/repos/cutoffRepo';

/**
 * 榜线数据组装。
 *
 * 数值全经数据库 API 读取(见 cutoffRepo); 这里只补两件前端需要的东西:
 * 1. 曲名 —— 上游的榜线记录里只有 musicId, 而 bot 唯一给得出曲名的 JSON 端点是
 *    /songChartData, 所以拉一次落缓存(web_song_cache), 之后不再问 bot。
 * 2. 新鲜度 —— bot 在数据库 API 不可用时会降级到 SQLite 采样, 那段时间这边读到的是旧数据。
 *    与其假装它是最新的, 不如如实标出来让页面提示用户。
 */

export interface SeriesResponse extends CutoffLoadResult {
    server: Server;
    eventId: number;
    /** musicId → 曲名; 拿不到的那些不出现在这里, 前端退回显示 #id(与 bot 出图的兜底一致) */
    titles: Record<string, string>;
    /** true = 采样明显过期(超过 WEB_CUTOFF_STALE_MS), 大概率是 bot 那边降级了 */
    stale: boolean;
    staleAgeMs: number;
    /** 全服统一的上游数据时间, 页脚展示用 */
    upstreamAt?: number;
}

/** 逐个补齐曲名; 拿不到就跳过(不抛错 —— 图还是要画的) */
async function resolveTitles(server: Server, musicIds: number[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    const missing: number[] = [];

    for (const id of musicIds) {
        const cached = await getCachedTitle(id, server).catch(() => undefined);
        if (cached) out[String(id)] = cached;
        else missing.push(id);
    }

    if (!missing.length) return out;

    // 一个活动通常只有 3 首挑战曲, 但别假设 —— 限制一次最多补 6 首, 免得把 bot 打爆
    const toFetch = missing.slice(0, 6);
    const fetched: Array<{ songId: number; title: string }> = [];

    for (const songId of toFetch) {
        try {
            const result = await callBot('songChartData', { id: songId, difficultyId: 3, format: 'simple' });
            if (result.kind !== 'json') continue;
            const meta = (result.data as { meta?: { title?: unknown } } | undefined)?.meta;
            const title = typeof meta?.title === 'string' ? meta.title : undefined;
            if (title) {
                out[String(songId)] = title;
                fetched.push({ songId, title });
            }
        } catch (e) {
            // bot 不可用不影响出图: 前端退回显示 #musicId
            logger('cutoff', `曲名补齐失败(musicId=${songId}): ${describeError(e)}`, 'debug');
        }
    }

    if (fetched.length) await putCachedTitles(server, fetched).catch(() => undefined);
    return out;
}

/** 简单的进程内缓存: 榜线页面来回切活动/档位时会重复请求 */
const cache = new Map<string, { at: number; value: SeriesResponse }>();

export async function getSeries(server: Server, eventId: number, tiers?: CutoffTier[]): Promise<SeriesResponse> {
    const key = `${server}:${eventId}:${tiers?.join(',') ?? 'all'}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < config.cutoffCacheS * 1000) return hit.value;

    const result = await loadCutoffSeries(server, eventId, tiers);
    const musicIds = [...new Set(result.series.map(s => s.musicId))];
    const titles = await resolveTitles(server, musicIds);

    const ageMs = result.lastRecordedAt ? Date.now() - result.lastRecordedAt : Number.POSITIVE_INFINITY;
    const value: SeriesResponse = {
        ...result,
        server,
        eventId,
        titles,
        stale: ageMs > config.cutoffStaleMs,
        staleAgeMs: Number.isFinite(ageMs) ? ageMs : -1,
        upstreamAt: result.lastUpstreamAt,
    };

    cache.set(key, { at: Date.now(), value });
    return value;
}
