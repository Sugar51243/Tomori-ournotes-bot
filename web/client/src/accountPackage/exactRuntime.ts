import { gameAccountApi } from '@/api/gameAccount';
import ExactWorker from '@/deck/exact-worker.js?worker';
import engineManifestJson from '@/deck/ournotes/runtime.json';
import solverGlueUrl from '@/deck/ournotes/solver.glue?url';
import solverWasmUrl from '@/deck/ournotes/solver_bg.wasm?url';
import type { ServerKey } from '@/types/api';
import {
    emptyCapabilities,
    type ExactCatalog,
    type ExactEngineRuntime,
    type ExactPreparedRuntime,
    type ExactSolverCapabilities,
} from './exactTypes';

/**
 * 精确组卡的运行时：页面 ⇄ 专用 Worker。
 *
 * - 运行时描述（deck-data 代理地址等）每次会话向服务端要，服务端回源上游并 no-store；
 *   这里只在模块级内存里缓存 10 分钟（页面会话结束 / pagehide 即清），**绝不写 localStorage / IndexedDB**。
 * - 引擎 WASM、JS 胶水与 Worker 由 Vite 随前端代码一起打包（源码在 src/deck/，不依赖
 *   public 目录，随 src 一同部署），Worker 初始化时按 runtime.json 里的 SHA-256 与大小校核。
 * - 一次搜索在 Worker 里同步执行；停止 / 重新计算 = 直接 terminate 这个 Worker，
 *   下一次 run 会重建并重新校核数据文件。
 */

const RUNTIME_TTL_MS = 10 * 60 * 1000;
/** 引擎初始化包含下载 deck-data（gzip 后约 0.9MB）与 WASM（gzip 后约 2.3MB），慢网络下留足余量 */
const INIT_TIMEOUT_MS = 180_000;

export interface ExactReadyInfo {
    datasetId: string;
    initMs: number;
    capabilitiesJson: string | null;
    catalog: ExactCatalog;
    warnings: string[];
}

export type ExactPrepareOutcome =
    | ({ status: 'ready' } & ExactReadyInfo)
    | { status: 'failed'; code: string; message: string }
    | { status: 'stopped' };

export interface ExactRecommendJob {
    runtime: ExactEngineRuntime;
    jobId: string;
    inputRevision: number;
    accountJson: string;
    requestJson: string;
    seedJson?: string;
    progressIntervalMs: number;
    onReady?: (ready: ExactReadyInfo) => void;
    onProgress?: (resultJson: string) => void;
}

export type ExactRecommendOutcome =
    | { status: 'complete'; jobId: string; inputRevision: number; datasetId: string; resultJson: string }
    | { status: 'stopped' | 'superseded'; jobId: string; inputRevision: number; resultJson: string | null }
    | { status: 'failed'; jobId: string; inputRevision: number; code: string; message: string; resultJson: string | null };

export type ExactGrowthOutcome =
    | { status: 'complete'; growthJson: string }
    | { status: 'stopped' }
    | { status: 'failed'; code: string; message: string };

interface WorkerPort {
    onmessage: ((event: MessageEvent) => void) | null;
    onerror: ((event: ErrorEvent) => void) | null;
    onmessageerror?: ((event: MessageEvent) => void) | null;
    postMessage(message: unknown): void;
    terminate(): void;
}

interface Slot {
    worker: WorkerPort;
    key: string;
    ready: Promise<ExactPrepareOutcome>;
    settle: (outcome: ExactPrepareOutcome) => void;
    info: ExactReadyInfo | null;
}

interface ActiveJob {
    job: ExactRecommendJob;
    slot: Slot | null;
    posted: boolean;
    lastProgress: string | null;
    datasetId: string | null;
    resolve: (outcome: ExactRecommendOutcome) => void;
}

interface ActiveGrowth {
    jobId: string;
    inputRevision: number;
    slot: Slot | null;
    resolve: (outcome: ExactGrowthOutcome) => void;
}

const describe = (e: unknown) => (e instanceof Error ? e.message : String(e));
const FAILURE_CODES = new Set(['network', 'integrity', 'identity', 'init', 'runtime', 'protocol', 'format']);

const detached: WorkerPort = {
    onmessage: null,
    onerror: null,
    postMessage: () => undefined,
    terminate: () => undefined,
};

function record(v: unknown): v is Record<string, unknown> {
    return !!v && typeof v === 'object' && !Array.isArray(v);
}

export function parseCapabilities(json: string | null): ExactSolverCapabilities {
    const caps = emptyCapabilities();
    if (!json) return caps;
    let raw: unknown;
    try {
        raw = JSON.parse(json);
    } catch {
        return caps;
    }
    if (!record(raw)) return caps;
    const strList = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
    const numList = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is number => typeof x === 'number' && Number.isFinite(x)) : []);
    const metricMap = (v: unknown) => {
        const out: Record<string, string[]> = {};
        if (record(v)) for (const [k, list] of Object.entries(v)) out[k] = strList(list);
        return out;
    };
    caps.goals = strList(raw.goals);
    caps.metrics = metricMap(raw.metrics);
    if (record(raw.aggregations)) {
        for (const key of ['expected', 'maximum']) {
            if (raw.aggregations[key] !== undefined) caps.aggregations[key] = metricMap(raw.aggregations[key]);
        }
    }
    if (caps.aggregations.expected && !caps.aggregations.maximum) {
        caps.aggregations.maximum = caps.aggregations.expected;
    }
    caps.frameRates = numList(raw.frameRates);
    caps.crossSong = raw.crossSong === true;
    caps.crossSongMean = raw.crossSongMean === true;
    caps.songRules = raw.songRules === true;
    caps.resume = raw.resume === true;
    caps.teamGrowth = raw.teamGrowth === true;
    caps.arenaRules = raw.arenaRules === true;
    caps.arenaSections = raw.arenaSections === true;
    caps.gekisouRank = raw.gekisouRank === true;
    caps.gekisouRangeRanks = raw.gekisouRangeRanks === true;
    caps.minMissionMembers = raw.minMissionMembers === true;
    caps.minComboBonus = raw.minComboBonus === true;
    caps.minJustWindow = raw.minJustWindow === true;
    caps.justWindowCoverage = raw.justWindowCoverage === true;
    caps.luckSampling = raw.luckSampling === true;
    caps.cumulativeTiming = raw.cumulativeTiming === true;
    caps.patternPlay = raw.patternPlay === true || (record(raw.patternPlay) && !!raw.patternPlay);
    caps.eventItemRewards = record(raw.eventItemRewards) && raw.eventItemRewards.selection === 'exactResultGrade';
    caps.combinedMetric = record(raw.combinedMetric)
        ? {
              maxLevels: Number(raw.combinedMetric.maxLevels) || 4,
              maxTerms: Number(raw.combinedMetric.maxTerms) || 8,
              maxWeight: Number(raw.combinedMetric.maxWeight) || 1_000_000_000,
          }
        : null;
    caps.challengePointPriorities = record(raw.challengePointPriorities)
        ? strList(raw.challengePointPriorities.priorities)
        : [];
    caps.eventIds = record(raw.eventIds) ? raw.eventIds : {};
    if (record(raw.accuracy)) {
        const a = raw.accuracy;
        caps.accuracy = {
            great: a.great === true,
            good: a.good === true,
            bad: a.bad === true,
            miss: a.miss === true,
            just: a.just === true,
        };
    }
    caps.raw = raw;
    return caps;
}

// ---------------------------------------------------------------- Worker 客户端

class ExactWorkerClient {
    private slot: Slot | null = null;
    private active: ActiveJob | null = null;
    private activeGrowth: ActiveGrowth | null = null;
    private factory: () => WorkerPort;

    constructor(factory?: () => WorkerPort) {
        this.factory = factory ?? (() => new ExactWorker() as unknown as WorkerPort);
    }

    private initMessage(runtime: ExactEngineRuntime): Record<string, unknown> {
        return {
            type: 'init',
            protocol: 'tomori.deck-worker/1',
            deckDataUrl: runtime.deckData.url,
            deckDataSha256: runtime.deckData.sha256,
            deckDataBytes: runtime.deckData.bytes,
            wasmUrl: runtime.wasm.url,
            wasmSha256: runtime.wasm.sha256,
            wasmBytes: runtime.wasm.bytes,
            glueUrl: runtime.glue.url,
            glueSha256: runtime.glue.sha256,
            glueBytes: runtime.glue.bytes,
            masterOverlayUrl: runtime.masterOverlayUrl,
            chartsOverlayUrl: runtime.chartsOverlayUrl,
        };
    }

    prepare(runtime: ExactEngineRuntime): Promise<ExactPrepareOutcome> {
        return this.slotFor(this.initMessage(runtime)).ready;
    }

    run(job: ExactRecommendJob): Promise<ExactRecommendOutcome> {
        this.end('superseded');
        return new Promise((resolve) => {
            const active: ActiveJob = {
                job,
                slot: null,
                posted: false,
                lastProgress: null,
                datasetId: null,
                resolve,
            };
            this.active = active;
            if (!job.runtime || typeof job.accountJson !== 'string' || typeof job.requestJson !== 'string') {
                this.finish(active, {
                    status: 'failed',
                    jobId: job.jobId,
                    inputRevision: job.inputRevision,
                    code: 'protocol',
                    message: '任务参数不完整',
                    resultJson: null,
                });
                return;
            }
            const slot = this.slotFor(this.initMessage(job.runtime));
            active.slot = slot;
            void slot.ready.then(ready => {
                if (this.active !== active) return;
                if (ready.status !== 'ready') {
                    this.finish(active, {
                        status: 'failed',
                        jobId: job.jobId,
                        inputRevision: job.inputRevision,
                        code: ready.status === 'failed' ? ready.code : 'init',
                        message: ready.status === 'failed' ? ready.message : 'Worker 在就绪前被停止',
                        resultJson: null,
                    });
                    return;
                }
                active.datasetId = ready.datasetId;
                const message: Record<string, unknown> = {
                    type: 'run',
                    jobId: job.jobId,
                    inputRevision: job.inputRevision,
                    accountJson: job.accountJson,
                    requestJson: job.requestJson,
                    progressIntervalMs: job.progressIntervalMs,
                };
                if (job.seedJson !== undefined) message.seedJson = job.seedJson;
                try {
                    slot.worker.postMessage(message);
                    active.posted = true;
                } catch (error) {
                    this.fail(slot, 'protocol', describe(error));
                    return;
                }
                job.onReady?.(ready);
            });
        });
    }

    evaluateGrowth(params: {
        runtime: ExactEngineRuntime;
        jobId: string;
        inputRevision: number;
        accountJson: string;
        requestJson: string;
        teamJson: string;
    }): Promise<ExactGrowthOutcome> {
        if (this.activeGrowth) {
            const prev = this.activeGrowth;
            this.activeGrowth = null;
            prev.resolve({ status: 'stopped' });
        }
        return new Promise((resolve) => {
            const active: ActiveGrowth = {
                jobId: params.jobId,
                inputRevision: params.inputRevision,
                slot: null,
                resolve,
            };
            this.activeGrowth = active;
            const slot = this.slotFor(this.initMessage(params.runtime));
            active.slot = slot;
            void slot.ready.then(ready => {
                if (this.activeGrowth !== active) return;
                if (ready.status !== 'ready') {
                    this.activeGrowth = null;
                    resolve(
                        ready.status === 'failed'
                            ? { status: 'failed', code: ready.code, message: ready.message }
                            : { status: 'stopped' }
                    );
                    return;
                }
                try {
                    slot.worker.postMessage({
                        type: 'growth',
                        jobId: params.jobId,
                        inputRevision: params.inputRevision,
                        accountJson: params.accountJson,
                        requestJson: params.requestJson,
                        teamJson: params.teamJson,
                    });
                } catch (error) {
                    this.fail(slot, 'protocol', describe(error));
                }
            });
        });
    }

    stop(): void {
        this.end('stopped');
    }

    dispose(): void {
        this.end('stopped');
        if (this.activeGrowth) {
            const prev = this.activeGrowth;
            this.activeGrowth = null;
            prev.resolve({ status: 'stopped' });
        }
        if (this.slot) this.discard(this.slot);
    }

    private finish(active: ActiveJob, outcome: ExactRecommendOutcome): void {
        if (this.active !== active) return;
        this.active = null;
        active.resolve(outcome);
    }

    private end(status: 'stopped' | 'superseded'): void {
        const active = this.active;
        if (!active) return;
        if (active.posted && active.slot) this.discard(active.slot);
        this.finish(active, {
            status,
            jobId: active.job.jobId,
            inputRevision: active.job.inputRevision,
            resultJson: active.lastProgress,
        });
    }

    private slotFor(init: Record<string, unknown>): Slot {
        const key = JSON.stringify(init);
        if (this.slot?.key === key) return this.slot;
        if (this.slot) {
            if (this.active && this.active.slot === this.slot) this.end('superseded');
            this.discard(this.slot);
        }
        let settle!: (outcome: ExactPrepareOutcome) => void;
        const ready = new Promise<ExactPrepareOutcome>(resolve => {
            settle = resolve;
        });
        let worker: WorkerPort;
        try {
            worker = this.factory();
        } catch (error) {
            settle({ status: 'failed', code: 'init', message: `Worker 创建失败: ${describe(error)}` });
            return { worker: detached, key, ready, settle: () => undefined, info: null };
        }
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const slot: Slot = {
            worker,
            key,
            ready,
            info: null,
            settle: outcome => {
                if (settled) return;
                settled = true;
                if (timer !== null) {
                    clearTimeout(timer);
                    timer = null;
                }
                settle(outcome);
            },
        };
        this.slot = slot;
        worker.onmessage = event => this.receive(slot, event.data);
        worker.onmessageerror = () => {
            this.fail(slot, slot.info ? 'protocol' : 'init', 'Worker 消息反序列化失败');
        };
        worker.onerror = event => {
            event.preventDefault?.();
            this.fail(slot, slot.info ? 'runtime' : 'init', event.message || 'Worker 运行出错');
        };
        timer = setTimeout(() => this.fail(slot, 'init', 'Worker 初始化超时'), INIT_TIMEOUT_MS);
        try {
            worker.postMessage(init);
        } catch (error) {
            this.fail(slot, 'init', describe(error));
        }
        return slot;
    }

    private receive(slot: Slot, data: unknown): void {
        if (slot !== this.slot) return;
        if (!record(data) || typeof data.type !== 'string') return;
        if (data.type === 'ready') {
            if (slot.info) return;
            const datasetId = typeof data.datasetId === 'string' ? data.datasetId : '';
            const catalog = record(data.catalog) ? (data.catalog as unknown as ExactCatalog) : null;
            if (!/^[0-9a-f]{64}$/.test(datasetId) || !catalog) {
                this.fail(slot, 'protocol', 'Worker 的 ready 消息格式不正确');
                return;
            }
            slot.info = {
                datasetId,
                initMs: typeof data.initMs === 'number' ? data.initMs : 0,
                capabilitiesJson: typeof data.capabilitiesJson === 'string' ? data.capabilitiesJson : null,
                catalog,
                warnings: Array.isArray(data.warnings) ? data.warnings.filter((w): w is string => typeof w === 'string') : [],
            };
            slot.settle({ status: 'ready', ...slot.info });
            return;
        }
        if (data.type === 'failed') {
            const code = typeof data.code === 'string' && FAILURE_CODES.has(data.code) ? data.code : 'runtime';
            const message = typeof data.message === 'string' ? data.message : 'Worker 失败';
            // 养成任务失败
            if (
                this.activeGrowth &&
                this.activeGrowth.slot === slot &&
                typeof data.jobId === 'string' &&
                data.jobId === this.activeGrowth.jobId &&
                (data.inputRevision === undefined || data.inputRevision === this.activeGrowth.inputRevision)
            ) {
                const g = this.activeGrowth;
                this.activeGrowth = null;
                g.resolve({ status: 'failed', code, message });
                this.fail(slot, code, message);
                return;
            }
            if (typeof data.jobId === 'string') {
                const active = this.active && this.active.slot === slot && this.active.posted ? this.active : null;
                if (!active || data.jobId !== active.job.jobId) return;
                if (data.inputRevision !== undefined && data.inputRevision !== active.job.inputRevision) return;
            }
            this.fail(slot, code, message);
            return;
        }
        const active = this.active && this.active.slot === slot && this.active.posted ? this.active : null;
        if (data.type === 'progress') {
            if (!active || data.jobId !== active.job.jobId || data.inputRevision !== active.job.inputRevision) return;
            if (typeof data.resultJson !== 'string') return;
            active.lastProgress = data.resultJson;
            active.job.onProgress?.(data.resultJson);
            return;
        }
        if (data.type === 'result') {
            if (!active || data.jobId !== active.job.jobId || data.inputRevision !== active.job.inputRevision) return;
            if (typeof data.resultJson !== 'string') return;
            this.finish(active, {
                status: 'complete',
                jobId: active.job.jobId,
                inputRevision: active.job.inputRevision,
                datasetId: active.datasetId ?? '',
                resultJson: data.resultJson,
            });
            return;
        }
        if (data.type === 'growthResult') {
            const g = this.activeGrowth;
            if (!g || g.slot !== slot || data.jobId !== g.jobId || data.inputRevision !== g.inputRevision) return;
            if (typeof data.growthJson !== 'string') return;
            this.activeGrowth = null;
            g.resolve({ status: 'complete', growthJson: data.growthJson });
        }
    }

    private fail(slot: Slot, code: string, message: string): void {
        const active = this.active && this.active.slot === slot ? this.active : null;
        const growth = this.activeGrowth && this.activeGrowth.slot === slot ? this.activeGrowth : null;
        slot.settle({ status: 'failed', code, message });
        this.discard(slot);
        if (active) {
            this.finish(active, {
                status: 'failed',
                jobId: active.job.jobId,
                inputRevision: active.job.inputRevision,
                code,
                message,
                resultJson: active.lastProgress,
            });
        }
        if (growth) {
            this.activeGrowth = null;
            growth.resolve({ status: 'failed', code, message });
        }
    }

    private discard(slot: Slot): void {
        slot.settle({ status: 'stopped' });
        slot.worker.onmessage = null;
        slot.worker.onmessageerror = null;
        slot.worker.onerror = null;
        slot.worker.terminate();
        if (this.slot === slot) this.slot = null;
    }
}

// ---------------------------------------------------------------- 会话级缓存

interface EngineManifest {
    model: { name: string; version: string; source: string; commit: string };
    js: { sha256: string; bytes: number };
    wasm: { sha256: string; bytes: number };
}

/**
 * 引擎描述随前端代码打包（src/deck/ournotes/runtime.json），不再从站点静态路径拉取 ——
 * 静态文件漏部署时服务器会回 SPA 的 index.html，先前要等 JSON 解析失败才发现。
 * WASM / JS 胶水的 URL 由 Vite 的 `?url` 导入给出（带内容哈希），这里只取校核用的
 * SHA-256 与字节数。
 */
function loadEngineManifest(): EngineManifest {
    const raw = engineManifestJson as unknown;
    if (!record(raw) || !record(raw.model) || !record(raw.js) || !record(raw.wasm)) {
        throw new Error('引擎描述格式不正确');
    }
    const model = raw.model;
    const js = raw.js;
    const wasm = raw.wasm;
    if (
        typeof model.commit !== 'string' ||
        typeof js.sha256 !== 'string' || typeof js.bytes !== 'number' ||
        typeof wasm.sha256 !== 'string' || typeof wasm.bytes !== 'number'
    ) {
        throw new Error('引擎描述字段不完整');
    }
    return raw as unknown as EngineManifest;
}

let engineManifestCache: EngineManifest | null = null;

function engineManifest(): Promise<EngineManifest> {
    try {
        engineManifestCache ??= loadEngineManifest();
        return Promise.resolve(engineManifestCache);
    } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
}

const runtimeCache = new Map<ServerKey, { at: number; runtime: ExactEngineRuntime }>();
const runtimeInflight = new Map<ServerKey, Promise<ExactEngineRuntime>>();
let client = new ExactWorkerClient();

function absolute(url: string, base: string): string {
    return new URL(url, base).href;
}

async function resolveEngineRuntime(server: ServerKey): Promise<ExactEngineRuntime> {
    const [descriptor, manifest] = await Promise.all([gameAccountApi.exactRuntime(server), engineManifest()]);
    const origin = location.origin;
    return {
        deckData: {
            url: absolute(descriptor.deckData.url, origin),
            sha256: descriptor.deckData.sha256,
            bytes: descriptor.deckData.bytes,
        },
        wasm: {
            url: absolute(solverWasmUrl, origin),
            sha256: manifest.wasm.sha256,
            bytes: manifest.wasm.bytes,
        },
        glue: {
            url: absolute(solverGlueUrl, origin),
            sha256: manifest.js.sha256,
            bytes: manifest.js.bytes,
        },
        masterOverlayUrl: absolute(descriptor.masterOverlayUrl, origin),
        chartsOverlayUrl: absolute(descriptor.chartsOverlayUrl, origin),
        model: manifest.model,
        publishedEngine: descriptor.publishedEngine,
        masterVersion: descriptor.masterVersion,
        dataVersion: descriptor.dataVersion,
    };
}

/** 取当前服的运行时描述（会话内 TTL 缓存；过期即丢弃 Worker 并重新取）。 */
async function runtimeFor(server: ServerKey): Promise<ExactEngineRuntime> {
    const hit = runtimeCache.get(server);
    if (hit) {
        if (Date.now() - hit.at <= RUNTIME_TTL_MS) return hit.runtime;
        runtimeCache.delete(server);
        client.dispose();
        client = new ExactWorkerClient();
    }
    const inflight = runtimeInflight.get(server);
    if (inflight) return inflight;
    const task = resolveEngineRuntime(server)
        .then(runtime => {
            runtimeCache.set(server, { at: Date.now(), runtime });
            return runtime;
        })
        .finally(() => runtimeInflight.delete(server));
    runtimeInflight.set(server, task);
    return task;
}

/** 取当前服的引擎运行时描述（会话内 TTL 缓存）。 */
export async function getExactRuntime(server: ServerKey): Promise<ExactEngineRuntime> {
    return runtimeFor(server);
}

/** 预热并返回引擎就绪信息（数据集哈希、能力表、曲目目录）。同一服在 TTL 内复用同一个 Worker。 */
export async function prepareExactEngine(server: ServerKey): Promise<ExactPrepareOutcome> {
    const runtime = await runtimeFor(server);
    return client.prepare(runtime);
}

export interface ExactRunParams {
    server: ServerKey;
    inputRevision: number;
    accountJson: (prepared: ExactPreparedRuntime) => string;
    requestJson: (prepared: ExactPreparedRuntime) => string;
    seedJson?: string;
    progressIntervalMs?: number;
    onReady?: (prepared: ExactPreparedRuntime) => void;
    onProgress?: (resultJson: string) => void;
}

export interface ExactRunResult {
    outcome: ExactRecommendOutcome;
    prepared?: ExactPreparedRuntime;
}

function toPrepared(ready: ExactReadyInfo, runtime: ExactEngineRuntime): ExactPreparedRuntime {
    return {
        datasetId: ready.datasetId,
        initMs: ready.initMs,
        capabilities: parseCapabilities(ready.capabilitiesJson),
        capabilitiesJson: ready.capabilitiesJson ?? '',
        catalog: ready.catalog,
        engine: runtime,
    };
}

/** 预热并运行一次推荐。 */
export async function runExactRecommendation(params: ExactRunParams): Promise<ExactRunResult> {
    const jobId = `job-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const preparedOutcome = await prepareExactEngine(params.server);
    if (preparedOutcome.status !== 'ready') {
        return {
            outcome: {
                status: 'failed',
                jobId,
                inputRevision: params.inputRevision,
                code: preparedOutcome.status === 'failed' ? preparedOutcome.code : 'init',
                message: preparedOutcome.status === 'failed' ? preparedOutcome.message : '引擎已停止',
                resultJson: null,
            },
        };
    }
    const runtime = await runtimeFor(params.server);
    const preparedInfo = toPrepared(preparedOutcome, runtime);
    params.onReady?.(preparedInfo);
    const accountJson = params.accountJson(preparedInfo);
    const requestJson = params.requestJson(preparedInfo);
    const outcome = await client.run({
        runtime,
        jobId,
        inputRevision: params.inputRevision,
        accountJson,
        requestJson,
        seedJson: params.seedJson,
        progressIntervalMs: params.progressIntervalMs ?? 250,
        onProgress: params.onProgress,
    });
    return { outcome, prepared: preparedInfo };
}

/** 停止当前搜索 / 养成评估（终止 Worker；下次运行会重建）。 */
export function stopExactJob(): void {
    client.stop();
}

export interface ExactGrowthParams {
    server: ServerKey;
    prepared: ExactPreparedRuntime;
    inputRevision: number;
    accountJson: string;
    requestJson: string;
    teamJson: string;
}

export async function runExactGrowth(params: ExactGrowthParams): Promise<ExactGrowthOutcome> {
    const runtime = (await runtimeFor(params.server).catch(() => null)) ?? params.prepared.engine;
    return client.evaluateGrowth({
        runtime,
        jobId: `growth-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        inputRevision: params.inputRevision,
        accountJson: params.accountJson,
        requestJson: params.requestJson,
        teamJson: params.teamJson,
    });
}

/** 清空会话缓存并终止 Worker（关页面 / bfcache 恢复时调用）。 */
export function disposeExactEngine(): void {
    runtimeCache.clear();
    runtimeInflight.clear();
    engineManifestCache = null;
    client.dispose();
    client = new ExactWorkerClient();
}

if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', disposeExactEngine);
}
