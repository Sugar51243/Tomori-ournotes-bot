/**
 * `nnnotes.live-score/1`（游戏谱面）→ Sonolus LevelData
 * —— 目标引擎：`haneoka-gakuen/sonolus-our-notes`（原生 Our Notes 引擎）。
 *
 * **来源**：移植自 `@haneoka/cassiopeia-plugin-sonolus` 的 `src/convert/chartToLevelData.ts`
 * （MPL-2.0，https://github.com/haneoka-gakuen/cassiopeia-plugin-sonolus ）—— 那份是这套
 * archetype 词表的权威映射，本文件按它逐条改写。
 *
 * **改了什么**：输入从该包的 `InternalChart`（SS 谱经 cassiopeia 归一化而来）换成我们手上的
 * `RawChart`。二者语义一一对应：我们谱面的 `op` 就是原生 `NoteOperateType`
 * （见 `web/client/src/types/chart.ts` 的 `OP_ENGINE_FIELDS`，与 cassiopeia 的枚举逐项相同），
 * 有 `lines`（noteIds/comboIds）和逐音符的 `critical/direction/lineEase/judgement/visible/tick`，
 * 所以不需要 SS→内部谱那一步归一化。另：不输出 Skill/Fever（新引擎没有这两个 archetype）。
 *
 * **连击数的准绳**：引擎按 **operateType 选 archetype**，archetype 决定计不计连击
 * （`IgnoredSlideTickNote` 不计，其余音符都计）。所以本文件**不看 `judgement` 字段**，
 * 与上游一致；我们的 `judgement` 与选型不符时由 `compat.ts` 报 warning。
 */

import { bpmSegments, type BpmSegment } from '../services/chartService';
import type { RawChart, RawLine, RawNote } from '../upstream/chartSource';
import { GUIDE_LINE_OPS, OP_SUPPORT, isJudgedOp, type CompatIssue } from './compat';

/** 引擎侧读的实体表（Sonolus LevelData） */
export interface LevelData {
    bgmOffset: number;
    entities: LevelDataEntity[];
}

export interface LevelDataEntity {
    archetype: string;
    name?: string;
    data: Array<{ name: string; value?: number; ref?: string }>;
}

export interface ChartToLevelDataResult {
    data: LevelData;
    issues: CompatIssue[];
    stats: {
        /** 每个 op 实际转换了多少个 */
        byOp: Record<number, number>;
        /** 生成的实体数（含 Initialization/Stage/SimLine 等骨架） */
        objects: number;
        /** 被跳过的音符（引擎里会丢） */
        skipped: number;
    };
}

// ---------------------------------------------------------------------------
// 原生枚举（FTLiveSimulator / cassiopeia，值不能改）
// ---------------------------------------------------------------------------

/** `NoteOperateType`：**我们谱面的 `op` 就是它** */
const OP = {
    Normal: 1,
    SlideBegin: 20,
    SlideConnection: 21,
    SlideEnd: 22,
    Flick: 40,
    SlideBeginFlick: 41,
    SlideEndFlick: 42,
    Trace: 60,
    SlideBeginTrace: 61,
    SlideEndTrace: 62,
    SlideConnectionTrace: 63,
    HiddenSlideBegin: 80,
    HiddenSlideEnd: 82,
    GuideBegin: 100,
    GuideBeginNormal: 101,
    GuideBeginFlick: 102,
    GuideEnd: 103,
    GuideBeginTrace: 104,
    GuideEndTrace: 105,
    Combo: 120,
    ComboSkip: 121,
    Hidden: 122,
} as const;

/** 只有这些 op 能单独出现（不在任何线上的滑条节点是坏数据） */
const STANDALONE_OPS = new Set<number>([
    OP.Normal,
    OP.Flick,
    OP.Trace,
    OP.GuideBegin,
    OP.GuideBeginNormal,
    OP.GuideBeginFlick,
    OP.GuideEnd,
    OP.GuideBeginTrace,
    OP.GuideEndTrace,
    OP.Combo,
    OP.ComboSkip,
    OP.Hidden,
]);

/** `NoteJudgementType`（谱面里的字符串 → 引擎要的数字） */
const JUDGEMENT_TYPE: Record<string, number> = {
    None: 0,
    Normal: 1,
    EasyNormal: 2,
    Flick: 5,
    SlideBegin: 10,
    SlideEnd: 11,
    SlideEndFlick: 12,
    SlideBeginEasy: 15,
    Trace: 21,
    SlideEndTrace: 22,
};

/** 谱面没写 `judgementType` 时按 op 兜底（取自客户端 `OP_ENGINE_FIELDS` 的实测值） */
const DEFAULT_JUDGEMENT_TYPE: Record<number, string> = {
    1: 'Normal',
    20: 'SlideBegin',
    21: 'Trace',
    22: 'SlideEnd',
    40: 'Flick',
    41: 'Flick',
    42: 'Flick',
    60: 'Trace',
    61: 'Trace',
    62: 'SlideEndTrace',
    63: 'Trace',
    80: 'Normal',
    82: 'Normal',
    100: 'Normal',
    101: 'Normal',
    102: 'Flick',
    103: 'Normal',
    104: 'Trace',
    105: 'Trace',
    120: 'Trace',
    121: 'Normal',
    122: 'Normal',
};

function nativeJudgementTypeOf(n: RawNote): number {
    const named = JUDGEMENT_TYPE[String(n.judgementType ?? '')];
    if (named !== undefined) return named;
    return JUDGEMENT_TYPE[DEFAULT_JUDGEMENT_TYPE[Number(n.op)]] ?? 0;
}

/** `NoteLineEaseType` */
const EASE = { Linear: 0, EaseIn: 1, EaseOut: 2 } as const;

const isFlick = (operateType: number) =>
    operateType === OP.Flick ||
    operateType === OP.SlideBeginFlick ||
    operateType === OP.SlideEndFlick ||
    operateType === OP.GuideBeginFlick;

const isTrace = (operateType: number) =>
    operateType === OP.Trace ||
    operateType === OP.SlideBeginTrace ||
    operateType === OP.SlideEndTrace ||
    operateType === OP.SlideConnectionTrace ||
    operateType === OP.GuideBeginTrace ||
    operateType === OP.GuideEndTrace;

/** 同时按下会连成 SimLine 的那几种（原生 `MusicScoreNoteCreator.IsPairNoteType`） */
const isPairNoteType = (operateType: number) =>
    operateType === OP.Normal ||
    operateType === OP.SlideBegin ||
    operateType === OP.SlideEnd ||
    operateType === OP.Flick ||
    operateType === OP.SlideBeginFlick ||
    operateType === OP.SlideEndFlick;

const isStart = (operateType: number) =>
    operateType === OP.SlideBegin ||
    operateType === OP.SlideBeginFlick ||
    operateType === OP.SlideBeginTrace ||
    operateType === OP.HiddenSlideBegin ||
    operateType === OP.GuideBegin ||
    operateType === OP.GuideBeginNormal ||
    operateType === OP.GuideBeginFlick ||
    operateType === OP.GuideBeginTrace;

const isEnd = (operateType: number) =>
    operateType === OP.SlideEnd ||
    operateType === OP.SlideEndFlick ||
    operateType === OP.SlideEndTrace ||
    operateType === OP.HiddenSlideEnd ||
    operateType === OP.GuideEnd ||
    operateType === OP.GuideEndTrace;

/** 同 beat 时排序用：起点在前、终点在后 */
const lineSortKey = (operateType: number) => (isStart(operateType) ? 0 : isEnd(operateType) ? 2 : 1);

// ---------------------------------------------------------------------------
// 我们的字段 → 原生字段
// ---------------------------------------------------------------------------

/** 我们谱面的 direction（Left/Right/Normal）→ `NoteDirection` */
function nativeDirectionOf(value: unknown): number {
    switch (String(value ?? 'Normal')) {
        case 'Left':
            return 1;
        case 'Right':
            return 2;
        default:
            return 0;
    }
}

/** `NoteDirection` → 引擎的 `FlickDirection`（只有划键会写进实体） */
const flickDirectionOf = (nativeDirection: number) => (nativeDirection === 1 ? -1 : nativeDirection === 2 ? 1 : 0);

/** 我们谱面的 lineEase → `NoteLineEaseType` */
function nativeEaseOf(value: unknown): number {
    switch (String(value ?? 'Linear')) {
        case 'EaseIn':
            return EASE.EaseIn;
        case 'EaseOut':
            return EASE.EaseOut;
        default:
            return EASE.Linear;
    }
}

/** `NoteLineEaseType` → 引擎 `EaseType`（照抄上游的符号：线性 0、EaseIn -1、EaseOut 1） */
const engineEaseOf = (ease: number) => (ease === EASE.EaseIn ? -1 : ease === EASE.EaseOut ? 1 : 0);

/**
 * 轨道坐标换算：我们的 `laneStartFloat/laneEndFloat` 是**半轨**（laneCount 24 → 引擎 12 轨），
 * 引擎舞台横向 ±6（`lane` = 中心，`size` = 半宽）。全幅音符（0..23）→ lane 0 / size 6。
 */
export function toEngineLane(
    laneStartFloat: number,
    laneEndFloat: number,
    laneCount: number
): { lane: number; size: number } {
    const count = laneCount > 0 ? laneCount : 24;
    const width = laneEndFloat - laneStartFloat + 1;
    const center = (laneStartFloat + laneEndFloat + 1) / 2;
    return { lane: (center / count) * 12 - 6, size: (width / count) * 6 };
}

/** 把 ms 时间换算成引擎 beat（与引擎按 #BPM_CHANGE 分段的换算互逆） */
export function makeBeatOfMs(bpm: BpmSegment[]): (ms: number) => number {
    const base = bpm[0];
    return (ms: number): number => {
        let beat = 0;
        for (let i = 0; i < bpm.length; i++) {
            const seg = bpm[i];
            const next = bpm[i + 1];
            const from = Math.max(seg.startTimeMs, base.startTimeMs);
            const limit = next ? next.startTimeMs : ms;
            const to = Math.min(ms, limit);
            if (to > from) beat += ((to - from) / 60000) * seg.bpm;
            if (ms <= limit) break;
        }
        return beat;
    };
}

// ---------------------------------------------------------------------------
// 转换
// ---------------------------------------------------------------------------

/** 一个音符在引擎眼里的全部样子 */
interface ResolvedNote {
    id: number;
    op: number;
    beat: number;
    tick: number;
    timeMs: number;
    /** 原生 24 轨坐标：左边界 + 宽度 */
    pos: number;
    nativeSize: number;
    lane: number;
    size: number;
    direction: number;
    judgementType: number;
    critical: boolean;
    visible: boolean;
    easeL: number;
    easeR: number;
    lineIds: number[];
    indexInLine: number | null;
}

/** 转换途中的中间实体：`data` 里数值直接写、实体引用留给第二遍解析 */
interface Intermediate {
    archetype: string;
    data: Record<string, number | Intermediate | undefined>;
    /** 同一时刻的多押（要连 SimLine） */
    sim: boolean;
    /** 只在拼 Connector 时用，不写进实体 */
    ease?: number;
    easeL?: number;
    easeR?: number;
}

/** 原样带上的原生字段（引擎的 `original*` 导入；它只用得上其中几个，其余是为了可回溯） */
function originalData(note: ResolvedNote): Intermediate['data'] {
    return {
        '#BEAT': note.beat,
        lane: note.lane,
        size: note.size,
        operateType: note.op,
        judgementType: note.judgementType,
        originalDirection: note.direction,
        originalTick: note.tick,
        originalTimeMs: note.timeMs,
        originalPos: note.pos,
        originalSize: note.nativeSize,
        originalCritical: note.critical ? 1 : 0,
        originalVisible: note.visible ? 1 : 0,
        originalLineId: note.lineIds[0] ?? -1,
        originalLineIndex: note.indexInLine ?? -1,
        originalEaseL: note.easeL,
        originalEaseR: note.easeR,
    };
}

function withEase(note: ResolvedNote): Pick<Intermediate, 'ease' | 'easeL' | 'easeR'> {
    return { ease: engineEaseOf(note.easeR), easeL: engineEaseOf(note.easeL), easeR: engineEaseOf(note.easeR) };
}

/** 不在任何线上的点：按 op 选平面原型 */
function flatArchetype(note: ResolvedNote): string {
    if (isFlick(note.op)) {
        if (isTrace(note.op)) return 'NormalTraceFlickNote';
        return 'NormalFlickNote';
    }
    if (isTrace(note.op)) return 'NormalTraceNote';

    // 强判定只改 tap：`critical` 照旧留在 originalData 里，但不为其它 op 选 PJS 那套 Critical 原型
    return note.critical && note.op === OP.Normal ? 'CriticalTapNote' : 'NormalTapNote';
}

function standalone(note: ResolvedNote): Intermediate {
    return {
        archetype: flatArchetype(note),
        data: {
            ...originalData(note),
            direction: isFlick(note.op) ? flickDirectionOf(note.direction) : undefined,
        },
        sim: isPairNoteType(note.op),
    };
}

/** 轨迹/隐藏的不判定点：引擎里连看不看得到都无所谓，但**不计连击** */
function ignored(note: ResolvedNote): Intermediate {
    return { archetype: 'IgnoredSlideTickNote', data: originalData(note), sim: false, ...withEase(note) };
}

/** guide 线里"判定但不显示"的点（op101/102/104/105，以及中继轨迹 op63） */
function guideJudgment(note: ResolvedNote, base: Intermediate['data']): Intermediate | undefined {
    switch (note.op) {
        case OP.GuideBeginNormal:
            return { archetype: 'NormalTapNote', data: base, sim: true };
        case OP.GuideBeginFlick:
            return {
                archetype: 'NormalFlickNote',
                data: { ...base, direction: flickDirectionOf(note.direction) },
                sim: true,
            };
        case OP.GuideBeginTrace:
        case OP.SlideConnectionTrace:
            return { archetype: 'NormalSlideTraceNote', data: base, sim: false };
        case OP.GuideEndTrace:
            return { archetype: 'NormalSlideEndTraceNote', data: base, sim: false };
        default:
            return undefined;
    }
}

interface LineNodeRecord {
    intermediate: Intermediate;
    /** 与 intermediate 同时生成的第二个实体（恰好在同一时刻判定） */
    judgment?: Intermediate;
    joint: boolean;
    attach: boolean;
    end: boolean;
}

function lineNode(line: { kind: 'long' | 'guide' }, note: ResolvedNote, index: number, count: number): LineNodeRecord {
    const first = index === 0;
    const last = index === count - 1;
    const base = originalData(note);

    if (line.kind === 'guide') {
        const topology = { intermediate: ignored(note), joint: true, attach: false, end: false };
        const judgment = guideJudgment(note, base);
        return judgment ? { ...topology, judgment } : topology;
    }

    // 不判定的点，落在线的哪个位置都一样：**保持不判定**。
    // 上游的 last 分支只挡了 `HiddenSlideEnd`，那是因为它的输入谱里路径点永远不会是尾点；
    // 我们的谱面经"跨线共享点去重"裁剪后，op121 这类点**会**落到尾上 ——
    // 按 last 分支会被当成 NormalSlideEndNote 白送一个连击（实测 100005/normal 因此 +4）。
    if (!isJudgedOp(note.op)) {
        return { intermediate: ignored(note), joint: true, attach: false, end: false };
    }

    if (first) {
        if (note.op === OP.HiddenSlideBegin) {
            return { intermediate: ignored(note), joint: true, attach: false, end: false };
        }
        const archetype =
            note.op === OP.SlideBeginFlick
                ? 'NormalFlickNote'
                : note.op === OP.SlideBeginTrace
                  ? 'NormalSlideTraceNote'
                  : note.critical && note.op === OP.SlideBegin
                    ? 'CriticalSlideStartNote'
                    : 'NormalSlideStartNote';
        return {
            intermediate: {
                archetype,
                data: {
                    ...base,
                    direction: note.op === OP.SlideBeginFlick ? flickDirectionOf(note.direction) : undefined,
                },
                sim: isPairNoteType(note.op),
                ...withEase(note),
            },
            joint: true,
            attach: false,
            end: false,
        };
    }

    if (last) {
        if (note.op === OP.HiddenSlideEnd) {
            return { intermediate: ignored(note), joint: true, attach: false, end: false };
        }
        const flick = note.op === OP.SlideEndFlick;
        const trace = note.op === OP.SlideEndTrace;
        // 上游注释：尾部的强判定不会把本来普通的滑条染黄，所以结尾一律用 Normal 原型
        const archetype = flick ? 'NormalSlideEndFlickNote' : trace ? 'NormalSlideEndTraceNote' : 'NormalSlideEndNote';
        return {
            intermediate: {
                archetype,
                data: { ...base, direction: flick ? flickDirectionOf(note.direction) : undefined },
                sim: isPairNoteType(note.op),
            },
            joint: true,
            attach: false,
            end: flick || !trace,
        };
    }

    switch (note.op) {
        case OP.Combo:
            // 路径点：计连击但不画（游戏里也是"判定但不显示"）
            return { intermediate: { archetype: 'HiddenSlideTickNote', data: base, sim: false }, joint: false, attach: true, end: false };
        case OP.ComboSkip:
        case OP.Hidden:
            return { intermediate: ignored(note), joint: true, attach: false, end: false };
        case OP.SlideConnectionTrace:
            return {
                intermediate: { archetype: 'NormalSlideTraceNote', data: base, sim: false, ...withEase(note) },
                joint: true,
                attach: false,
                end: false,
            };
        default:
            return {
                intermediate: { archetype: 'NormalSlideTickNote', data: base, sim: false, ...withEase(note) },
                joint: true,
                attach: false,
                end: false,
            };
    }
}

export function chartToLevelData(chart: RawChart): ChartToLevelDataResult {
    const issues: CompatIssue[] = [];
    const stats: ChartToLevelDataResult['stats'] = { byOp: {}, objects: 0, skipped: 0 };

    const bpm = bpmSegments(chart);
    if (!bpm.length) {
        issues.push({ level: 'error', message: '谱面没有可用的 BPM 段，转换不出引擎能跑的时间轴' });
        return { data: { bgmOffset: 0, entities: [] }, issues, stats };
    }
    const beatOfMs = makeBeatOfMs(bpm);
    const bgmOffset = bpm[0].startTimeMs / 1000;

    const notes = (chart.notes ?? []) as unknown as RawNote[];
    const laneCount = Number((chart as { laneCount?: number }).laneCount ?? 24) || 24;
    const byId = new Map<number, RawNote>();
    for (const n of notes) byId.set(Number(n.id), n);

    const lines = (chart.lines ?? []) as unknown as RawLine[];
    const lineIdsOf = new Map<number, number[]>();
    for (const line of lines) {
        for (const id of [...(line.noteIds ?? []), ...(line.comboIds ?? [])]) {
            const key = Number(id);
            const list = lineIdsOf.get(key) ?? [];
            if (!list.includes(line.lineId)) list.push(line.lineId);
            lineIdsOf.set(key, list);
        }
    }

    /** 判不判定只认 `judgement` 布尔值（`judgementType` 只是判定区形状），这里原样带着走 */
    const resolve = (n: RawNote, indexInLine: number | null): ResolvedNote => {
        const pos = Number(n.laneStartFloat ?? 0);
        const nativeSize = Number(n.laneEndFloat ?? n.laneStartFloat ?? 0) - pos + 1;
        const { lane, size } = toEngineLane(pos, pos + nativeSize - 1, laneCount);
        const beat = beatOfMs(Number(n.timeMs));
        return {
            id: Number(n.id),
            op: Number(n.op),
            beat,
            tick: typeof n.tick === 'number' && Number.isFinite(n.tick) ? n.tick : Math.round(beat * 480),
            timeMs: Number(n.timeMs),
            pos,
            nativeSize,
            lane,
            size,
            direction: nativeDirectionOf(n.direction),
            judgementType: nativeJudgementTypeOf(n),
            critical: n.critical === true,
            visible: n.visible !== false,
            easeL: nativeEaseOf(n.lineEase),
            easeR: nativeEaseOf(n.lineEaseR ?? n.lineEase),
            lineIds: lineIdsOf.get(Number(n.id)) ?? [],
            indexInLine,
        };
    };

    // ---- 实体表：先收集中间态，再统一解析引用 ----
    const entities: LevelDataEntity[] = [];
    const intermediates: Intermediate[] = [];
    const refs = new Map<Intermediate, string>();
    const materialized = new Map<Intermediate, LevelDataEntity>();
    let refId = 0;

    const getRef = (intermediate: Intermediate): string => {
        let ref = refs.get(intermediate);
        if (ref) return ref;
        ref = (refId++).toString(36);
        refs.set(intermediate, ref);
        const entity = materialized.get(intermediate);
        if (entity) entity.name = ref;
        return ref;
    };

    const append = (intermediate: Intermediate): void => {
        const entity: LevelDataEntity = { archetype: intermediate.archetype, data: [] };
        if (intermediate.sim) simGroups.collect(intermediate);
        materialized.set(intermediate, entity);
        intermediates.push(intermediate);
        entities.push(entity);
    };

    /** 同一 (beat, tick) 的判定点连成 SimLine */
    const simGroups = {
        map: new Map<string, Intermediate[]>(),
        collect(intermediate: Intermediate) {
            const beat = intermediate.data['#BEAT'];
            if (typeof beat !== 'number') return;
            const tick = intermediate.data.originalTick;
            const key = `${beat}:${typeof tick === 'number' ? tick : 0}`;
            const list = this.map.get(key) ?? [];
            list.push(intermediate);
            this.map.set(key, list);
        },
    };

    const countOp = (op: number) => {
        stats.byOp[op] = (stats.byOp[op] ?? 0) + 1;
    };

    // ---- 骨架 ----
    append({ archetype: 'Initialization', data: {}, sim: false });
    append({ archetype: 'Stage', data: {}, sim: false });
    // BPM 分段：beat 与音符用同一套换算，两边互逆才不会歪
    for (const seg of bpm) {
        append({ archetype: '#BPM_CHANGE', data: { '#BEAT': beatOfMs(seg.startTimeMs), '#BPM': seg.bpm }, sim: false });
    }

    // ---- 不在任何线上的音符 ----
    for (const n of notes) {
        const id = Number(n.id);
        if (lineIdsOf.has(id)) continue;
        const op = Number(n.op);
        const note = resolve(n, null);

        if (n.judgement === false) {
            // 不判定的散点（op100/103、op122 等）：引擎里给一个"看不见也不计连击"的点，
            // 观感与游戏一致，连击数也不会被凭空加出来
            countOp(op);
            append(ignored(note));
            continue;
        }

        if (!STANDALONE_OPS.has(op)) {
            stats.skipped++;
            issues.push({
                level: 'error',
                message: `音符 #${id}（op${op}）是长条节点但没挂在任何长条线上，Sonolus 里会被跳过（连击数会变）`,
                noteIds: [id],
            });
            continue;
        }

        countOp(op);
        append(standalone(note));
    }

    // ---- 滑条线 / 引导线 ----
    /**
     * 音符 id → 已生成的实体。
     *
     * **跨线共享的节点只生成一个实体**（引擎里一个音符就是一个 note），两条线的 connector
     * 都引用它 —— 官方谱表达分叉/汇聚正是这个写法（`尾+尾`/`首+首` 共用一个端点），
     * 引擎侧没有"线"的概念，一个 note 被几条 connector 当 head/tail/start 引用完全合法。
     * 以前这里是「按 id 去重、把共享点从第二条线里丢掉」，结果第二条线的带子不经过那个点，
     * 形状就错了（官方镜像谱里有 249 行被这样悄悄丢了尾节点）。
     */
    const emittedEntities = new Map<number, Intermediate>();
    /** 被多条线共用的**终点**（汇聚点）：引擎里收尾判定只能绑一条线的起点，攒起来整份谱报一次 */
    const sharedEnds: number[] = [];

    for (const line of lines) {
        const points = [...(line.noteIds ?? []), ...(line.comboIds ?? [])]
            .map(id => byId.get(Number(id)))
            .filter((n): n is RawNote => !!n)
            .map(n => resolve(n, null));

        // 同 beat 时起点在前、终点在后（上游的 lineSortKey），再按 id 稳定排序
        points.sort(
            (a, b) => a.beat - b.beat || lineSortKey(a.op) - lineSortKey(b.op) || a.id - b.id
        );

        if (points.length < 2) {
            stats.skipped += points.length;
            issues.push({
                level: 'warn',
                message: `长条线 #${line.lineId} 的有效点不足 2 个，引擎里连不成长条（这些点会被跳过）`,
                noteIds: points.map(p => p.id),
            });
            continue;
        }

        // 首点落在 Guide 族 = 引导线：整条不判定，只有 101/102/104/105/63 这几种会另外生成判定点
        const kind: 'long' | 'guide' = GUIDE_LINE_OPS.has(points[0].op) ? 'guide' : 'long';

        /** 这条线里有哪几个点是复用前面线的实体（单值字段要"先到先得"，别再写第二遍） */
        const reusedFlags: boolean[] = [];
        const records = points.map((p, i) => {
            p.indexInLine = i;
            const record = lineNode({ kind }, p, i, points.length);
            const existing = emittedEntities.get(p.id);
            reusedFlags.push(!!existing);
            if (existing) {
                // 复用同一个实体对象：connector 的 head/tail 引用它时就会指到同一个 note
                record.intermediate = existing;
                record.judgment = undefined; // 判定实体也只该有一份，不然连击会多算
            } else {
                emittedEntities.set(p.id, record.intermediate);
                countOp(p.op);
            }
            return record;
        });
        const cis = records.map(r => r.intermediate);
        const joints = records.filter(r => r.joint).map(r => r.intermediate);

        const start = cis[0];
        const end = cis[cis.length - 1];
        // connector 的引用必须与真实的起点原型对得上：
        // 强判定的**尾**不会把本来普通的滑条变成黄色（上游注释）
        const criticalStart = start.archetype === 'CriticalSlideStartNote';

        const connectors: Intermediate[] = [];
        for (let i = 1; i < joints.length; i++) {
            const head = joints[i - 1];
            const tail = joints[i];
            connectors.push({
                archetype:
                    kind === 'long'
                        ? criticalStart
                            ? 'CriticalActiveSlideConnector'
                            : 'NormalActiveSlideConnector'
                        : criticalStart
                          ? 'CriticalSlideConnector'
                          : 'NormalSlideConnector',
                data: {
                    start,
                    end,
                    head,
                    tail,
                    ease: head.ease ?? 0,
                    easeL: head.easeL ?? head.ease ?? 0,
                    easeR: head.easeR ?? head.ease ?? 0,
                },
                sim: false,
            });
        }

        for (const [index, record] of records.entries()) {
            // 复用来的实体不重复 append，也不再改它的单值字段（attach / slide 先到先得，
            // 换了会让第一条线的挂点/收尾判定指到第二条线的 connector 上）
            if (reusedFlags[index]) {
                if (record.end && connectors.length) sharedEnds.push(points[index].id);
                continue;
            }
            if (record.attach) {
                // 挂点：贴到它前面那一段 connector 上（引擎由此插值出它当时的 lane/size）
                const nextJoint = records.findIndex((candidate, i) => i > index && candidate.joint);
                const connectorIndex = Math.max(
                    0,
                    records.slice(0, nextJoint).filter(candidate => candidate.joint).length - 1
                );
                record.intermediate.data.attach = connectors[connectorIndex];
            }
            if (record.end && connectors.length) record.intermediate.data.slide = connectors[connectors.length - 1];
            append(record.intermediate);
            if (record.judgment) append(record.judgment);
        }
        for (const connector of connectors) append(connector);
    }

    if (sharedEnds.length) {
        issues.push({
            level: 'warn',
            message:
                `有 ${sharedEnds.length} 个汇聚点被多条长条线共用（分叉/汇聚的形状）：` +
                `引擎里这些点的收尾判定跟着第一条线走 —— 两条线同刻起手时没有影响，实测听了没问题就可以忽略`,
            noteIds: sharedEnds,
        });
    }

    // ---- 多押连成 SimLine ----
    for (const group of simGroups.map.values()) {
        for (let i = 1; i < group.length; i++) {
            append({ archetype: 'SimLine', data: { a: group[i - 1], b: group[i] }, sim: false });
        }
    }

    // ---- 引用解析：数值直接写，中间态换成 ref ----
    for (const [index, intermediate] of intermediates.entries()) {
        const entity = entities[index];
        if (!entity.name) entity.name = getRef(intermediate);
        for (const [name, value] of Object.entries(intermediate.data)) {
            if (value === undefined) continue;
            entity.data.push(typeof value === 'number' ? { name, value } : { name, ref: getRef(value) });
        }
    }

    stats.objects = entities.length;

    const unsupportedOps = Object.keys(stats.byOp).filter(op => OP_SUPPORT[Number(op)]?.level === 'unsupported');
    if (unsupportedOps.length) {
        issues.push({
            level: 'error',
            message: `谱面含引擎表达不了的写法（op ${unsupportedOps.join('、')}），Sonolus 版本会缺判定/变形`,
        });
    }

    return { data: { bgmOffset, entities }, issues, stats };
}
