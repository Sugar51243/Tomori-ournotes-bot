import { keepAliveFetch } from '../http/keepAliveFetch';
import { config } from '../config';
import { logger, describeError } from '../logger';
import { AppError } from '../http/errors';
import type { Server } from '../constants';
import type { Announcement } from '../types/models';

/**
 * 游戏公告直取上游 JSON(api.bdon.moe, 公开无鉴权)。
 *
 * 为什么绕开 bot: bot 的 /announcements 只出图, 而公告列表本来就有结构化的
 * 标题/时间/正文 HTML —— 网页直接渲染比塞一张图片好用得多。
 *
 * 带进程内缓存 + 「上游挂了就继续用上一份」的降级: 公告不是秒级数据,
 * 陈旧几分钟远好过整页报错。
 */

interface CacheEntry<T> {
    value: T;
    at: number;
}

const listCache = new Map<string, CacheEntry<Announcement[]>>();
const detailCache = new Map<string, CacheEntry<Announcement>>();
const listInflight = new Map<string, Promise<AnnouncementListResult>>();
const detailInflight = new Map<string, Promise<Announcement | undefined>>();

function base(server: Server): string {
    return `${config.bdon.apiBase}/api/v1/${server}`;
}

function normalize(raw: unknown): Announcement | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const a = raw as Record<string, unknown>;
    if (typeof a.id !== 'string') return undefined;
    return {
        id: a.id,
        category: typeof a.category === 'string' ? a.category : 'OTHER',
        title: typeof a.title === 'string' ? a.title : '(无标题)',
        startAt: typeof a.startAt === 'number' ? a.startAt : undefined,
        endAt: typeof a.endAt === 'number' ? a.endAt : undefined,
        lastUpdatedAt: typeof a.lastUpdatedAt === 'number' ? a.lastUpdatedAt : undefined,
        bannerUrl: typeof a.bannerUrl === 'string' ? a.bannerUrl : undefined,
        pickupBannerUrl: typeof a.pickupBannerUrl === 'string' ? a.pickupBannerUrl : undefined,
        body: typeof a.body === 'string' ? a.body : undefined,
    };
}

export interface AnnouncementListResult {
    announcements: Announcement[];
    /** true = 上游这次没取到, 给的是缓存里的旧数据 */
    stale: boolean;
}

export async function listAnnouncements(server: Server, opts: { force?: boolean } = {}): Promise<AnnouncementListResult> {
    const key = server;
    const cached = listCache.get(key);
    const fresh = cached && Date.now() - cached.at < config.bdon.cacheS * 1000;
    if (fresh && !opts.force) return { announcements: cached.value, stale: false };

    const inflightKey = `${key}|${opts.force ? 'force' : 'auto'}`;
    const running = listInflight.get(inflightKey);
    if (running) return running;
    const task = (async () => {
        try {
            const res = await keepAliveFetch(`${base(server)}/announcements`, { signal: AbortSignal.timeout(config.bdon.timeoutMs) });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const body = (await res.json()) as { announcements?: unknown };
            const list = Array.isArray(body.announcements)
                ? body.announcements.map(normalize).filter((a): a is Announcement => !!a)
                : [];
            listCache.set(key, { value: list, at: Date.now() });
            return { announcements: list, stale: false };
        } catch (e) {
            logger('bdon', `公告列表拉取失败(${server}): ${describeError(e)}`, 'warn');
            if (cached) return { announcements: cached.value, stale: true };
            throw new AppError('UPSTREAM_UNAVAILABLE', '游戏公告服务暂时不可用，请稍后再试');
        }
    })().finally(() => listInflight.delete(inflightKey));
    listInflight.set(inflightKey, task);
    return task;
}

export async function getAnnouncement(server: Server, id: string): Promise<Announcement | undefined> {
    const key = `${server}:${id}`;
    const cached = detailCache.get(key);
    if (cached && Date.now() - cached.at < config.bdon.cacheS * 1000) return cached.value;

    const running = detailInflight.get(key);
    if (running) return running;
    const task = (async () => {
        try {
            const res = await keepAliveFetch(`${base(server)}/announcements/${encodeURIComponent(id)}`, {
                signal: AbortSignal.timeout(config.bdon.timeoutMs),
            });
            if (res.status === 404) return undefined;
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const body = (await res.json()) as { announcement?: unknown } | unknown;
            const raw = (body && typeof body === 'object' && 'announcement' in body)
                ? (body as { announcement: unknown }).announcement
                : body;
            const item = normalize(raw);
            if (!item) return cached?.value;
            detailCache.set(key, { value: item, at: Date.now() });
            return item;
        } catch (e) {
            logger('bdon', `公告详情拉取失败(${server}/${id}): ${describeError(e)}`, 'warn');
            if (cached) return cached.value;
            throw new AppError('UPSTREAM_UNAVAILABLE', '游戏公告服务暂时不可用，请稍后再试');
        }
    })().finally(() => detailInflight.delete(key));
    detailInflight.set(key, task);
    return task;
}
