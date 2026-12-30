import type { Server } from '../constants';
import { AppError } from '../http/errors';
import { logger, describeError } from '../logger';
import { loadMasterTable, masterVersion } from './masterData';
import { getChartNotes, type ChartDifficulty, CHART_DIFFICULTIES } from './chartSource';
import { deckDataRegionOf, deckLineOf } from './deckLine';
import { buildCompressedPayload, type CompressedPayload } from '../http/precompressed';

/**
 * 给 ournotes-deck 引擎的**缺失谱面 overlay**。
 *
 * 上游 deck-data 快照里的谱面是某个时间点的；当前主数据里新增的歌（MasterLiveMusicScore / MasterLiveMusic
 * 有、快照里没有对应 scoreId 的谱面）由这里即时补出：
 *   chart-site 的 nnnotes.live-score/1 谱面原数据（与谱面编辑器同一份 chartSource 缓存）
 *   → 转成 nnnotes.deck-data/1 的 chart 形状。
 *
 * nnnotes.live-score/1 已经包含音符 id / 操作类型 / 毫秒时间 / critical 标记 / 技能时刻 / fever 区间，
 * 这里只把操作类型 + critical 映射成游戏判定类型（NoteJudgementType）并整理成列式数组。
 * 注意：快照里已有的谱面绝不会被这里覆盖（Worker 只对缺失 scoreId 请求补齐）。
 */

export interface DeckChartOverlay {
    scoreId: number;
    durationMs: number;
    asset: { key: string; sha256: string };
    notes: {
        id: number[];
        op: number[];
        judgementType: number[];
        timeMs: number[];
    };
    skillEvents: { timeMs: number[] };
    fevers: { startMs: number[]; endMs: number[] };
}

export interface DeckChartOverlayPayload {
    format: 'tomori.deck-chart-overlay/1';
    server: Server;
    region: 'tw' | 'jp';
    dataVersion: string;
    charts: DeckChartOverlay[];
    musicLengthsMs: Record<string, number>;
}

export const MAX_DECK_CHART_IDS = 200;
const FETCH_CONCURRENCY = 8;

interface LiveScoreNote {
    id?: unknown;
    op?: unknown;
    timeMs?: unknown;
    critical?: unknown;
}

interface LiveScoreChart {
    notes?: unknown;
    skill?: unknown;
    fever?: unknown;
    source?: unknown;
    lastNoteTimeMs?: unknown;
}

/**
 * 操作类型 + critical → NoteJudgementType（对应游戏 MusicScoreNoteCreator / 快照里既有谱面逐音符实测的值）。
 */
export function judgementTypeOf(op: number, critical: boolean): number {
    if (op === 0 || op === 21) return op;
    if (op === 1) return critical ? 2 : 1;
    if (op === 20) return critical ? 15 : 10;
    if (op === 22) return 11;
    if (op === 40 || op === 41 || op === 42 || op === 102) return 5;
    if (op === 60 || op === 61 || op === 63 || op === 104 || op === 105 || op === 120) return 21;
    if (op === 62) return 22;
    if (op === 123) return 0;
    return 1;
}

function num(v: unknown, fallback = 0): number {
    const n = Number(v);
    return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function convertLiveScoreChart(scoreId: number, raw: LiveScoreChart): DeckChartOverlay {
    const rawNotes = Array.isArray(raw.notes) ? (raw.notes as LiveScoreNote[]) : [];
    if (!rawNotes.length) throw new Error(`chart ${scoreId}: no notes`);
    const id: number[] = [];
    const op: number[] = [];
    const judgementType: number[] = [];
    const timeMs: number[] = [];
    const seen = new Set<number>();
    let maxMs = 0;
    for (const n of rawNotes) {
        if (!n || typeof n !== 'object') continue;
        const nid = num(n.id, 0);
        const nop = num(n.op, -1);
        const ntime = num(n.timeMs, NaN);
        if (!Number.isFinite(nid) || nop < 0 || !Number.isFinite(ntime)) continue;
        if (seen.has(nid)) continue;
        seen.add(nid);
        id.push(nid);
        op.push(nop);
        judgementType.push(judgementTypeOf(nop, n.critical === true));
        timeMs.push(ntime);
        if (ntime > maxMs) maxMs = ntime;
    }
    if (!id.length) throw new Error(`chart ${scoreId}: no valid notes`);

    const skillTimes = (Array.isArray(raw.skill) ? (raw.skill as Array<{ timeMs?: unknown }>) : [])
        .map(s => (s && typeof s === 'object' ? num(s.timeMs, NaN) : NaN))
        .filter(t => Number.isFinite(t));
    const fevers = (Array.isArray(raw.fever) ? (raw.fever as Array<{ start?: { timeMs?: unknown }; end?: { timeMs?: unknown } }>) : [])
        .map(f => ({
            start: num(f?.start?.timeMs, NaN),
            end: num(f?.end?.timeMs, NaN),
        }))
        .filter(f => Number.isFinite(f.start) && Number.isFinite(f.end))
        .sort((a, b) => a.start - b.start);

    const source = raw.source && typeof raw.source === 'object' ? (raw.source as { key?: unknown }) : null;
    const lastNoteMs = typeof raw.lastNoteTimeMs === 'number' && Number.isFinite(raw.lastNoteTimeMs) ? raw.lastNoteTimeMs : maxMs;
    return {
        scoreId,
        durationMs: Math.max(0, Math.trunc(lastNoteMs)) + 1000,
        asset: { key: typeof source?.key === 'string' ? source.key : '', sha256: '' },
        notes: { id, op, judgementType, timeMs },
        skillEvents: { timeMs: skillTimes },
        fevers: {
            startMs: fevers.map(f => f.start),
            endMs: fevers.map(f => f.end),
        },
    };
}

export function parseScoreIdList(raw: unknown): number[] {
    if (typeof raw !== 'string' || !raw.trim()) return [];
    const out: number[] = [];
    const seen = new Set<number>();
    for (const part of raw.split(',')) {
        const t = part.trim();
        if (!/^[1-9]\d{0,11}$/.test(t)) continue;
        const id = Number(t);
        if (!Number.isSafeInteger(id)) continue;
        if (seen.has(id)) continue;
        seen.add(id);
        out.push(id);
        if (out.length >= MAX_DECK_CHART_IDS) break;
    }
    return out;
}

interface ScoreTarget {
    musicId: number;
    difficulty: ChartDifficulty;
}

const targetCache = new Map<string, Map<number, ScoreTarget>>();
const targetInflight = new Map<string, Promise<Map<number, ScoreTarget>>>();

async function scoreTargets(server: Server, version: string): Promise<Map<number, ScoreTarget>> {
    const key = `${server}|${version}`;
    const hit = targetCache.get(key);
    if (hit) return hit;
    const running = targetInflight.get(key);
    if (running) return running;
    const task = (async () => {
        const rows = await loadMasterTable(server, 'MasterLiveMusic');
        const out = new Map<number, ScoreTarget>();
        for (const row of rows) {
            const musicId = num(row.id, -1);
            if (musicId < 0) continue;
            const cols = ['easyID', 'normalID', 'hardID', 'expertID'] as const;
            cols.forEach((col, index) => {
                const scoreId = num(row[col], -1);
                if (scoreId > 0) out.set(scoreId, { musicId, difficulty: CHART_DIFFICULTIES[index]! });
            });
        }
        targetCache.delete(key);
        targetCache.set(key, out);
        while (targetCache.size > 8) {
            const oldest = targetCache.keys().next().value;
            if (oldest === undefined || oldest === key) break;
            targetCache.delete(oldest);
        }
        return out;
    })().finally(() => targetInflight.delete(key));
    targetInflight.set(key, task);
    return task;
}

const convertedCache = new Map<string, { at: number; value: DeckChartOverlay }>();
const convertedInflight = new Map<string, Promise<DeckChartOverlay | null>>();
const CONVERTED_CACHE_MAX = 512;
const CONVERTED_TTL_MS = 6 * 60 * 60 * 1000;

async function convertedChart(id: number, target: ScoreTarget): Promise<DeckChartOverlay | null> {
    const key = `${id}|${target.musicId}|${target.difficulty}`;
    const hit = convertedCache.get(key);
    if (hit && Date.now() - hit.at < CONVERTED_TTL_MS) return hit.value;
    const running = convertedInflight.get(key);
    if (running) return running;
    const task = (async () => {
        try {
            const raw = (await getChartNotes(target.musicId, target.difficulty)) as unknown as LiveScoreChart;
            const converted = convertLiveScoreChart(id, raw);
            convertedCache.delete(key);
            convertedCache.set(key, { at: Date.now(), value: converted });
            while (convertedCache.size > CONVERTED_CACHE_MAX) {
                const oldest = convertedCache.keys().next().value;
                if (oldest === undefined || oldest === key) break;
                convertedCache.delete(oldest);
            }
            return converted;
        } catch (e) {
            logger('deck', `谱面 overlay 转换失败 ${id}(${target.musicId}_${target.difficulty}): ${describeError(e)}`, 'warn');
            return null;
        }
    })().finally(() => convertedInflight.delete(key));
    convertedInflight.set(key, task);
    return task;
}

export async function getDeckChartOverlay(server: Server, scoreIds: readonly number[]): Promise<DeckChartOverlayPayload> {
    const line = deckLineOf(server);
    const region = deckDataRegionOf(line);
    let dataVersion = '';
    try {
        dataVersion = await masterVersion(server);
    } catch {
        /* 仅作标识 */
    }
    if (!scoreIds.length) {
        return { format: 'tomori.deck-chart-overlay/1', server, region, dataVersion, charts: [], musicLengthsMs: {} };
    }
    if (scoreIds.length > MAX_DECK_CHART_IDS) {
        throw AppError.validation(`ids 一次最多 ${MAX_DECK_CHART_IDS} 个`);
    }
    const targets = await scoreTargets(server, dataVersion);
    const charts: DeckChartOverlay[] = [];
    const musicLengthsMs: Record<string, number> = {};
    const work = scoreIds.map(id => ({ id, target: targets.get(id) }));

    for (let i = 0; i < work.length; i += FETCH_CONCURRENCY) {
        const batch = work.slice(i, i + FETCH_CONCURRENCY);
        const results = await Promise.all(
            batch.map(({ id, target }) => (target ? convertedChart(id, target) : Promise.resolve(null)))
        );
        for (const chart of results) {
            if (!chart) continue;
            charts.push(chart);
            musicLengthsMs[String(chart.scoreId)] = chart.durationMs;
        }
    }
    charts.sort((a, b) => a.scoreId - b.scoreId);
    return { format: 'tomori.deck-chart-overlay/1', server, region, dataVersion, charts, musicLengthsMs };
}

interface ChartOverlayResponseEntry {
    at: number;
    payload: CompressedPayload;
    bytes: number;
}
const responseCache = new Map<string, ChartOverlayResponseEntry>();
const responseInflight = new Map<string, Promise<ChartOverlayResponseEntry>>();
const RESPONSE_TTL_MS = 10 * 60 * 1000;
const RESPONSE_CACHE_MAX = 64;
const RESPONSE_CACHE_MAX_BYTES = 32 * 1024 * 1024;
let responseCacheBytes = 0;

/** 路由用：按（服 / 主数据版本 / 请求的 scoreId 集合）缓存序列化与压缩结果 */
export async function getDeckChartOverlayResponse(server: Server, scoreIds: readonly number[]): Promise<CompressedPayload> {
    let version = '';
    try {
        version = await masterVersion(server);
    } catch {
        /* 版本号拿不到也能构建 */
    }
    const key = `${server}|${version}|${[...scoreIds].sort((a, b) => a - b).join(',')}`;
    const hit = responseCache.get(key);
    if (hit && Date.now() - hit.at < RESPONSE_TTL_MS) return hit.payload;
    const running = responseInflight.get(key);
    if (running) return (await running).payload;
    const task = (async () => {
        const overlay = await getDeckChartOverlay(server, scoreIds);
        const json = JSON.stringify(overlay);
        const payload = await buildCompressedPayload(json, { brotli: json.length <= 2 * 1024 * 1024 });
        const entry: ChartOverlayResponseEntry = { at: Date.now(), payload, bytes: payload.json.length };
        const prev = responseCache.get(key);
        if (prev) {
            responseCacheBytes -= prev.bytes;
            responseCache.delete(key);
        }
        responseCache.set(key, entry);
        responseCacheBytes += entry.bytes;
        while (
            (responseCache.size > RESPONSE_CACHE_MAX || responseCacheBytes > RESPONSE_CACHE_MAX_BYTES) &&
            responseCache.size > 0
        ) {
            const oldest = responseCache.keys().next().value;
            if (oldest === undefined || oldest === key) break;
            const dropped = responseCache.get(oldest);
            if (dropped) responseCacheBytes -= dropped.bytes;
            responseCache.delete(oldest);
        }
        return entry;
    })().finally(() => responseInflight.delete(key));
    responseInflight.set(key, task);
    return (await task).payload;
}
