import { keepAliveFetch } from '../http/keepAliveFetch';
import crypto from 'node:crypto';
import { config } from '../config';
import { logger, describeError } from '../logger';
import { AppError } from '../http/errors';
import type { Server } from '../constants';
import { deckLineOf, type DeckLine } from './deckLine';

/**
 * 精确组卡运行时（ournotes-deck）的取数。
 *
 * 上游 storage-next.bdon.moe（`moenotes-assets/current/music/{语言}/`，2026-12-27 迁移前是
 * storage.bdon.moe/moenotes/music-data）按区服数据线发布：
 *   {site}/build.json → replay（nnnotes.replay-manifest/1 的地址 + SHA-256）
 *   → manifest.json 里的 deckData（nnnotes.deck-data/1，含主数据与全部谱面）与 recommendEngine
 *
 * 浏览器不直连（旧 storage 无 CORS；现在虽带 CORS，仍由服务端代理以限定路径白名单），所以：
 *  - 解析 build.json / manifest 在服务端做（结果只活在客户端会话里，接口一律 no-store）；
 *  - deck-data 由本服务代理（路径白名单限定在对应数据站点的目录内）；
 *  - 引擎 WASM 由本站随前端产物自带（从 StarMoe-org/ournotes-deck 源码构建，MIT OR Apache-2.0），
 *    不走上游 recommendEngine —— 上游发布的 0.0.12 版本较旧，不含试炼/养成评估/跨曲等新算法。
 *
 * 主数据与谱面由本站的实时主数据 overlay 补齐（见 deckMaster.ts / deckCharts.ts）：上游 deck-data
 * 快照的版本可能落后于当前游戏主数据，merged 后的新数据集 SHA-256 由 Worker 端计算并绑定。
 */

export const REPLAY_MANIFEST_FORMAT = 'nnnotes.replay-manifest/1';
export const DECK_DATA_FORMAT = 'nnnotes.deck-data/1';

export interface DeckFileRef {
    /** 同源代理地址（浏览器/Worker 实际拉取的 URL） */
    url: string;
    sha256: string;
    bytes: number;
}

export interface DeckPublishedEngineModel {
    name?: string;
    version?: string;
    source?: string;
    commit: string;
    format?: string;
}

export interface DeckRuntimeDescriptor {
    status: 'available';
    line: DeckLine;
    server: Server;
    /** 数据站点基址（仅服务端解析用，不暴露给浏览器） */
    site: string;
    /** 上游 release 的模型信息（仅展示用；实际运行的是本站自带的引擎构建） */
    publishedEngine: { model: DeckPublishedEngineModel | null } | null;
    deckData: DeckFileRef;
    masterOverlayUrl: string;
    chartsOverlayUrl: string;
    /** 数据站的发布标识（build.json 的 sha256 / masterVersion 等，仅供展示） */
    dataVersion: string | null;
    masterVersion: string | null;
    resolvedAt: number;
}

interface ReplayRef {
    manifestUrl: string;
    sha256: string;
}

function siteOf(line: DeckLine): string {
    return line === 'jp' ? config.deck.musicDataSiteJp : config.deck.musicDataSite;
}

const HEX64 = /^[0-9a-f]{64}$/;

function record(v: unknown): v is Record<string, unknown> {
    return !!v && typeof v === 'object' && !Array.isArray(v);
}

async function fetchText(url: string, timeoutMs: number): Promise<{ status: number; text: string; contentType: string }> {
    const res = await keepAliveFetch(url, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { Accept: 'application/json', 'User-Agent': 'tomori-web/deck' },
        redirect: 'error',
    });
    const text = await res.text();
    return { status: res.status, text, contentType: res.headers.get('content-type') ?? '' };
}

function parseJsonText(text: string, label: string): unknown {
    try {
        return JSON.parse(text) as unknown;
    } catch {
        throw AppError.upstream(`${label} 不是合法的 JSON`, 'UPSTREAM_BAD_RESPONSE');
    }
}

function sha256Hex(buf: Buffer | Uint8Array): string {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

function relativeToSite(site: string, absoluteUrl: string): string {
    const base = new URL(site.replace(/\/+$/, '') + '/');
    const target = new URL(absoluteUrl);
    if (target.origin !== base.origin) {
        throw AppError.upstream('歌曲数据站给出了跨站点的文件地址', 'UPSTREAM_BAD_RESPONSE');
    }
    const basePath = base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`;
    if (!target.pathname.startsWith(basePath)) {
        throw AppError.upstream('歌曲数据站给出的文件地址越出了数据目录', 'UPSTREAM_BAD_RESPONSE');
    }
    const rel = decodeURIComponent(target.pathname.slice(basePath.length));
    if (!rel || rel.includes('..') || rel.includes('\\') || rel.startsWith('/')) {
        throw AppError.upstream('歌曲数据站给出的文件地址不合法', 'UPSTREAM_BAD_RESPONSE');
    }
    return rel;
}

function proxyFileUrl(line: DeckLine, rel: string, sha256: string, bytes: number): string {
    return `/api/game-accounts/deck-file?line=${line}&path=${encodeURIComponent(rel)}&sha256=${sha256}&bytes=${bytes}`;
}

function readReplayRef(value: unknown, label: string): ReplayRef {
    if (!record(value) || value.format !== REPLAY_MANIFEST_FORMAT) {
        throw AppError.upstream(`${label} 的 replay 引用格式不受支持`, 'UPSTREAM_BAD_RESPONSE');
    }
    const manifestUrl = value.manifestUrl;
    const sha256 = value.sha256;
    if (typeof manifestUrl !== 'string' || !manifestUrl || typeof sha256 !== 'string' || !HEX64.test(sha256)) {
        throw AppError.upstream(`${label} 的 replay 引用不完整`, 'UPSTREAM_BAD_RESPONSE');
    }
    return { manifestUrl, sha256 };
}

/**
 * 解析一条数据线的运行时描述。每次请求都回源读 build.json 与 manifest（文件很小），不做服务端缓存 ——
 * 「拉取的数据必须会过期」：客户端拿到后也只在当前页面会话内保留并有 TTL。
 */
const resolveInflight = new Map<string, Promise<DeckRuntimeDescriptor>>();
/**
 * 解析结果只做很短（30 秒）的进程内缓存：build.json → manifest 是两次串行上游请求，
 * 每次打开精确组卡都要付一次；30 秒内同一服复用，既不至于让新发布拖着不生效，
 * 也符合「客户端 no-store + 会话内 TTL」的时效口径（这里不是跨会话缓存）。
 */
const RUNTIME_TTL_MS = 30_000;
const runtimeCache = new Map<Server, { at: number; value: DeckRuntimeDescriptor }>();

export function resolveDeckRuntime(server: Server): Promise<DeckRuntimeDescriptor> {
    const cached = runtimeCache.get(server);
    if (cached && Date.now() - cached.at < RUNTIME_TTL_MS) return Promise.resolve(cached.value);
    const key = `${server}|${deckLineOf(server)}`;
    const running = resolveInflight.get(key);
    if (running) return running;
    const task = resolveDeckRuntimeUncached(server)
        .then(value => {
            runtimeCache.delete(server);
            runtimeCache.set(server, { at: Date.now(), value });
            while (runtimeCache.size > 8) {
                const oldest = runtimeCache.keys().next().value;
                if (oldest === undefined || oldest === server) break;
                runtimeCache.delete(oldest);
            }
            return value;
        })
        .finally(() => resolveInflight.delete(key));
    resolveInflight.set(key, task);
    return task;
}

async function resolveDeckRuntimeUncached(server: Server): Promise<DeckRuntimeDescriptor> {
    const line = deckLineOf(server);
    const site = siteOf(line);
    const timeout = config.deck.timeoutMs;

    let buildText: string;
    let buildUrl: string;
    let dataVersion: string | null = null;
    try {
        const build = await fetchText(`${site}/build.json`, timeout);
        if (build.status === 404) {
            // 老发布没有 build.json：退回读 music-data.json（较大，且只在缺 build.json 时走）
            buildUrl = `${site}/music-data.json`;
            const fallback = await fetchText(buildUrl, Math.max(timeout, 30000));
            if (fallback.status !== 200) {
                throw AppError.upstream('歌曲数据站没有可用的数据发布', 'UPSTREAM_UNAVAILABLE');
            }
            buildText = fallback.text;
        } else if (build.status !== 200) {
            throw AppError.upstream(`歌曲数据站暂时不可用（HTTP ${build.status}）`, 'UPSTREAM_UNAVAILABLE');
        } else {
            buildUrl = `${site}/build.json`;
            buildText = build.text;
        }
    } catch (e) {
        if (e instanceof AppError) throw e;
        logger('deck', `读取歌曲数据站失败(${line}): ${describeError(e)}`, 'warn');
        throw AppError.upstream('歌曲数据站暂时不可用，请稍后再试');
    }
    const buildJson = parseJsonText(buildText, 'build.json');
    if (!record(buildJson)) throw AppError.upstream('歌曲数据站发布信息格式不正确', 'UPSTREAM_BAD_RESPONSE');
    if (typeof buildJson.sha256 === 'string') dataVersion = buildJson.sha256;
    const replayJson = buildJson.replay;
    if (replayJson === undefined || replayJson === null) {
        throw AppError.upstream('当前歌曲数据发布没有精确组卡所需的谱面数据（replay 引用缺失）', 'UPSTREAM_UNAVAILABLE');
    }
    const ref = readReplayRef(replayJson, 'build.json');
    const manifestUrl = new URL(ref.manifestUrl, buildUrl).href;

    let manifestBuf: Buffer;
    try {
        const res = await keepAliveFetch(manifestUrl, {
            signal: AbortSignal.timeout(timeout),
            headers: { Accept: 'application/json', 'User-Agent': 'tomori-web/deck' },
            redirect: 'error',
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        manifestBuf = Buffer.from(await res.arrayBuffer());
    } catch (e) {
        logger('deck', `读取 replay manifest 失败(${line}): ${describeError(e)}`, 'warn');
        throw AppError.upstream('歌曲数据站暂时不可用，请稍后再试');
    }
    const manifestSha = sha256Hex(manifestBuf);
    if (manifestSha !== ref.sha256) {
        throw AppError.upstream('歌曲数据发布的 replay manifest 校验失败', 'UPSTREAM_BAD_RESPONSE');
    }
    const manifest = parseJsonText(manifestBuf.toString('utf8'), 'replay manifest');
    if (!record(manifest) || manifest.format !== REPLAY_MANIFEST_FORMAT) {
        throw AppError.upstream('replay manifest 格式不受支持', 'UPSTREAM_BAD_RESPONSE');
    }
    const deckDataRaw = manifest.deckData;
    if (!record(deckDataRaw) || deckDataRaw.format !== DECK_DATA_FORMAT) {
        throw AppError.upstream('当前歌曲数据发布没有可用的 deck-data', 'UPSTREAM_UNAVAILABLE');
    }
    const dUrl = deckDataRaw.url;
    const dSha = deckDataRaw.sha256;
    const dBytes = deckDataRaw.bytes;
    if (
        typeof dUrl !== 'string' || !dUrl ||
        typeof dSha !== 'string' || !HEX64.test(dSha) ||
        typeof dBytes !== 'number' || !Number.isSafeInteger(dBytes) || dBytes <= 0 ||
        dBytes > config.deck.maxDeckDataBytes
    ) {
        throw AppError.upstream('deck-data 文件描述不完整', 'UPSTREAM_BAD_RESPONSE');
    }
    const absoluteDeckUrl = new URL(dUrl, manifestUrl).href;
    const rel = relativeToSite(site, absoluteDeckUrl);

    let publishedEngine: DeckRuntimeDescriptor['publishedEngine'] = null;
    const publishedModel = record(manifest.recommendEngine) && record(manifest.recommendEngine.model)
        ? (manifest.recommendEngine.model as Record<string, unknown>)
        : null;
    if (publishedModel && typeof publishedModel.commit === 'string') {
        const model: DeckPublishedEngineModel = { commit: publishedModel.commit };
        for (const k of ['name', 'version', 'source', 'format'] as const) {
            const v = publishedModel[k];
            if (typeof v === 'string') model[k] = v;
        }
        publishedEngine = { model };
    }

    let masterVersion: string | null = null;
    if (record(buildJson.inputs) && typeof buildJson.inputs.masterVersion === 'string') {
        masterVersion = buildJson.inputs.masterVersion;
    } else if (record(buildJson.provenance) && typeof buildJson.provenance.masterVersion === 'string') {
        // 新版 build.json（storage-next 的 current/music/*）把 masterVersion 挪进了 provenance
        masterVersion = buildJson.provenance.masterVersion;
    }

    return {
        status: 'available',
        line,
        server,
        site,
        publishedEngine,
        deckData: {
            url: proxyFileUrl(line, rel, dSha, dBytes),
            sha256: dSha,
            bytes: dBytes,
        },
        masterOverlayUrl: `/api/game-accounts/deck-master?server=${server}`,
        chartsOverlayUrl: `/api/game-accounts/deck-charts?server=${server}`,
        dataVersion,
        masterVersion,
        resolvedAt: Date.now(),
    };
}

export interface DeckFileResult {
    body: Buffer;
    sha256: string;
}

/**
 * deck 文件（目前只有 4MB 的 deck-data.json）的进程内缓存。
 *
 * 每次页面打开 Worker 都要拉这份文件；不缓存的话每次都要先去上游存储下一遍
 * 再算哈希，首字节要等好几秒（还会让慢链路上的初始化更容易超时）。
 * 文件路径本身包含发布哈希（replay/<sha>/…），内容不会变；再加 10 分钟 TTL 与内存上限兜底，
 * 客户端侧仍然按 no-store / 会话内 TTL 处理，不在这里落盘。
 */
const FILE_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_FILE_CACHE_BYTES = 32 * 1024 * 1024;
const fileCache = new Map<string, { at: number; body: Buffer; sha256: string }>();
let fileCacheBytes = 0;

function cacheKeyOf(line: DeckLine, path: string): string {
    return `${line}|${path}`;
}

function dropFileCache(key: string): void {
    const hit = fileCache.get(key);
    if (!hit) return;
    fileCacheBytes -= hit.body.length;
    fileCache.delete(key);
}

function putFileCache(key: string, body: Buffer, sha256: string): void {
    dropFileCache(key);
    fileCache.set(key, { at: Date.now(), body, sha256 });
    fileCacheBytes += body.length;
    while (fileCacheBytes > MAX_FILE_CACHE_BYTES && fileCache.size > 1) {
        const oldest = fileCache.keys().next().value;
        if (oldest === undefined || oldest === key) break;
        dropFileCache(oldest);
    }
}

/**
 * 代理一条数据线数据目录内的相对文件。`path` 先做路径字节校验，再拼到站点基址上确认没有跨站/越界。
 * 只允许工作目录内的路径；返回原始字节，由 Worker 端再做一次 SHA-256 与大小校验。
 */
const fileInflight = new Map<string, Promise<DeckFileResult>>();

export function fetchDeckFile(line: DeckLine, path: string, expected?: { sha256?: string | null; bytes?: number | null }): Promise<DeckFileResult> {
    const inflightKey = `${line}|${path}|${expected?.sha256 ?? ''}|${expected?.bytes ?? ''}`;
    const running = fileInflight.get(inflightKey);
    if (running) return running;
    const task = fetchDeckFileUncached(line, path, expected).finally(() => fileInflight.delete(inflightKey));
    fileInflight.set(inflightKey, task);
    return task;
}

async function fetchDeckFileUncached(line: DeckLine, path: string, expected?: { sha256?: string | null; bytes?: number | null }): Promise<DeckFileResult> {
    if (!path || path.length > 512 || path.includes('\\') || path.includes('..') || path.startsWith('/') || /[^A-Za-z0-9._/\-]/.test(path)) {
        throw AppError.validation('文件路径不合法');
    }
    const site = siteOf(line);
    const base = new URL(site.replace(/\/+$/, '') + '/');
    const target = new URL(path, base);
    if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname)) {
        throw AppError.validation('文件路径不合法');
    }

    const key = cacheKeyOf(line, path);
    const cached = fileCache.get(key);
    if (cached) {
        const fresh = Date.now() - cached.at < FILE_CACHE_TTL_MS;
        const matches = (!expected?.sha256 || expected.sha256 === cached.sha256) && (!expected?.bytes || expected.bytes === cached.body.length);
        if (fresh && matches) {
            // LRU：命中后挪到末尾
            fileCache.delete(key);
            fileCache.set(key, cached);
            return { body: cached.body, sha256: cached.sha256 };
        }
        dropFileCache(key);
    }

    let res: Response;
    try {
        res = await keepAliveFetch(target.href, {
            signal: AbortSignal.timeout(Math.max(config.deck.timeoutMs, 30000)),
            headers: { 'User-Agent': 'tomori-web/deck' },
            redirect: 'error',
        });
    } catch (e) {
        logger('deck', `代理 deck 文件失败(${line}/${path}): ${describeError(e)}`, 'warn');
        throw AppError.upstream('歌曲数据站暂时不可用，请稍后再试');
    }
    if (!res.ok) throw AppError.upstream(`歌曲数据站返回 HTTP ${res.status}`, 'UPSTREAM_UNAVAILABLE');
    const length = Number(res.headers.get('content-length') ?? 0);
    if (length > config.deck.maxDeckDataBytes) throw AppError.validation('文件超过大小上限');
    let body: Buffer;
    try {
        body = Buffer.from(await res.arrayBuffer());
    } catch (e) {
        logger('deck', `读取 deck 文件失败(${line}/${path}): ${describeError(e)}`, 'warn');
        throw AppError.upstream('歌曲数据站暂时不可用，请稍后再试');
    }
    if (body.length > config.deck.maxDeckDataBytes) throw AppError.validation('文件超过大小上限');
    const sha256 = sha256Hex(body);
    if (expected?.sha256 && expected.sha256 !== sha256) {
        throw AppError.upstream('deck 文件校验失败（与发布声明的 SHA-256 不一致）', 'UPSTREAM_BAD_RESPONSE');
    }
    if (expected?.bytes && expected.bytes !== body.length) {
        throw AppError.upstream('deck 文件校验失败（与发布声明的大小不一致）', 'UPSTREAM_BAD_RESPONSE');
    }
    putFileCache(key, body, sha256);
    return { body, sha256 };
}
