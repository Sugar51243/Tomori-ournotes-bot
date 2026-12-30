import { keepAliveFetch } from '../http/keepAliveFetch';
import fs from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { config } from '../config';
import { logger, describeError } from '../logger';
import { AppError } from '../http/errors';

/**
 * 谱面与音频的上游取数。**结构原样透传，不做任何转换** ——
 * 存进库、发给前端、对外 API 吐出去的，都是上游那份 `nnnotes.live-score/1`。
 *
 * 上游的两点脾气（读 bot 的 src/upstream/chart/client.ts 得来的）：
 *  - 清单有两种打包：单文件 `{asset}`，或 multipart `{parts:[[key, 路径, 大小], …]}`。
 *    后者要把每个 part 单独拉回来，再按 key 拼成一个对象。
 *  - 音频不在歌曲数据里，而在清单的 `files` 里，键名每首歌都不一样
 *    （`audio/M_Mayoiuta/M_Mayoiuta.m4a`），所以只能扫描不能写死。
 */

export const CHART_DIFFICULTIES = ['easy', 'normal', 'hard', 'expert'] as const;
export type ChartDifficulty = (typeof CHART_DIFFICULTIES)[number];

export function isChartDifficulty(v: unknown): v is ChartDifficulty {
    return typeof v === 'string' && (CHART_DIFFICULTIES as readonly string[]).includes(v);
}

export function difficultyIdOf(d: ChartDifficulty): number {
    return CHART_DIFFICULTIES.indexOf(d);
}

/** 清单里的一项资源 */
interface ManifestFile {
    asset: string;
    size?: number;
    /** gz 预压缩时实际存储的字节数(与解压后的 size 相对) */
    stored?: number;
    /** multipart 部件: [键名, 资源路径, 解压后字节数, gz 压缩字节数(仅预压缩部件)] */
    parts?: Array<[string, string, number?, number?]>;
}

export interface ChartManifest {
    musicId: number;
    difficulty: ChartDifficulty;
    audio: boolean;
    audioFormat: string;
    /** 逻辑路径 → 资源（键形如 `score/0001_03.notes.json`、`audio/xxx/xxx.m4a`） */
    files: Record<string, ManifestFile>;
    chart?: {
        title?: string;
        durationMs?: number;
        level?: number;
        displayLevel?: number;
        notes?: number;
        fullComboCount?: number;
        bandIds?: number[];
        bands?: string[];
    };
    format?: number;
    [key: string]: unknown;
}

/** 上游谱面的原数据结构。字段很多且版本会变，所以只约束我们真正要用的那几个 */
export interface RawChart {
    format: string;
    laneCount: number;
    notes: RawNote[];
    lines?: RawLine[];
    bpmChanges?: RawBpmChange[];
    [key: string]: unknown;
}

export interface RawNote {
    id: number;
    op: number;
    opName: string;
    timeMs: number;
    [key: string]: unknown;
}

export interface RawLine {
    lineId: number;
    type: string;
    noteIds: number[];
    comboIds: number[];
}

export interface RawBpmChange {
    bpm: number;
    timeMs: number;
    [key: string]: unknown;
}

/**
 * 客户端正等在响应上的上游请求超时（谱面本体 / 清单 / 素材）。
 * 原本是 timeoutMs 的 2~6 倍（最长 90 秒）——上游一抽风，Sonolus 客户端就卡在「加载中」，
 * 既拿不到结果也没法重试，看起来就是「加载失败后无法重连」。慢失败不如快失败。
 */
const CLIENT_WAIT_MS = 8000;

/**
 * **二进制素材**（图集、音频……）的超时。比上面宽得多：那些是几 MB 的整块下载，
 * 8 秒在慢线路上根本下不完，掐掉只会让素材静默缺失（音效/皮肤退回默认、音频加载失败）。
 * 谱面 JSON/清单那种"客户端正等着"的小请求仍旧用 8 秒快速失败。
 */
const ASSET_WAIT_MS = 60_000;

const CHART_BASE = 'chart-site';

function manifestUrl(musicId: number, difficulty: ChartDifficulty): string {
    return `${config.assetBase}/${CHART_BASE}/charts/${musicId}_${difficulty}.json`;
}

function assetUrl(logicalPath: string): string {
    return `${config.assetBase}/${CHART_BASE}/${logicalPath.replace(/^\/+/, '')}`;
}

function cacheDir(musicId: number, difficulty: ChartDifficulty): string {
    return path.join(config.chartCacheDir, `${musicId}_${difficulty}`);
}

/** 逻辑路径 → 安全的缓存文件名（含目录会带出子目录，所以压成一层） */
function cacheFileFor(logicalPath: string): string {
    return logicalPath.replace(/[^A-Za-z0-9._-]/g, '_');
}

/** gzip 魔数(1f 8b): 上游预压缩的资源按内容识别, 不依赖扩展名 */
function isGzip(buf: Buffer): boolean {
    return buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

/**
 * 解析 chart-site 资源的 JSON。2026-12 起上游把大部件存成 `assets/<sha>.json.gz`，
 * 按 `application/x-gzip` 原样下发、**没有** Content-Encoding（fetch 不会自动解压），
 * 所以这里按 gzip 魔数判断后自己解。`fetchChartSiteFile` 的调用方要解析 JSON 时也用它。
 */
export function parseChartSiteJson(body: Buffer): unknown {
    return JSON.parse((isGzip(body) ? gunzipSync(body) : body).toString('utf8'));
}

async function fetchJsonOnce(url: string, timeoutMs: number): Promise<unknown> {
    const res = await keepAliveFetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 404) return undefined;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return parseChartSiteJson(Buffer.from(await res.arrayBuffer()));
}

/** 拉一份资源；内存/磁盘都没命中才走网络（并发请求同一份资源时共用一次下载） */
const assetInflight = new Map<string, Promise<unknown>>();

async function fetchAsset(logicalPath: string, cacheDirPath: string, timeoutMs: number): Promise<unknown> {
    const inflightKey = `${cacheDirPath}|${logicalPath}`;
    const running = assetInflight.get(inflightKey);
    if (running) return running;
    const task = fetchAssetUncached(logicalPath, cacheDirPath, timeoutMs).finally(() => assetInflight.delete(inflightKey));
    assetInflight.set(inflightKey, task);
    return task;
}

async function fetchAssetUncached(logicalPath: string, cacheDirPath: string, timeoutMs: number): Promise<unknown> {
    const file = path.join(cacheDirPath, cacheFileFor(logicalPath));
    try {
        return JSON.parse(await fs.readFile(file, 'utf8'));
    } catch {
        /* 没缓存，去拉 */
    }
    const body = await fetchJsonOnce(assetUrl(logicalPath), timeoutMs);
    if (body === undefined) throw new AppError('NOT_FOUND', '上游没有这份数据');
    void fs
        .mkdir(cacheDirPath, { recursive: true })
        .then(() => fs.writeFile(file, JSON.stringify(body), 'utf8'))
        .catch(() => undefined);
    return body;
}

// ---------------- 清单 ----------------

const MANIFEST_TTL_MS = 30 * 60 * 1000;
const MEMORY_CACHE_MAX = 512;
const manifestCache = new Map<string, { at: number; value: ChartManifest }>();
const manifestInflight = new Map<string, Promise<ChartManifest>>();

function cachePutBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
    map.delete(key);
    map.set(key, value);
    while (map.size > max) {
        const oldest = map.keys().next().value;
        if (oldest === undefined || oldest === key) break;
        map.delete(oldest);
    }
}

export async function getChartManifest(musicId: number, difficulty: ChartDifficulty): Promise<ChartManifest> {
    const key = `${musicId}_${difficulty}`;
    const hit = manifestCache.get(key);
    if (hit && Date.now() - hit.at < MANIFEST_TTL_MS) {
        cachePutBounded(manifestCache, key, hit, MEMORY_CACHE_MAX);
        return hit.value;
    }
    const running = manifestInflight.get(key);
    if (running) return running;
    const task = loadChartManifest(key, musicId, difficulty).finally(() => manifestInflight.delete(key));
    manifestInflight.set(key, task);
    return task;
}

async function loadChartManifest(key: string, musicId: number, difficulty: ChartDifficulty): Promise<ChartManifest> {
    const dir = cacheDir(musicId, difficulty);
    let body: unknown;
    try {
        body = await fetchJsonOnce(manifestUrl(musicId, difficulty), config.bdon.timeoutMs);
    } catch (e) {
        // 回退到上次落盘的副本。清单只随谱面更新而变, 手上有份旧的远好过
        // 「上游一抖, 预览/打击音/谱面数据全 503」—— 这个文件以前只写不读, 白存了。
        let cached: ChartManifest | undefined;
        try {
            cached = JSON.parse(await fs.readFile(path.join(dir, 'manifest.json'), 'utf8')) as ChartManifest;
        } catch {
            /* 确实没有兜底副本 */
        }
        if (cached) {
            logger('chart', `清单拉取失败, 用磁盘缓存兜底 ${key}: ${describeError(e)}`, 'warn');
            // 记进内存缓存(正常 TTL): 上游正在抽风时别每个请求都去戳一次
            cachePutBounded(manifestCache, key, { at: Date.now(), value: cached }, MEMORY_CACHE_MAX);
            return cached;
        }
        logger('chart', `拉清单失败 ${key}: ${describeError(e)}`, 'warn');
        throw new AppError('UPSTREAM_UNAVAILABLE', '谱面数据源暂时不可用，请稍后再试');
    }
    if (body === undefined) throw new AppError('NOT_FOUND', '这首歌没有这个难度的谱面');

    const manifest = body as ChartManifest;
    cachePutBounded(manifestCache, key, { at: Date.now(), value: manifest }, MEMORY_CACHE_MAX);
    void fs
        .mkdir(dir, { recursive: true })
        .then(() => fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest), 'utf8'))
        .catch(() => undefined);
    return manifest;
}

// ---------------- 谱面本体 ----------------

/** 内存里留最近用过的谱面（每份几百 KB，上限 96 份防常驻内存无限涨） */
const CHART_CACHE_MAX = 96;
const chartCache = new Map<string, RawChart>();
const chartInflight = new Map<string, Promise<RawChart>>();

/**
 * 取谱面原数据。清单是单文件就直接拿；是 multipart 就把每个 part 拉回来按 key 拼成一个对象。
 * 拼出来的结果与单文件形态完全同构 —— 调用方不需要知道上游用了哪种打包。
 */
export async function getChartNotes(musicId: number, difficulty: ChartDifficulty): Promise<RawChart> {
    const key = `${musicId}_${difficulty}`;
    const hit = chartCache.get(key);
    if (hit) {
        cachePutBounded(chartCache, key, hit, CHART_CACHE_MAX);
        return hit;
    }
    const running = chartInflight.get(key);
    if (running) return running;
    const task = loadChartNotes(key, musicId, difficulty).finally(() => chartInflight.delete(key));
    chartInflight.set(key, task);
    return task;
}

async function loadChartNotes(key: string, musicId: number, difficulty: ChartDifficulty): Promise<RawChart> {
    const manifest = await getChartManifest(musicId, difficulty);
    const dir = cacheDir(musicId, difficulty);
    // 谱面本体通常很大（实测最大 523 KB）。但**客户端正等着这个响应**：
    // 上游抽风时慢失败比长时间挂着强 —— 挂 45 秒客户端早已超时，重试也只会再挂一次。
    const timeout = CLIENT_WAIT_MS;

    let assembled: unknown;

    // 谱面本体在清单里的那一条（逻辑路径形如 score/0001_03.notes.json）
    const entry = Object.entries(manifest.files ?? {}).find(([k]) => k.endsWith('.notes.json'))?.[1] as
        | { asset?: string; parts?: Array<[string, string, number?, number?]> }
        | undefined;

    /** parts 形式：每个分片是一个顶层键的值，拼成 `{键: 值}` 就是完整谱面 */
    const assembleParts = async (parts: Array<[string, string, number?, number?]>): Promise<unknown> => {
        const out: Record<string, unknown> = {};
        const results = await Promise.all(
            parts.map(async ([partKey, partPath]) => [partKey, await fetchAsset(partPath, dir, timeout)] as const)
        );
        for (const [partKey, value] of results) out[partKey] = value;
        return out;
    };

    const topParts = (manifest as { parts?: unknown }).parts;
    if (Array.isArray(topParts) && topParts.length) {
        // 形态一：multipart 挂在清单顶层（早期打包）
        assembled = await assembleParts(topParts as Array<[string, string, number?, number?]>);
    } else if (Array.isArray(entry?.parts) && entry.parts.length) {
        // 形态二：multipart 挂在 files 的条目里（現在多數谱面是这种）——
        // 注意：**不能**只找 entry.asset，否则这类谱面会直接报"找不到谱面数据"
        assembled = await assembleParts(entry.parts);
    } else if (entry?.asset) {
        assembled = await fetchAsset(entry.asset, dir, timeout);
    } else {
        throw new AppError('UPSTREAM_BAD_RESPONSE', '这份谱面的清单里没有找到谱面数据');
    }

    const chart = assembled as RawChart;
    if (!chart || typeof chart !== 'object' || !Array.isArray(chart.notes)) {
        throw new AppError('UPSTREAM_BAD_RESPONSE', '谱面数据格式不是预期的结构');
    }

    cachePutBounded(chartCache, key, chart, CHART_CACHE_MAX);
    return chart;
}

/** 清单里的时长/BPM 之类元信息，详情页要用 */
export async function getChartMeta(musicId: number, difficulty: ChartDifficulty): Promise<{
    durationMs?: number;
    noteCount?: number;
    level?: number;
    displayLevel?: number;
    fullComboCount?: number;
}> {
    const manifest = await getChartManifest(musicId, difficulty);
    const c = manifest.chart ?? {};
    return {
        durationMs: typeof c.durationMs === 'number' ? c.durationMs : undefined,
        noteCount: typeof c.notes === 'number' ? c.notes : undefined,
        level: typeof c.level === 'number' ? c.level : undefined,
        displayLevel: typeof c.displayLevel === 'number' ? c.displayLevel : undefined,
        fullComboCount: typeof c.fullComboCount === 'number' ? c.fullComboCount : undefined,
    };
}

// ---------------- 音频 ----------------

export interface ChartAudioRef {
    /** 清单里的键，形如 `audio/M_Mayoiuta/M_Mayoiuta.m4a` */
    key: string;
    /** 逻辑路径（拿去拼 URL） */
    path: string;
    mime: string;
}

const AUDIO_EXT_MIME: Record<string, string> = {
    m4a: 'audio/mp4',
    mp4: 'audio/mp4',
    aac: 'audio/aac',
    mp3: 'audio/mpeg',
    ogg: 'audio/ogg',
    wav: 'audio/wav',
    flac: 'audio/flac',
};

/**
 * 清单里音频目录不是音效的那些。
 * 实测 `files` 里的音频分三类：
 *   audio/M_Mayoiuta/M_Mayoiuta.m4a   曲目本体（目录名与文件名同名）
 *   audio/default_tap/default_tap.flac 打击音效
 *   audio/LiveSe/*.flac、audio/just_01/*.flac  演出音效
 * 后两类必须排掉，否则会拿到一个几百 KB 的音效当歌曲放。
 */
const EFFECT_AUDIO_DIRS = /^audio\/(default_|LiveSe|just_)/i;

/** 在清单的 files 里找出曲目音频。键名每首歌都不一样（跟着曲名走），只能扫 */
export async function findChartAudio(musicId: number, difficulty: ChartDifficulty): Promise<ChartAudioRef | undefined> {
    const manifest = await getChartManifest(musicId, difficulty);

    const candidates: Array<ChartAudioRef & { size: number }> = [];
    for (const [key, entry] of Object.entries(manifest.files ?? {})) {
        if (!key.startsWith('audio/')) continue;
        if (EFFECT_AUDIO_DIRS.test(key)) continue;
        const ext = key.split('.').pop()?.toLowerCase() ?? '';
        const mime = AUDIO_EXT_MIME[ext];
        if (!mime) continue; // 顺带排掉 audio/live-audio.json 这类元数据
        candidates.push({ key, path: entry.asset, mime, size: entry.size ?? 0 });
    }
    if (!candidates.length) return undefined;

    // 万一还有漏网的音效，取最大的那个 —— 曲目本体一定比任何单个音效大
    candidates.sort((a, b) => b.size - a.size);
    const { key, path, mime } = candidates[0];
    return { key, path, mime };
}

/**
 * 代理 chart-site 的任意路径（`charts/<musicId>_<难度>.json` 与 `assets/<sha>.<ext>`）。
 *
 * ournotes-player 会按清单里的相对路径把整个资源包拉下来（一张谱约 40 MB，
 * 大头是共享的场景/音符/特效），所以这里必须**按内容寻址落盘缓存** ——
 * 资源是 shar 命名的、内容永不变，多个谱面之间大量复用，缓存命中率很高。
 *
 * `relPath` 已经由路由层用白名单正则校验过，不接受任意路径。
 */
/** 同一路径并发去重：多个用户同时拉同一首歌的音频/素材时只打一次上游 */
const siteFileInflight = new Map<string, Promise<{ body: Buffer; contentType: string }>>();
/** utimes 节流：每次读缓存都改时间戳是白费的 IO，每个文件最多每分钟摸一次 */
const lastTouchAt = new Map<string, number>();

export async function fetchChartSiteFile(relPath: string, opts?: { force?: boolean }): Promise<{ body: Buffer; contentType: string }> {
    const inflightKey = `${opts?.force ? 'force' : 'normal'}|${relPath}`;
    const running = siteFileInflight.get(inflightKey);
    if (running) return running;
    const task = fetchChartSiteFileUncached(relPath, opts).finally(() => siteFileInflight.delete(inflightKey));
    siteFileInflight.set(inflightKey, task);
    return task;
}

async function fetchChartSiteFileUncached(relPath: string, opts?: { force?: boolean }): Promise<{ body: Buffer; contentType: string }> {
    const sha = relPath.match(/([a-f0-9]{32,})/i)?.[1];
    const cacheName = sha ?? relPath.replace(/[^A-Za-z0-9._-]/g, '_');
    const file = path.join(config.chartCacheDir, 'site', cacheName);

    /**
     * 拉上游并回写缓存。`force` 时**先打上游**再退回缓存 —— 启动刷新素材集走这条；
     * 上游取不到就用旧的那份（宁可给旧的也别没素材）。
     */
    const download = async (): Promise<{ body: Buffer; contentType: string }> => {
        const res = await keepAliveFetch(`${config.assetBase}/${CHART_BASE}/${relPath}`, {
            // 几 MB 的整块素材，超时给宽一点（音频也走这条路）
            signal: AbortSignal.timeout(ASSET_WAIT_MS),
        });
        if (res.status === 404) throw new AppError('NOT_FOUND', '上游没有这个资源');
        if (!res.ok) throw new AppError('UPSTREAM_UNAVAILABLE', '资源暂时取不到');
        const body = Buffer.from(await res.arrayBuffer());
        void fs
            .mkdir(path.dirname(file), { recursive: true })
            .then(() => fs.writeFile(file, body))
            .catch(() => undefined);
        return { body, contentType: res.headers.get('content-type') ?? mimeOf(relPath) };
    };

    if (opts?.force) {
        try {
            return await download();
        } catch (e) {
            const body = await fs.readFile(file).catch(() => undefined);
            if (!body) throw e;
            logger('chart', `强制刷新 ${relPath} 失败, 用本地缓存: ${describeError(e)}`, 'warn');
            return { body, contentType: mimeOf(relPath) };
        }
    }

    try {
        const body = await fs.readFile(file);
        // 摸一下时间戳，给容量清理当 LRU 用（否则只能按写入时间淘汰）
        const now = Date.now();
        if (now - (lastTouchAt.get(file) ?? 0) > 60_000) {
            if (lastTouchAt.size > 2048) lastTouchAt.clear();
            lastTouchAt.set(file, now);
            void fs.utimes(file, new Date(now), new Date(now)).catch(() => undefined);
        }
        return { body, contentType: mimeOf(relPath) };
    } catch {
        /* 没缓存，去拉 */
    }

    return await download();
}

/**
 * 站点缓存的容量上限。**音频是这里最大的项**（一首 2~4 MB），不设上限的话
 * 几百首歌就能把磁盘吃满，所以超过就按"最久没用过"删到线下。
 * 打扫是**搭车式**的：读缓存时顺手看一眼，两次之间至少隔 10 分钟。
 */
const SITE_CACHE_MAX_BYTES = Number(process.env.WEB_CHART_CACHE_MAX_MB ?? 512) * 1024 * 1024;
const SWEEP_INTERVAL_MS = 10 * 60 * 1000;
let lastSweepAt = 0;

async function sweepSiteCache(): Promise<void> {
    if (Date.now() - lastSweepAt < SWEEP_INTERVAL_MS) return;
    lastSweepAt = Date.now();
    try {
        const dir = path.join(config.chartCacheDir, 'site');
        const names = await fs.readdir(dir).catch(() => [] as string[]);
        const entries: Array<{ file: string; size: number; usedAt: number }> = [];
        for (const name of names) {
            const file = path.join(dir, name);
            const stat = await fs.stat(file).catch(() => undefined);
            if (stat?.isFile()) entries.push({ file, size: stat.size, usedAt: stat.mtimeMs });
        }
        let total = entries.reduce((n, e) => n + e.size, 0);
        if (total <= SITE_CACHE_MAX_BYTES) return;
        entries.sort((a, b) => a.usedAt - b.usedAt);
        let removed = 0;
        for (const entry of entries) {
            if (total <= SITE_CACHE_MAX_BYTES) break;
            await fs.unlink(entry.file).catch(() => undefined);
            total -= entry.size;
            removed++;
        }
        if (removed) {
            logger('chart', `站点缓存超限，清掉了 ${removed} 个最久没用过的文件（现在 ${(total / 1048576).toFixed(0)} MB）`);
        }
    } catch (e) {
        logger('chart', `站点缓存清理失败: ${describeError(e)}`, 'debug');
    }
}

function mimeOf(assetPath: string): string {
    const ext = assetPath.split('.').pop()?.toLowerCase() ?? '';
    if (ext === 'png') return 'image/png';
    if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
    if (ext === 'webp') return 'image/webp';
    if (ext === 'flac') return 'audio/flac';
    if (ext === 'json') return 'application/json';
    if (ext === 'gz') return 'application/gzip';
    if (ext === 'glsl') return 'text/plain';
    return 'application/octet-stream';
}

/**
 * 取上游音频。**Range 原样透传** —— 编辑器要拖动进度条，没有 206 就得把整首拉下来。
 * 返回上游的 Response 让路由直接 pipe，中转不落盘。
 *
 * ⚠️ **超时只掐"响应头"，不掐"下载"**：以前这里用的是 `AbortSignal.timeout(8000)`，
 * 那个计时器从发起请求就开始跑，整条流（含客户端回压）超过 8 秒就被 abort ——
 * 手机上放一首曲子必然超时，表现就是音乐"极慢"甚至加载不出来（客户端反复重试）。
 * 现在改成"8 秒内没拿到响应头才算失败"，拿到头之后让它慢慢流。
 */
export async function fetchUpstreamAudio(
    musicId: number,
    difficulty: ChartDifficulty,
    range?: string
): Promise<{ upstream: Response; mime: string } | undefined> {
    const audio = await findChartAudio(musicId, difficulty);
    if (!audio) return undefined;

    const abort = new AbortController();
    const deadline = setTimeout(() => abort.abort(), CLIENT_WAIT_MS);
    let res: Response;
    try {
        res = await keepAliveFetch(assetUrl(audio.path), {
            headers: range ? { Range: range } : undefined,
            signal: abort.signal,
        });
    } finally {
        // 响应头到手就把计时器撤掉：正文爱流多久流多久（客户端慢读也压不住它）
        clearTimeout(deadline);
    }
    if (!res.ok && res.status !== 206) {
        throw new AppError('UPSTREAM_UNAVAILABLE', '音频暂时取不到');
    }
    return { upstream: res, mime: audio.mime };
}

/**
 * 取整首音频（**带磁盘缓存**）—— Sonolus 关卡那种"一次性拿整首"的场景走这里。
 *
 * 缓存复用 `fetchChartSiteFile` 的站点缓存（按内容寻址 sha 落盘），所以同一首歌第二次打开
 * 直接读本地、不再打上游；路由再从 Buffer 里切 Range，客户端拖进度条也是本地读。
 */
export async function fetchChartAudio(
    musicId: number,
    difficulty: ChartDifficulty
): Promise<{ body: Buffer; mime: string } | undefined> {
    const audio = await findChartAudio(musicId, difficulty);
    if (!audio) return undefined;
    const { body } = await fetchChartSiteFile(audio.path);
    void sweepSiteCache();
    return { body, mime: audio.mime };
}
