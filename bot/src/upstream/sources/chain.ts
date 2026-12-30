import axios from 'axios';
import { config } from '../../config';
import { ttl } from '../../config/ttl';
import { DATA_SOURCES, DataSourceProfile, FALLBACK_DATA_SOURCE, SourceRole } from '../../config/sources';
import { logger } from '../../logger';
import { cachedFetch, CachedFetchOptions, FetchedBuffer } from '../cachedFetch';
import { http, HttpStatusError } from '../http';
import { yumeFetchPlan } from './yume';
import { haneokaFetchPlan } from './haneoka';
import { SourceFetchPlan } from './plan';

/**
 * 上游数据源回退链: 主源(DATA_SOURCE) → 备用源(BACKUP_SOURCE) → bdon.moe 兜底。
 *
 * - 规范化 URL 固定为 bdon 布局(客户端照旧拼 URL), 每次尝试翻译成对应源的取数方式
 * - 任何失败(含 404 / 200 但非 JSON)都切下一个源; 全部失败时: 最后一个是 4xx 就原样抛出
 *   (保留「空表 / 未被追踪」等语义), 否则抛 UpstreamCrashedError
 * - 磁盘缓存键按源统一前缀 `{源名}/{原键}` —— 源间不串数据
 * - 未匹配任何角色的 URL(外部图床等)保持原样: 单次恒等尝试 + 原键
 * - 成功的结果补上 `origin`(实际供数的源名)与 `upstreamAt`(上游数据时间), 出图据此标注「数据来源」
 * - 尝试顺序默认取 config.sourceChain; 单个角色可用 chainByRole 覆盖(如 PLAYER_SOURCE 把某源置顶到玩家查询)
 */

export class UpstreamCrashedError extends Error {
    constructor(message = '错误: 上游崩溃（主源/备用源/兜底源均不可用）', options?: ErrorOptions) {
        super(message, options);
        this.name = 'UpstreamCrashedError';
    }
}

/** 链上一次失败的记录(挂在抛出的错误上, 供调用方区分「源坏了」与「上游真的没有」) */
export interface ChainFailure {
    source: string;
    /** HTTP 状态码; 网络层失败(无响应)为 undefined */
    status?: number;
}

/**
 * 把链上的失败记录挂到要抛出的错误上(axios 错误对象是普通对象, 直接加属性即可)。
 * 用途: 最后一个源抛 4xx(「空表/未被追踪/查无此人」的语义)时, **前面还有源是硬失败(5xx/网络)**
 * 的话, 这个 4xx 就不是定论 —— 调用方(如玩家查询)据此在文案里点名不可用的源。
 */
function attachFailures<T>(e: T, failures: ChainFailure[]): T {
    if (failures.length && e && typeof e === 'object') {
        (e as { chainFailures?: ChainFailure[] }).chainFailures = failures;
    }
    return e;
}

export interface ChainAttempt {
    source: string;
    url: string;
    /** 缓存键(无键的直连请求为 undefined) */
    key?: string;
    transform?: (data: Buffer) => Buffer;
    /** 从响应体解上游时间的钩子(数据源声明, 见 sources/plan.ts) */
    deriveUpstreamAt?: (data: Buffer) => number | undefined;
}

export interface ChainOptions {
    kernel?: (url: string, options: CachedFetchOptions) => Promise<FetchedBuffer | undefined>;
    requestFn?: (url: string, headers: Record<string, string> | undefined, retries: number) => Promise<unknown>;
    sources?: Readonly<Record<string, DataSourceProfile>>;
    chain?: readonly string[];
    /** 按角色覆盖尝试顺序(未列出的角色用 chain); 目前 config 只用它实现 PLAYER_SOURCE */
    chainByRole?: Partial<Record<SourceRole, readonly string[]>>;
    log?: (msg: string) => void;
}

export interface ChainedFetcher {
    buffer(url: string, options: CachedFetchOptions): Promise<FetchedBuffer>;
    json<T>(url: string, options: CachedFetchOptions): Promise<T>;
    image(url: string, cacheKey: string): Promise<Buffer | undefined>;
    request<T>(url: string, options?: { headers?: Record<string, string>; retries?: number }): Promise<T>;
    /** request 的带 origin 版(要标注「数据来源」的直连查询用, 如玩家档案) */
    requestWithOrigin<T>(url: string, options?: { headers?: Record<string, string>; retries?: number }): Promise<{ data: T; origin: string }>;
    /** 该 URL 的尝试序列(测试/诊断用) */
    attempts(url: string, key?: string): ChainAttempt[];
}

const msgOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** 按规范化 URL 判定数据角色; 不认识的 URL(外部图床等)返回 undefined */
export function detectRole(url: string): SourceRole | undefined {
    if (url.startsWith(`${config.metaBase}/`)) return 'meta';
    // music-data.json 也挂在素材站下(current/music/...), 必须先于 asset 前缀判定,
    // 否则会被误当成图片素材角色、备用源(haneoka)的降级数据就永远轮不到
    if (config.musicDataUrl && url === config.musicDataUrl) return 'musicData';
    if (url.startsWith(`${config.assetBase}/`)) {
        return url.slice(config.assetBase.length + 1).startsWith('chart-site/') ? 'chartSite' : 'asset';
    }
    if (url.startsWith(`${config.gameApiBase}/`)) return 'gameApi';
    if (url.startsWith(`${config.moenotesSiteBase}/`)) return 'site';
    return undefined;
}

function planFor(url: string, role: SourceRole, profile: DataSourceProfile): SourceFetchPlan | undefined {
    switch (profile.layout) {
        case 'bdon':
            return { url };                                       // 规范化布局 = 恒等
        case 'yume':
            return yumeFetchPlan(url, role, profile);
        case 'haneoka':
            return haneokaFetchPlan(url, role, profile);
        default:
            return undefined;
    }
}

/**
 * 回退链策略（2026-12-30 明确）:
 *  1. 按顺序逐个源发起**真实网络请求**（主源 → 备用源 → 兜底源, 去重）;
 *     每个源只试一次网络(重试交给「换下一个源」), 单次超时也收短, 免得挂在死源上几十秒;
 *  2. 所有源都失败后, 才按同样的源顺序取**本地快照**(各源自己的磁盘缓存, 不看 TTL);
 *  3. 连快照都没有才抛出(保留最后一个源 4xx 原样语义)。
 *
 * 另外: 某个源对某个角色刚出现过瞬时故障(网络/超时/5xx)后冷却 30 秒, 期间的请求直接跳过它,
 * 恢复后(冷却到期)再把它放回第一顺位。
 */

/** 链上单个源一次网络尝试的默认超时上限（毫秒; 大文件如 music-data 仍可被调用方用 timeoutMs 覆盖) */
const CHAIN_ATTEMPT_TIMEOUT_MS = 10_000;
/** 源瞬时故障后的冷却时长：期间跳过该源，避免每个请求都白等一遍死源 */
const SOURCE_COOLDOWN_MS = 30_000;

/**
 * 构造按数据源链回退的取数器(buffer/json/image/request 四个入口)。
 * @param options 依赖注入点: 默认用真实 kernel(cachedFetch/http)与 config 的链; 测试可注入假 kernel
 */
export function createChainedFetcher(options: ChainOptions = {}): ChainedFetcher {
    const kernel = options.kernel ?? cachedFetch;
    const sources = options.sources ?? DATA_SOURCES;
    const chain = options.chain ?? config.sourceChain;
    const chainByRole = options.chainByRole ?? config.sourceChainByRole;
    const log = options.log ?? ((m: string) => logger('sourceChainWarn', m));
    const requestFn = options.requestFn ?? ((url: string, headers: Record<string, string> | undefined, retries: number) =>
        http.request<unknown>(url, { method: 'GET', ...(headers ? { headers } : {}) }, retries));

    /** `${source}|${role}` → 冷却截止时间 */
    const sourceDownUntil = new Map<string, number>();

    function cooldownKey(source: string, role: SourceRole | undefined): string | undefined {
        return role ? `${source}|${role}` : undefined;
    }

    function isCooling(source: string, role: SourceRole | undefined): boolean {
        const k = cooldownKey(source, role);
        return !!k && (sourceDownUntil.get(k) ?? 0) > Date.now();
    }

    /** 瞬时故障才冷却: 4xx(除 408/429) 是源正常应答「没有/不对」, 不该躲它 */
    function isTransientFailure(e: unknown): boolean {
        const status = statusOf(e);
        return status === undefined || status >= 500 || status === 408 || status === 429;
    }

    /** 记一次源失败; 返回是否属于瞬时故障 */
    function markFailure(source: string, role: SourceRole | undefined, e: unknown): boolean {
        const transient = isTransientFailure(e);
        const k = cooldownKey(source, role);
        if (transient && k) sourceDownUntil.set(k, Date.now() + SOURCE_COOLDOWN_MS);
        return transient;
    }

    function clearFailure(source: string, role: SourceRole | undefined): void {
        const k = cooldownKey(source, role);
        if (k) sourceDownUntil.delete(k);
    }

    /** 当前可参与网络尝试的源(跳过冷却中的) */
    function liveAttempts(all: ChainAttempt[], role: SourceRole | undefined): ChainAttempt[] {
        if (!role) return all;
        return all.filter(a => !isCooling(a.source, role));
    }

    /** 回退链网络尝试: 禁用单源陈旧兜底 + 单源重试归零(换源才是重试) + 单次超时上限 */
    function networkOptions(opts: CachedFetchOptions, key: string | undefined): CachedFetchOptions {
        return {
            ...opts,
            key: key as string,
            allowStale: false,
            retries: opts.retries ?? 0,
            timeoutMs: opts.timeoutMs ?? Math.min(config.httpTimeoutMs, CHAIN_ATTEMPT_TIMEOUT_MS)
        };
    }

    function staleOptions(opts: CachedFetchOptions, key: string | undefined): CachedFetchOptions {
        return { ...opts, key: key as string, staleOnly: true };
    }

    function attempts(url: string, key?: string): ChainAttempt[] {
        const role = detectRole(url);
        if (!role) {
            // 无角色(外部图床等): 保持现状 —— 单次恒等尝试 + 原键
            return [{ source: FALLBACK_DATA_SOURCE, url, key }];
        }
        // 角色级顺序覆盖(如 PLAYER_SOURCE 把某源置顶到玩家查询), 未配置时就是通用链
        const order = chainByRole[role] ?? chain;
        const out: ChainAttempt[] = [];
        for (const name of order) {
            const profile = sources[name];
            if (!profile || !profile.roles.includes(role)) continue;   // 未声明该角色 → 跳过
            const plan = planFor(url, role, profile);
            if (!plan) continue;                                        // 无法翻译 → 跳过
            out.push({
                source: name,
                url: plan.url,
                key: key === undefined ? undefined : `${name}/${key}`,
                transform: plan.transform,
                deriveUpstreamAt: plan.deriveUpstreamAt
            });
        }
        return out;
    }

    function statusOf(e: unknown): number | undefined {
        if (axios.isAxiosError(e)) return e.response?.status;
        if (e instanceof HttpStatusError) return e.status;
        return undefined;
    }

    function failureToThrow(last: unknown, role: SourceRole | undefined, failures: ChainFailure[]): never {
        const status = statusOf(last);
        if (status !== undefined && status >= 400 && status < 500) throw attachFailures(last, failures);   // 4xx 原样: 空表/未被追踪等语义
        logger('upstreamError', `all sources failed${role ? ` for ${role}` : ''}, last: ${msgOf(last)}`);
        throw attachFailures(new UpstreamCrashedError(undefined, { cause: last }), failures);
    }

    async function requestWithOrigin<T>(url: string, opts?: { headers?: Record<string, string>; retries?: number }): Promise<{ data: T; origin: string }> {
        const role = detectRole(url);
        const all = attempts(url);
        const live = liveAttempts(all, role);
        let last: unknown;
        const failures: ChainFailure[] = [];
        for (const a of live) {
            try {
                // 每个源只给一次机会(默认 retries=0), 失败就交给链上的下一个源
                const raw = await requestFn(a.url, opts?.headers, opts?.retries ?? 0);
                // 翻译层与缓存路径同款(见 sources/plan.ts): transform 按「字节 → 字节」定义,
                // 而直连路径拿到的通常是已解析对象 —— 做一次 Buffer 往返把两种形状统一
                let data = raw as T;
                if (a.transform) {
                    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(JSON.stringify(raw));
                    data = JSON.parse(a.transform(buf).toString('utf8')) as T;
                }
                clearFailure(a.source, role);
                return { data, origin: a.source };
            } catch (e) {
                last = e;
                failures.push({ source: a.source, status: statusOf(e) });
                markFailure(a.source, role, e);
                log(`${a.source} failed for ${a.url}: ${msgOf(e)}; trying next`);
            }
        }
        if (!live.length) last = new Error('all sources cooling down');
        return failureToThrow(last, role, failures);
    }

    return {
        attempts,

        async buffer(url, opts) {
            const role = detectRole(url);
            const all = attempts(url, opts.key);
            const live = liveAttempts(all, role);
            // 冷却中被跳过的源也算「这回没验证过」——它的 404/空表不是定论, 后面可以走本地快照
            let hadTransient = live.length < all.length;
            let last: unknown;
            const failures: ChainFailure[] = [];
            for (const a of live) {
                try {
                    const res = await kernel(a.url, networkOptions(opts, a.key));
                    if (!res) throw new Error(`fetch failed: ${a.url}`);
                    // upstreamAt 在**转换前**的原始响应上解(如 haneoka 的 fetchedAtMs 字段);
                    // transform 之后是规范化形状, 源自己的时间字段已经不在
                    const upstreamAt = a.deriveUpstreamAt ? a.deriveUpstreamAt(res.data) : undefined;
                    const data = a.transform ? a.transform(res.data) : res.data;
                    clearFailure(a.source, role);
                    // origin/upstreamAt 由链补在结果上: 出图标注「数据来源」与实际时间不再需要调用方分辨源
                    return { ...res, data, origin: a.source, ...(upstreamAt !== undefined ? { upstreamAt } : {}) };
                } catch (e) {
                    last = e;
                    failures.push({ source: a.source, status: statusOf(e) });
                    if (markFailure(a.source, role, e)) hadTransient = true;
                    log(`${a.source} failed for ${a.url}: ${msgOf(e)}; trying next`);
                }
            }
            // 所有网络源都失败且存在瞬时故障 → 才用本地快照(按源顺序取第一份能读/能转换的陈旧缓存)
            // 全是干净的 4xx 时不翻快照: 「未追踪/没有」的语义要原样传下去
            if (hadTransient) {
                for (const a of all) {
                    try {
                        const res = await kernel(a.url, staleOptions(opts, a.key));
                        if (!res) continue;
                        const upstreamAt = a.deriveUpstreamAt ? a.deriveUpstreamAt(res.data) : undefined;
                        const data = a.transform ? a.transform(res.data) : res.data;
                        log(`all sources failed for ${url}; serving stale snapshot from ${a.source}`);
                        return {
                            ...res,
                            data,
                            source: 'stale' as const,
                            origin: a.source,
                            ...(upstreamAt !== undefined ? { upstreamAt } : {})
                        };
                    } catch {
                        /* 这份快照损坏/转换失败, 试下一个源的 */
                    }
                }
            }
            if (!live.length && failures.length === 0) last = new Error('all sources cooling down');
            return failureToThrow(last, role, failures);
        },

        async json<T>(url: string, opts: CachedFetchOptions): Promise<T> {
            const role = detectRole(url);
            const all = attempts(url, opts.key);
            const live = liveAttempts(all, role);
            let hadTransient = live.length < all.length;
            let last: unknown;
            const failures: ChainFailure[] = [];
            for (const a of live) {
                try {
                    const res = await kernel(a.url, networkOptions(opts, a.key));
                    if (!res) throw new Error(`fetch failed: ${a.url}`);
                    const data = a.transform ? a.transform(res.data) : res.data;
                    // 解析放在尝试循环内: 200 但非 JSON(如 SPA 回退页)也算失败, 继续下一个源
                    const parsed = JSON.parse(data.toString('utf8')) as T;
                    clearFailure(a.source, role);
                    return parsed;
                } catch (e) {
                    last = e;
                    failures.push({ source: a.source, status: statusOf(e) });
                    if (markFailure(a.source, role, e)) hadTransient = true;
                    log(`${a.source} failed for ${a.url}: ${msgOf(e)}; trying next`);
                }
            }
            if (hadTransient) {
                for (const a of all) {
                    try {
                        const res = await kernel(a.url, staleOptions(opts, a.key));
                        if (!res) continue;
                        const data = a.transform ? a.transform(res.data) : res.data;
                        log(`all sources failed for ${url}; serving stale snapshot from ${a.source}`);
                        return JSON.parse(data.toString('utf8')) as T;
                    } catch {
                        /* 这份快照读不了, 试下一个源的 */
                    }
                }
            }
            if (!live.length && failures.length === 0) last = new Error('all sources cooling down');
            return failureToThrow(last, role, failures);
        },

        async image(url, cacheKey) {
            const role = detectRole(url);
            const all = attempts(url, cacheKey);
            const live = liveAttempts(all, role);
            let hadTransient = live.length < all.length;
            for (const a of live) {
                try {
                    const res = await kernel(a.url, {
                        key: a.key as string,
                        ttlS: ttl.imageTtlS,
                        allowStale: false,
                        retries: 0,
                        timeoutMs: Math.min(config.httpTimeoutMs, CHAIN_ATTEMPT_TIMEOUT_MS)
                    });
                    if (res) {
                        clearFailure(a.source, role);
                        return res.data;
                    }
                } catch (e) {
                    // 图片取不到不算错误, 尝试下一个源
                    if (markFailure(a.source, role, e)) hadTransient = true;
                }
            }
            // 全部网络尝试失败且有瞬时故障 → 本地快照
            if (hadTransient) {
                for (const a of all) {
                    try {
                        const res = await kernel(a.url, { key: a.key as string, ttlS: ttl.imageTtlS, staleOnly: true });
                        if (res) return res.data;
                    } catch {
                        /* next */
                    }
                }
            }
            return undefined;                                          // 与 assets.imageBuffer 契约一致: 绝不抛
        },

        async request<T>(url: string, opts?: { headers?: Record<string, string>; retries?: number }): Promise<T> {
            return (await requestWithOrigin<T>(url, opts)).data;
        },

        requestWithOrigin
    };
}

const defaultFetcher = createChainedFetcher();

/** 链式缓存取数(原始字节): 任一源失败切下一个; 全败按 4xx 原样/上游崩溃抛出 */
export const chainFetchBuffer = defaultFetcher.buffer;
/** 链式缓存取数(JSON): 解析失败也触发回退 */
export const chainFetchJSON = defaultFetcher.json;
/** 链式取图: 全败返回 undefined, 绝不抛(与 imageBuffer 契约一致) */
export const chainImageBuffer = defaultFetcher.image;
/** 链式直连 GET(不走磁盘缓存): 失败回退 */
export const chainRequestJSON = defaultFetcher.request;
/** 链式直连 GET + 实际供数源名(标注数据来源用) */
export const chainRequestJSONWithOrigin = defaultFetcher.requestWithOrigin;
