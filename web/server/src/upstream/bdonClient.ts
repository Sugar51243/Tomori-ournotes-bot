import fs from 'node:fs/promises';
import path from 'node:path';
import { keepAliveFetch } from '../http/keepAliveFetch';
import { config } from '../config';
import { logger, describeError } from '../logger';
import { AppError } from '../http/errors';
import type { Server } from '../constants';
import type { Announcement } from '../types/models';

/**
 * 游戏公告(标题/时间/正文 HTML)。
 *
 * 取数策略（2026-12-30 对齐 bot 的回退链口径）:
 *  1. 先打主源 bdon(api.bdon.moe); 无响应/5xx/超时 → 换回退源 haneoka(/api/v1/announcements);
 *  2. 某个源失败后冷却 30 秒, 期间的请求直接跳过它, 避免每个页面请求都白等死源;
 *     (haneoka 只有 intl/jp 两个公告库: tw/kr/en 走 intl 按 locale 取语言)
 *  3. 所有源都失败 → 才用本地快照(内存/磁盘上的上一次成功结果, 标 stale);
 *  4. 连快照都没有才 503。
 *
 * 之前这里只打 bdon 一家, api.bdon.moe 整段 523 时公告直接挂掉。
 */

interface CacheEntry<T> {
    value: T;
    at: number;
}

const listCache = new Map<string, CacheEntry<Announcement[]>>();
const detailCache = new Map<string, CacheEntry<Announcement>>();
const listInflight = new Map<string, Promise<AnnouncementListResult>>();
const detailInflight = new Map<string, Promise<Announcement | undefined>>();

/** 公告落盘兜底（与主数据缓存同处）：上游挂掉/进程重启后仍能显示上一份 */
const CACHE_ROOT = path.join(config.masterCacheDir, 'announcements');

/** 源瞬时故障后的冷却时长：期间跳过该源 */
const SOURCE_COOLDOWN_MS = 30_000;
/** 单源请求超时：有快照兜底时更快放弃；无快照也限制在 4 秒, 免得死源拖满整个配置超时 */
const SNAPSHOT_TIMEOUT_MS = 2500;
const SOURCE_TIMEOUT_MS = 4000;

/** `${source}|${server}` → 冷却截止时间 */
const cooldownUntil = new Map<string, number>();

function listCacheFile(server: Server): string {
    return path.join(CACHE_ROOT, 'list', `${server}.json`);
}

function detailCacheFile(server: Server, id: string): string {
    return path.join(CACHE_ROOT, 'detail', server, `${encodeURIComponent(id)}.json`);
}

async function readDiskCache<T>(file: string): Promise<CacheEntry<T> | undefined> {
    try {
        const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as CacheEntry<T>;
        if (!parsed || typeof parsed.at !== 'number' || parsed.value === undefined) return undefined;
        return parsed;
    } catch {
        return undefined;
    }
}

function writeDiskCache<T>(file: string, entry: CacheEntry<T>): void {
    void fs
        .mkdir(path.dirname(file), { recursive: true })
        .then(() => fs.writeFile(file, JSON.stringify(entry), 'utf8'))
        .catch(e => logger('bdon', `公告缓存落盘失败(${path.basename(file)}): ${describeError(e)}`, 'warn'));
}

// ---------------- 字段换算 ----------------

function toMs(v: unknown): number | undefined {
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
    if (!Number.isFinite(n) || n <= 0) return undefined;
    // bdon rankd 给的是 Unix 秒字符串；haneoka 是秒数字；兼容已是毫秒的值
    return n > 1e12 ? n : n * 1000;
}

/** bdon rankd 的公告分类字符串（缺失/怪值统一 OTHER） */
function bdonCategory(v: unknown): string {
    return typeof v === 'string' && v ? v : 'OTHER';
}

/** haneoka 公告分类数字 → 与 bdon 一致的字符串分类(1 其它 / 2 活动 / 3 转蛋 / 4 促销 / 5 更新 / 6 维护 / 7 异常) */
const HANEKA_ANNOUNCEMENT_CATEGORY: Readonly<Record<number, string>> = {
    1: 'OTHER',
    2: 'EVENT',
    3: 'GACHA',
    4: 'CAMPAIGN',
    5: 'UPDATE',
    6: 'MAINTENANCE',
    7: 'BUG',
};

function normalizeBdon(raw: unknown): Announcement | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const a = raw as Record<string, unknown>;
    if (typeof a.id !== 'string' || !a.id) return undefined;
    return {
        id: a.id,
        category: bdonCategory(a.category),
        title: typeof a.title === 'string' ? a.title : '(无标题)',
        startAt: toMs(a.startAt),
        endAt: toMs(a.endAt),
        lastUpdatedAt: toMs(a.lastUpdatedAt),
        bannerUrl: typeof a.bannerUrl === 'string' ? a.bannerUrl : undefined,
        pickupBannerUrl: typeof a.pickupBannerUrl === 'string' ? a.pickupBannerUrl : undefined,
        body: typeof a.body === 'string' ? a.body : undefined,
    };
}

/** 公告正文里的站内相对地址(src/href/poster="/...")补成 haneoka 绝对地址 —— 配图是 `/api/v1/announcements/media/...` */
function absolutizeHtmlUrls(html: string, baseUrl: string): string {
    const base = baseUrl.replace(/\/+$/, '');
    return html.replace(
        /\b(src|href|poster)=(["'])(\/(?!\/)[^"']*)\2/gi,
        (_m, attr: string, q: string, path: string) => `${attr}=${q}${base}${path}${q}`
    );
}

function normalizeHaneoka(raw: unknown): Announcement | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const a = raw as Record<string, unknown>;
    if (a.id === undefined || a.id === null) return undefined;
    const cat = Number(a.category);
    let bannerUrl: string | undefined;
    if (typeof a.banner === 'string' && a.banner) {
        try {
            bannerUrl = new URL(a.banner, `${config.haneoka.baseUrl}/`).href;
        } catch {
            bannerUrl = undefined;
        }
    }
    return {
        id: String(a.id),
        category: Number.isFinite(cat) ? HANEKA_ANNOUNCEMENT_CATEGORY[cat] ?? 'OTHER' : 'OTHER',
        title: typeof a.title === 'string' ? a.title : '(无标题)',
        startAt: toMs(a.startAt),
        endAt: toMs(a.endAt),
        lastUpdatedAt: toMs(a.updatedAt),
        bannerUrl,
        body: typeof a.html === 'string' ? absolutizeHtmlUrls(a.html, config.haneoka.baseUrl) : undefined,
    };
}

// ---------------- 公告源 ----------------

class HttpError extends Error {
    constructor(readonly status: number) {
        super(`HTTP ${status}`);
    }
}

interface AnnouncementSource {
    id: 'bdon' | 'haneoka';
    label: string;
    listUrl(server: Server): string;
    detailUrl(server: Server, id: string): string;
    normalizeList(body: unknown): Announcement[];
    normalizeDetail(body: unknown): Announcement | undefined;
}

/** bdon rankd 公告 URL(主源) */
const bdonSource: AnnouncementSource = {
    id: 'bdon',
    label: 'bdon',
    listUrl: (server) => `${config.bdon.apiBase}/api/v1/${server}/announcements`,
    detailUrl: (server, id) => `${config.bdon.apiBase}/api/v1/${server}/announcements/${encodeURIComponent(id)}`,
    normalizeList: (body) => {
        const list = (body as { announcements?: unknown })?.announcements;
        if (!Array.isArray(list)) throw new Error('bdon: bad announcements list');
        return list.map(normalizeBdon).filter((a): a is Announcement => !!a);
    },
    normalizeDetail: (body) => {
        const raw = body && typeof body === 'object' && 'announcement' in body
            ? (body as { announcement: unknown }).announcement
            : body;
        return normalizeBdon(raw);
    },
};

/** haneoka 公告库只有 intl(合并港澳台/韩/国际, 按 locale 取语言) 与 jp */
function haneokaAnnouncementQuery(server: Server): string {
    if (server === 'jp') return 'server=jp&locale=ja';
    if (server === 'kr') return 'server=intl&locale=ko';
    if (server === 'en') return 'server=intl&locale=en';
    return 'server=intl&locale=zh-Hant';
}

/** bdon 的公告 id 来自哪个源没有跨源映射(haneoka 是统一 id); 详情仍按同一 id 依次试各源 */
const haneokaSource: AnnouncementSource = {
    id: 'haneoka',
    label: 'haneoka',
    listUrl: (server) => `${config.haneoka.baseUrl}/api/v1/announcements?${haneokaAnnouncementQuery(server)}`,
    detailUrl: (server, id) =>
        `${config.haneoka.baseUrl}/api/v1/announcements/${encodeURIComponent(id)}?${haneokaAnnouncementQuery(server)}`,
    normalizeList: (body) => {
        const b = body as { available?: unknown; announcements?: unknown };
        if (b?.available === false || !Array.isArray(b?.announcements)) throw new Error('haneoka: bad announcements list');
        return b.announcements.map(normalizeHaneoka).filter((a): a is Announcement => !!a);
    },
    normalizeDetail: (body) => normalizeHaneoka(body),
};

/** 尝试顺序: 主源 bdon → 回退源 haneoka（bdon 同时是链尾兜底, 去重后不重复出现） */
const SOURCES: readonly AnnouncementSource[] = [bdonSource, haneokaSource];

function cooldownKey(source: AnnouncementSource, server: Server): string {
    return `${source.id}|${server}`;
}

function inCooldown(source: AnnouncementSource, server: Server): boolean {
    return (cooldownUntil.get(cooldownKey(source, server)) ?? 0) > Date.now();
}

function clearCooldown(source: AnnouncementSource, server: Server): void {
    cooldownUntil.delete(cooldownKey(source, server));
}

function isTransient(e: unknown): boolean {
    if (e instanceof HttpError) return e.status >= 500 || e.status === 408 || e.status === 429;
    // 网络错误/超时/解析失败都算瞬时
    return true;
}

function markFailure(source: AnnouncementSource, server: Server, label: string, e: unknown): void {
    if (isTransient(e)) cooldownUntil.set(cooldownKey(source, server), Date.now() + SOURCE_COOLDOWN_MS);
    logger('bdon', `公告${label}拉取失败(${source.label}/${server}): ${describeError(e)}`, 'warn');
}

async function fetchSourceJson(url: string, timeoutMs: number): Promise<unknown> {
    const res = await keepAliveFetch(url, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { Accept: 'application/json' },
    });
    if (!res.ok) throw new HttpError(res.status);
    return res.json();
}

function timeoutFor(hasSnapshot: boolean): number {
    return hasSnapshot ? Math.min(SNAPSHOT_TIMEOUT_MS, config.bdon.timeoutMs) : Math.min(SOURCE_TIMEOUT_MS, config.bdon.timeoutMs);
}

// ---------------- 列表 ----------------

async function loadListFresh(server: Server, timeoutMs: number): Promise<Announcement[]> {
    let lastError: unknown;
    for (const source of SOURCES) {
        if (inCooldown(source, server)) continue;
        try {
            const body = await fetchSourceJson(source.listUrl(server), timeoutMs);
            const list = source.normalizeList(body);
            clearCooldown(source, server);
            return list;
        } catch (e) {
            lastError = e;
            markFailure(source, server, '列表', e);
        }
    }
    throw lastError ?? new Error('all announcement sources cooling down');
}

export interface AnnouncementListResult {
    announcements: Announcement[];
    /** true = 上游这次没取到, 给的是缓存里的旧数据 */
    stale: boolean;
}

export async function listAnnouncements(server: Server, opts: { force?: boolean } = {}): Promise<AnnouncementListResult> {
    let cached = listCache.get(server);
    if (!cached) {
        // 刚重启/内存里没有：先看看上次落盘的快照，有就能直接当降级数据
        const disk = await readDiskCache<Announcement[]>(listCacheFile(server));
        if (disk) {
            cached = disk;
            listCache.set(server, disk);
        }
    }
    if (cached && Date.now() - cached.at < config.bdon.cacheS * 1000 && !opts.force) {
        return { announcements: cached.value, stale: false };
    }

    const inflightKey = `${server}|${opts.force ? 'force' : 'auto'}`;
    const running = listInflight.get(inflightKey);
    if (running) return running;
    const task = (async (): Promise<AnnouncementListResult> => {
        try {
            const list = await loadListFresh(server, timeoutFor(!!cached));
            const entry: CacheEntry<Announcement[]> = { value: list, at: Date.now() };
            listCache.set(server, entry);
            writeDiskCache(listCacheFile(server), entry);
            return { announcements: list, stale: false };
        } catch {
            // 所有源都失败 → 本地快照
            if (cached) return { announcements: cached.value, stale: true };
            throw new AppError('UPSTREAM_UNAVAILABLE', '游戏公告服务暂时不可用，请稍后再试');
        }
    })().finally(() => listInflight.delete(inflightKey));
    listInflight.set(inflightKey, task);
    return task;
}

// ---------------- 详情 ----------------

async function loadDetailFresh(server: Server, id: string, timeoutMs: number): Promise<Announcement | undefined> {
    let lastError: unknown;
    let sawNotFound = false;
    let hardFailure = false;
    let skippedCooling = false;
    for (const source of SOURCES) {
        if (inCooldown(source, server)) {
            skippedCooling = true;
            continue;
        }
        try {
            const body = await fetchSourceJson(source.detailUrl(server, id), timeoutMs);
            const item = source.normalizeDetail(body);
            clearCooldown(source, server);
            if (item) return item;
            throw new Error(`${source.label}: bad announcement detail`);
        } catch (e) {
            if (e instanceof HttpError && e.status === 404) {
                // 404 说明这个源好好的、只是没这条(跨源 id 不同名很正常) → 试下一个源, 不冷却
                sawNotFound = true;
                continue;
            }
            lastError = e;
            if (isTransient(e)) hardFailure = true;
            markFailure(source, server, '详情', e);
        }
    }
    // 有源还在冷却时没参加判断 → 不能断言「不存在」; 交给上层走快照或报暂不可用
    if (sawNotFound && !hardFailure && !skippedCooling) return undefined;
    throw lastError ?? new Error('all announcement sources cooling down');
}

/** 旧快照里的正文可能还是 haneoka 相对图片地址(修 URL 前缓存的) —— 读缓存时补一遍, 幂等 */
function fixCachedBody(item: Announcement): Announcement {
    return typeof item.body === 'string' && item.body
        ? { ...item, body: absolutizeHtmlUrls(item.body, config.haneoka.baseUrl) }
        : item;
}

export async function getAnnouncement(server: Server, id: string): Promise<Announcement | undefined> {
    const key = `${server}:${id}`;
    let cached = detailCache.get(key);
    if (!cached) {
        const disk = await readDiskCache<Announcement>(detailCacheFile(server, id));
        if (disk) {
            cached = disk;
            detailCache.set(key, disk);
        }
    }
    if (cached && Date.now() - cached.at < config.bdon.cacheS * 1000) return fixCachedBody(cached.value);

    const running = detailInflight.get(key);
    if (running) return running;
    const task = (async (): Promise<Announcement | undefined> => {
        try {
            const item = await loadDetailFresh(server, id, timeoutFor(!!cached));
            if (item) {
                const entry: CacheEntry<Announcement> = { value: item, at: Date.now() };
                detailCache.set(key, entry);
                writeDiskCache(detailCacheFile(server, id), entry);
            }
            return item;
        } catch {
            if (cached) return fixCachedBody(cached.value);
            throw new AppError('UPSTREAM_UNAVAILABLE', '游戏公告服务暂时不可用，请稍后再试');
        }
    })().finally(() => detailInflight.delete(key));
    detailInflight.set(key, task);
    return task;
}
