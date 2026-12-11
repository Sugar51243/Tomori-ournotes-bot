import type { RawNote } from '@/types/chart';

/**
 * 画布几何：时间轴竖直向下（像游戏本体），24 条轨道横向铺开。
 * 全部是纯函数，命中测试与绘制共用同一套换算，保证"看到的"就是"点得到的"。
 */

export interface Viewport {
    /** 画布顶边对应的时间 */
    topMs: number;
    /** 纵向比例：1ms 占多少像素 */
    pxPerMs: number;
    width: number;
    height: number;
    /**
     * 时间轴翻转：true 时"时间越晚越靠上"—— 下落视图用它，
     * 未来的音符从上方掉向判定线，跟游戏里的方向一致；卷帘视图是 false（时间向下）。
     */
    flip?: boolean;
}

/** 音符在画布上的固定高度（像素），不随缩放变化 —— 太小的音符点不中 */
export const NOTE_H = 10;
/** 顶部标尺高度 */
export const RULER_H = 22;

export function yOf(ms: number, vp: Viewport): number {
    return vp.flip ? RULER_H + (vp.topMs - ms) * vp.pxPerMs : RULER_H + (ms - vp.topMs) * vp.pxPerMs;
}

export function msAtY(y: number, vp: Viewport): number {
    return vp.flip ? vp.topMs - (y - RULER_H) / vp.pxPerMs : vp.topMs + (y - RULER_H) / vp.pxPerMs;
}

/** 可视时间区间（翻转轴下上下两端的先后会反过来，这里统一成 [早, 晚]） */
export function visibleRange(vp: Viewport): { from: number; to: number } {
    const a = msAtY(0, vp);
    const b = msAtY(vp.height + RULER_H, vp);
    return a <= b ? { from: a, to: b } : { from: b, to: a };
}

/** 轨道坐标（可以是小数）→ 画布 x。0 号轨的左边缘是 0 */
export function laneX(laneFloat: number, laneCount: number, width: number): number {
    return (laneFloat / laneCount) * width;
}

export function xToLane(x: number, laneCount: number, width: number): number {
    return (x / width) * laneCount;
}

export interface NoteBox {
    x: number;
    y: number;
    w: number;
    h: number;
}

/**
 * 音符矩形。闭区间 [laneStartFloat, laneEndFloat]：宽度 = 差 + 1 条轨道。
 * `noteH` 可调：开了官方皮肤时音符画得更高（跟游戏比例一致），命中区也要跟着变，否则点不到上半截。
 */
export function noteBox(note: RawNote, vp: Viewport, laneCount: number, noteH: number = NOTE_H): NoteBox {
    const x = laneX(note.laneStartFloat, laneCount, vp.width);
    const w = Math.max(3, laneX(note.laneEndFloat - note.laneStartFloat + 1, laneCount, vp.width));
    return { x, y: yOf(note.timeMs, vp) - noteH / 2, w, h: noteH };
}

function inBox(b: NoteBox, x: number, y: number): boolean {
    return x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h;
}

/**
 * 命中测试。从**后往前**找（时间晚的画在上面），允许上下各多 3px 的容差 ——
 * 密集谱面里音符会挨在一起，严格命中会很难点。
 *
 * 两轮：**先找判定音符，再找路径点（Combo）** —— 路径点是看不见的插值点，
 * 不该抢走它上面那些真正的键的点击（插中继节点后尤其明显）。
 */
export function hitNote(notes: RawNote[], x: number, y: number, vp: Viewport, laneCount: number, noteH: number = NOTE_H): RawNote | null {
    const pad = 3;
    const hitAt = (n: RawNote): boolean => {
        const b = noteBox(n, vp, laneCount, noteH);
        return inBox({ ...b, y: b.y - pad, h: b.h + pad * 2 }, x, y);
    };
    for (let i = notes.length - 1; i >= 0; i--) {
        if (isComboNote(notes[i])) continue;
        if (hitAt(notes[i])) return notes[i];
    }
    for (let i = notes.length - 1; i >= 0; i--) {
        if (!isComboNote(notes[i])) continue;
        if (hitAt(notes[i])) return notes[i];
    }
    return null;
}

function isComboNote(n: { op: number }): boolean {
    return n.op === 120 || n.op === 121;
}

/** 命中音符的左右边缘（改宽度用）；返回 'start' | 'end' | null */
export function hitEdge(note: RawNote, x: number, vp: Viewport, laneCount: number, noteH: number = NOTE_H): 'start' | 'end' | null {
    const b = noteBox(note, vp, laneCount, noteH);
    const tol = Math.min(8, Math.max(3, b.w / 6));
    if (Math.abs(x - b.x) <= tol) return 'start';
    if (Math.abs(x - (b.x + b.w)) <= tol) return 'end';
    return null;
}

/** 可视时间窗口内的音符（notes 按 timeMs 排过序，二分找起点）；noteH 是音符画多高，边上的音符别被裁掉 */
export function visibleNotes(notes: RawNote[], vp: Viewport, noteH: number = NOTE_H): RawNote[] {
    const r = visibleRange(vp);
    const from = r.from - noteH / vp.pxPerMs;
    const to = r.to + noteH / vp.pxPerMs;
    let lo = 0;
    let hi = notes.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (notes[mid].timeMs < from) lo = mid + 1;
        else hi = mid;
    }
    const out: RawNote[] = [];
    for (let i = lo; i < notes.length && notes[i].timeMs <= to; i++) out.push(notes[i]);
    return out;
}

/** 带子的一条边：某时刻的左右轨道边界 */
export interface BandPoint {
    ms: number;
    ls: number;
    le: number;
}

/**
 * 长条**背景带**的形状点。
 *
 * 规则（与游戏里的观感一致）：
 *  - **两端贴着键**：头/尾取节点自己的左右边界，带子从键上"长出来"，不会和键脱节；
 *  - **中间段按路径点（Combo）**：它们是"背景"，可以用「长条背景 占轨/偏移」单独调宽、平移。
 * 没有路径点的线（比如整小节粒度下的短滑条）整条都用节点。
 */
export function bandPointsOf(line: { noteIds: number[]; comboIds: number[] }, byId: Map<number, RawNote>): BandPoint[] {
    const pick = (ids: number[]): BandPoint[] =>
        ids
            .map(id => byId.get(id))
            .filter((n): n is RawNote => !!n)
            .map(n => ({ ms: n.timeMs, ls: n.laneStartFloat, le: n.laneEndFloat }))
            .sort((a, b) => a.ms - b.ms);

    const nodes = pick(line.noteIds);
    const combos = pick(line.comboIds);
    if (combos.length >= 2 && nodes.length >= 1) {
        const out = [...combos];
        const first = nodes[0];
        const last = nodes[nodes.length - 1];
        // 划键收尾/开头的节点（op41/op42）：它的 laneStart/laneEnd 是**划键的判定区域**
        // （方向划键会横向摊开，实测过 laneEnd 比路径点宽出 4 格），不是长条的宽度。
        // 直接拿它收尾，整条带子会在尾部甩出去 —— 这种用相邻路径点的宽度，只借用它的时刻。
        const flickEnd = (id: number): boolean => {
            const op = byId.get(id)?.op;
            return op === 41 || op === 42;
        };
        // 两端用键自己的占轨（不是外推路径点的宽度）——带子与键在头尾严丝合缝
        if (first.ms <= combos[0].ms) {
            const head = flickEnd(line.noteIds[0]) ? { ms: first.ms, ls: combos[0].ls, le: combos[0].le } : first;
            out.unshift(head);
        }
        if (last !== first && last.ms >= combos[combos.length - 1].ms) {
            const tail = flickEnd(line.noteIds[line.noteIds.length - 1])
                ? { ms: last.ms, ls: combos[combos.length - 1].ls, le: combos[combos.length - 1].le }
                : last;
            out.push(tail);
        }
        return out;
    }
    return pick([...line.noteIds, ...line.comboIds]);
}

/**
 * 命中滑条**带子**（不是节点本身）：用来在滑条中间插中继节点。
 * 对每条线的相邻节点对做梯形判定：把点击处按时间线性插值出左右边界，x 落在里面就算命中。
 * 返回命中的线与该处的时间。
 */
export function hitSlideBand(
    lines: Array<{ lineId: number; noteIds: number[]; comboIds: number[] }>,
    byId: Map<number, RawNote>,
    x: number,
    y: number,
    vp: Viewport,
    laneCount: number
): { lineId: number; ms: number } | null {
    for (const line of lines) {
        const pts = bandPointsOf(line, byId); // 与画出来的带子同一套形状，点到哪就是哪
        if (pts.length < 2) continue;
        for (let i = 0; i < pts.length - 1; i++) {
            const a = pts[i];
            const b = pts[i + 1];
            const ya = yOf(a.ms, vp);
            const yb = yOf(b.ms, vp);
            const lo = Math.min(ya, yb);
            const hi = Math.max(ya, yb);
            if (y < lo || y > hi) continue;
            const t = hi - lo < 1e-6 ? 0 : (y - ya) / (yb - ya);
            const ls = a.ls + (b.ls - a.ls) * t;
            const le = a.le + (b.le - a.le) * t;
            const x0 = laneX(ls, laneCount, vp.width);
            const x1 = laneX(le + 1, laneCount, vp.width);
            if (x >= x0 && x <= x1) {
                return { lineId: line.lineId, ms: a.ms + (b.ms - a.ms) * t };
            }
        }
    }
    return null;
}

/** 框选：时间 × 轨道 的矩形里的音符 */
export function notesInRect(notes: RawNote[], a: { ms: number; lane: number }, b: { ms: number; lane: number }): RawNote[] {
    const [t0, t1] = a.ms <= b.ms ? [a.ms, b.ms] : [b.ms, a.ms];
    const [l0, l1] = a.lane <= b.lane ? [a.lane, b.lane] : [b.lane, a.lane];
    return notes.filter(n => {
        const nl = n.laneStartFloat;
        const nr = n.laneEndFloat;
        return n.timeMs >= t0 && n.timeMs <= t1 && nr >= l0 && nl <= l1;
    });
}
