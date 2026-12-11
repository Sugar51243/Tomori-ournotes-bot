import { AppError } from '../http/errors';
import { oneLine } from '../utils/text';

/**
 * 自制谱的域逻辑: 形状校验 + 派生字段归一化 + 发布到论坛时的文案。
 *
 * 谱面一律是游戏原格式 `nnnotes.live-score/1` —— 存什么、播什么、导出什么,
 * 中间不做任何转换。这里的归一化只重算**纯派生**字段(tick/轨道镜像/counts…),
 * 不动 bar/rhythm/timeMs/轨道浮点这些作者意图, 更不会丢弃不认识的字段。
 *
 * 时间模型(用 8 份官方谱 6221 个音符验证过, 最大误差 1.3ms):
 *   拍号段 (`tickSegments.sig`) : tick = seg.startTick + (bar-seg.startBar)*ticksPerMeasure + frac*ticksPerMeasure
 *   BPM 段  (`tickSegments.bpm`) : timeMs = seg.startTimeMs + (tick-seg.startTick) * 60000/(bpm*480)
 * 音符形状的 frac = rhythm/rhythmicUnit; Combo 的 frac = barProgress(权威值, 比 1/8 网格更细)。
 */

export const CHART_FORMAT = 'nnnotes.live-score/1';

/**
 * 操作码表 —— **全量**：扫过 240 份官方谱（四服 × 各难度）的实测并集，共 21 种。
 * shape 决定字段形状：Combo 系列没有 tick / 轨道镜像字段。
 * 漏掉任何一种是致命的：导入含该操作码的官方谱会被校验直接拒掉。
 */
export const CHART_OPS: Record<number, { name: string; shape: 'note' | 'combo' }> = {
    1: { name: 'Normal', shape: 'note' },
    20: { name: 'SlideBegin', shape: 'note' },
    21: { name: 'SlideConnection', shape: 'note' },
    22: { name: 'SlideEnd', shape: 'note' },
    40: { name: 'Flick', shape: 'note' },
    41: { name: 'SlideBeginFlick', shape: 'note' },
    42: { name: 'SlideEndFlick', shape: 'note' },
    60: { name: 'Trace', shape: 'note' },
    61: { name: 'SlideBeginTrace', shape: 'note' },
    62: { name: 'SlideEndTrace', shape: 'note' },
    63: { name: 'SlideConnectionTrace', shape: 'note' },
    80: { name: 'HiddenSlideBegin', shape: 'note' },
    82: { name: 'HiddenSlideEnd', shape: 'note' },
    100: { name: 'GuideBegin', shape: 'note' },
    101: { name: 'GuideBeginNormal', shape: 'note' },
    102: { name: 'GuideBeginFlick', shape: 'note' },
    103: { name: 'GuideEnd', shape: 'note' },
    104: { name: 'GuideBeginTrace', shape: 'note' },
    // 105 在缓存官谱里没出现过，但引擎/兼容表认它（轨迹尾的连线形态）；编辑器的「转成轨迹」会产出它
    105: { name: 'GuideEndTrace', shape: 'note' },
    120: { name: 'Combo', shape: 'combo' },
    121: { name: 'ComboSkip', shape: 'combo' },
    122: { name: 'Hidden', shape: 'note' },
};

export function opShape(op: unknown): 'note' | 'combo' {
    return typeof op === 'number' && CHART_OPS[op]?.shape === 'combo' ? 'combo' : 'note';
}

export const MAX_NOTE_COUNT = 20_000;
export const MAX_CHART_BYTES = 6 * 1024 * 1024;
const MAX_BARS = 10_000;

// ---------------- 时间模型 ----------------

export interface SigSegment {
    startBar: number;
    startTick: number;
    ticksPerMeasure: number;
    /** 每小节几拍（读不到时按 4/4）；Sonolus 侧换算 beat 要用 */
    numerator: number;
}
export interface BpmSegment {
    startTick: number;
    startTimeMs: number;
    bpm: number;
}

interface TimingLike {
    tickSegments?: { sig?: unknown; bpm?: unknown };
    bpmChanges?: unknown;
    barChanges?: unknown;
}

export function sigSegments(chart: TimingLike): SigSegment[] {
    const raw = chart.tickSegments?.sig;
    const list: SigSegment[] = [];
    if (Array.isArray(raw)) {
        for (const s of raw as Array<Record<string, unknown>>) {
            const startBar = Number(s?.startBar);
            const startTick = Number(s?.startTick);
            const tpm = Number(s?.ticksPerMeasure);
            if (Number.isFinite(startBar) && Number.isFinite(startTick) && tpm > 0) {
                const numerator = Number(s?.numerator) > 0 ? Number(s.numerator) : Math.max(1, Math.round(tpm / 480));
                list.push({ startBar, startTick, ticksPerMeasure: tpm, numerator });
            }
        }
    }
    if (!list.length) {
        // 退化: 只有 barChanges(或什么都没有)时按 4/4 处理, tick 从 0 起
        const bars = Array.isArray(chart.barChanges) ? (chart.barChanges as Array<Record<string, unknown>>) : [];
        if (bars.length) {
            for (const b of bars) {
                const startBar = Number(b?.bar);
                const tpm = Number(b?.rhythmicUnit) > 0 ? Number(b.rhythmicUnit) : 1920;
                const beats = Number(b?.beatsPerBar) > 0 ? Number(b.beatsPerBar) : 4;
                if (Number.isFinite(startBar)) list.push({ startBar, startTick: startBar * tpm, ticksPerMeasure: tpm, numerator: beats });
            }
        } else {
            list.push({ startBar: 0, startTick: 0, ticksPerMeasure: 1920, numerator: 4 });
        }
    }
    return list.sort((a, b) => a.startBar - b.startBar);
}

export function bpmSegments(chart: TimingLike): BpmSegment[] {
    const raw = chart.tickSegments?.bpm;
    const list: BpmSegment[] = [];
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
            const startTick = Number(b?.bar) * ru + Number(b?.rhythm ?? 0);
            const startTimeMs = Number(b?.timeMs);
            const bpm = Number(b?.bpm);
            if (Number.isFinite(startTick) && Number.isFinite(startTimeMs) && bpm > 0) {
                list.push({ startTick, startTimeMs, bpm });
            }
        }
    }
    return list.sort((a, b) => a.startTick - b.startTick);
}

/** 落在 key 所在的分段(段都按起点排过序) */
function sigAt(list: SigSegment[], bar: number): SigSegment {
    let hit = list[0];
    for (const s of list) {
        if (s.startBar <= bar) hit = s;
        else break;
    }
    return hit;
}

function bpmAt(list: BpmSegment[], tick: number): BpmSegment {
    let hit = list[0];
    for (const s of list) {
        if (s.startTick <= tick) hit = s;
        else break;
    }
    return hit;
}

/** 音符在谱面里的位置 → tick(用于重算 tick 字段与小节线时间) */
export function tickOfNote(
    note: { bar: number; rhythm: number; rhythmicUnit: number; op?: number; barProgress?: number },
    sig: SigSegment[]
): number {
    const seg = sigAt(sig, note.bar);
    const frac =
        opShape(note.op) === 'combo' && Number.isFinite(note.barProgress)
            ? (note.barProgress as number)
            : note.rhythm / note.rhythmicUnit;
    return seg.startTick + (note.bar - seg.startBar) * seg.ticksPerMeasure + frac * seg.ticksPerMeasure;
}

export function msAtTick(tick: number, bpm: BpmSegment[]): number {
    const seg = bpmAt(bpm, tick);
    return seg.startTimeMs + (tick - seg.startTick) * (60000 / (seg.bpm * 480));
}

// ---------------- 校验与归一化 ----------------

interface NormalizableNote {
    id: number;
    op: number;
    opName?: string;
    bar: number;
    rhythm: number;
    rhythmicUnit: number;
    timeMs: number;
    barProgress?: number;
    laneStartFloat: number;
    laneEndFloat: number;
    pairNoteId?: number;
    lineIds?: number[];
    lineIndices?: number[];
    judgement?: boolean;
    [key: string]: unknown;
}

function bad(msg: string): never {
    throw AppError.validation(msg);
}

function num(v: unknown): number | undefined {
    return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

export interface NormalizedChart {
    /** 归一化后的完整对象; 调用方 JSON.stringify 后原样入库 */
    chart: Record<string, unknown>;
    noteCount: number;
    judgementNoteCount: number;
}

/**
 * 校验 + 归一化。过不了就抛 AppError.validation(中文原因)。
 * 归一化只写派生字段, 未知字段原样保留。
 */
export function normalizeChart(raw: unknown): NormalizedChart {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) bad('谱面数据必须是一个对象');
    const input = raw as Record<string, unknown>;

    if (input.format !== CHART_FORMAT) bad(`谱面格式不支持(需要 ${CHART_FORMAT})`);
    const laneCount = num(input.laneCount);
    if (!laneCount || !Number.isInteger(laneCount) || laneCount < 1 || laneCount > 32) {
        bad('轨道数(laneCount)必须是 1~32 的整数');
    }
    const rawNotes = input.notes;
    // 允许空谱: 空白底稿本来就是从零开始写, 但发布时要求至少有一个音符(见 publish 路由)
    if (!Array.isArray(rawNotes)) bad('谱面的 notes 必须是数组');
    if (rawNotes.length > MAX_NOTE_COUNT) bad(`音符数超过上限(${MAX_NOTE_COUNT})`);

    // ---- 逐个音符校验 ----
    const ids = new Set<number>();
    const notes: NormalizableNote[] = [];
    for (let i = 0; i < rawNotes.length; i++) {
        const n = rawNotes[i] as Record<string, unknown> | null;
        const where = `第 ${i + 1} 个音符`;
        if (!n || typeof n !== 'object') bad(`${where}不是一个对象`);
        const id = num(n.id);
        if (!id || !Number.isInteger(id) || id <= 0) bad(`${where}的 id 不合法`);
        if (ids.has(id)) bad(`音符 id 重复: ${id}`);
        ids.add(id);
        const op = num(n.op);
        if (!op || !CHART_OPS[op]) bad(`${where}的操作码(${String(n.op)})不认识`);
        const bar = num(n.bar);
        if (bar === undefined || !Number.isInteger(bar) || bar < 0 || bar > MAX_BARS) bad(`${where}的小节号不合法`);
        const isCombo = opShape(op) === 'combo';
        const rhythmicUnit = num(n.rhythmicUnit);
        /*
         * 判定音符必须给正整数 rhythmicUnit；**Combo（路径点）放宽**：
         * 它的位置真值是 `barProgress`（见 tickOfNote —— 两边算 tick 时都不用 rhythm/rhythmicUnit），
         * 而官方导出会给路径点写 `rhythm=0, rhythmicUnit=0`：全量缓存里 56589 个 Combo 中有 10 个这样，
         * 全在 100111（Odd Dice）的那条线上，且 barProgress 依次是 0/1/2…（≥1 表示跨到后面第几个小节）。
         * 以前这里一律卡正整数，导致「基于官方曲目 → 导入官方谱面」在这首歌上直接建不了谱。
         */
        const ruOk = rhythmicUnit !== undefined && Number.isInteger(rhythmicUnit) && rhythmicUnit > 0;
        if (!isCombo && !ruOk) bad(`${where}的 rhythmicUnit 不合法`);
        const rhythm = num(n.rhythm);
        // Combo 的 rhythm 只是 1/8 量化索引，官方导出在"小节末尾"会出现 rhythm == rhythmicUnit
        // （位置真值在 barProgress），所以对 Combo 允许取到边界值；rhythmicUnit 缺失/为 0 时不做比较
        if (
            rhythm === undefined ||
            rhythm < 0 ||
            (isCombo ? ruOk && rhythm > rhythmicUnit : rhythm >= (rhythmicUnit as number))
        ) {
            bad(`${where}的 rhythm 超出小节范围`);
        }
        const timeMs = num(n.timeMs);
        if (timeMs === undefined || timeMs < 0) bad(`${where}的时间不合法`);
        const lsf = num(n.laneStartFloat);
        const lef = num(n.laneEndFloat);
        // 官方谱里有 **宽度为 0 的隐藏标记**（GuideBegin/GuideEnd/HiddenSlideBegin 等：
        // laneEndFloat = laneStartFloat - 1，width 也是 0），所以只要求宽度不为负
        if (lsf === undefined || lef === undefined || lef < lsf - 1) bad(`${where}的轨道范围不合法`);
        // 轨道允许越界(官方谱实测出现过 -3 与 26), 只做一个宽松的 sanity 上限
        if (Math.abs(lsf) > laneCount * 4 || Math.abs(lef) > laneCount * 4) bad(`${where}的轨道位置太离谱`);
        if (n.judgement !== undefined && typeof n.judgement !== 'boolean') bad(`${where}的 judgement 必须是布尔值`);
        notes.push(n as unknown as NormalizableNote);
    }

    // ---- 滑条线 ----
    const rawLines = input.lines;
    const lines: Array<{ lineId: number; type: string; noteIds: number[]; comboIds: number[] }> = [];
    if (rawLines !== undefined) {
        if (!Array.isArray(rawLines)) bad('lines 必须是数组');
        const lineIds = new Set<number>();
        for (const l of rawLines as Array<Record<string, unknown>>) {
            const lineId = num(l?.lineId);
            if (!lineId || !Number.isInteger(lineId) || lineId <= 0) bad('长条线缺少合法的 lineId');
            if (lineIds.has(lineId)) bad(`长条线 lineId 重复: ${lineId}`);
            lineIds.add(lineId);
            const type = typeof l.type === 'string' && l.type ? l.type.slice(0, 32) : 'long';
            const collect = (v: unknown, what: string): number[] => {
                if (v === undefined) return [];
                if (!Array.isArray(v)) bad(`长条线 #${lineId} 的 ${what} 必须是数组`);
                const out: number[] = [];
                for (const x of v as unknown[]) {
                    const id = num(x);
                    if (!id || !Number.isInteger(id) || !ids.has(id)) bad(`长条线 #${lineId} 引用了不存在的音符`);
                    if (!out.includes(id)) out.push(id);
                }
                return out;
            };
            lines.push({ lineId, type, noteIds: collect(l.noteIds, 'noteIds'), comboIds: collect(l.comboIds, 'comboIds') });
        }
    }

    // ---- 时间模型(用于重算 tick 与小节线) ----
    const sig = sigSegments(input);
    const bpm = bpmSegments(input);
    const noteById = new Map<number, NormalizableNote>();
    for (const n of notes) noteById.set(n.id, n);

    // 线内顺序按时间排; Combo 的 lineBeginId/lineEndId 指向线的首尾节点
    for (const line of lines) {
        const at = (id: number) => noteById.get(id)?.timeMs ?? 0;
        line.noteIds.sort((a, b) => at(a) - at(b) || a - b);
        line.comboIds.sort((a, b) => at(a) - at(b) || a - b);
    }
    const lineOfNote = new Map<number, Array<{ line: (typeof lines)[number]; index: number }>>();
    for (const line of lines) {
        line.noteIds.forEach((id, index) => {
            const arr = lineOfNote.get(id) ?? [];
            arr.push({ line, index });
            lineOfNote.set(id, arr);
        });
        for (const id of line.comboIds) {
            const arr = lineOfNote.get(id) ?? [];
            if (!arr.some(x => x.line === line)) arr.push({ line, index: -1 });
            lineOfNote.set(id, arr);
        }
    }

    // ---- 逐音符归一化 ----
    let judgementNoteCount = 0;
    let lastNoteTimeMs = 0;
    for (const n of notes) {
        const shape = opShape(n.op);
        n.opName = CHART_OPS[n.op].name;
        if (n.judgement !== false) {
            judgementNoteCount++;
            if (n.timeMs > lastNoteTimeMs) lastNoteTimeMs = n.timeMs;
        }
        const refs = lineOfNote.get(n.id) ?? [];
        n.lineIds = refs.map(r => r.line.lineId);
        if (shape === 'note') {
            n.lineIndices = refs.map(r => r.index);
            n.tick = Math.round(tickOfNote(n, sig));
            n.barProgress = Math.fround(n.rhythm / n.rhythmicUnit);
            n.laneStart = Math.floor(n.laneStartFloat);
            n.laneEnd = Math.floor(n.laneEndFloat);
            n.width = Math.fround(n.laneEndFloat - n.laneStartFloat + 1);
            n.widthFloat = n.width;
            n.laneWidth = (n.laneEnd as number) - (n.laneStart as number) + 1;
            n.laneIndexFloat = n.laneStartFloat;
            n.laneIndex = n.laneStart;
        } else {
            // Combo: barProgress 是权威位置, 不改; 只保证 width 与轨道浮点一致
            delete n.tick;
            delete n.laneIndex;
            delete n.laneIndexFloat;
            delete n.laneWidth;
            n.width = Math.fround(n.laneEndFloat - n.laneStartFloat + 1);
            const best = refs.find(r => r.index >= 0)?.line;
            if (best && best.noteIds.length) {
                n.lineBeginId = best.noteIds[0];
                n.lineEndId = best.noteIds[best.noteIds.length - 1];
            }
        }
        // 配对目标没了的悬挂引用清掉(播放器只拿它画调试连线, 留着是垃圾数据)
        if (n.pairNoteId && !noteById.has(n.pairNoteId)) n.pairNoteId = 0;
        // 非判定音符按官方惯例不显示
        if (n.op === 122 || n.op === 82 || n.op === 100 || n.op === 103 || n.op === 104) {
            if (n.judgement === undefined) n.judgement = false;
        }
    }

    // ---- 顶层归一化 ----
    const counts: Record<string, number> = {};
    for (const n of notes) counts[n.opName as string] = (counts[n.opName as string] ?? 0) + 1;

    const chart: Record<string, unknown> = {
        ...input,
        notes: notes.sort((a, b) => a.timeMs - b.timeMs || a.id - b.id),
        lines,
        counts,
        judgementNoteCount,
        lastNoteTimeMs,
    };

    // tickSegments/小节线: 时间模型存在就重算(编辑器改完 timeMs 后它们必须跟着走)
    if (bpm.length && sig.length) {
        const rawSig = Array.isArray(input.tickSegments && (input.tickSegments as { sig?: unknown }).sig)
            ? ((input.tickSegments as { sig: Array<Record<string, unknown>> }).sig)
            : [];
        chart.tickSegments = {
            ...(input.tickSegments as object | undefined),
            bpm: bpm.map(s => ({ startTick: s.startTick, startTimeMs: Math.round(s.startTimeMs), bpm: s.bpm })),
            sig: sig.map(s => {
                const keep = rawSig.find(r => Number(r?.startBar) === s.startBar);
                return {
                    startBar: s.startBar,
                    startTick: s.startTick,
                    ticksPerMeasure: s.ticksPerMeasure,
                    // 分子按每小节拍数推; 原数据带了就沿用
                    numerator: Number(keep?.numerator) || Math.round(s.ticksPerMeasure / 480),
                    denominator: Number(keep?.denominator) || 4,
                };
            }),
        };
        chart.barLineTimeMs = computeBarLineTimes(sig, bpm, lastNoteTimeMs);
    }

    return { chart, noteCount: notes.length, judgementNoteCount };
}

function computeBarLineTimes(sig: SigSegment[], bpm: BpmSegment[], lastNoteTimeMs: number): number[] {
    const out: number[] = [];
    for (let bar = 0; bar < MAX_BARS; bar++) {
        const seg = sigAt(sig, bar);
        const tick = seg.startTick + (bar - seg.startBar) * seg.ticksPerMeasure;
        const t = Math.floor(msAtTick(tick, bpm));
        if (t > lastNoteTimeMs) break;
        out.push(t);
    }
    return out;
}

/** 存库前的字节上限检查(字符串转义后会比谱面本体更大, 所以放宽到 6MB) */
export function assertChartSize(chartJson: string): void {
    const bytes = Buffer.byteLength(chartJson, 'utf8');
    if (bytes > MAX_CHART_BYTES) {
        bad(`谱面数据太大(${Math.round(bytes / 1024)}KB), 上限 ${MAX_CHART_BYTES / 1024 / 1024}MB`);
    }
}

// ---------------- 发布到论坛 ----------------

/** 发布时自动生成的帖子标题/正文; 链接指回自制谱详情页 */
export function buildForumContent(input: {
    id: number;
    title: string;
    songTitle: string;
    /** 自带音源的谱面才有作者填的艺术家 */
    songArtist?: string;
    difficulty: string;
    noteCount: number;
    description?: string | null;
}): { title: string; content: string } {
    const diff = input.difficulty.toUpperCase();
    const desc = (input.description ?? '').trim();
    const artist = (input.songArtist ?? '').trim();
    const song = oneLine(artist ? `${input.songTitle} · ${artist}` : input.songTitle, 120);
    const lines = [
        `**曲目**：${song}　**难度**：${diff}　**音符数**：${input.noteCount}`,
        '',
        desc || '（作者没有写简介）',
        '',
        `[▶ 打开谱面页试玩并下载](/community/selfmade/${input.id})`,
    ];
    return { title: `【自制谱】${oneLine(input.title, 100)}`, content: lines.join('\n') };
}
