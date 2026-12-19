import { CHART_FORMAT, isComboOp, OP_ENGINE_FIELDS, opOf, type RawChart, type RawLine, type RawNote } from '@/types/chart';
import {
    applyTick,
    barAtTick,
    bpmSegments,
    comboNoteId,
    lineKindOf,
    msAtTick,
    noteTick,
    sigSegments,
    syncDerived,
    tickOfBarFrac,
    type BpmSeg,
    type SigSeg,
} from '@/components/editor/chartMath';

/**
 * 与 haneoka 谱面编辑器（https://haneoka.org/zh-CN/chart-editor/create/）的文件互通。
 *
 * 格式出自 haneoka 前端（`public-songs.js` 的 project / ss 编解码）：
 *  - **Haneoka 工程**（默认「Haneoka 工程」）：{ version: 1, resolution: 480, laneBasis: 24,
 *    meta, audioOffset, tempos, meters, timeScales, singles, lines, markers, extensions }
 *    —— tick 以 480/拍 计（与本站 nnnotes 的 tick 相同）；lane/size 是左边界 + 宽度（单位=轨）。
 *  - **Our Notes / SS**：{ meta:{version}, score:{ events:{bpm,sig,skill,fever,call}, notes } }。
 *
 * 两边的语义对应（对照 haneoka 导出的 Odd Dice 工程验证过）：
 *  - 本站 Normal/SlideBegin/SlideConnection/SlideEnd → tap
 *  - Flick / SlideBeginFlick / SlideEndFlick → flick（direction：Normal→up）
 *  - Trace / SlideBeginTrace / SlideConnectionTrace / SlideEndTrace → trace
 *  - Hidden(122) / HiddenSlideBegin(80) / HiddenSlideEnd(82) / GuideBegin(100) / GuideEnd(103)
 *    → 隐藏线点（tap + visible:false）
 *  - GuideBeginNormal(101) / GuideBeginFlick(102) → haneoka 里是「可见判定单键 + 隐藏线点」两颗
 *  - Combo(120) / ComboSkip(121) → haneoka 工程不保存路径点（它的引擎按线点自行生成），导出时丢掉；
 *    反向导入时按官方谱的规律（1/8 拍 = 240 tick 网格、避开可见节点）重建 op120。
 *  - lineEase：本站 EaseIn ↔ haneoka out、EaseOut ↔ haneoka in（haneoka 的 in/out 命名方向相反）。
 */

export interface HaneokaMeta {
    title: string;
    artist: string;
    charter: string;
    difficulty: string;
    level: string;
    source?: string;
    extra?: Record<string, unknown>;
}

export type HaneokaEase = 'linear' | 'in' | 'out';
export type HaneokaDirection = 'none' | 'left' | 'up' | 'right';

export interface HaneokaPoint {
    id: string;
    tick: number;
    lane: number | 'auto';
    size: number;
    type: 'tap' | 'flick' | 'trace';
    critical: boolean;
    direction: HaneokaDirection;
    visible: boolean;
    ease?: { left: HaneokaEase; right: HaneokaEase };
    autoSize?: boolean;
    resolvedLane?: number;
    resolvedSize?: number;
}

export interface HaneokaLine {
    id: string;
    kind: 'long' | 'guide';
    critical?: boolean;
    points: HaneokaPoint[];
}

export interface HaneokaProject {
    version: 1;
    resolution: 480;
    laneBasis: number;
    meta: HaneokaMeta;
    audioOffset: number;
    tempos: Array<{ id: string; tick: number; bpm: number }>;
    meters: Array<{ id: string; tick: number; numerator: number; denominator: number }>;
    timeScales: Array<{ id: string; tick: number; scale: number }>;
    singles: HaneokaPoint[];
    lines: HaneokaLine[];
    markers: {
        skill: number[];
        fever: Array<[number, number]>;
        call: Array<{ tick: number; timing: number[] }>;
    };
    extensions: Record<string, unknown>;
    sourceOrder?: string[];
}

export interface ChartExportMeta {
    title: string;
    artist: string;
    charter: string;
    difficulty: string;
    level: string;
}

export type ChartImportFormat = 'haneoka-project' | 'haneoka-ss' | 'nnnotes';

export interface ChartImportResult {
    format: ChartImportFormat;
    chart: RawChart;
    meta?: Partial<ChartExportMeta>;
    warnings: string[];
}

const RESOLUTION = 480;
const LANE_COUNT = 24;
const COMBO_GRID = 240; // 1/8 拍（官方 Our Notes 长条路径点网格）
const EPS = 1e-6;

// ============================================================
// 本站 nnnotes → Haneoka 工程 / SS
// ============================================================

function dirOf(n: { direction?: string }): HaneokaDirection {
    if (n.direction === 'Left') return 'left';
    if (n.direction === 'Right') return 'right';
    return 'none';
}

function mapEaseOut(raw: unknown): HaneokaEase {
    const s = String(raw ?? 'Linear').toLowerCase();
    if (s === 'easein' || s === 'in') return 'out';
    if (s === 'easeout' || s === 'out') return 'in';
    return 'linear';
}

function mapEaseIn(h: unknown): string {
    if (h === 'in') return 'EaseOut';
    if (h === 'out') return 'EaseIn';
    return 'Linear';
}

/** 线点上的操作码 → haneoka 线点字段（visible / type / direction） */
function linePointShapeOf(n: RawNote): { type: HaneokaPoint['type']; direction: HaneokaDirection; visible: boolean } {
    switch (n.op) {
        case 40:
        case 41:
        case 42:
            return { type: 'flick', direction: dirOf(n) === 'none' ? 'up' : dirOf(n), visible: true };
        case 60:
        case 61:
        case 62:
        case 63:
        case 104:
        case 105:
            return { type: 'trace', direction: 'none', visible: true };
        case 80:
        case 82:
        case 100:
        case 103:
        case 101:
        case 102:
        case 122:
            // 隐藏顶点 / 引导端点 / 101·102 的隐藏线点副本
            return { type: 'tap', direction: 'none', visible: false };
        default:
            // Normal / SlideBegin / SlideConnection / SlideEnd
            return { type: 'tap', direction: 'none', visible: true };
    }
}

/** 独立单键（不在任何线里）→ haneoka single 字段 */
function singleShapeOf(n: RawNote): { type: HaneokaPoint['type']; direction: HaneokaDirection; visible: boolean } {
    if (n.op === 101) return { type: 'tap', direction: 'none', visible: true };
    if (n.op === 102) {
        const d = dirOf(n);
        return { type: 'flick', direction: d === 'none' ? 'up' : d, visible: true };
    }
    if (n.op === 40 || n.op === 41 || n.op === 42) {
        const d = dirOf(n);
        return { type: 'flick', direction: d === 'none' ? 'up' : d, visible: true };
    }
    if (n.op === 60 || n.op === 61 || n.op === 62 || n.op === 63 || n.op === 104 || n.op === 105) {
        return { type: 'trace', direction: 'none', visible: true };
    }
    if (n.op === 80 || n.op === 82 || n.op === 100 || n.op === 103 || n.op === 122) {
        return { type: 'tap', direction: 'none', visible: false };
    }
    return { type: 'tap', direction: 'none', visible: true };
}

function rawTickOf(n: RawNote, sig: SigSeg[]): number {
    const t = typeof n.tick === 'number' && Number.isFinite(n.tick) ? n.tick : noteTick(n, sig);
    return Math.max(0, Math.round(t));
}

function tickAtMs(ms: number, bpm: BpmSeg[]): number {
    let seg = bpm[0];
    for (const s of bpm) {
        if (msAtTick(s.startTick, bpm) <= ms) seg = s;
        else break;
    }
    return seg.startTick + ((ms - seg.startTimeMs) * (seg.bpm * 480)) / 60000;
}

function markerTick(item: unknown, sig: SigSeg[], bpm: BpmSeg[]): number | null {
    if (!item || typeof item !== 'object') return null;
    const o = item as Record<string, unknown>;
    const bar = Number(o.bar);
    const rhythm = Number(o.rhythm);
    const ru = Number(o.rhythmicUnit);
    if (Number.isFinite(bar) && Number.isFinite(rhythm) && Number.isFinite(ru) && ru > 0) {
        return Math.max(0, Math.round(tickOfBarFrac(bar, rhythm / ru, sig)));
    }
    const ms = Number(o.timeMs);
    if (Number.isFinite(ms)) return Math.max(0, Math.round(tickAtMs(ms, bpm)));
    return null;
}

function sanitizeTick(tick: number, fallback = 0): number {
    return Number.isFinite(tick) ? Math.max(0, Math.round(tick)) : fallback;
}

/**
 * 本站谱面 → Haneoka 工程对象（haneoka 编辑器「从本地载入」可直接识别）。
 */
export function toHaneokaProject(chart: RawChart, meta: ChartExportMeta): HaneokaProject {
    const sig = sigSegments(chart);
    const bpm = bpmSegments(chart);
    const notes = chart.notes ?? [];
    const byId = new Map<number, RawNote>();
    for (const n of notes) byId.set(n.id, n);

    // ---- tempos ----
    const tempoMap = new Map<number, number>();
    for (const seg of bpm) {
        const tick = sanitizeTick(seg.startTick);
        // 官方谱的变速 BPM 常是 float32（165.98500061035156），haneoka 数据保留三位小数
        if (!tempoMap.has(tick)) tempoMap.set(tick, Math.round((Number(seg.bpm) || 120) * 1000) / 1000);
    }
    if (!tempoMap.has(0)) tempoMap.set(0, tempoMap.values().next().value ?? 120);
    const tempos = [...tempoMap.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([tick, v], i) => ({ id: `tempo-${i}`, tick, bpm: v }));

    // ---- meters ----
    const meterMap = new Map<number, { numerator: number; denominator: number }>();
    for (const seg of sig) {
        const tick = sanitizeTick(seg.startTick);
        const numerator = Math.max(1, Math.round(Number(seg.numerator) || 4));
        let denominator = Math.max(1, Math.round(Number(seg.denominator) || 4));
        // haneoka 要求分母是 2 的幂
        const pow = Math.round(Math.log2(denominator));
        if (2 ** pow !== denominator) denominator = 2 ** Math.max(0, Math.round(pow));
        if (!meterMap.has(tick)) meterMap.set(tick, { numerator, denominator });
    }
    if (!meterMap.has(0)) meterMap.set(0, { numerator: 4, denominator: 4 });
    const meters = [...meterMap.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([tick, m], i) => ({ id: `meter-${i}`, tick, ...m }));

    // ---- 线 & 单键 ----
    const singles: HaneokaPoint[] = [];
    const lines: HaneokaLine[] = [];
    const lineNodeIds = new Set<number>();
    let singleSeq = 0;
    let lineSeq = 0;

    const makePointBase = (n: RawNote) => ({
        tick: rawTickOf(n, sig),
        lane: Number(n.laneStartFloat) || 0,
        size: Math.max(0.05, (Number(n.laneEndFloat) || 0) - (Number(n.laneStartFloat) || 0) + 1),
        critical: !!n.critical,
    });

    for (const line of chart.lines ?? []) {
        const nodes = (line.noteIds ?? [])
            .map(id => byId.get(id))
            .filter((n): n is RawNote => !!n && !isComboOp(n.op))
            .sort((a, b) => rawTickOf(a, sig) - rawTickOf(b, sig) || a.id - b.id);
        if (nodes.length < 2) continue;
        const kind: 'long' | 'guide' = lineKindOf(line, notes) === 'guide' ? 'guide' : 'long';
        const lineId = `line-${++lineSeq}`;
        const points: HaneokaPoint[] = nodes.map((n, i) => {
            const shape = linePointShapeOf(n);
            const base = makePointBase(n);
            lineNodeIds.add(n.id);
            return {
                id: `${lineId}-p${i + 1}`,
                tick: base.tick,
                lane: base.lane,
                size: base.size,
                type: shape.type,
                critical: base.critical,
                direction: shape.direction,
                visible: shape.visible,
                ease: { left: mapEaseOut(n.lineEase), right: mapEaseOut(n.lineEaseR ?? n.lineEase) },
            };
        });
        lines.push({ id: lineId, kind, points });
    }

    for (const n of notes) {
        if (isComboOp(n.op)) continue;
        const inLine = lineNodeIds.has(n.id);
        // 101 / 102：既是判定键又是隐藏线点 —— haneoka 官方导出的写法是「可见单键 + 隐藏线点」各一颗
        if (inLine && n.op !== 101 && n.op !== 102) continue;
        const shape = singleShapeOf(n);
        const base = makePointBase(n);
        singles.push({
            id: `single-${++singleSeq}`,
            tick: base.tick,
            lane: base.lane,
            size: base.size,
            type: shape.type,
            critical: base.critical,
            direction: shape.direction,
            visible: shape.visible,
        });
    }
    singles.sort((a, b) => a.tick - b.tick || a.id.localeCompare(b.id));

    // ---- markers ----
    const skill: number[] = [];
    if (Array.isArray(chart.skill)) {
        for (const s of chart.skill) {
            const t = markerTick(s, sig, bpm);
            if (t !== null) skill.push(t);
        }
    }
    const fever: Array<[number, number]> = [];
    if (Array.isArray(chart.fever)) {
        for (const f of chart.fever) {
            const a = markerTick((f as { start?: unknown })?.start, sig, bpm);
            const b = markerTick((f as { end?: unknown })?.end, sig, bpm);
            if (a !== null && b !== null) fever.push([Math.min(a, b), Math.max(a, b)]);
        }
    }
    const call: Array<{ tick: number; timing: number[] }> = [];
    if (Array.isArray(chart.call)) {
        for (const c of chart.call) {
            const t = markerTick(c, sig, bpm);
            if (t === null) continue;
            const o = c as { rhythms?: unknown; timing?: unknown };
            const arr = Array.isArray(o.rhythms) ? o.rhythms : Array.isArray(o.timing) ? o.timing : [];
            call.push({ tick: t, timing: arr.map(Number).filter(Number.isFinite) });
        }
    }

    const audioOffset = Number.isFinite(bpm[0]?.startTimeMs) ? (bpm[0].startTimeMs as number) / 1000 : 0;

    return {
        version: 1,
        resolution: RESOLUTION,
        laneBasis: LANE_COUNT,
        meta: {
            title: String(meta.title ?? ''),
            artist: String(meta.artist ?? ''),
            charter: String(meta.charter ?? ''),
            difficulty: String(meta.difficulty ?? ''),
            level: String(meta.level ?? ''),
            source: 'tomori-web',
            extra: { sourceFormat: CHART_FORMAT },
        },
        audioOffset,
        tempos,
        meters,
        timeScales: [],
        singles,
        lines,
        markers: { skill, fever, call },
        extensions: { tomori: { generator: 'tomori-web', sourceFormat: CHART_FORMAT } },
    };
}

/** Haneoka 工程对象 → Our Notes / SS 交换格式（haneoka 的 serializer 同款结构） */
export function projectToHaneokaSS(project: HaneokaProject): Record<string, unknown> {
    const scale = 24 / project.laneBasis;
    const dirForSS = (p: HaneokaPoint): string | undefined => {
        if (p.direction === 'left' || p.direction === 'right') return p.direction;
        if (p.direction === 'up' && p.type === 'trace') return 'up';
        return undefined;
    };
    const easeForSS = (p: HaneokaPoint): unknown => {
        const e = p.ease ?? { left: 'linear', right: 'linear' };
        return e.left === e.right ? e.left : [e.left, e.right];
    };
    const encodePoint = (p: HaneokaPoint, withEase: boolean): Record<string, unknown> => {
        const obj: Record<string, unknown> = {
            t: p.tick,
            pos: p.lane === 'auto' ? 'auto' : p.lane * scale,
            size: p.size * scale,
        };
        if (p.type !== 'tap') obj.type = p.type;
        if (p.critical) obj.crit = true;
        const dir = dirForSS(p);
        if (dir) obj.dir = dir;
        if (!p.visible) obj.visible = false;
        if (withEase) obj.ease = easeForSS(p);
        return obj;
    };
    const notes: Record<string, unknown>[] = [
        ...project.singles.map(s => encodePoint(s, false)),
        ...project.lines.map(l => ({
            type: l.kind,
            ...(l.critical ? { crit: true } : {}),
            node: l.points.map(p => encodePoint(p, true)),
        })),
    ];
    return {
        meta: { version: 1 },
        score: {
            events: {
                bpm: project.tempos.map(t => ({ t: t.tick, bpm: t.bpm })),
                sig: project.meters.map(m => ({ t: m.tick, sig: [m.numerator, m.denominator] })),
                skill: [...project.markers.skill],
                fever: project.markers.fever.map(([a, b]) => [a, b]),
                call: project.markers.call.map(c => ({ t: c.tick, timing: [...c.timing] })),
            },
            notes,
        },
    };
}

// ============================================================
// haneoka 文件 → 本站 nnnotes
// ============================================================

const VALID_NOTE_TYPES = new Set(['tap', 'flick', 'trace']);
const VALID_DIRS = new Set(['none', 'left', 'up', 'right']);
const VALID_EASES = new Set(['linear', 'in', 'out']);

function normType(v: unknown): 'tap' | 'flick' | 'trace' {
    return v === 'flick' || v === 'trace' ? v : 'tap';
}
function normDir(v: unknown): HaneokaDirection {
    return typeof v === 'string' && VALID_DIRS.has(v) ? (v as HaneokaDirection) : 'none';
}
function normEase(v: unknown): HaneokaEase {
    return typeof v === 'string' && VALID_EASES.has(v) ? (v as HaneokaEase) : 'linear';
}
function normEasePair(v: unknown, fallback?: unknown): { left: HaneokaEase; right: HaneokaEase } {
    if (Array.isArray(v)) return { left: normEase(v[0]), right: normEase(v[1] ?? v[0]) };
    if (v !== undefined) {
        const e = normEase(v);
        return { left: e, right: e };
    }
    const e = normEase(fallback);
    return { left: e, right: e };
}

function easeValue(ease: HaneokaEase, t: number): number {
    if (ease === 'in') return t * t;
    if (ease === 'out') return (2 - t) * t;
    return t;
}

interface ResolvedPoint {
    tick: number;
    lane: number;
    size: number;
    type: 'tap' | 'flick' | 'trace';
    direction: HaneokaDirection;
    visible: boolean;
    critical: boolean;
    easeL: HaneokaEase;
    easeR: HaneokaEase;
}

/** 解析线点（含 haneoka 的 auto lane 插值规则：oe/Bt/Pt） */
function resolveLinePoints(points: HaneokaPoint[], warnings: string[], lineLabel: string): ResolvedPoint[] {
    const raw = points.map(p => ({
        tick: sanitizeTick(Number(p?.tick)),
        lane: p?.lane === 'auto' ? ('auto' as const) : Number.isFinite(Number(p?.lane)) ? Number(p.lane) : 0,
        size: Number.isFinite(Number(p?.size)) ? Math.max(0, Number(p.size)) : 6,
        type: normType(p?.type),
        direction: normDir(p?.direction),
        visible: p?.visible !== false,
        critical: p?.critical === true,
        ease: p?.ease ?? { left: 'linear' as HaneokaEase, right: 'linear' as HaneokaEase },
        autoSize: p?.autoSize === true,
        resolvedLane: Number(p?.resolvedLane),
        resolvedSize: Number(p?.resolvedSize),
    }));
    raw.sort((a, b) => a.tick - b.tick);
    const out: ResolvedPoint[] = [];
    for (let idx = 0; idx < raw.length; idx++) {
        const p = raw[idx];
        let lane: number;
        let size: number;
        if (p.lane !== 'auto') {
            lane = p.lane;
            size = p.size;
        } else {
            let l = idx - 1;
            while (l >= 0 && raw[l].lane === 'auto') l -= 1;
            let r = idx + 1;
            while (r < raw.length && raw[r].lane === 'auto') r += 1;
            const a = l >= 0 ? raw[l] : undefined;
            const b = r < raw.length ? raw[r] : undefined;
            if (!a && !b) {
                lane = Number.isFinite(p.resolvedLane) ? p.resolvedLane : 0;
                size = p.autoSize && Number.isFinite(p.resolvedSize) ? p.resolvedSize : p.size;
            } else if (!a && b) {
                lane = b.lane as number;
                size = p.autoSize ? b.size : p.size;
            } else if (!b && a) {
                lane = a.lane as number;
                size = p.autoSize ? a.size : p.size;
            } else {
                const aLane = a!.lane as number;
                const bLane = b!.lane as number;
                const dt = b!.tick - a!.tick;
                const t = dt === 0 ? 0 : Math.min(1, Math.max(0, (p.tick - a!.tick) / dt));
                const fL = easeValue(normEase(a!.ease?.left), t);
                const fR = easeValue(normEase(a!.ease?.right), t);
                const left = aLane + (bLane - aLane) * fL;
                const aRight = aLane + a!.size;
                const bRight = bLane + b!.size;
                const right = aRight + (bRight - aRight) * fR;
                lane = left;
                size = Math.max(0, right - left);
            }
            if (!Number.isFinite(lane) || !Number.isFinite(size)) {
                warnings.push(`${lineLabel} 有无法解析的自动轨道点，按 0 轨处理`);
                lane = Number.isFinite(lane) ? lane : 0;
                size = Number.isFinite(size) ? size : 6;
            }
        }
        out.push({
            tick: p.tick,
            lane,
            size,
            type: p.type,
            direction: p.direction,
            visible: p.visible,
            critical: p.critical,
            easeL: normEase(p.ease?.left),
            easeR: normEase(p.ease?.right),
        });
    }
    return out;
}

/** 某 tick 处的轨道/宽度（按前后线点的 ease 曲线插值；与 haneoka 线几何同口径） */
function geometryAtTick(points: ResolvedPoint[], tick: number): { lane: number; size: number } | null {
    if (!points.length) return null;
    for (const p of points) {
        if (Math.abs(p.tick - tick) < EPS) return { lane: p.lane, size: p.size };
    }
    for (let i = 0; i < points.length - 1; i++) {
        const a = points[i];
        const b = points[i + 1];
        if (tick > a.tick && tick < b.tick) {
            const t = (tick - a.tick) / (b.tick - a.tick);
            const fL = easeValue(a.easeL, t);
            const fR = easeValue(a.easeR, t);
            const left = a.lane + (b.lane - a.lane) * fL;
            const aR = a.lane + a.size;
            const bR = b.lane + b.size;
            const right = aR + (bR - aR) * fR;
            return { lane: left, size: Math.max(0, right - left) };
        }
    }
    return null;
}

function makeRawChart(): RawChart {
    return {
        format: CHART_FORMAT,
        mirror: false,
        startNoteId: 0,
        laneCount: LANE_COUNT,
        judgementNoteCount: 0,
        counts: {},
        notes: [],
        lines: [],
        bpmChanges: [],
        barChanges: [],
        tickSegments: { bpm: [], sig: [] },
        fever: [],
        skill: [],
        call: [],
        lastNoteTimeMs: 0,
        barLineTimeMs: [],
    } as RawChart;
}

function buildTiming(project: HaneokaProject): { tickSegments: RawChart['tickSegments']; bpmChanges: RawChart['bpmChanges']; sig: SigSeg[]; bpm: BpmSeg[] } {
    const meters = (Array.isArray(project.meters) ? project.meters : [])
        .filter(m => m && Number.isFinite(Number(m.tick)))
        .map(m => ({
            tick: Math.max(0, Math.round(Number(m.tick))),
            numerator: Math.max(1, Math.round(Number(m.numerator) || 4)),
            denominator: Math.max(1, Math.round(Number(m.denominator) || 4)),
        }))
        .sort((a, b) => a.tick - b.tick);
    if (!meters.some(m => m.tick === 0)) meters.unshift({ tick: 0, numerator: 4, denominator: 4 });
    const sigList: SigSeg[] = [];
    {
        const seen = new Set<number>();
        let prev: SigSeg | null = null;
        for (const m of meters) {
            if (seen.has(m.tick)) continue;
            seen.add(m.tick);
            const tpmRaw = (RESOLUTION * 4 * m.numerator) / m.denominator;
            const tpm = Math.max(1, Math.round(tpmRaw));
            let startBar = 0;
            if (prev) {
                const bars = (m.tick - prev.startTick) / prev.ticksPerMeasure;
                startBar = prev.startBar + (Math.abs(bars - Math.round(bars)) < 1e-6 ? Math.round(bars) : bars);
            }
            const seg: SigSeg = {
                startBar,
                startTick: m.tick,
                ticksPerMeasure: tpm,
                numerator: m.numerator,
                denominator: m.denominator,
            };
            sigList.push(seg);
            prev = seg;
        }
    }

    const tempos = (Array.isArray(project.tempos) ? project.tempos : [])
        .filter(t => t && Number.isFinite(Number(t.tick)) && Number.isFinite(Number(t.bpm)) && Number(t.bpm) > 0)
        .map(t => ({ tick: Math.max(0, Math.round(Number(t.tick))), bpm: Number(t.bpm) }))
        .sort((a, b) => a.tick - b.tick);
    if (!tempos.length) tempos.push({ tick: 0, bpm: 120 });
    if (tempos[0].tick !== 0) tempos.unshift({ tick: 0, bpm: tempos[0].bpm });
    const audioOffsetMs = Number.isFinite(Number(project.audioOffset)) ? Number(project.audioOffset) * 1000 : 0;
    const bpmList: BpmSeg[] = [];
    {
        const seen = new Set<number>();
        for (let i = 0; i < tempos.length; i++) {
            const t = tempos[i];
            if (seen.has(t.tick)) continue;
            seen.add(t.tick);
            let startTimeMs: number;
            if (!bpmList.length) startTimeMs = Math.round(audioOffsetMs);
            else {
                const prev = bpmList[bpmList.length - 1];
                startTimeMs = prev.startTimeMs + ((t.tick - prev.startTick) * 60000) / (prev.bpm * RESOLUTION);
            }
            bpmList.push({ startTick: t.tick, startTimeMs, bpm: t.bpm });
        }
    }

    const tickSegments = {
        bpm: bpmList.map(s => ({ startTick: s.startTick, startTimeMs: Math.round(s.startTimeMs), bpm: s.bpm })),
        sig: sigList.map(s => ({
            startBar: s.startBar,
            startTick: s.startTick,
            ticksPerMeasure: s.ticksPerMeasure,
            numerator: s.numerator,
            denominator: s.denominator,
        })),
    };
    // 用与编辑器完全同一套解析函数再读一遍，保证后续 applyTick 的时间口径一致
    const probe = makeRawChart();
    probe.tickSegments = tickSegments;
    const sig = sigSegments(probe);
    const bpm = bpmSegments(probe);
    const bpmChanges = bpm.map(seg => {
        const pos = barAtTick(seg.startTick, sig, 1);
        return {
            bpm: seg.bpm,
            bar: pos.bar,
            rhythm: pos.rhythm,
            rhythmicUnit: pos.rhythmicUnit,
            barProgress: Math.fround(pos.rhythm / pos.rhythmicUnit),
            timeMs: Math.floor(msAtTick(seg.startTick, bpm)),
        };
    });
    return { tickSegments, bpmChanges, sig, bpm };
}

/** Haneoka 工程对象 → 本站 nnnotes 谱面 */
export function projectToRawChart(project: HaneokaProject): { chart: RawChart; meta: Partial<ChartExportMeta>; warnings: string[] } {
    const warnings: string[] = [];
    const laneBasis = Number(project.laneBasis) > 0 && Number.isFinite(Number(project.laneBasis)) ? Number(project.laneBasis) : 24;
    const scale = LANE_COUNT / laneBasis;
    const { tickSegments, bpmChanges, sig, bpm } = buildTiming(project);
    const chart = makeRawChart();
    chart.tickSegments = tickSegments;
    chart.bpmChanges = bpmChanges;

    let nextNoteId = 1;
    let nextLineId = 1;
    const usedIds = new Set<number>();

    const createNote = (
        op: number,
        tick: number,
        lane: number,
        size: number,
        opts: { critical?: boolean; direction?: string; easeL?: string; easeR?: string } = {}
    ): RawNote => {
        const id = nextNoteId++;
        usedIds.add(id);
        const engine = OP_ENGINE_FIELDS[op] ?? OP_ENGINE_FIELDS[1];
        const laneStartFloat = lane * scale;
        const width = Math.max(0.25, size * scale);
        const laneEndFloat = laneStartFloat + width - 1;
        const note = {
            ...(JSON.parse(JSON.stringify(engine)) as Record<string, unknown>),
            id,
            op,
            opName: opOf(op)?.name ?? 'Normal',
            timeMs: 0,
            bar: 0,
            rhythm: 0,
            rhythmicUnit: 1920,
            barProgress: 0,
            laneStartFloat,
            laneEndFloat,
            laneStart: Math.floor(laneStartFloat),
            laneEnd: Math.floor(laneEndFloat),
            width: Math.fround(laneEndFloat - laneStartFloat + 1),
            critical: opts.critical === true,
            direction: opts.direction ?? 'Normal',
            lineEase: opts.easeL ?? 'Linear',
            lineEaseR: opts.easeR ?? opts.easeL ?? 'Linear',
            fever: null,
            pairNoteId: 0,
            lineIds: [],
        } as unknown as RawNote;
        applyTick(note, Math.max(0, tick), sig, bpm);
        chart.notes.push(note);
        return note;
    };

    // ---- singles ----
    for (const s of Array.isArray(project.singles) ? project.singles : []) {
        if (!s || typeof s !== 'object') continue;
        const tick = sanitizeTick(Number(s.tick));
        const lane = Number.isFinite(Number(s.lane)) ? Number(s.lane) : 0;
        const size = Number.isFinite(Number(s.size)) ? Math.max(0, Number(s.size)) : 6;
        const type = normType(s.type);
        const visible = s.visible !== false;
        const critical = s.critical === true;
        const dir = normDir(s.direction);
        const direction = dir === 'left' ? 'Left' : dir === 'right' ? 'Right' : 'Normal';
        let op: number;
        if (type === 'flick') op = visible ? 40 : 102;
        else if (type === 'trace') op = visible ? 60 : 104;
        else op = visible ? 1 : 101;
        createNote(op, tick, lane, size, { critical, direction });
    }

    // ---- lines ----
    for (const line of Array.isArray(project.lines) ? project.lines : []) {
        if (!line || typeof line !== 'object') continue;
        const kind: 'long' | 'guide' = line.kind === 'guide' ? 'guide' : 'long';
        const rawPoints = Array.isArray(line.points) ? line.points : [];
        if (rawPoints.length < 2) {
            warnings.push(`haneoka 长条 ${line.id ?? ''} 少于两个节点，已跳过`);
            continue;
        }
        const pts = resolveLinePoints(rawPoints, warnings, `haneoka 长条 ${line.id ?? ''}`);
        const lineId = nextLineId++;
        const noteIds: number[] = [];
        const nodeTicks = new Set<number>();
        const visibleTicks = new Set<number>();
        let headNote: RawNote | null = null;
        let tailNote: RawNote | null = null;
        for (let i = 0; i < pts.length; i++) {
            const p = pts[i];
            const first = i === 0;
            const last = i === pts.length - 1;
            let op: number;
            let direction = 'Normal';
            if (kind === 'long') {
                if (!p.visible) {
                    op = first ? 80 : last ? 82 : 122;
                } else if (p.type === 'flick') {
                    op = first ? 41 : last ? 42 : 40;
                    direction = p.direction === 'left' ? 'Left' : p.direction === 'right' ? 'Right' : 'Normal';
                } else if (p.type === 'trace') {
                    op = first ? 61 : last ? 62 : 63;
                } else {
                    op = first ? 20 : last ? 22 : 21;
                }
            } else {
                // guide
                if (!p.visible) {
                    op = first ? 100 : last ? 103 : 122;
                } else if (p.type === 'flick') {
                    op = first ? 102 : last ? 103 : 40;
                    direction = p.direction === 'left' ? 'Left' : p.direction === 'right' ? 'Right' : 'Normal';
                } else if (p.type === 'trace') {
                    op = first ? 104 : last ? 105 : 63;
                } else {
                    op = first ? 101 : last ? 103 : 21;
                }
            }
            const note = createNote(op, p.tick, p.lane, p.size, {
                critical: p.critical,
                direction,
                easeL: mapEaseIn(p.easeL),
                easeR: mapEaseIn(p.easeR),
            });
            noteIds.push(note.id);
            nodeTicks.add(p.tick);
            if (p.visible) visibleTicks.add(p.tick);
            if (first) headNote = note;
            if (last) tailNote = note;
        }
        if (kind === 'long' && headNote && tailNote && headNote !== tailNote) {
            headNote.pairNoteId = tailNote.id;
            tailNote.pairNoteId = headNote.id;
        }
        const rawLine: RawLine = { lineId, type: kind, noteIds, comboIds: [] };
        chart.lines = [...(chart.lines ?? []), rawLine];

        // 按官方规律重建长条路径点（op120）：1/8 拍网格，跳过可见节点所在 tick（隐藏节点处照常有）
        if (kind === 'long' && pts.length >= 2) {
            const startTick = pts[0].tick;
            const endTick = pts[pts.length - 1].tick;
            if (endTick > startTick) {
                let seq = 0;
                for (let t = Math.floor(startTick / COMBO_GRID + 1) * COMBO_GRID; t < endTick - EPS; t += COMBO_GRID) {
                    if (visibleTicks.has(t)) continue;
                    const geo = geometryAtTick(pts, t);
                    if (!geo) continue;
                    let comboId = comboNoteId(lineId, ++seq);
                    while (usedIds.has(comboId)) comboId++;
                    usedIds.add(comboId);
                    const engine = OP_ENGINE_FIELDS[120] ?? OP_ENGINE_FIELDS[1];
                    const laneStartFloat = geo.lane * scale;
                    const width = Math.max(0.25, geo.size * scale);
                    const laneEndFloat = laneStartFloat + width - 1;
                    const note = {
                        ...(JSON.parse(JSON.stringify(engine)) as Record<string, unknown>),
                        id: comboId,
                        op: 120,
                        opName: opOf(120)?.name ?? 'Combo',
                        timeMs: 0,
                        bar: 0,
                        rhythm: 0,
                        rhythmicUnit: 1920,
                        barProgress: 0,
                        laneStartFloat,
                        laneEndFloat,
                        laneStart: Math.floor(laneStartFloat),
                        laneEnd: Math.floor(laneEndFloat),
                        width: Math.fround(laneEndFloat - laneStartFloat + 1),
                        critical: false,
                        direction: 'Normal',
                        lineEase: 'Linear',
                        lineEaseR: 'Linear',
                        fever: null,
                        pairNoteId: 0,
                        lineIds: [lineId],
                    } as unknown as RawNote;
                    applyTick(note, t, sig, bpm);
                    chart.notes.push(note);
                    rawLine.comboIds.push(comboId);
                }
                // 重建的 combo 也计入下一张谱的 nextNoteId 之外（用 usedIds 防止后续撞号）
            }
        }
    }

    // ---- markers: fever / skill / call ----
    const posOfTick = (tick: number) => {
        const pos = barAtTick(tick, sig, 1);
        return {
            bar: pos.bar,
            rhythm: pos.rhythm,
            rhythmicUnit: pos.rhythmicUnit,
            barProgress: Math.fround(pos.rhythm / pos.rhythmicUnit),
            timeMs: Math.floor(msAtTick(tick, bpm)),
        };
    };
    const markers = project.markers ?? { skill: [], fever: [], call: [] };
    if (Array.isArray(markers.fever)) {
        chart.fever = markers.fever
            .filter(pair => Array.isArray(pair) && pair.length >= 2 && Number.isFinite(Number(pair[0])) && Number.isFinite(Number(pair[1])))
            .map((pair, i) => {
                const a = sanitizeTick(Number(pair[0]));
                const b = sanitizeTick(Number(pair[1]));
                const s = Math.min(a, b);
                const e = Math.max(a, b);
                return { index: i, start: posOfTick(s), end: posOfTick(e) };
            });
    }
    if (Array.isArray(markers.skill)) {
        chart.skill = markers.skill
            .filter(t => Number.isFinite(Number(t)))
            .map((t, i) => ({ index: i, ...posOfTick(sanitizeTick(Number(t))) }));
    }
    if (Array.isArray(markers.call)) {
        chart.call = markers.call
            .filter(c => c && Number.isFinite(Number(c.tick)))
            .map(c => {
                const timing = Array.isArray(c.timing) ? c.timing.map(Number).filter(Number.isFinite) : [];
                return { ...posOfTick(sanitizeTick(Number(c.tick))), rhythms: timing };
            });
    }

    if (Array.isArray(project.timeScales) && project.timeScales.length) {
        warnings.push(`haneoka 的变速时间线（${project.timeScales.length} 条）在本站引擎里没有对应，已忽略`);
    }
    if (Array.isArray((project as { waypoints?: unknown[] }).waypoints) && (project as { waypoints?: unknown[] }).waypoints!.length) {
        warnings.push('haneoka 的路标（waypoints）本站不支持，已忽略');
    }

    syncDerived(chart);
    const meta = (project.meta ?? {}) as Partial<HaneokaMeta>;
    return {
        chart,
        meta: {
            title: typeof meta.title === 'string' ? meta.title : undefined,
            artist: typeof meta.artist === 'string' ? meta.artist : undefined,
            charter: typeof meta.charter === 'string' ? meta.charter : undefined,
            difficulty: typeof meta.difficulty === 'string' ? meta.difficulty.toLowerCase() : undefined,
            level: typeof meta.level === 'string' ? meta.level : meta.level !== undefined ? String(meta.level) : undefined,
        },
        warnings,
    };
}

/** Our Notes / SS（haneoka 交换格式）→ Haneoka 工程对象 */
function ssToProject(root: Record<string, unknown>): HaneokaProject {
    const score = (root.score && typeof root.score === 'object' ? root.score : root) as Record<string, unknown>;
    const events = (score.events && typeof score.events === 'object' ? score.events : score) as Record<string, unknown>;
    const notes = Array.isArray(score.notes) ? score.notes : Array.isArray(root.notes) ? root.notes : [];
    const bpmArr = Array.isArray(events.bpm) ? events.bpm : [];
    const sigArr = Array.isArray(events.sig) ? events.sig : [];
    const tempos = bpmArr
        .filter((g): g is Record<string, unknown> => !!g && typeof g === 'object' && Number.isFinite(Number((g as { bpm?: unknown }).bpm)))
        .map((g, i) => ({ id: `tempo-${i}`, tick: Math.max(0, Math.round(Number(g.t) || 0)), bpm: Number(g.bpm) }));
    const meters = sigArr
        .filter((g): g is Record<string, unknown> => !!g && typeof g === 'object' && Array.isArray((g as { sig?: unknown }).sig))
        .map((g, i) => {
            const sig = g.sig as unknown[];
            return {
                id: `meter-${i}`,
                tick: Math.max(0, Math.round(Number(g.t) || 0)),
                numerator: Math.max(1, Math.round(Number(sig[0]) || 4)),
                denominator: Math.max(1, Math.round(Number(sig[1]) || 4)),
            };
        });

    const ssPoint = (m: Record<string, unknown>, id: string, lineEase?: unknown): HaneokaPoint => {
        const type = normType(m.type);
        const dir = normDir(m.dir);
        const direction: HaneokaDirection = type === 'flick' ? (dir === 'none' ? 'up' : dir) : type === 'trace' ? (dir === 'up' ? 'up' : 'none') : 'none';
        const pos = m.pos;
        const p: HaneokaPoint = {
            id,
            tick: Math.max(0, Math.round(Number(m.t) || 0)),
            lane: pos === 'auto' ? 'auto' : Number.isFinite(Number(pos)) ? Number(pos) : 0,
            size: Number.isFinite(Number(m.size)) ? Math.max(0, Number(m.size)) : 6,
            type,
            critical: m.crit === true,
            direction,
            visible: m.visible !== false,
        };
        if (lineEase !== undefined) p.ease = normEasePair(m.ease, lineEase);
        if (p.lane === 'auto' && m.size === undefined) p.autoSize = true;
        return p;
    };

    const singles: HaneokaPoint[] = [];
    const lines: HaneokaLine[] = [];
    notes.forEach((raw, idx) => {
        if (!raw || typeof raw !== 'object') return;
        const m = raw as Record<string, unknown>;
        if (m.type === 'long' || m.type === 'guide') {
            const points = Array.isArray(m.node)
                ? (m.node as unknown[])
                      .filter((pt): pt is Record<string, unknown> => !!pt && typeof pt === 'object')
                      .map((pt, j) => ssPoint(pt, `ss-${idx}-${j}`, m.ease))
                : [];
            lines.push({
                id: `ss-line-${idx}`,
                kind: m.type === 'guide' ? 'guide' : 'long',
                ...(typeof m.crit === 'boolean' ? { critical: m.crit } : {}),
                points,
            });
        } else {
            singles.push(ssPoint(m, `ss-single-${idx}`));
        }
    });

    const skill = Array.isArray(events.skill) ? events.skill.map(Number).filter(Number.isFinite).map(t => Math.max(0, Math.round(t))) : [];
    const fever: Array<[number, number]> = Array.isArray(events.fever)
        ? (events.fever as unknown[])
              .filter((g): g is unknown[] => Array.isArray(g) && g.length >= 2 && Number.isFinite(Number(g[0])) && Number.isFinite(Number(g[1])))
              .map(g => [Math.max(0, Math.round(Number(g[0]))), Math.max(0, Math.round(Number(g[1])))])
        : [];
    const call = Array.isArray(events.call)
        ? (events.call as unknown[])
              .filter((g): g is Record<string, unknown> => !!g && typeof g === 'object' && Number.isFinite(Number((g as { t?: unknown }).t)))
              .map(g => ({
                  tick: Math.max(0, Math.round(Number(g.t) || 0)),
                  timing: Array.isArray(g.timing) ? (g.timing as unknown[]).map(Number).filter(Number.isFinite) : [],
              }))
        : [];

    const metaRaw = (root.meta && typeof root.meta === 'object' ? root.meta : {}) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === 'string' ? v : '');
    return {
        version: 1,
        resolution: RESOLUTION,
        laneBasis: LANE_COUNT,
        meta: {
            title: str(metaRaw.title),
            artist: str(metaRaw.artist),
            charter: str(metaRaw.charter),
            difficulty: str(metaRaw.difficulty),
            level: str(metaRaw.level),
            source: 'ss',
        },
        audioOffset: Number.isFinite(Number((root as { audioOffset?: unknown }).audioOffset)) ? Number((root as { audioOffset?: unknown }).audioOffset) : 0,
        tempos,
        meters,
        timeScales: [],
        singles,
        lines,
        markers: { skill, fever, call },
        extensions: {},
    };
}

function isHaneokaProject(obj: unknown): obj is HaneokaProject {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    const o = obj as Record<string, unknown>;
    return (
        o.version === 1 &&
        o.resolution === RESOLUTION &&
        typeof o.laneBasis === 'number' &&
        Array.isArray(o.tempos) &&
        Array.isArray(o.singles) &&
        Array.isArray(o.lines)
    );
}

function isRawNnChart(obj: unknown): obj is RawChart {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    const o = obj as Record<string, unknown>;
    return o.format === CHART_FORMAT && Array.isArray(o.notes);
}

function isSS(obj: unknown): obj is Record<string, unknown> {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    const o = obj as Record<string, unknown>;
    if (o.score && typeof o.score === 'object' && Array.isArray((o.score as { notes?: unknown }).notes)) return true;
    if (Array.isArray(o.notes)) {
        return Array.isArray(o.bpm) || Array.isArray(o.sig) || (!!o.events && typeof o.events === 'object');
    }
    return false;
}

/**
 * 解析上传的谱面文件（文本）。自动识别：
 *  - Haneoka 工程（version 1 / resolution 480 / tempos+singles+lines）
 *  - Our Notes / SS（score.notes 或 notes+bpm/sig/events）
 *  - 本站导出的 nnnotes.live-score/1 原始 JSON
 */
export function parseChartFile(text: string): ChartImportResult {
    let parsed: unknown;
    try {
        parsed = JSON.parse(String(text).replace(/^﻿/, ''));
    } catch {
        throw new Error('文件不是合法的 JSON，请确认选的是 haneoka 导出的工程 / SS 文件或本站导出的谱面 JSON');
    }

    if (isRawNnChart(parsed)) {
        const chart = JSON.parse(JSON.stringify(parsed)) as RawChart;
        // 补齐缺字段的旧音符（与服务端 Player 兼容）
        for (const n of chart.notes) {
            const engine = OP_ENGINE_FIELDS[n.op];
            if (!engine) continue;
            for (const [k, v] of Object.entries(engine)) {
                if ((n as unknown as Record<string, unknown>)[k] === undefined) (n as unknown as Record<string, unknown>)[k] = v;
            }
        }
        return { format: 'nnnotes', chart, warnings: [] };
    }

    let project: HaneokaProject;
    let format: ChartImportFormat;
    if (isHaneokaProject(parsed)) {
        project = parsed;
        format = 'haneoka-project';
    } else if (isSS(parsed)) {
        project = ssToProject(parsed);
        format = 'haneoka-ss';
    } else {
        throw new Error(
            '无法识别这个文件：支持 haneoka 工程（Haneoka 工程）、Our Notes / SS 导出文件，以及本站「导出」的谱面 JSON'
        );
    }

    const { chart, meta, warnings } = projectToRawChart(project);
    return { format, chart, meta, warnings };
}

/** 给 UI 用的格式名 */
export const IMPORT_FORMAT_LABELS: Record<ChartImportFormat, string> = {
    'haneoka-project': 'Haneoka 工程',
    'haneoka-ss': 'Our Notes / SS',
    nnnotes: '本站谱面 JSON',
};
