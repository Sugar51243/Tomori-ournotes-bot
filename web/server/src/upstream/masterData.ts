import { keepAliveFetch } from '../http/keepAliveFetch';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config';
import { logger, describeError } from '../logger';
import { AppError } from '../http/errors';
import type { Server } from '../constants';

/**
 * 上游主数据（歌曲 / 乐团 / 文本）。
 *
 * 与 bot 读的是同一批上游表，但**这里是独立实现** —— web 不依赖 bot 的进程或缓存目录。
 * 表很大（MasterText 尤其），所以两级缓存：进程内 Map + 磁盘按「服务器/版本」分目录。
 *
 * 上游的两点脾气（照 bot 的经验来的）：
 *  - tw 在 current_version.json 里的键是 `hk-tw-mo`，但 master 路径是 `tw`
 *  - 版本号形如 `1.0.0.300/9c69e777...`，带斜杠，当目录名必须先净化
 */

export interface DifficultyInfo {
    id: number;
    key: string;
    /** 定级 */
    level: number;
    /** 显示定级（可能与 level 不同） */
    displayLevel: number;
    fullComboCount: number;
}

export interface SongSummary {
    musicId: number;
    title: string;
    bandName: string;
    bandId: number;
    /** 封面素材名（jkt_001_100001）；用 jacketUrl() 拼成图片地址 */
    jacket: string;
    /** 排序用的上游权重，越大越新 */
    sortOrder: number;
    difficulties: DifficultyInfo[];
    /**
     * 搜索用的全部写法：曲名（日/英/繁/简/韩）+ 读音（phonetic）+ 乐队名。
     * 客户端用哪种语言搜都能命中（见 Sonolus 列表页的 `matchesSong`）。
     */
    searchNames: string[];
}

export interface SongDetail extends SongSummary {
    /** 该服收录的难度（master 里缺 id 的就是没收录） */
    phoneticTitle?: string;
    categories: string[];
    /** 谱面清单里的时长/BPM —— 要拉清单才知道，列表页不取 */
    durationMs?: number;
    bpmText?: string;
}

const DIFFICULTIES = [
    { id: 0, key: 'easy' },
    { id: 1, key: 'normal' },
    { id: 2, key: 'hard' },
    { id: 3, key: 'expert' },
] as const;

/** 各服的 master 路径与版本文件里的键（tw 的键与路径不一致，这是上游的历史包袱） */
const SERVER_PROFILE: Record<Server, { masterPath: string; versionKey: string; textField: string; fallbackFields: string[] }> = {
    tw: { masterPath: 'tw', versionKey: 'hk-tw-mo', textField: 'traditionalChinese', fallbackFields: ['simplifiedChinese'] },
    jp: { masterPath: 'jp', versionKey: 'jp', textField: 'japanese', fallbackFields: [] },
    kr: { masterPath: 'kr', versionKey: 'kr', textField: 'korean', fallbackFields: [] },
    en: { masterPath: 'en', versionKey: 'en', textField: 'english', fallbackFields: [] },
};

/** 版本号当目录名要净化，否则 jp 的 `1.0.0.300/9c69...` 会多出一层目录 */
function versionToken(v: string): string {
    return v.replace(/[^A-Za-z0-9._-]/g, '_');
}

/**
 * 上游表有三种外形：数组、`{_allData:[...]}`、或「键→行数组」的对象。
 * 行内的键统一带 `_` 前缀，要剥掉。
 */
function normalizeTable(body: unknown): Record<string, unknown>[] {
    let rows: unknown[] = [];
    if (Array.isArray(body)) {
        rows = body;
    } else if (body && typeof body === 'object') {
        const obj = body as Record<string, unknown>;
        if (Array.isArray(obj._allData)) rows = obj._allData;
        else {
            const values = Object.values(obj);
            // 上游把整个表塞在一个键下（值是行数组）是常见形态
            rows = values.length === 1 && Array.isArray(values[0]) ? (values[0] as unknown[]) : values;
        }
    }
    return rows.map(row => {
        if (!row || typeof row !== 'object' || Array.isArray(row)) return row as Record<string, unknown>;
        return Object.fromEntries(Object.entries(row as Record<string, unknown>).map(([k, v]) => [k.replace(/^_/, ''), v]));
    });
}

// ---------------- 版本 ----------------

interface VersionCache {
    at: number;
    versions: Partial<Record<Server, string>>;
}

let versionCache: VersionCache | undefined;
const VERSION_TTL_MS = 10 * 60 * 1000;

async function fetchVersions(timeoutMs = config.bdon.timeoutMs): Promise<Partial<Record<Server, string>>> {
    const url = `${config.metaBase}/current_version.json`;
    const res = await keepAliveFetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { regions?: Record<string, { version?: unknown }> };
    const out: Partial<Record<Server, string>> = {};
    for (const server of ['tw', 'jp', 'kr', 'en'] as Server[]) {
        const key = SERVER_PROFILE[server].versionKey;
        const version = body.regions?.[key]?.version;
        if (typeof version === 'string' && version) out[server] = version;
    }
    if (!Object.keys(out).length) throw new Error('current_version.json 里没有可用的区域');
    return out;
}

/** 版本号落盘：进程重启后即使上游挂了，也能凭它找到本地已缓存的表 */
const VERSIONS_FILE = path.join(config.masterCacheDir, 'versions.json');

async function readDiskVersions(): Promise<Partial<Record<Server, string>> | undefined> {
    try {
        const raw = await fs.readFile(VERSIONS_FILE, 'utf8');
        const parsed = JSON.parse(raw) as Partial<Record<Server, string>>;
        return parsed && typeof parsed === 'object' ? parsed : undefined;
    } catch {
        return undefined;
    }
}

function saveDiskVersions(versions: Partial<Record<Server, string>>): void {
    void fs
        .mkdir(path.dirname(VERSIONS_FILE), { recursive: true })
        .then(() => fs.writeFile(VERSIONS_FILE, JSON.stringify(versions), 'utf8'))
        .catch(e => logger('masterdata', `写版本号缓存失败: ${describeError(e)}`, 'warn'));
}

let versionRefreshing: Promise<void> | undefined;

async function refreshVersions(hasFallback: boolean): Promise<void> {
    if (versionRefreshing) return versionRefreshing;
    versionRefreshing = (async () => {
        try {
            const versions = await fetchVersions(hasFallback ? Math.min(3000, config.bdon.timeoutMs) : config.bdon.timeoutMs);
            versionCache = { at: Date.now(), versions };
            saveDiskVersions(versions);
        } catch (e) {
            // 拉不到就用上次的（哪怕过期）—— 主数据不是秒级数据，陈旧几分钟远好过整站不可用。
            // 内存里没有（刚重启）就退到磁盘上的版本号，这样上游挂掉时站点依然能用本地已缓存的表。
            const fallback = versionCache?.versions ?? (await readDiskVersions());
            if (fallback && Object.keys(fallback).length) {
                versionCache = { at: Date.now(), versions: fallback };
                logger('masterdata', `版本号刷新失败，改用本地缓存的版本号: ${describeError(e)}`, 'warn');
            } else {
                throw new AppError('UPSTREAM_UNAVAILABLE', '游戏数据源暂时不可用，请稍后再试');
            }
        }
    })().finally(() => {
        versionRefreshing = undefined;
    });
    return versionRefreshing;
}

async function versionOf(server: Server): Promise<string> {
    if (!versionCache || Date.now() - versionCache.at > VERSION_TTL_MS) {
        // 已经有本地兜底（内存或磁盘上的版本号）时只等一小会儿：
        // 上游不可达时不该让每个请求都卡满整个超时
        const hasFallback =
            !!versionCache?.versions || !!(await readDiskVersions()) || !!(await newestCachedDir(server));
        // 并发请求共用同一次版本刷新，别把上游当鼓敲
        await refreshVersions(hasFallback);
    }
    const v = versionCache!.versions[server];
    if (!v) throw new AppError('UPSTREAM_UNAVAILABLE', `上游没有 ${server} 的版本信息`);
    return v;
}

// ---------------- 表 ----------------

/**
 * 进程内缓存：`{server}/{版本目录}/{table}` → 行数组。
 *
 * ⚠ 键里**必须带版本目录**。只按 `{server}/{table}` 存的话，上游版本一换
 *（新卡、新活动的加成条件行），`cachedBundle` 虽然会因为版本号变化重建 bundle，
 * 但每一张表都会从这份内存缓存里原样拿回旧行 —— 结果是一份「版本号是新的、内容是旧的」
 * bundle，客户端还会把它写进 IndexedDB。表现就是游戏更新后新卡不出现、活动加成全 0，
 * 而且重启进程之前永远不会自己恢复。bot 侧的 MasterdataClient 同样按版本分键，见
 * bot/src/db/masterdata/client.ts。
 */
const tableCache = new Map<string, Record<string, unknown>[]>();
/** 每个服当前内存里的表属于哪个版本目录；换版本时据此清掉旧表 */
const tableVersionDir = new Map<Server, string>();

/** 版本目录变了就把该服旧版本的表从内存里丢掉（同一版本的并发加载不会重复清理） */
function resetTablesIfVersionChanged(server: Server, dir: string): void {
    const prev = tableVersionDir.get(server);
    if (prev === dir) return;
    if (prev !== undefined) {
        const prefix = `${prev}/`;
        for (const key of [...tableCache.keys()]) {
            if (key.startsWith(prefix)) tableCache.delete(key);
        }
        logger('masterdata', `[${server}] 主数据版本变化，已清掉旧版本的进程内表`);
    }
    tableVersionDir.set(server, dir);
}

/** 本地缓存里最新的一份表目录（按修改时间），上游拿不到版本号时的兜底 */
async function newestCachedDir(server: Server): Promise<string | undefined> {
    const base = path.join(config.masterCacheDir, server);
    try {
        const entries = await fs.readdir(base, { withFileTypes: true });
        let best: { dir: string; at: number } | undefined;
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            const dir = path.join(base, entry.name);
            const stat = await fs.stat(dir);
            if (!best || stat.mtimeMs > best.at) best = { dir, at: stat.mtimeMs };
        }
        if (!best) return undefined;
        // 目录里存过版本号就顺手回填：之后 versionOf 立刻可用，不用每次都走兜底
        try {
            const version = (await fs.readFile(path.join(best.dir, 'version.txt'), 'utf8')).trim();
            if (version) {
                versionCache = { at: Date.now(), versions: { ...(versionCache?.versions ?? {}), [server]: version } };
                saveDiskVersions(versionCache.versions);
            }
        } catch {
            /* 老缓存目录没有 version.txt，跳过 */
        }
        return best.dir;
    } catch {
        return undefined;
    }
}

/** 同一张表的并发加载只做一次（冷启动/换版本时多个端点会同时要同一张表） */
const tableInflight = new Map<string, Promise<Record<string, unknown>[]>>();

async function loadTable(server: Server, table: string): Promise<Record<string, unknown>[]> {
    const loadingKey = `${server}|${table}`;
    const running = tableInflight.get(loadingKey);
    if (running) return running;
    const task = loadTableUncached(server, table).finally(() => tableInflight.delete(loadingKey));
    tableInflight.set(loadingKey, task);
    return task;
}

async function loadTableUncached(server: Server, table: string): Promise<Record<string, unknown>[]> {
    // 版本号拉不到时别直接失败：本地缓存里有什么就用什么（按目录修改时间挑最新的一份）
    let dir: string | undefined;
    let version: string | undefined;
    try {
        version = await versionOf(server);
        dir = path.join(config.masterCacheDir, server, versionToken(version));
    } catch (e) {
        dir = await newestCachedDir(server);
        if (!dir) throw e;
        logger('masterdata', `拿不到版本号，改用本地缓存目录 ${dir}`, 'warn');
    }

    // 版本目录就是这份表的身份：换了版本先清掉旧行，再按新目录取（见 tableCache 的说明）
    resetTablesIfVersionChanged(server, dir);
    const key = `${dir}/${table}`;
    const hit = tableCache.get(key);
    if (hit) return hit;

    const file = path.join(dir, `${table}.json`);

    // 先看磁盘
    try {
        const raw = await fs.readFile(file, 'utf8');
        const rows = normalizeTable(JSON.parse(raw));
        tableCache.set(key, rows);
        return rows;
    } catch {
        /* 没缓存或读坏了，去拉 */
    }

    // 走到这里说明磁盘上没有这张表：没有版本号就等于上游不可达，别再等一轮超时
    if (!version) {
        throw new AppError('UPSTREAM_UNAVAILABLE', `本地没有 ${table}(${server}) 的缓存，且上游暂时不可用`);
    }

    const url = `${config.metaBase}/${SERVER_PROFILE[server].masterPath}/master/${table}.json?v=${encodeURIComponent(version)}`;
    let body: unknown;
    try {
        const res = await keepAliveFetch(url, { signal: AbortSignal.timeout(config.bdon.timeoutMs * 3) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        body = await res.json();
    } catch (e) {
        logger('masterdata', `拉取 ${table}(${server}) 失败: ${describeError(e)}`, 'error');
        throw new AppError('UPSTREAM_UNAVAILABLE', '游戏数据源暂时不可用，请稍后再试');
    }

    const rows = normalizeTable(body);
    tableCache.set(key, rows);
    // 落盘失败不影响使用，只是下次还得再拉
    void fs
        .mkdir(dir, { recursive: true })
        .then(() => Promise.all([
            fs.writeFile(file, JSON.stringify(rows), 'utf8'),
            // 版本号存在目录里：下次进程重启且上游不可达时，loadTable 能凭它直接找到这份缓存
            version ? fs.writeFile(path.join(dir, 'version.txt'), version, 'utf8') : Promise.resolve(),
        ]))
        .catch(e => logger('masterdata', `写缓存失败(${table}): ${describeError(e)}`, 'warn'));

    logger('masterdata', `已加载 ${table}(${server}): ${rows.length} 行`);
    return rows;
}

/** 清空进程内缓存（换服/换版本时用） */
export function clearMasterCache(): void {
    tableCache.clear();
    tableVersionDir.clear();
    versionCache = undefined;
}

/**
 * 按表名取任意一张 master 表（账号包 bundle 用）。
 * 复用这里的磁盘缓存、版本回退与 `_` 前缀剥离 —— 外面不需要自己写取数逻辑。
 */
export async function loadMasterTable(server: Server, table: string): Promise<Record<string, unknown>[]> {
    return loadTable(server, table);
}

/** 该服当前的数据版本号。bundle 用它做版本标记与 ETag。 */
export async function masterVersion(server: Server): Promise<string> {
    return versionOf(server);
}

/** 某服语言的文本解析器（内部已加载 MasterText）。缺失时按 繁中→日→英 兜底。 */
export async function textResolver(server: Server): Promise<(id: unknown) => string> {
    return textLookup(server, await loadTable(server, 'MasterText'));
}

// ---------------- 组装 ----------------

function str(v: unknown): string {
    return typeof v === 'string' ? v : '';
}

function num(v: unknown, fallback = 0): number {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
}

/**
 * 文本查表函数缓存：MasterText 是一万多行的大表，每次 textResolver() 都重建一遍 Map
 * 是纯浪费。tableCache 里同一份表的数组引用是稳定的，用 WeakMap 跟着它走，
 * 换版本/清缓存后旧表被 GC，不会泄漏。
 */
const lookupCache = new WeakMap<Record<string, unknown>[], Map<Server, (id: unknown) => string>>();

/** 从 MasterText 取某服语言的文本；缺失时按 繁中→日→英 兜底 */
function textLookup(server: Server, textRows: Record<string, unknown>[]): (id: unknown) => string {
    let byServer = lookupCache.get(textRows);
    if (!byServer) {
        byServer = new Map();
        lookupCache.set(textRows, byServer);
    }
    const cached = byServer.get(server);
    if (cached) return cached;

    const profile = SERVER_PROFILE[server];
    const map = new Map<string, Record<string, unknown>>();
    for (const row of textRows) {
        const id = str(row.id);
        if (id) map.set(id, row);
    }
    const fields = [profile.textField, ...profile.fallbackFields, 'japanese', 'english'];
    const lookup = (id: unknown) => {
        const key = str(id);
        if (!key) return '';
        const row = map.get(key);
        if (!row) return '';
        for (const f of fields) {
            const v = str(row[f]);
            if (v) return v;
        }
        return '';
    };
    byServer.set(server, lookup);
    return lookup;
}

interface SongIndex {
    at: number;
    songs: SongSummary[];
    byId: Map<number, SongSummary>;
}

const songIndexCache = new Map<Server, SongIndex>();
const SONG_INDEX_TTL_MS = 10 * 60 * 1000;

async function buildSongIndex(server: Server): Promise<SongIndex> {
    const [musicRows, scoreRows, textRows, bandRows] = await Promise.all([
        loadTable(server, 'MasterLiveMusic'),
        loadTable(server, 'MasterLiveMusicScore'),
        loadTable(server, 'MasterText'),
        loadTable(server, 'MasterBand'),
    ]);

    const text = textLookup(server, textRows);
    const variants = textVariants(textRows);

    // 难度行按 musicId 归组：scoreRow.id = musicId * 100 + difficultyId
    const scoresByMusic = new Map<number, Map<number, Record<string, unknown>>>();
    for (const row of scoreRows) {
        const id = num(row.id, -1);
        if (id < 0) continue;
        const musicId = Math.floor(id / 100);
        const difficultyId = id % 100;
        if (difficultyId > 3) continue;
        const bucket = scoresByMusic.get(musicId) ?? new Map();
        bucket.set(difficultyId, row);
        scoresByMusic.set(musicId, bucket);
    }

    const bandNames = new Map<number, string>();
    const bandRowsById = new Map<number, Record<string, unknown>>();
    for (const row of bandRows) {
        const id = num(row.id, -1);
        bandNames.set(id, text(row.nameTextID));
        bandRowsById.set(id, row);
    }

    const songs: SongSummary[] = [];
    for (const row of musicRows) {
        const musicId = num(row.id, -1);
        if (musicId < 0) continue;
        const title = text(row.titleTextID);
        // 没标题的多半是未实装的占位行，列表里不显示
        if (!title) continue;

        const bandIds = Array.isArray(row.bandIDs) ? row.bandIDs.map(v => num(v, -1)) : [];
        const bandId = bandIds[0] ?? -1;
        const bandName = bandNames.get(bandId) || text(row.bandNameTextID);

        const scores = scoresByMusic.get(musicId);
        const difficulties: DifficultyInfo[] = [];
        for (const d of DIFFICULTIES) {
            const score = scores?.get(d.id);
            if (!score) continue;
            difficulties.push({
                id: d.id,
                key: d.key,
                level: num(score.musicScoreLevel),
                displayLevel: num(score.musicScoreDisplayLevel, num(score.musicScoreLevel)),
                fullComboCount: num(score.fullComboCount),
            });
        }

        // 搜索用的写法：曲名的各语言写法 + 读音（phonetic，日文假名）+ 乐队名各语言写法。
        // 去重、去掉空串；数字（musicId）由搜索那边单独处理，不塞进这里。
        const searchNames = [
            ...new Set([
                ...variants(row.titleTextID),
                ...variants(row.phoneticTextID),
                ...variants(row.rubyTitleTextID),
                ...variants(Array.isArray(row.bandNameTextID) ? row.bandNameTextID[0] : row.bandNameTextID),
                ...bandIds.flatMap(id => variants(bandRowsById.get(id)?.nameTextID)),
            ]),
        ].filter(Boolean);

        songs.push({
            musicId,
            title,
            bandName,
            bandId,
            jacket: str(row.jacketAssetName),
            sortOrder: num(row.sortOrder),
            difficulties,
            searchNames,
        });
    }

    // **按 musicId 逆序**（新谱在前）：上游的 sortOrder 虽然也是"越新越大"，但它掺了分组/权重，
    // 而 Sonolus 这边的列表口径统一按 ID —— 和自制谱那边（`sort: 'id'`，最近建的在前）一致。
    songs.sort((a, b) => b.musicId - a.musicId);

    const byId = new Map(songs.map(s => [s.musicId, s]));
    return { at: Date.now(), songs, byId };
}

const songIndexInflight = new Map<Server, Promise<SongIndex>>();

async function songIndex(server: Server): Promise<SongIndex> {
    const hit = songIndexCache.get(server);
    if (hit && Date.now() - hit.at < SONG_INDEX_TTL_MS) return hit;
    const running = songIndexInflight.get(server);
    if (running) return running;
    const task = (async () => {
        try {
            const built = await buildSongIndex(server);
            songIndexCache.set(server, built);
            return built;
        } catch (e) {
            // 重建失败（上游抖动）时继续用上一次的索引：歌曲列表本来就不是实时数据
            if (hit) {
                logger('masterdata', `歌曲索引重建失败，继续用上次的: ${describeError(e)}`, 'warn');
                hit.at = Date.now();
                return hit;
            }
            throw e;
        }
    })().finally(() => songIndexInflight.delete(server));
    songIndexInflight.set(server, task);
    return task;
}

/** 该服收录的全部歌曲（按 musicId 逆序，新谱在前） */
export async function listSongs(server: Server): Promise<SongSummary[]> {
    return (await songIndex(server)).songs;
}

/**
 * 搜索用的"这个 text id 在各语言下的写法"。
 *
 * `MasterText` 一行就带全部五种语言（`japanese` / `english` / `traditionalChinese` /
 * `simplifiedChinese` / `korean`），所以**不用去拉别的地区的 master** ——
 * 一张表就能把同一首歌的日/英/繁/简/韩写法都拿全，客户端拿哪个语言来搜都能命中。
 */
const TEXT_LANGUAGE_FIELDS = ['japanese', 'english', 'traditionalChinese', 'simplifiedChinese', 'korean'] as const;

const variantsCache = new WeakMap<Record<string, unknown>[], (id: unknown) => string[]>();

function textVariants(textRows: Record<string, unknown>[]): (id: unknown) => string[] {
    const cached = variantsCache.get(textRows);
    if (cached) return cached;
    const map = new Map<string, Record<string, unknown>>();
    for (const row of textRows) {
        const id = str(row.id);
        if (id) map.set(id, row);
    }
    const lookup = (id: unknown): string[] => {
        const key = str(id);
        const row = key ? map.get(key) : undefined;
        if (!row) return [];
        const out: string[] = [];
        for (const f of TEXT_LANGUAGE_FIELDS) {
            const v = str(row[f]);
            if (v && !out.includes(v)) out.push(v);
        }
        return out;
    };
    variantsCache.set(textRows, lookup);
    return lookup;
}

export async function getSong(server: Server, musicId: number): Promise<SongSummary | undefined> {
    return (await songIndex(server)).byId.get(musicId);
}

/** 歌曲封面图地址（直接给浏览器用；素材站是公开的、带 CORS）。新素材站按语言别名分目录，不再带区域段 */
export function jacketUrl(server: Server, jacketAssetName: string): string {
    const lang = server === 'tw' ? 'zh-cn' : server === 'jp' ? 'ja-jp' : server === 'kr' ? 'ko-kr' : 'en-us';
    return `${config.assetBase}/${lang}/Image/Jacket/${encodeURIComponent(jacketAssetName)}/${encodeURIComponent(jacketAssetName)}.webp`;
}

/** 难度 id ↔ 键名 */
export function difficultyKey(id: number): string | undefined {
    return DIFFICULTIES.find(d => d.id === id)?.key;
}

export function difficultyId(key: string): number | undefined {
    return DIFFICULTIES.find(d => d.key === key)?.id;
}

export const DIFFICULTY_KEYS = DIFFICULTIES.map(d => d.key);
