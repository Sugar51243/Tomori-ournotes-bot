import {
    CHART_OPS,
    OP_ENGINE_FIELDS,
    isComboOp,
    opOf,
    type ChartOp,
    type RawChart,
    type RawLine,
    type RawNote,
} from '@/types/chart';

/**
 * 编辑器的纯计算层：时间坐标、吸附、派生字段归一化、插值、校验。
 *
 * 时间模型与服务端 chartService 完全一致（用 8 份官方谱 6221 个音符验证过）：
 *   拍号段 tick = seg.startTick + (bar-seg.startBar)*ticksPerMeasure + frac*ticksPerMeasure
 *   BPM 段  ms   = seg.startTimeMs + (tick-seg.startTick) * 60000/(bpm*480)
 * 音符形状的 frac = rhythm/rhythmicUnit；Combo 的 frac = barProgress（比 1/8 网格更细）。
 */

export interface SigSeg {
    startBar: number;
    startTick: number;
    ticksPerMeasure: number;
    /** 每小节几拍 / 以几分音符为一拍（画拍线用；缺省按 4/4 推） */
    numerator: number;
    denominator: number;
}
export interface BpmSeg {
    startTick: number;
    startTimeMs: number;
    bpm: number;
}

export const DEFAULT_SIG: SigSeg = { startBar: 0, startTick: 0, ticksPerMeasure: 1920, numerator: 4, denominator: 4 };
/** 一小节的 tick 数（4/4）。Combo 的 rhythmicUnit = ticksPerMeasure / 240 */
export const COMBO_RU_DIVISOR = 240;

export function sigSegments(chart: RawChart): SigSeg[] {
    const raw = (chart.tickSegments as { sig?: unknown } | undefined)?.sig;
    const list: SigSeg[] = [];
    if (Array.isArray(raw)) {
        for (const s of raw as Array<Record<string, unknown>>) {
            const startBar = Number(s?.startBar);
            const startTick = Number(s?.startTick);
            const tpm = Number(s?.ticksPerMeasure);
            if (Number.isFinite(startBar) && Number.isFinite(startTick) && tpm > 0) {
                const denominator = Number(s?.denominator) > 0 ? Number(s.denominator) : 4;
                const numerator = Number(s?.numerator) > 0 ? Number(s.numerator) : Math.max(1, Math.round(tpm / 480));
                list.push({ startBar, startTick, ticksPerMeasure: tpm, numerator, denominator });
            }
        }
    }
    if (!list.length) {
        const bars = Array.isArray(chart.barChanges) ? (chart.barChanges as Array<Record<string, unknown>>) : [];
        for (const b of bars) {
            const startBar = Number(b?.bar);
            const tpm = Number(b?.rhythmicUnit) > 0 ? Number(b.rhythmicUnit) : 1920;
            const beats = Number(b?.beatsPerBar) > 0 ? Number(b.beatsPerBar) : 4;
            if (Number.isFinite(startBar)) {
                list.push({ startBar, startTick: startBar * tpm, ticksPerMeasure: tpm, numerator: beats, denominator: 4 });
            }
        }
    }
    return list.length ? list.sort((a, b) => a.startBar - b.startBar) : [{ ...DEFAULT_SIG }];
}

export function bpmSegments(chart: RawChart): BpmSeg[] {
    const raw = (chart.tickSegments as { bpm?: unknown } | undefined)?.bpm;
    const list: BpmSeg[] = [];
    if (Array.isArray(raw)) {
        for (const s of raw as Array<Record<string, unknown>>) {
            const startTick = Number(s?.startTick);
            const startTimeMs = Number(s?.startTimeMs);
            const bpm = Number(s?.bpm);
            if (Number.isFinite(startTick) && Number.isFinite(startTimeMs) && bpm > 0) {
                list.push({ startTick, startTimeMs, bpm });
            }
        }
    }
    if (!list.length && Array.isArray(chart.bpmChanges)) {
        for (const b of chart.bpmChanges as Array<Record<string, unknown>>) {
            const ru = Number(b?.rhythmicUnit) > 0 ? Number(b.rhythmicUnit) : 1920;
            list.push({
                startTick: Number(b?.bar) * ru + Number(b?.rhythm ?? 0),
                startTimeMs: Number(b?.timeMs),
                bpm: Number(b?.bpm),
            });
        }
    }
    return list.length ? list.sort((a, b) => a.startTick - b.startTick) : [{ startTick: 0, startTimeMs: 0, bpm: 120 }];
}

/** 数值夹取：输入框一律先过它，保证只能产出合规值 */
export function clampNum(v: number, min: number, max: number, fallback: number): number {
    if (!Number.isFinite(v)) return fallback;
    return Math.min(max, Math.max(min, v));
}

export function sigAt(sig: SigSeg[], bar: number): SigSeg {
    let hit = sig[0];
    for (const s of sig) {
        if (s.startBar <= bar) hit = s;
        else break;
    }
    return hit;
}

export function bpmAt(bpm: BpmSeg[], tick: number): BpmSeg {
    let hit = bpm[0];
    for (const s of bpm) {
        if (s.startTick <= tick) hit = s;
        else break;
    }
    return hit;
}

/** 小节 + 节内比例 → tick */
export function tickOfBarFrac(bar: number, frac: number, sig: SigSeg[]): number {
    const seg = sigAt(sig, bar);
    return seg.startTick + (bar - seg.startBar) * seg.ticksPerMeasure + frac * seg.ticksPerMeasure;
}

/** 音符位置 → tick（Combo 用 barProgress，其余用 rhythm/rhythmicUnit） */
export function noteTick(note: RawNote, sig: SigSeg[]): number {
    const frac = isComboOp(note.op) && Number.isFinite(note.barProgress)
        ? (note.barProgress as number)
        : note.rhythm / note.rhythmicUnit;
    return tickOfBarFrac(note.bar, frac, sig);
}

export function msAtTick(tick: number, bpm: BpmSeg[]): number {
    const seg = bpmAt(bpm, tick);
    return seg.startTimeMs + (tick - seg.startTick) * (60000 / (seg.bpm * 480));
}

/** 时间 → tick（BPM 段内线性求逆；外面这层做二分找段） */
export function tickAtMs(ms: number, bpm: BpmSeg[]): number {
    let seg = bpm[0];
    for (const s of bpm) {
        if (msAtTick(s.startTick, bpm) <= ms) seg = s;
        else break;
    }
    return seg.startTick + ((ms - seg.startTimeMs) * (seg.bpm * 480)) / 60000;
}

/** tick → 小节与节内信息（编辑器给"bar:beat"显示与写回 bar/rhythm 用） */
export function barAtTick(tick: number, sig: SigSeg[], op: number): { bar: number; rhythm: number; rhythmicUnit: number } {
    // 找包含该 tick 的拍号段（段按 startTick 递增，取最后一个不超过它的）
    let hit = sig[0];
    for (const s of sig) {
        if (s.startTick <= tick) hit = s;
        else break;
    }
    const bar = hit.startBar + (tick - hit.startTick) / hit.ticksPerMeasure;
    let whole = Math.floor(bar);
    const frac = bar - whole;
    if (isComboOp(op)) {
        // Combo 的 rhythm 只是 1/8 量化索引, 真正的精度在 barProgress
        const ru = Math.max(1, Math.round(hit.ticksPerMeasure / COMBO_RU_DIVISOR));
        let rhythm = Math.round(frac * ru);
        if (rhythm >= ru) {
            // 正好落在小节线上：进位到下一小节（否则 rhythm == ru 会被服务端拒收）
            rhythm -= ru;
            whole += 1;
        }
        return { bar: whole, rhythm, rhythmicUnit: ru };
    }
    let rhythm = Math.round(frac * hit.ticksPerMeasure);
    if (rhythm >= hit.ticksPerMeasure) {
        rhythm -= hit.ticksPerMeasure;
        whole += 1;
    }
    return { bar: whole, rhythm, rhythmicUnit: hit.ticksPerMeasure };
}

/** 把音符写回 bar/rhythm/barProgress/timeMs —— 一切改动位置的入口。tick 会被夹到 bar 0 之后 */
export function applyTick(note: RawNote, tick: number, sig: SigSeg[], bpm: BpmSeg[]): void {
    const minTick = sig[0]?.startTick ?? 0;
    if (tick < minTick) tick = minTick; // 谱面从 bar 0 开始：负数会产出负小节/负时间，存库必被拒
    const pos = barAtTick(tick, sig, note.op);
    note.bar = pos.bar;
    note.rhythm = pos.rhythm;
    note.rhythmicUnit = pos.rhythmicUnit;
    if (isComboOp(note.op)) {
        const seg = sigAt(sig, pos.bar);
        note.barProgress = Math.fround((tick - (seg.startTick + (pos.bar - seg.startBar) * seg.ticksPerMeasure)) / seg.ticksPerMeasure);
    } else {
        note.barProgress = Math.fround(note.rhythm / note.rhythmicUnit);
        note.tick = Math.round(tick);
    }
    note.timeMs = Math.round(msAtTick(tick, bpm));
}

/**
 * 分格（吸附粒度）。
 *
 * 官方谱面的实测分布（65600 个判定音符）：1/8 拍只覆盖 89.8%，1/24 拍 94.4%，
 * 1/48 拍 95.6% —— **只有 1 tick 才是 100%**：游戏里约 4% 的音符不落在任何音乐网格上
 * （作者工具按时间反推 tick 的产物）。所以分格必须一路细到 tick，否则有些官方谱面根本复现不了。
 */
export type SnapKey = 'measure' | 'beat' | 'beat2' | 'beat3' | 'beat4' | 'beat6' | 'beat8' | 'beat12' | 'beat16' | 'beat24' | 'beat48' | 'tick' | 'off';

export interface SnapOption {
    key: SnapKey;
    label: string;
    hint: string;
}

export const SNAP_OPTIONS: SnapOption[] = [
    { key: 'measure', label: '整小节', hint: '每小节一格（跟拍号走）' },
    { key: 'beat', label: '1 拍', hint: '一拍的整数倍' },
    { key: 'beat2', label: '1/2 拍', hint: '八分音符' },
    { key: 'beat3', label: '1/3 拍', hint: '三连音' },
    { key: 'beat4', label: '1/4 拍', hint: '十六分音符' },
    { key: 'beat6', label: '1/6 拍', hint: '十六分三连音' },
    { key: 'beat8', label: '1/8 拍', hint: '三十二分音符' },
    { key: 'beat12', label: '1/12 拍', hint: '三十二分三连音' },
    { key: 'beat16', label: '1/16 拍', hint: '六十四分音符' },
    { key: 'beat24', label: '1/24 拍', hint: '很细了，官方谱 94% 的音符都在这个格上' },
    { key: 'beat48', label: '1/48 拍', hint: '官方谱 95.6% 的音符在这个格上' },
    { key: 'tick', label: '整 tick', hint: '最细：游戏坐标的 1 tick（480 tick = 1 拍）。复现官方谱面时用这个' },
    { key: 'off', label: '不吸附', hint: '完全自由，落点由鼠标决定（不可能精确到 tick）' },
];

/** 一个格有多少 tick（整小节要按拍号段算，所以单独处理） */
export function gridTicksOf(snap: SnapKey, sig: SigSeg[], bar = 0): number {
    switch (snap) {
        case 'measure':
            return sigAt(sig, bar).ticksPerMeasure;
        case 'tick':
            return 1;
        case 'off':
            return 0;
        case 'beat':
            return 480;
        default: {
            const div = Number(snap.replace('beat', '')) || 1;
            return Math.max(1, Math.round(480 / div));
        }
    }
}

/** 吸附：把 tick 对齐到当前分格（'off' 原样返回） */
export function snapTick(tick: number, snap: SnapKey, sig: SigSeg[]): number {
    const barGuess = Math.max(0, Math.floor(tick / (sig[0].ticksPerMeasure || 1920)));
    const grid = gridTicksOf(snap, sig, barGuess);
    if (!grid || grid <= 1) return grid === 1 ? Math.round(tick) : tick;
    return Math.round(tick / grid) * grid;
}

/** 小节线 tick（画网格用，只算可视范围） */
export function barTicksIn(sig: SigSeg[], fromBar: number, toBar: number): Array<{ bar: number; tick: number }> {
    const out: Array<{ bar: number; tick: number }> = [];
    for (let bar = Math.max(0, Math.floor(fromBar)); bar <= toBar && out.length < 2000; bar++) {
        out.push({ bar, tick: tickOfBarFrac(bar, 0, sig) });
    }
    return out;
}

// ---------------- 左键点已选中的音符：按类型链循环 ----------------

export type FlickDir = 'Normal' | 'Left' | 'Right';

/**
 * 单击音符的"变形链"（左键点已经选中的音符就往下走一格）。
 *
 * 画笔调色板精简到五个之后，**链就是各形态的唯一入口**，所以每一族都要把
 * 自己的变体走全（划键方向 / 连线 / 隐藏 / 轨迹）：
 *  - 判定键：单键 → 上划 → 左划 → 右划 → 连线
 *  - 长条头：正常 → 上划 → 左划 → 右划 → 连线 → 隐藏头 → 轨迹头
 *  - 长条尾：同上（隐藏用官方的 HiddenSlideEnd，末档是轨迹尾 = 整条线变成轨迹线）
 *  - 中继节点：长条中继 → 连线 → 辅助点
 * 官方数据里 direction 的取值是 Normal/Left/Right（"上划"就是 Normal 的 Flick）。
 */
interface TypeStep {
    op: number;
    direction: FlickDir;
    label: string;
}

const TAP_CHAIN: TypeStep[] = [
    { op: 1, direction: 'Normal', label: '单击' },
    { op: 40, direction: 'Normal', label: '上划' },
    { op: 40, direction: 'Left', label: '左划' },
    { op: 40, direction: 'Right', label: '右划' },
    { op: 60, direction: 'Normal', label: '连线' },
];

const HEAD_CHAIN: TypeStep[] = [
    { op: 20, direction: 'Normal', label: '正常' },
    { op: 41, direction: 'Normal', label: '上划' },
    { op: 41, direction: 'Left', label: '左划' },
    { op: 41, direction: 'Right', label: '右划' },
    { op: 61, direction: 'Normal', label: '连线' },
    { op: 80, direction: 'Normal', label: '隐藏头' },
    { op: 100, direction: 'Normal', label: '轨迹头' },
];

const TAIL_CHAIN: TypeStep[] = [
    { op: 22, direction: 'Normal', label: '正常' },
    { op: 42, direction: 'Normal', label: '上划' },
    { op: 42, direction: 'Left', label: '左划' },
    { op: 42, direction: 'Right', label: '右划' },
    { op: 62, direction: 'Normal', label: '连线' },
    { op: 82, direction: 'Normal', label: '隐藏尾' },
    { op: 103, direction: 'Normal', label: '轨迹尾' },
];

/** 中继节点：可见 → 连线 → 隐藏 */
const MIDDLE_STEPS: TypeStep[] = [
    { op: 21, direction: 'Normal', label: '中继' },
    { op: 63, direction: 'Normal', label: '连线' },
    { op: 122, direction: 'Normal', label: '辅助点' },
];

function chainOf(note: RawNote): TypeStep[] | null {
    if (note.op === 1 || note.op === 40 || note.op === 60) return TAP_CHAIN;
    if (note.op === 20 || note.op === 41 || note.op === 61 || note.op === 80 || note.op === 100) return HEAD_CHAIN;
    if (note.op === 22 || note.op === 42 || note.op === 62 || note.op === 82 || note.op === 103) return TAIL_CHAIN;
    if (note.op === 21 || note.op === 63 || note.op === 122) return MIDDLE_STEPS;
    return null;
}

/** 下一个形态；没有链条的（Combo 等）返回 null */
export function nextTypeOf(note: RawNote): TypeStep | null {
    const chain = chainOf(note);
    if (!chain) return null;
    const dir = (note.direction ?? 'Normal') as FlickDir;
    const idx = chain.findIndex(s => s.op === note.op && s.direction === dir);
    return chain[(idx + 1) % chain.length];
}

/** 当前形态的名字（菜单/提示用） */
export function typeLabelOf(note: RawNote): string {
    const chain = chainOf(note);
    if (!chain) return '';
    const dir = (note.direction ?? 'Normal') as FlickDir;
    return chain.find(s => s.op === note.op && s.direction === dir)?.label ?? chain[0].label;
}

/** 是不是滑条的头/尾（决定点它走哪条链） */
export function isSlideEndOp(op: number): boolean {
    return op === 20 || op === 41 || op === 100 || op === 22 || op === 42 || op === 82;
}

/** 中继/隐藏这类可开关的中间节点 */
export function isMiddleNodeOp(op: number): boolean {
    return op === 21 || op === 122;
}

// ---------------- 时间轴重建（改 BPM / 起始时间用） ----------------

/**
 * 按"tick 是唯一真值"重建整条时间轴：
 *  1. 改起始 BPM 或起始时间（bar 0 落在音频的第几毫秒）；
 *  2. 其余变速段按 tick 间距与各自 BPM 重新累积时间；
 *  3. 把新时间写回 `tickSegments.bpm` / `bpmChanges` / `barChanges` / `fever` / `skill` / `call`；
 *  4. 所有音符按自己的 tick 重算 timeMs（小节位置、轨道都不动）。
 * 这样"改 BPM"= 整首速度变了，而谱面排布（第几小节第几拍）保持原样。
 */
export function rebuildTimeline(chart: RawChart, opts: { bpm?: number; startMs?: number }): void {
    const sig = sigSegments(chart);
    const segs = bpmSegments(chart);
    if (!segs.length) return;
    if (opts.bpm !== undefined && opts.bpm > 0) segs[0].bpm = opts.bpm;
    if (opts.startMs !== undefined && Number.isFinite(opts.startMs)) segs[0].startTimeMs = opts.startMs;
    for (let i = 1; i < segs.length; i++) {
        segs[i].startTimeMs =
            segs[i - 1].startTimeMs + (segs[i].startTick - segs[i - 1].startTick) * (60000 / (segs[i - 1].bpm * 480));
    }

    const ts = chart.tickSegments as { bpm?: unknown } | undefined;
    if (ts) ts.bpm = segs.map(s => ({ startTick: s.startTick, startTimeMs: Math.round(s.startTimeMs), bpm: s.bpm }));
    if (Array.isArray(chart.bpmChanges)) {
        const arr = chart.bpmChanges as Array<Record<string, unknown>>;
        segs.forEach((s, i) => {
            if (!arr[i]) return;
            arr[i].bpm = s.bpm;
            arr[i].timeMs = Math.round(s.startTimeMs);
        });
    }

    const timeAt = (bar: unknown, rhythm: unknown, ru: unknown): number | undefined => {
        const b = Number(bar);
        if (!Number.isFinite(b)) return undefined;
        const unit = Number(ru) > 0 ? Number(ru) : 1920;
        const r = Number(rhythm);
        const frac = Number.isFinite(r) ? r / unit : 0;
        return Math.round(msAtTick(tickOfBarFrac(b, frac, sig), segs));
    };
    const retime = (o: Record<string, unknown> | undefined, barKey = 'bar') => {
        if (!o) return;
        const t = timeAt(o[barKey], o.rhythm, o.rhythmicUnit);
        if (t !== undefined) o.timeMs = t;
    };
    for (const o of (chart.barChanges as Array<Record<string, unknown>> | undefined) ?? []) retime(o);
    for (const o of (chart.skill as Array<Record<string, unknown>> | undefined) ?? []) retime(o);
    for (const o of (chart.call as Array<Record<string, unknown>> | undefined) ?? []) retime(o);
    for (const f of (chart.fever as Array<Record<string, unknown>> | undefined) ?? []) {
        retime(f.start as Record<string, unknown> | undefined);
        retime(f.end as Record<string, unknown> | undefined);
    }

    for (const n of chart.notes) applyTick(n, noteTick(n, sig), sig, segs);
}

// ---------------- 时间点（BPM / 拍号）的读写 ----------------

export interface BpmPoint {
    bar: number;
    bpm: number;
}
export interface SigPoint {
    bar: number;
    numerator: number;
    denominator: number;
}

/** 4/4 的一小节是 1920 tick；n/m 拍的一小节 = 1920 * n / m */
export function ticksPerMeasureOf(numerator: number, denominator: number): number {
    const n = Math.max(1, Math.round(numerator));
    const d = Math.max(1, Math.round(denominator));
    return Math.round((1920 * n) / d);
}

/** tick → 小节号（按拍号段反推），用于把段起点换算回"第几小节" */
function barOfTick(tick: number, sig: SigSeg[]): number {
    let hit = sig[0];
    for (const s of sig) {
        if (s.startTick <= tick) hit = s;
        else break;
    }
    return Math.round(hit.startBar + (tick - hit.startTick) / hit.ticksPerMeasure);
}

/** 从谱面里读出变速点（小节 + BPM） */
export function bpmPointsOf(chart: RawChart): BpmPoint[] {
    const sig = sigSegments(chart);
    return bpmSegments(chart).map(s => ({ bar: barOfTick(s.startTick, sig), bpm: s.bpm }));
}

/** 从谱面里读出拍号点 */
export function sigPointsOf(chart: RawChart): SigPoint[] {
    const raw = (chart.tickSegments as { sig?: Array<Record<string, unknown>> } | undefined)?.sig;
    if (Array.isArray(raw) && raw.length) {
        return raw.map(s => ({
            bar: Math.round(Number(s?.startBar) || 0),
            numerator: Number(s?.numerator) || Math.round((Number(s?.ticksPerMeasure) || 1920) / 480),
            denominator: Number(s?.denominator) || 4,
        }));
    }
    return [{ bar: 0, numerator: 4, denominator: 4 }];
}

/** 把"小节 + 拍号"换算成 sig 段的 startTick（顺序累加） */
export function sigSegmentsFromPoints(points: SigPoint[]): Array<{ startBar: number; startTick: number; ticksPerMeasure: number; numerator: number; denominator: number }> {
    const sorted = [...points].sort((a, b) => a.bar - b.bar);
    const out: Array<{ startBar: number; startTick: number; ticksPerMeasure: number; numerator: number; denominator: number }> = [];
    let tick = 0;
    let prevBar = 0;
    let prevTpm = ticksPerMeasureOf(sorted[0]?.numerator ?? 4, sorted[0]?.denominator ?? 4);
    sorted.forEach((p, i) => {
        const tpm = ticksPerMeasureOf(p.numerator, p.denominator);
        if (i === 0) {
            tick = 0;
        } else {
            tick += Math.max(0, p.bar - prevBar) * prevTpm;
        }
        out.push({ startBar: Math.max(0, Math.round(p.bar)), startTick: tick, ticksPerMeasure: tpm, numerator: Math.round(p.numerator), denominator: Math.round(p.denominator) });
        prevBar = Math.max(0, Math.round(p.bar));
        prevTpm = tpm;
    });
    return out;
}

/** 曲目设置要显示的信息（BPM / 起始时间 / 变速处数） */
export function timingInfo(chart: RawChart): { baseBpm: number; startMs: number; changes: number } {
    const segs = bpmSegments(chart);
    return { baseBpm: segs[0]?.bpm ?? 120, startMs: segs[0]?.startTimeMs ?? 0, changes: segs.length };
}

// ---------------- 派生字段归一化（与服务端同一套规则） ----------------

export function maxNoteId(chart: RawChart): number {
    let max = 0;
    for (const n of chart.notes) if (n.id > max && !isComboOp(n.op)) max = n.id;
    return max;
}

export function maxLineId(chart: RawChart): number {
    let max = 0;
    for (const l of chart.lines ?? []) if (l.lineId > max) max = l.lineId;
    return max;
}

/**
 * Combo id 规则：序号*10000 + lineId。
 *
 * **这个编码只对 lineId < 10000 成立**。官方谱里确实存在五位数的线
 * （如 100069 的 10001..10008，这些线官方不带路径点），一旦编辑器给它们插值，
 * line 10001 的 seq1 = 20001 恰好是 line 1 的 seq2 —— id 撞车后各处的 `byId`
 * 表"后写覆盖"，两条线的路径点互相顶替：带子会突然连到别的长条上、
 * 编辑器还会报「音符 id 重复」。所以五位数的线换到 10 亿段，永不与官方编码冲突。
 */
export function comboNoteId(lineId: number, seq: number): number {
    return lineId < 10000 ? seq * 10000 + lineId : 1_000_000_000 + lineId * 1000 + seq;
}

/**
 * 就地重算派生字段。**唯一**会写这些字段的地方：
 * lineIds/lineIndices、tick、barProgress、轨道镜像(width/laneWidth/…)、Combo 的首尾节点、
 * counts/judgementNoteCount/lastNoteTimeMs/小节线。未知字段一律不动。
 */
export function syncDerived(chart: RawChart): void {
    const sig = sigSegments(chart);
    const bpm = bpmSegments(chart);
    const byId = new Map<number, RawNote>();
    for (const n of chart.notes) byId.set(n.id, n);

    const lines = (chart.lines ??= []);
    for (const line of lines) {
        const at = (id: number) => byId.get(id)?.timeMs ?? 0;
        line.noteIds = (line.noteIds ?? []).filter(id => byId.has(id)).sort((a, b) => at(a) - at(b) || a - b);
        line.comboIds = (line.comboIds ?? []).filter(id => byId.has(id)).sort((a, b) => at(a) - at(b) || a - b);
    }

    const refs = new Map<number, Array<{ line: RawLine; index: number }>>();
    for (const line of lines) {
        line.noteIds.forEach((id, index) => {
            const arr = refs.get(id) ?? [];
            arr.push({ line, index });
            refs.set(id, arr);
        });
        for (const id of line.comboIds) {
            const arr = refs.get(id) ?? [];
            if (!arr.some(r => r.line === line)) arr.push({ line, index: -1 });
            refs.set(id, arr);
        }
    }

    let judgementNoteCount = 0;
    let lastNoteTimeMs = 0;
    for (const n of chart.notes) {
        const meta = opOf(n.op);
        n.opName = meta?.name ?? n.opName;
        if (n.judgement !== false) {
            judgementNoteCount++;
            if (n.timeMs > lastNoteTimeMs) lastNoteTimeMs = n.timeMs;
        }
        const mine = refs.get(n.id) ?? [];
        n.lineIds = mine.map(r => r.line.lineId);
        if (!isComboOp(n.op)) {
            n.lineIndices = mine.map(r => r.index);
            n.tick = Math.round(noteTick(n, sig));
            n.barProgress = Math.fround(n.rhythm / n.rhythmicUnit);
            n.laneStart = Math.floor(n.laneStartFloat);
            n.laneEnd = Math.floor(n.laneEndFloat);
            n.width = Math.fround(n.laneEndFloat - n.laneStartFloat + 1);
            n.widthFloat = n.width;
            n.laneWidth = n.laneEnd - n.laneStart + 1;
            n.laneIndexFloat = n.laneStartFloat;
            n.laneIndex = n.laneStart;
        } else {
            delete n.tick;
            delete n.laneIndex;
            delete n.laneIndexFloat;
            delete n.laneWidth;
            n.width = Math.fround(n.laneEndFloat - n.laneStartFloat + 1);
            const best = mine.find(r => r.index >= 0)?.line;
            if (best?.noteIds.length) {
                n.lineBeginId = best.noteIds[0];
                n.lineEndId = best.noteIds[best.noteIds.length - 1];
            }
        }
        if (n.pairNoteId && !byId.has(n.pairNoteId)) n.pairNoteId = 0;
    }

    const counts: Record<string, number> = {};
    for (const n of chart.notes) counts[n.opName] = (counts[n.opName] ?? 0) + 1;
    chart.counts = counts;
    chart.judgementNoteCount = judgementNoteCount;
    chart.lastNoteTimeMs = lastNoteTimeMs;
    chart.notes.sort((a, b) => a.timeMs - b.timeMs || a.id - b.id);

    // 小节线（与服务端同规则：一直排到最后一个判定音符所在的小节）
    const barLine: number[] = [];
    for (let bar = 0; bar < 20000; bar++) {
        const t = Math.floor(msAtTick(tickOfBarFrac(bar, 0, sig), bpm));
        if (t > lastNoteTimeMs) break;
        barLine.push(t);
    }
    chart.barLineTimeMs = barLine;
}

// ---------------- 滑条插值 ----------------

/** 一条滑条最多生成多少个路径点（超了就自动用更粗的粒度，免得谱面被插值点灌爆） */
export const MAX_COMBO_POINTS = 600;

/**
 * 在滑条线的节点之间插值出 Combo 路径点。
 * 时间按 tick、轨道边界在两个节点之间线性插值；已存在的插值点先清掉重来 ——
 * 节点动过之后旧点就不可信了。要让某个点变成 Hidden 辅助点，在属性面板里改它的 op 即可。
 *
 * 返回值是**实际用到的粒度**（节点跨得远时会自动放粗，见 MAX_COMBO_POINTS），
 * 调用方记下来，之后节点再动就沿用同一个粒度。
 */
export function interpolateLine(chart: RawChart, line: RawLine, gridTicks: number): number {
    const byId = new Map(chart.notes.map(n => [n.id, n]));
    const sig = sigSegments(chart);
    const bpm = bpmSegments(chart);
    // **按时间排**再配对：noteIds 的存储顺序不一定有时间序（插入中继节点是 append 到末尾），
    // 按存储顺序配对会把"时间倒着走"的那一段整段跳过，留下一段没有路径点的带子
    const nodes = line.noteIds
        .map(id => byId.get(id))
        .filter((n): n is RawNote => !!n && !isComboOp(n.op))
        .sort((a, b) => noteTick(a, sig) - noteTick(b, sig));
    if (nodes.length < 2) return gridTicks;

    // 先估一下点数：太多就自动放粗粒度（倍数关系，保持整除）
    let grid = Math.max(1, Math.round(gridTicks));
    const countWith = (g: number): number => {
        let total = 0;
        for (let i = 0; i < nodes.length - 1; i++) {
            const ta = noteTick(nodes[i], sig);
            const tb = noteTick(nodes[i + 1], sig);
            if (tb <= ta) continue;
            total += Math.floor((tb - ta) / g);
        }
        return total;
    };
    let est = countWith(grid);
    while (est > MAX_COMBO_POINTS) {
        grid *= 2;
        const next = countWith(grid);
        if (next === est) break; // 再放粗也没用了
        est = next;
    }

    // 清掉旧的插值点
    const old = new Set(line.comboIds);
    chart.notes = chart.notes.filter(n => !old.has(n.id));
    line.comboIds = [];

    let seq = 0;
    for (let i = 0; i < nodes.length - 1; i++) {
        const a = nodes[i];
        const b = nodes[i + 1];
        const ta = noteTick(a, sig);
        const tb = noteTick(b, sig);
        if (tb <= ta) continue;
        for (let tick = Math.floor(ta / grid) * grid + grid; tick < tb - 1e-6; tick += grid) {
            const t = (tick - ta) / (tb - ta);
            const lsf = a.laneStartFloat + (b.laneStartFloat - a.laneStartFloat) * t;
            const lef = a.laneEndFloat + (b.laneEndFloat - a.laneEndFloat) * t;
            const note = makeNote({ op: 120 }, chart, lsf, lef);
            applyTick(note, tick, sig, bpm);
            note.id = comboNoteId(line.lineId, ++seq);
            chart.notes.push(note);
            line.comboIds.push(note.id);
        }
    }
    syncDerived(chart);
    return grid;
}

// ---------------- 滑条连线：按行分组 / 分叉汇聚 ----------------

/**
 * 把一批音符按**行**（同一时刻）分组：行按时间升序，行内按轨道从左到右。
 *
 * 这是「连成滑条」的口径：**同一行的键互为并行的一支**，不会被串成横向的一段。
 * 画布的选中摘要、滑条面板的清单、connectSelection 都用它，保证三处口径一致。
 */
export function groupSelectionRows(notes: RawNote[]): RawNote[][] {
    const rows = new Map<number, RawNote[]>();
    for (const n of notes) {
        // tick 是 syncDerived 算好的；理论上这份谱里要么都有、要么都没有，不会混着比
        const key = typeof n.tick === 'number' ? n.tick : Math.round(n.timeMs);
        const arr = rows.get(key);
        if (arr) arr.push(n);
        else rows.set(key, [n]);
    }
    return [...rows.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, arr]) => arr.sort((a, b) => laneCenter(a) - laneCenter(b) || a.id - b.id));
}

function laneCenter(n: RawNote): number {
    return (n.laneStartFloat + n.laneEndFloat) / 2;
}

/**
 * 把「行」拆成若干条**节点路径** —— 每条路径是一条滑条线的节点序列。
 *
 * 行宽（同一时刻有几个键）的最大值就是线的条数；行窄的时候多条线共用一个节点：
 *   2-1-2 → [n1, m, o1] 与 [n2, m, o2]（m 被两条线共用 = 两头合并再分开）
 *   1-2-1 → [h, m1, t] 与 [h, m2, t]（h、t 被共用 = 一头分裂再合回）
 *   2-1   → [n1, m] 与 [n2, m]（一头一尾直滑的老行为不受影响：行宽全是 1 时只有一条路径）
 *
 * 挑点规则：行宽等于线数时一一对应；行宽为 1 时都给这一个；介于两者之间时按**轨道距离**
 * 就近（离这条线上一个节点最近），平手时优先「本行还没被别的线拿走的」，再比 id 小的 ——
 * 保证结果稳定、不出现两条线拿到同一个节点却有别的节点空着。
 */
export function connectPaths(rows: RawNote[][], width: number): RawNote[][] {
    if (width <= 1) return [rows.map(row => row[0])];
    const paths: RawNote[][] = Array.from({ length: width }, () => []);
    const laneOf: number[] = new Array(width).fill(Number.NaN);
    const totalUse = new Map<number, number>();

    for (const row of rows) {
        const inRowUse = new Map<number, number>();
        const exact = row.length === width;
        for (let i = 0; i < width; i++) {
            let node: RawNote;
            if (exact) {
                node = row[i];
            } else if (row.length === 1) {
                node = row[0];
            } else {
                const target = Number.isFinite(laneOf[i]) ? laneOf[i] : laneCenter(row[Math.min(i, row.length - 1)]);
                node = [...row].sort(
                    (a, b) =>
                        Math.abs(laneCenter(a) - target) - Math.abs(laneCenter(b) - target) ||
                        (inRowUse.get(a.id) ?? 0) - (inRowUse.get(b.id) ?? 0) ||
                        (totalUse.get(a.id) ?? 0) - (totalUse.get(b.id) ?? 0) ||
                        a.id - b.id
                )[0];
            }
            paths[i].push(node);
            inRowUse.set(node.id, (inRowUse.get(node.id) ?? 0) + 1);
            totalUse.set(node.id, (totalUse.get(node.id) ?? 0) + 1);
            laneOf[i] = laneCenter(node);
        }
    }

    // 两条线节点序列完全相同（例如某些对称形状）时只留一条
    const seen = new Set<string>();
    return paths.filter(p => {
        const key = p.map(n => n.id).join(',');
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

/** 一条线上被多条线共用的节点 id（画布/提示用） */
export function sharedNodeIds(paths: RawNote[][]): number[] {
    const use = new Map<number, number>();
    for (const p of paths) for (const n of p) use.set(n.id, (use.get(n.id) ?? 0) + 1);
    return [...use.entries()].filter(([, c]) => c > 1).map(([id]) => id);
}

// ---------------- 新建音符（从同 op 的既有音符克隆模板） ----------------

/**
 * 造一个新音符：先找同 op 的现存音符当模板（保住 src/alpha/judgementType 这些
 * 语义未知但引擎要用的字段），找不到就用手写默认值。
 */
export function makeNote(patch: Partial<RawNote> & { op: number }, chart: RawChart, laneStartFloat: number, laneEndFloat: number): RawNote {
    const template = chart.notes.find(n => n.op === patch.op && !isComboOp(n.op)) ?? chart.notes.find(n => !isComboOp(n.op));
    // 空白底稿没有可克隆的音符：拿"官方字段模板"打底，保证 lineEase 这类引擎字段一个不缺
    const engine = { ...(OP_ENGINE_FIELDS[patch.op] ?? OP_ENGINE_FIELDS[1]) };
    const base: RawNote = template
        ? (JSON.parse(JSON.stringify(template)) as RawNote)
        : ({
              ...engine,
              id: 0,
              op: patch.op,
              opName: opOf(patch.op)?.name ?? 'Normal',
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
          } as RawNote);
    // 模板/兜底都可能缺字段（比如老草稿里的音符）——用引擎模板补齐
    for (const [k, v] of Object.entries(engine)) {
        if ((base as Record<string, unknown>)[k] === undefined) (base as Record<string, unknown>)[k] = v;
    }
    const meta = opOf(patch.op);
    const note: RawNote = {
        ...base,
        ...patch,
        id: 0,
        op: patch.op,
        opName: meta?.name ?? base.opName,
        laneStartFloat,
        laneEndFloat,
    };
    // 模板里可能带着旧的位置/线/配对信息，全部清掉
    note.lineIds = [];
    note.pairNoteId = 0;
    if (!isComboOp(note.op)) {
        note.judgement = patch.judgement ?? (note.op === 122 ? false : true);
        note.visible = patch.visible ?? (note.op === 122 ? false : true);
    } else {
        delete note.lineBeginId;
        delete note.lineEndId;
    }
    return note;
}

/**
 * 就地把音符换成另一种形态（op + direction）。
 * 引擎字段（src/alpha/judgementType…）从**同 op 的既有音符**克隆，绝不凭空造；
 * 没有模板时给一套保守默认。位置、线引用、配对 id 都不动。
 */
export function applyOpShape(note: RawNote, op: number, direction: FlickDir, chart: RawChart): void {
    const template = chart.notes.find(n => n.op === op && n.id !== note.id);
    const wasCombo = isComboOp(note.op);
    const willCombo = isComboOp(op);
    note.op = op;
    note.opName = opOf(op)?.name ?? note.opName;
    note.direction = direction;
    if (template) {
        for (const key of ['src', 'alpha', 'judgementType', 'judgementAreaOffset', 'flick', 'judgement', 'visible']) {
            if (template[key] !== undefined) {
                note[key] = JSON.parse(JSON.stringify(template[key])) as unknown;
            }
        }
    } else {
        /*
         * 谱面里还没有这个 op 的音符可克隆时，退到 `OP_ENGINE_FIELDS`（每种 op 的原生语义模板）。
         * 这条退路以前只写 flick/judgement/visible 三个字段，于是转成轨迹类 op 时会留下
         * 上一个 op 的 `judgementType`（转换器**优先读它**），语义就串了。
         */
        const engine = OP_ENGINE_FIELDS[op];
        note.flick = op === 40 || op === 41 || op === 42;
        note.judgement = true;
        note.visible = true;
        if (engine) {
            for (const key of ['judgementType', 'judgementAreaOffset', 'flick', 'judgement', 'visible']) {
                if (engine[key] !== undefined) note[key] = engine[key] as unknown;
            }
        }
    }
    // 隐藏/轨迹类一律不判定、不显示（模板可能来自别的语义，这里强制一次）
    if (op === 80 || op === 82 || op === 100 || op === 103 || op === 122) {
        note.judgement = false;
        note.visible = false;
    }
    // 判定但不显示的"轨迹/连线形态"（101/102/104/105）：判定打开、显示关掉
    if (op === 101 || op === 102 || op === 104 || op === 105) {
        note.visible = false;
    }
    if (wasCombo !== willCombo) {
        if (willCombo) delete note.judgement;
        else {
            note.judgement = true;
            note.visible = true;
        }
    }
}

/**
 * 补齐音符缺失的**引擎字段**（老草稿里用旧版编辑器建的音符，或从别处粘进来的数据）。
 * 播放器缺一个字段就整份谱面报错（实测 `note 1: lineEase undefined`），所以打开时先补一遍。
 * 返回补过的音符数；调用方补完记得保存。
 */
export function ensureEngineFields(chart: RawChart): number {
    let fixed = 0;
    for (const n of chart.notes) {
        const engine = OP_ENGINE_FIELDS[n.op];
        if (!engine) continue;
        const rec = n as Record<string, unknown>;
        let touched = false;
        for (const [k, v] of Object.entries(engine)) {
            if (rec[k] === undefined) {
                rec[k] = v;
                touched = true;
            }
        }
        if (touched) fixed++;
    }
    return fixed;
}

// ---------------- 校验 ----------------

export interface Issue {
    level: 'error' | 'warn';
    message: string;
    noteIds?: number[];
}

export function validateChart(chart: RawChart, durationMs?: number): Issue[] {
    const issues: Issue[] = [];
    const ids = new Set<number>();
    const dup: number[] = [];
    for (const n of chart.notes) {
        if (ids.has(n.id)) dup.push(n.id);
        ids.add(n.id);
    }
    if (dup.length) issues.push({ level: 'error', message: `音符 id 重复：${dup.slice(0, 5).join('、')}`, noteIds: dup.slice(0, 5) });

    const dangling: number[] = [];
    let comboWithoutLine = 0;
    for (const n of chart.notes) {
        for (const lid of n.lineIds ?? []) {
            if (!(chart.lines ?? []).some(l => l.lineId === lid)) dangling.push(n.id);
        }
        if (isComboOp(n.op) && !(n.lineIds ?? []).length) comboWithoutLine++;
    }
    if (dangling.length) issues.push({ level: 'error', message: `有音符挂在已不存在的长条线上`, noteIds: [...new Set(dangling)].slice(0, 8) });
    if (comboWithoutLine) issues.push({ level: 'warn', message: `${comboWithoutLine} 个路径点不属于任何长条线（不会被渲染）` });

    for (const line of chart.lines ?? []) {
        if (!line.noteIds.length) issues.push({ level: 'warn', message: `长条线 #${line.lineId} 没有任何节点` });
    }

    const outOfRange = chart.notes.filter(n => n.laneStartFloat < -0.001 || n.laneEndFloat > chart.laneCount).map(n => n.id);
    if (outOfRange.length) issues.push({ level: 'warn', message: `${outOfRange.length} 个音符的轨道超出画面`, noteIds: outOfRange.slice(0, 8) });

    if (!chart.notes.length) issues.push({ level: 'warn', message: '谱面还是空的，发布前至少要有一个音符' });

    if (durationMs) {
        const late = chart.notes.filter(n => n.timeMs > durationMs).map(n => n.id);
        if (late.length) issues.push({ level: 'warn', message: `${late.length} 个音符晚于音频结束时间`, noteIds: late.slice(0, 8) });
    }

    const sig = sigSegments(chart);
    const bpm = bpmSegments(chart);
    const drifted = chart.notes.filter(n => Math.abs(msAtTick(noteTick(n, sig), bpm) - n.timeMs) > 3).map(n => n.id);
    if (drifted.length) issues.push({ level: 'warn', message: `${drifted.length} 个音符的时间与小节位置对不上`, noteIds: drifted.slice(0, 8) });

    // 判定数/最后一个音符时间这类派生值对不上时不算错，保存时会自动重算
    return issues;
}

/**
 * 画笔调色板：**只留"能直接往画布上放"的五个**，数字键 1~5 与 QWERTY 前五个一一对应。
 *
 * 长条的节点（头/中继/尾及其划键、隐藏、连线变体）不再当画笔摆出来 ——
 * 长条用 S 工具拖一头一尾、或选中键「连成长条」；变体一律"点一下键"在形态链里循环
 * （见上面各 CHAIN）。冷门的仍能在「音符」面板的 op 下拉里选到（改导入的官方谱要用）。
 */
const TOOLBAR_ORDER = [1, 40, 60, 122, 120];

export const OP_TOOLBAR: ChartOp[] = TOOLBAR_ORDER.map(op => CHART_OPS.find(o => o.op === op)!);
export const PRIMARY_BRUSHES: ChartOp[] = OP_TOOLBAR;
/** 其余冷门画笔收进「更多」下拉（现在为空 —— 面板的 op 下拉仍能改到全部） */
export const RARE_BRUSHES: ChartOp[] = OP_TOOLBAR.slice(6);

// ---------------- 长条 ↔ 轨迹 的整条线转换 ----------------

/**
 * 整条线在「长条」与「轨迹」之间转换时，逐节点的 op 映射。
 *
 * 官方轨迹线的写法就是 `[100, 63, 63, …, 103]`（type: guide、不带路径点），所以长条转轨迹时：
 *  - 头/尾 → 100（轨迹头）/ 103（轨迹尾）：**不判定**（轨迹线本来就是装饰）
 *  - 中继 → 63（长条中继·连线）：官方就长这样，且它在兼容清单里（轨迹线里可以计连击的点）
 *  - 路径点 120 → 121：**必须换**，否则 Sonolus 侧会报"轨迹线里有计连击的点"
 *  - 划键/连线/隐藏变体各归各的；判定键 1/40 转成"判定但不显示"的 101/102（保住判定）
 * 尾部的划键没有对应的轨迹形态（官方没有 GuideEndFlick），只能落到 103。
 */
export const TO_GUIDE: Record<number, number> = {
    1: 101,
    40: 102,
    20: 100,
    41: 102,
    61: 104,
    60: 104,
    80: 100,
    21: 63,
    63: 63,
    22: 103,
    42: 103,
    62: 105,
    82: 103,
    120: 121,
    121: 121,
    122: 122,
    100: 100,
    101: 101,
    102: 102,
    103: 103,
    104: 104,
    105: 105,
};

/** 轨迹头族：转换后线首必须是这几个之一，否则整条线仍会被当成"长条"（引擎按首点分族） */
export const GUIDE_HEAD_OPS = new Set([100, 101, 102, 104]);

/**
 * 「这条线算轨迹线」的判定口径 —— 与转换器（web/server 的 `GUIDE_LINE_OPS`）一致：
 * **首点落在这几个 op 上就是轨迹线**，其余一律按长条处理。
 */
export const GUIDE_LINE_OPS = new Set([100, 101, 102, 103, 104, 105]);

/** 一条线现在是长条还是轨迹（按首点的 op 判断，和引擎同口径） */
export function lineKindOf(line: RawLine, notes: RawNote[]): 'long' | 'guide' {
    const byId = new Map(notes.map(n => [n.id, n]));
    let first: RawNote | undefined;
    for (const id of line.noteIds ?? []) {
        const n = byId.get(id);
        if (!n || isComboOp(n.op)) continue;
        if (!first || n.timeMs < first.timeMs) first = n;
    }
    return first && GUIDE_LINE_OPS.has(first.op) ? 'guide' : 'long';
}

/** 轨迹 → 长条：换回可打的判定键（头尾回到长条头/尾，连线回到可见中继，跳过点回到路径点） */
export const TO_LONG: Record<number, number> = {
    100: 20,
    101: 20,
    102: 41,
    104: 61,
    103: 22,
    105: 62,
    63: 21,
    121: 120,
};
