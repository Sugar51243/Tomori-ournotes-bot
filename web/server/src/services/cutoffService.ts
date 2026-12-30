import { config } from '../config';
import { logger, describeError } from '../logger';
import type { CutoffTier, Server } from '../constants';
import { callBot } from '../upstream/botClient';
import { getSong } from '../upstream/masterData';
import { getCachedTitles, putCachedTitles } from '../db/repos/songCacheRepo';
import {
    listCutoffEvents as listCutoffEventsRepo,
    loadCutoffSeries,
    type CutoffEventSummary,
    type CutoffLoadResult,
} from '../db/repos/cutoffRepo';

/**
 * 榜线数据组装。
 *
 * 数值全经数据库 API 读取(见 cutoffRepo); 这里只补两件前端需要的东西:
 * 1. 曲名 —— 上游的榜线记录里只有 musicId。先查 web_song_cache（一次批量查询），
 *    缺的优先从本服主数据（进程内/磁盘缓存，远快于问 bot）取，主数据里也没有才问 bot 的
 *    /songChartData 并落缓存。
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

/** 补齐曲名; 拿不到就跳过(不抛错 —— 图还是要画的) */
async function resolveTitles(server: Server, musicIds: number[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    if (!musicIds.length) return out;

    const cached = await getCachedTitles(musicIds, server).catch(() => new Map<number, string>());
    const missing: number[] = [];
    for (const id of musicIds) {
        const title = cached.get(id);
        if (title) out[String(id)] = title;
        else missing.push(id);
    }
    if (!missing.length) return out;

    const fetched: Array<{ songId: number; title: string }> = [];
    // 先查本服主数据：本来就在缓存里，不用等 bot 拉谱面。主数据冷缓存/上游不可用时
    // 最多等 2 秒就落到 bot 兜底，别让榜线图被曲名拖住
    const masterLookup = Promise.all(
        missing.map(async id => {
            try {
                const song = await getSong(server, id);
                if (song?.title) {
                    out[String(id)] = song.title;
                    fetched.push({ songId: id, title: song.title });
                }
            } catch {
                /* 主数据不可用就落到下面的 bot 兜底 */
            }
        })
    );
    const masterDeadline = new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 2000);
        timer.unref?.();
    });
    await Promise.race([masterLookup, masterDeadline]);

    const stillMissing = missing.filter(id => out[String(id)] === undefined);
    if (stillMissing.length) {
        // 一个活动通常只有 3 首挑战曲, 但别假设 —— 限制一次最多补 6 首，且给短超时
        // （曲名只是图例装饰，不能把整个请求拖到 bot 的 85 秒默认超时）
        await Promise.all(
            stillMissing.slice(0, 6).map(async songId => {
                try {
                    const result = await callBot(
                        'songChartData',
                        { id: songId, difficultyId: 3, format: 'simple' },
                        { timeoutMs: 5000 }
                    );
                    if (result.kind !== 'json') return;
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
            })
        );
    }

    if (fetched.length) await putCachedTitles(server, fetched).catch(() => undefined);
    return out;
}

/** 简单的进程内缓存: 榜线页面来回切活动/档位时会重复请求 */
const cache = new Map<string, { at: number; value: SeriesResponse }>();
const inflight = new Map<string, Promise<SeriesResponse>>();

export async function getSeries(server: Server, eventId: number, tiers?: CutoffTier[]): Promise<SeriesResponse> {
    const key = `${server}:${eventId}:${tiers?.join(',') ?? 'all'}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < config.cutoffCacheS * 1000) return hit.value;
    const running = inflight.get(key);
    if (running) return running;

    const task = (async () => {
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
        if (cache.size > 64) {
            const oldest = cache.keys().next().value;
            if (oldest !== undefined && oldest !== key) cache.delete(oldest);
        }
        return value;
    })().finally(() => inflight.delete(key));
    inflight.set(key, task);
    return task;
}

/** 活动列表也很少变（bot 按小时采样），短缓存 + 并发合并，减少切服/刷新时的数据库往返 */
const EVENTS_TTL_MS = 30_000;
const eventsCache = new Map<string, { at: number; value: CutoffEventSummary[] }>();
const eventsInflight = new Map<string, Promise<CutoffEventSummary[]>>();

export async function getCutoffEvents(server: Server, limit: number): Promise<CutoffEventSummary[]> {
    const key = `${server}:${limit}`;
    const hit = eventsCache.get(key);
    if (hit && Date.now() - hit.at < EVENTS_TTL_MS) return hit.value;
    const running = eventsInflight.get(key);
    if (running) return running;
    const task = listCutoffEventsRepo(server, limit)
        .then(value => {
            eventsCache.set(key, { at: Date.now(), value });
            return value;
        })
        .finally(() => eventsInflight.delete(key));
    eventsInflight.set(key, task);
    return task;
}
