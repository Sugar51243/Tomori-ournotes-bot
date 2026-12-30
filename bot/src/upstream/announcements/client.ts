import { ttl } from '../../config/ttl';
import { cachedFetch, type FetchedBuffer } from '../cachedFetch';
import { chainFetchBuffer } from '../sources/chain';
import { announcementUrl, announcementsUrl } from '../endpoints';
import { Server } from '../../features/types/Server';
import { Announcement } from '../../features/types/Announcement';

/**
 * 公告客户端(rankd 公开接口, 无鉴权)。
 * 列表带 ETag, 用 cachedFetch 的 revalidate 走 304 重验证 —— 这也是变更检测的基础。
 *
 * 取数经**数据源回退链**(gameApi 角色): bdon 无响应时自动换 haneoka 的 /api/v1/announcements,
 * 全部源都失败后才用本地快照(链按源前缀存的旧缓存; 这里再兼容一下迁移前的旧键)。
 */

/** 旧版公告缓存键(没带数据源前缀, 2026-12-30 前的缓存); 链上全败时作为最后的本地快照读一次 */
async function legacyStale(url: string, key: string): Promise<FetchedBuffer | undefined> {
    return cachedFetch(url, { key, ttlS: ttl.announcementTtlS, staleOnly: true }).catch(() => undefined);
}

function parseList(buf: Buffer): Announcement[] {
    try {
        const body = JSON.parse(buf.toString('utf8')) as { announcements?: unknown };
        if (!Array.isArray(body.announcements)) return [];
        return body.announcements.filter((a): a is Announcement => !!a && typeof (a as Announcement).id === 'string');
    } catch {
        return [];
    }
}

export interface AnnouncementListResult {
    announcements: Announcement[];
    /** 上游是否为陈旧数据(X-Stale: 1) */
    stale: boolean;
}

/**
 * 公告列表; 上游不可用时回退磁盘陈旧副本, 再不行返回空表。
 * @param force 变更检测(轮询)传 true —— 跳过 TTL 直接走 ETag 条件请求, 否则读不到变化
 */
export async function listAnnouncements(server: Server, opts: { force?: boolean } = {}): Promise<AnnouncementListResult> {
    const url = announcementsUrl(server);
    const key = `announcements/${server}/list.json`;
    let res = await chainFetchBuffer(url, {
        key,
        ttlS: ttl.announcementTtlS,
        allowStale: true,
        revalidate: true,
        forceRefresh: opts.force
    }).catch(() => undefined);
    if (!res) {
        // 迁移兼容: 旧缓存没带源前缀, 全链失败/no snapshot 时再读一次旧键
        res = await legacyStale(url, key);
    }
    if (!res) return { announcements: [], stale: true };
    return { announcements: parseList(res.data), stale: res.source === 'stale' };
}

/**
 * 公告详情(含正文 HTML); 找不到返回 undefined。
 * @param force 变更推送(公告刚被新增/修改)传 true —— 跳过 TTL, 免得把最多 ANNOUNCEMENT_TTL_S
 *              之前的旧正文当成新公告推出去
 */
export async function getAnnouncement(server: Server, id: string, opts: { force?: boolean } = {}): Promise<Announcement | undefined> {
    const url = announcementUrl(server, id);
    const key = `announcements/${server}/detail_${id}.json`;
    let res = await chainFetchBuffer(url, {
        key,
        ttlS: ttl.announcementTtlS,
        allowStale: true,
        revalidate: true,
        forceRefresh: opts.force
    }).catch(() => undefined);
    if (!res) res = await legacyStale(url, key);
    if (!res) return undefined;
    try {
        const body = JSON.parse(res.data.toString('utf8')) as { announcement?: Announcement };
        return body.announcement;
    } catch {
        return undefined;
    }
}
