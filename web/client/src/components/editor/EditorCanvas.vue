<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { isComboOp, type NoteSkinPack, type NoteSkinSprite, type RawNote } from '@/types/chart';
import {
    NOTE_H,
    RULER_H,
    bandPointsOf,
    hitEdge,
    hitNote,
    hitSlideBand,
    laneX,
    msAtY,
    noteBox,
    notesInRect,
    visibleNotes,
    visibleRange,
    xToLane,
    yOf,
    type BandPoint,
    type Viewport,
} from './canvasView';
import { SNAP_OPTIONS, barAtTick, barTicksIn, bpmSegments, gridTicksOf, groupSelectionRows, lineKindOf, msAtTick, noteTick, sigSegments, snapTick, tickAtMs, tickOfBarFrac, type BpmPoint } from './chartMath';
import type { ChartEditor } from './useChartEditor';

/**
 * 编辑器画布。两种视图：
 *  - **下落**（默认）：判定线固定在画布下方 62% 处，谱面朝它掉下来 —— 与游戏里的观感一致。
 *    滚轮直接拖时间轴（就像在游戏里前后拖），播放头就是判定线。
 *  - **卷帘**：整首铺开，滚动浏览，适合看全局、批量调整。
 *
 * 交互：左键点选/拖动/框选/放音符（画笔画出的音符横向拖一下决定宽度）；
 * 右键拖动是**橡皮擦**（扫过即删）；顶部标尺拖动 = 拖时间；Ctrl+滚轮缩放；Alt 自由拖动不吸附。
 */
const props = defineProps<{
    editor: ChartEditor;
    /** 音频波形（峰值包络），由上层解码后传进来 */
    waveform?: { peaks: Float32Array; durationMs: number } | null;
    /** 官方音符皮肤（精灵表）与已载入的图集；拿不到就退回色块画法 */
    skin?: NoteSkinPack | null;
    skinImage?: HTMLImageElement | null;
}>();

/** 开了官方皮肤时音符画多高：跟游戏比例一致（约一条轨道的宽度），命中区同步 */
const noteH = computed(() => {
    if (!props.skin || !props.skinImage || !ed.tool.value.showSkin) return NOTE_H;
    const laneW = size.value.w / Math.max(1, ed.chart.value.laneCount);
    return Math.max(8, Math.min(26, laneW * 0.95));
});
const emit = defineEmits<{ (e: 'seek', ms: number): void; (e: 'timing'): void }>();

const ed = props.editor;
const host = ref<HTMLElement | null>(null);
const canvas = ref<HTMLCanvasElement | null>(null);
const size = ref({ w: 800, h: 600 });

/** 官方谱里"不显示"的那几类（隐藏/引导；op101 判定但不显示）：辅助点开关关掉时一并藏起来 */
const INVISIBLE_OPS = new Set([80, 82, 100, 101, 102, 103, 104, 122]);

/** 判定线在画布中的纵向位置（下落视图） */
const JUDGE_RATIO = 0.62;
const judgeY = (): number => RULER_H + (size.value.h - RULER_H) * JUDGE_RATIO;

type Mode =
    | { kind: 'idle' }
    | { kind: 'move'; noteId: number; wasSelected: boolean; lastTick: number; lastLane: number; moved: boolean }
    | { kind: 'resize'; noteId: number; edge: 'start' | 'end' }
    | { kind: 'marquee'; x0: number; y0: number; x1: number; y1: number }
    | { kind: 'place'; x0: number; x1: number; y0: number; tick: number; lane: number }
    | { kind: 'slide'; tick0: number; lane0: number; x0: number; y0: number; x1: number; y1: number }
    | { kind: 'pan'; startY: number; startMs: number; startTopMs: number }
    /** BPM 画笔：把 fromBar 那个变速点拖到 lastBar（拖动期间只预览，松手才真的改） */
    | { kind: 'bpm'; fromBar: number; lastBar: number }
    | { kind: 'erase' }
    | { kind: 'seek' };

const mode = ref<Mode>({ kind: 'idle' });
/** 鼠标位置：画笔模式下画一个"将要放在这里"的幽灵预览 */
const hover = ref<{ x: number; y: number } | null>(null);
/** 鼠标悬在滑条带子上：高亮提示"点这里可以插中继节点" */
const hoverBand = ref<{ lineId: number; ms: number } | null>(null);

/**
 * 视口。下落视图里时间轴是**翻转**的：越晚越靠上，未来的音符从上方掉向判定线 ——
 * topMs 因此表示"画布顶边对应的时间"（比播放头更晚），判定线钉在 62% 处不动。
 */
const vp = computed<Viewport>(() => {
    const v = ed.view.value;
    const height = size.value.h - RULER_H;
    if (v.mode === 'fall') {
        const topMs = ed.playheadMs.value + (judgeY() - RULER_H) / v.pxPerMs;
        return { topMs, pxPerMs: v.pxPerMs, width: size.value.w, height, flip: true };
    }
    return { topMs: v.topMs, pxPerMs: v.pxPerMs, width: size.value.w, height };
});

/** 变速点在画布上的 y（按它的时间；下落视图里越晚越靠上） */
function bpmY(p: { bar: number }, v: Viewport): number {
    const chart = ed.chart.value;
    return yOf(msAtTick(tickOfBarFrac(p.bar, 0, sigSegments(chart)), bpmSegments(chart)), v);
}

/** 命中的变速点：离标记线足够近就算（拖动、右键删除都靠它） */
function bpmHitAt(y: number): BpmPoint | null {
    const v = vp.value;
    let best: BpmPoint | null = null;
    let bestDist = 12;
    for (const p of ed.bpmPoints()) {
        const d = Math.abs(bpmY(p, v) - y);
        if (d < bestDist) {
            bestDist = d;
            best = p;
        }
    }
    return best;
}

/**
 * 用户点这一下想抓哪个变速点：先按标记线命中，再退一步 —— 落在某个变速点**所在的小节**里也算。
 * 标记线画在小节起点，而放点时是点哪儿就吸到最近的小节，所以刚放下的点常常离鼠标半个小节远；
 * 只认 12 像素的话，用户"照着自己刚点的位置再点一下"会变成又放一个（然后被告知已存在）。
 */
function bpmTargetAt(y: number): BpmPoint | null {
    const hit = bpmHitAt(y);
    if (hit) return hit;
    const bar = barAtTick(tickAtY(y), sigSegments(ed.chart.value), 1).bar;
    return ed.bpmPoints().find(p => p.bar === bar) ?? null;
}

/** 某条标记线的画法：虚线 + 速度标签（选中/正拖着时加粗高亮） */
function drawBpmMarker(ctx: CanvasRenderingContext2D, w: number, y: number, label: string, on: boolean): void {
    if (y < RULER_H - 1 || y > size.value.h + 1) return;
    const line = Math.round(y) + 0.5;
    ctx.save();
    ctx.strokeStyle = on ? colors.warn : withAlpha(colors.warn, 0.75);
    ctx.lineWidth = on ? 2 : 1;
    ctx.setLineDash(on ? [] : [7, 4]);
    ctx.beginPath();
    ctx.moveTo(0, line);
    ctx.lineTo(w, line);
    ctx.stroke();
    ctx.setLineDash([]);
    // 标签贴在左边，压一层背景色，谱面密集处也读得清
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'left';
    const textW = ctx.measureText(label).width + 8;
    ctx.fillStyle = withAlpha(colors.bg, 0.85);
    ctx.fillRect(2, line - 14, textW, 13);
    ctx.fillStyle = on ? colors.warn : withAlpha(colors.warn, 0.95);
    ctx.fillText(label, 6, line - 4);
    ctx.restore();
}

/** 变速点：只有真的存在变速（或正拿着 BPM 画笔）时才画，平时不打扰画面 */
function drawBpmMarkers(ctx: CanvasRenderingContext2D, v: Viewport, w: number): void {
    const points = ed.bpmPoints();
    const tool = ed.tool.value.mode === 'bpm';
    if (points.length < 2 && !tool) return;
    const drag = mode.value.kind === 'bpm' ? mode.value : null;
    for (const p of points) {
        if (drag && p.bar === drag.fromBar) continue; // 正在拖的那条画在预览位置
        const label = p.bar === 0 ? `基准 ${p.bpm}` : `第 ${p.bar} 小节 · ${p.bpm}`;
        drawBpmMarker(ctx, w, bpmY(p, v), label, ed.selectedBpmBar.value === p.bar);
    }
    if (drag) {
        const bpm = points.find(p => p.bar === drag.fromBar)?.bpm ?? 0;
        drawBpmMarker(ctx, w, bpmY({ bar: drag.lastBar }, v), `第 ${drag.lastBar} 小节 · ${bpm}`, true);
    }
    // 悬停预览：告诉他"点这里会在第几小节加一个变速点"
    const hov = hover.value;
    if (tool && !drag && mode.value.kind === 'idle' && hov && hov.y > RULER_H) {
        const bar = barAtTick(tickAtMs(msAtY(hov.y, v), bpmSegments(ed.chart.value)), sigSegments(ed.chart.value), 1).bar;
        const y = Math.round(bpmY({ bar }, v)) + 0.5;
        ctx.save();
        ctx.strokeStyle = withAlpha(colors.ok, 0.7);
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = colors.ok;
        ctx.font = '10px ui-monospace, monospace';
        ctx.fillText(`点这里 = 第 ${bar} 小节加变速点`, 6, y - 4);
        ctx.restore();
    }
}

// ---------------- 绘制 ----------------

let raf = 0;
let colors = readColors();

function readColors() {
    const st = getComputedStyle(document.documentElement);
    const v = (name: string, fallback: string) => st.getPropertyValue(name).trim() || fallback;
    return {
        bg: v('--bg-elev-1', '#16161c'),
        lane: v('--bg-elev-3', '#242430'),
        border: v('--border', '#333'),
        borderSubtle: v('--border-subtle', '#2a2a33'),
        accent: v('--accent', '#ff6b9d'),
        accent2: v('--accent-2', '#57c8f5'),
        accent3: v('--accent-3', '#b388ff'),
        text: v('--text', '#eee'),
        mute: v('--text-mute', '#777'),
        ok: v('--ok', '#5ec97a'),
        warn: v('--warn', '#ffb454'),
    };
}

function requestDraw(): void {
    if (raf) return;
    raf = requestAnimationFrame(() => {
        raf = 0;
        draw();
    });
}

function draw(): void {
    const el = canvas.value;
    const ctx = el?.getContext('2d');
    if (!el || !ctx) return;
    const { w, h } = size.value;
    const v = vp.value;
    const chart = ed.chart.value;
    const laneCount = chart.laneCount;
    const fall = ed.view.value.mode === 'fall';
    const jy = judgeY();

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = colors.bg;
    ctx.fillRect(0, 0, w, h);

    // 音频波形（背景）：对鼓点/人声摆音符用
    if (ed.tool.value.showWaveform) drawWaveform(ctx, v, w, h);

    // 轨道竖线
    ctx.strokeStyle = colors.borderSubtle;
    ctx.lineWidth = 1;
    for (let i = 1; i < laneCount; i++) {
        const x = Math.round(laneX(i, laneCount, w)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(x, RULER_H);
        ctx.lineTo(x, h);
        ctx.stroke();
    }

    // 小节线 / 拍线（翻转轴下先取可视时间区间，免得首尾颠倒）
    const sig = sigSegments(chart);
    const bpm = bpmSegments(chart);
    const range = visibleRange(v);
    const fromTick = tickAtMs(range.from, bpm);
    const toTick = tickAtMs(range.to, bpm);
    const fromBar = Math.max(0, Math.floor(fromTick / (sig[0].ticksPerMeasure || 1920)) - 1);
    const toBar = Math.ceil(toTick / (sig[0].ticksPerMeasure || 1920)) + 1;
    ctx.textAlign = 'left';
    ctx.font = '10px ui-monospace, monospace';
    // 拍线与分格线（比小节线淡）：选了多细的分格，这里就画多细的网格
    const snap = ed.tool.value.snap;
    const tickFrom = Math.min(tickAtMs(range.from, bpm), tickAtMs(range.to, bpm));
    const tickTo = Math.max(tickAtMs(range.from, bpm), tickAtMs(range.to, bpm));
    let gridLines = 0;
    for (const seg of sig) {
        const beats = Math.max(1, seg.numerator);
        const beatTicks = seg.ticksPerMeasure / beats;
        const grid = gridTicksOf(snap, sig, seg.startBar); // 0 = 不吸附
        const step = grid > 0 ? Math.min(beatTicks, grid) : beatTicks;
        if (step <= 0) continue;
        const segEnd = (() => {
            const next = sig.find(s => s.startBar > seg.startBar);
            return next ? next.startTick : tickTo + seg.ticksPerMeasure;
        })();
        if (segEnd < tickFrom || seg.startTick > tickTo) continue;
        for (let t = Math.ceil(Math.max(seg.startTick, tickFrom) / step) * step; t <= Math.min(segEnd, tickTo); t += step) {
            if (gridLines++ > 3000) break;
            const y = Math.round(yOf(msAtTick(t, bpm), v)) + 0.5;
            if (y < RULER_H || y > h) continue;
            if (Math.abs(t - Math.round(t / seg.ticksPerMeasure) * seg.ticksPerMeasure) < 1e-6) continue; // 小节线另外画
            const isBeat = Math.abs(t % beatTicks) < 1e-6 || Math.abs((t % beatTicks) - beatTicks) < 1e-6;
            ctx.strokeStyle = isBeat ? withAlpha(colors.border, 0.85) : withAlpha(colors.borderSubtle, 0.9);
            ctx.beginPath();
            ctx.moveTo(0, y);
            ctx.lineTo(w, y);
            ctx.stroke();
        }
    }

    for (const { bar, tick } of barTicksIn(sig, fromBar, toBar)) {
        const y = Math.round(yOf(tickAtMs(tick, bpm), v)) + 0.5;
        if (y < RULER_H || y > h) continue;
        ctx.strokeStyle = colors.border;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
        ctx.fillStyle = colors.mute;
        ctx.fillText(String(bar), 3, y + 10);
    }

    // 变速点（BPM 画笔放的那些）：压在网格上、音符下
    drawBpmMarkers(ctx, v, w);

    // 滑条带（用每个点的左右边界连成一条带子，和游戏里的滑条形状一致）
    if (ed.tool.value.showLines) drawSlideBands(ctx, v, laneCount);

    // 命中/形状共用的查表（带子高亮与选区摘要都要用，声明放前面免得踩 TDZ）
    const bandById = new Map(chart.notes.map(n => [n.id, n]));
    const bandPtsOf = (lineId: number): BandPoint[] => {
        const line = (chart.lines ?? []).find(l => l.lineId === lineId);
        return line ? bandPointsOf(line, bandById) : [];
    };

    // 选中序号（按 时间→id 排序）：画在音符角上，多选时一眼看清选了哪几个
    const selOrder = new Map<number, number>();
    if (ed.selection.value.size) {
        [...ed.selection.value]
            .map(id => chart.notes.find(n => n.id === id))
            .filter((n): n is RawNote => !!n)
            .sort((a, b) => a.timeMs - b.timeMs || a.id - b.id)
            .forEach((n, i) => selOrder.set(n.id, i + 1));
    }

    // 音符：路径点先画（在下层），判定音符压在上面 —— 与点击优先级一致
    const shown = visibleNotes(chart.notes, v, noteH.value);
    for (const n of shown) {
        if (!ed.tool.value.showHidden && INVISIBLE_OPS.has(n.op)) continue;
        if (isComboOp(n.op)) drawNote(ctx, n, v, laneCount, selOrder.get(n.id));
    }
    for (const n of shown) {
        if (!ed.tool.value.showHidden && INVISIBLE_OPS.has(n.op)) continue;
        if (!isComboOp(n.op)) drawNote(ctx, n, v, laneCount, selOrder.get(n.id));
    }

    // 左上角常驻一句选区摘要（和「连成滑条」同一套分组口径）
    if (selOrder.size) {
        const text = selectionSummary([...selOrder.keys()].map(id => bandById.get(id)).filter((n): n is RawNote => !!n));
        ctx.font = '11px ui-monospace, monospace';
        const tw = ctx.measureText(text).width;
        ctx.fillStyle = withAlpha(colors.bg, 0.55);
        roundRect(ctx, 6, RULER_H + 6, tw + 12, 18, 4);
        ctx.fill();
        ctx.fillStyle = colors.text;
        ctx.fillText(text, 12, RULER_H + 19);
    }

    // 带子高亮：悬停的那一段 + 已选中的那一段（选中后按 Delete 就能断开）
    const hb = hoverBand.value;
    const sg = ed.selectedSegment.value;
    if (ed.tool.value.showLines) {
        ctx.save();
        ctx.font = '10px ui-monospace, monospace';
        if (hb && hb.lineId !== sg?.lineId) {
            const seg = bandSegmentOf(bandPtsOf(hb.lineId), hb.ms);
            if (seg) {
                ctx.globalAlpha = 0.28;
                ctx.fillStyle = colors.accent2;
                fillBandSegment(ctx, seg, laneCount, w, v);
                ctx.globalAlpha = 1;
                ctx.fillStyle = colors.text;
                ctx.fillText(ed.tool.value.mode === 'select' ? '点一下选中这一段（Delete 断开）' : '点击插入中继节点', 8, yOf(hb.ms, v) - 6);
            }
        }
        if (sg) {
            const seg = bandSegmentOf(bandPtsOf(sg.lineId), sg.ms);
            if (seg) {
                ctx.globalAlpha = 0.45;
                ctx.fillStyle = colors.accent2;
                fillBandSegment(ctx, seg, laneCount, w, v);
                ctx.globalAlpha = 1;
                ctx.strokeStyle = colors.accent2;
                ctx.lineWidth = 1.6;
                ctx.beginPath();
                ctx.moveTo(laneX(seg[0].ls, laneCount, w), yOf(seg[0].ms, v));
                ctx.lineTo(laneX(seg[1].ls, laneCount, w), yOf(seg[1].ms, v));
                ctx.lineTo(laneX(seg[1].le + 1, laneCount, w), yOf(seg[1].ms, v));
                ctx.lineTo(laneX(seg[0].le + 1, laneCount, w), yOf(seg[0].ms, v));
                ctx.closePath();
                ctx.stroke();
                ctx.fillStyle = colors.text;
                ctx.fillText('已选中这一段连接：Delete 断开', 8, yOf(seg[0].ms, v) - 6);
            }
        }
        ctx.restore();
    }

    // 滑条拖拽预览：一头一尾 + 中间的带子
    if (mode.value.kind === 'slide') {
        const m = mode.value;
        const laneCount2 = laneCount;
        const x0 = laneX(Math.min(m.lane0, xToLane(m.x1, laneCount2, w)), laneCount2, w);
        const x1 = laneX(Math.max(m.lane0, xToLane(m.x1, laneCount2, w)) + 1, laneCount2, w);
        ctx.save();
        ctx.globalAlpha = 0.3;
        ctx.fillStyle = colors.accent2;
        ctx.beginPath();
        ctx.moveTo(laneX(m.lane0, laneCount2, w), m.y0);
        ctx.lineTo(laneX(m.lane0 + 1, laneCount2, w), m.y0);
        ctx.lineTo(x1, m.y1);
        ctx.lineTo(x0, m.y1);
        ctx.closePath();
        ctx.fill();
        ctx.globalAlpha = 1;
        ctx.setLineDash([4, 3]);
        ctx.strokeStyle = colors.accent2;
        const ph = noteH.value;
        ctx.strokeRect(laneX(m.lane0, laneCount2, w), m.y0 - ph / 2, Math.max(3, laneX(1, laneCount2, w)), ph);
        ctx.strokeRect(x0, m.y1 - ph / 2, Math.max(3, x1 - x0), ph);
        ctx.setLineDash([]);
        ctx.restore();
    }

    // 画笔幽灵预览：鼠标位置 + 吸附后的时间/轨道
    const hov = hover.value;
    if (hov && ed.tool.value.mode === 'note' && mode.value.kind === 'idle' && hov.y > RULER_H) {
        const tick = snapTick(tickAtMs(msAtY(hov.y, v), bpm), ed.tool.value.snap, sig);
        const gh = noteH.value;
        const y = yOf(msAtTick(tick, bpm), v) - gh / 2;
        // 幽灵必须和**实际放置**用同一套几何：以鼠标处为**中心**（`placeNote` 那边也是
        // `round(lane − width/2)`），否则幽灵画在左边、音符落在中间，看着就像"预览没更新"。
        const brushWidth = Math.max(1, ed.tool.value.width);
        const lane = Math.round(xToLane(hov.x, laneCount, w) - brushWidth / 2);
        const gx = laneX(lane, laneCount, w);
        // 幽灵按**画笔占轨宽度**画：放下之前就能看出会有多宽
        const gw = Math.max(3, laneX(brushWidth, laneCount, w));
        // 有官方皮肤就预览精灵本身：幽灵长什么样，放下就是什么样
        const ghost = brushSprite();
        ctx.save();
        ctx.globalAlpha = ghost ? 0.55 : 0.45;
        if (ghost) {
            drawSkinSprite(ctx, ghost.pack, ghost.img, ghost.sp, gx, y, gw, gh);
        } else {
            ctx.fillStyle = colors.ok;
            roundRect(ctx, gx, y, gw, gh, 4);
            ctx.fill();
        }
        ctx.globalAlpha = 1;
        ctx.setLineDash([3, 2]);
        ctx.strokeStyle = colors.ok;
        ctx.strokeRect(gx + 0.5, y + 0.5, gw - 1, gh - 1);
        ctx.setLineDash([]);
        ctx.fillStyle = colors.mute;
        ctx.font = '10px ui-monospace, monospace';
        ctx.fillText(`第 ${lane} 轨`, gx + 2, y - 3);
        ctx.restore();
    }

    // 框选
    if (mode.value.kind === 'marquee') {
        const m = mode.value;
        ctx.strokeStyle = colors.accent;
        ctx.fillStyle = withAlpha(colors.accent, 0.08);
        const x = Math.min(m.x0, m.x1);
        const y = Math.min(m.y0, m.y1);
        const rw = Math.abs(m.x1 - m.x0);
        const rh = Math.abs(m.y1 - m.y0);
        ctx.fillRect(x, y, rw, rh);
        ctx.setLineDash([4, 3]);
        ctx.strokeRect(x, y, rw, rh);
        ctx.setLineDash([]);
    }
    if (mode.value.kind === 'place') {
        const m = mode.value;
        ctx.strokeStyle = colors.ok;
        ctx.fillStyle = withAlpha(colors.ok, 0.15);
        const x = Math.min(m.x0, m.x1);
        const span = Math.abs(m.x1 - m.x0);
        // 没横向拖就按画笔占轨宽度画（和松手后真正放下的形状一致）
        const rw = span < 3 ? Math.max(3, laneX(1, laneCount, w) * Math.max(1, ed.tool.value.width)) : Math.max(2, span);
        const ph = noteH.value;
        ctx.fillRect(x, m.y0 - ph / 2, rw, ph);
        ctx.strokeRect(x, m.y0 - ph / 2, rw, ph);
    }

    // 谱面开始点：开始之前的音频区间渲染成一大格（那里没有谱面）
    {
        const startMs = bpmSegments(chart)[0]?.startTimeMs ?? 0;
        const yStart = yOf(startMs, v);
        const yZero = yOf(0, v);
        ctx.save();
        if (startMs > 0) {
            const top = Math.min(yStart, yZero);
            const hgt = Math.abs(yZero - yStart);
            ctx.fillStyle = withAlpha(colors.mute, 0.16);
            ctx.fillRect(0, top, w, hgt);
            ctx.setLineDash([6, 4]);
            ctx.strokeStyle = withAlpha(colors.mute, 0.7);
            ctx.beginPath();
            ctx.moveTo(0, Math.round(yZero) + 0.5);
            ctx.lineTo(w, Math.round(yZero) + 0.5);
            ctx.stroke();
            ctx.setLineDash([]);
            ctx.fillStyle = colors.mute;
            ctx.font = '11px ui-monospace, monospace';
            ctx.textAlign = 'center';
            ctx.fillText('音频开始（谱面之前）', w / 2, (top + hgt / 2 + 4) | 0);
            ctx.textAlign = 'left';
        }
        if (yStart >= RULER_H - 1 && yStart <= h + 1) {
            ctx.strokeStyle = colors.ok;
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.moveTo(0, Math.round(yStart) + 0.5);
            ctx.lineTo(w, Math.round(yStart) + 0.5);
            ctx.stroke();
            ctx.fillStyle = colors.ok;
            ctx.font = '11px ui-monospace, monospace';
            ctx.fillText(`谱面开始 ${(startMs / 1000).toFixed(3)}s`, 4, yStart + (fall ? 14 : -4));
        }
        ctx.restore();
    }

    // 判定线 / 播放头
    if (fall) {
        // 判定线下方（已经过去的谱面）压暗一点，像游戏里音符越过判定线就消失
        ctx.fillStyle = withAlpha(colors.bg, 0.72);
        ctx.fillRect(0, jy, w, h - jy);
        ctx.strokeStyle = colors.ok;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(0, jy + 0.5);
        ctx.lineTo(w, jy + 0.5);
        ctx.stroke();
        ctx.fillStyle = colors.ok;
        ctx.font = '10px ui-monospace, monospace';
        ctx.fillText('判定线', 4, jy - 4);
    } else {
        const py = Math.round(yOf(ed.playheadMs.value, v)) + 0.5;
        if (py >= RULER_H && py <= h) {
            ctx.strokeStyle = colors.ok;
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.moveTo(0, py);
            ctx.lineTo(w, py);
            ctx.stroke();
            ctx.fillStyle = colors.ok;
            ctx.beginPath();
            ctx.moveTo(0, py - 4);
            ctx.lineTo(7, py);
            ctx.lineTo(0, py + 4);
            ctx.fill();
        }
    }

    // 顶部标尺
    ctx.fillStyle = colors.lane;
    ctx.fillRect(0, 0, w, RULER_H);
    ctx.strokeStyle = colors.border;
    ctx.beginPath();
    ctx.moveTo(0, RULER_H + 0.5);
    ctx.lineTo(w, RULER_H + 0.5);
    ctx.stroke();
    ctx.fillStyle = colors.mute;
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'left';
    ctx.fillText(`${(ed.playheadMs.value / 1000).toFixed(2)}s`, 6, 14);
    ctx.textAlign = 'right';
    // 右上角常驻显示当前的 BPM 与分格 —— 改完立刻能在这里看到生效结果
    const snapOpt = SNAP_OPTIONS.find(o => o.key === ed.tool.value.snap);
    const bpmNow = Math.round(bpmSegments(chart)[0]?.bpm ?? 0);
    const changes = bpmSegments(chart).length;
    ctx.fillText(
        `${bpmNow} BPM${changes > 1 ? `（${changes} 段变速）` : ''} · 分格 ${snapOpt?.label ?? '-'} · ${fall ? '下落' : '卷帘'}`,
        w - 6,
        14
    );
    ctx.textAlign = 'left';
}

/**
 * 波形：以画布中线为轴，上下对称画振幅包络。
 * 竖着逐像素扫（最多几百行），把每行的时间映射到峰值桶 —— 便宜且够清楚。
 */
function drawWaveform(ctx: CanvasRenderingContext2D, v: Viewport, w: number, h: number): void {
    const wf = props.waveform;
    if (!wf || !wf.peaks.length || wf.durationMs <= 0) return;
    const n = wf.peaks.length;
    const range = visibleRange(v);
    const yTop = Math.max(RULER_H, Math.floor(Math.min(yOf(range.from, v), yOf(range.to, v))));
    const yBot = Math.min(h, Math.ceil(Math.max(yOf(range.from, v), yOf(range.to, v))));
    const cx = w / 2;
    ctx.save();
    ctx.fillStyle = withAlpha(colors.accent2, 0.16);
    for (let y = yTop; y <= yBot; y++) {
        const ms = msAtY(y, v);
        if (ms < 0 || ms > wf.durationMs) continue;
        const idx = Math.min(n - 1, Math.max(0, Math.floor((ms / wf.durationMs) * n)));
        const amp = wf.peaks[idx];
        if (amp <= 0.002) continue;
        const half = amp * (w * 0.46);
        ctx.fillRect(cx - half, y, half * 2, 1);
    }
    ctx.restore();
}

function withAlpha(hex: string, a: number): string {
    const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
    if (!m) return hex;
    const n = parseInt(m[1], 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

/**
 * 选区摘要：选了哪几个键、几行、行形状（`2-1-2` 这种）。
 * 行分组用的是「连成滑条」同一套口径（groupSelectionRows），所以这句话就是连线的预告。
 */
function selectionSummary(notes: RawNote[]): string {
    const rows = groupSelectionRows(notes);
    if (rows.length <= 1) return `已选中 ${notes.length} 个键 · 同一行（连不成一条）`;
    return `已选中 ${notes.length} 个键 · ${rows.length} 行 · ${rows.map(r => r.length).join('-')}`;
}

/** 带子上某一时刻落在哪一段（相邻两个形状点之间）——悬停/选中都是按"段"高亮的 */
function bandSegmentOf(pts: BandPoint[], ms: number): [BandPoint, BandPoint] | null {
    if (pts.length < 2) return null;
    for (let i = 0; i < pts.length - 1; i++) {
        if (ms >= pts[i].ms - 1e-6 && ms <= pts[i + 1].ms + 1e-6) return [pts[i], pts[i + 1]];
    }
    return null;
}

/** 把带子的一段填成四边形（左右边界各一条边） */
function fillBandSegment(ctx: CanvasRenderingContext2D, seg: [BandPoint, BandPoint], laneCount: number, w: number, v: Viewport): void {
    const [a, b] = seg;
    ctx.beginPath();
    ctx.moveTo(laneX(a.ls, laneCount, w), yOf(a.ms, v));
    ctx.lineTo(laneX(b.ls, laneCount, w), yOf(b.ms, v));
    ctx.lineTo(laneX(b.le + 1, laneCount, w), yOf(b.ms, v));
    ctx.lineTo(laneX(a.le + 1, laneCount, w), yOf(a.ms, v));
    ctx.closePath();
    ctx.fill();
}

/**
 * 长条带：形状点见 bandPointsOf（按路径点画、两端外推到头尾），把左右边界连成多边形。
 * **轨迹线**（不判定的装饰线）用另一套配色 + 虚线边框区分 —— 转换过的线一眼能看出是哪种。
 */
function drawSlideBands(ctx: CanvasRenderingContext2D, v: Viewport, laneCount: number): void {
    const chart = ed.chart.value;
    const byId = new Map(chart.notes.map(n => [n.id, n]));
    for (const line of chart.lines ?? []) {
        const pts = bandPointsOf(line, byId);
        if (pts.length < 2) continue;
        const selected = line.lineId === ed.selectedLineId.value;
        const guide = lineKindOf(line, chart.notes) === 'guide';
        const tint = guide ? colors.accent3 : colors.accent2;
        ctx.save();
        if (guide) ctx.setLineDash([5, 4]);
        ctx.fillStyle = withAlpha(tint, selected ? 0.28 : guide ? 0.10 : 0.18);
        ctx.strokeStyle = withAlpha(tint, selected ? 0.9 : guide ? 0.55 : 0.5);
        ctx.lineWidth = selected ? 1.6 : 1;
        ctx.beginPath();
        pts.forEach((p, i) => {
            const x = laneX(p.ls, laneCount, v.width);
            const y = yOf(p.ms, v);
            i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
        });
        for (let i = pts.length - 1; i >= 0; i--) {
            ctx.lineTo(laneX(pts[i].le + 1, laneCount, v.width), yOf(pts[i].ms, v));
        }
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.restore();
    }
}

/** 官方皮肤里这颗音符该用哪个主体精灵（拿不到就返回 undefined，退回色块画法） */
function bodySpriteOf(n: RawNote): string | undefined {
    const bodies = props.skin?.bodies;
    if (!bodies) return undefined;
    // 划键身体按方向取素材（左划绿 / 右划粉红 / 无方向金），与游戏一致
    const flickBody = () =>
        n.direction === 'Left' ? (bodies.flickLeft ?? bodies.flick) : n.direction === 'Right' ? (bodies.flickRight ?? bodies.flick) : bodies.flick;
    switch (n.op) {
        case 1:
            return bodies.tap;
        case 20:
            return bodies.slide;
        case 21:
            return bodies.slideConnect;
        case 22:
            return bodies.slideEnd;
        case 40:
        case 41:
        case 42:
            // 滑条头尾的划键（op41/42）也用划键素材——它们在游戏里就是划键
            return flickBody();
        case 60:
        case 61:
        case 62:
        case 63:
            return bodies.trace;
        default:
            // 辅助点/引导：拿最接近的主体精灵画个虚影（op101 判定但不显示，也归这里）
            return bodies.tap;
    }
}

/** 当前画笔对应的官方精灵（幽灵预览用）：没皮肤 / 关掉了返回 undefined，退回色块预览 */
function brushSprite(): { pack: NoteSkinPack; sp: NoteSkinSprite; img: HTMLImageElement } | undefined {
    const skin = props.skin;
    const img = props.skinImage;
    if (!skin || !img || !ed.tool.value.showSkin) return undefined;
    const name = bodySpriteOf({ op: ed.tool.value.op } as RawNote);
    const sp = name ? skin.sprites[name] : undefined;
    return sp ? { pack: skin, sp, img } : undefined;
}

/**
 * Unity 的精灵矩形是**左下原点**，图集 PNG 是左上原点 —— 采样前必须垂直翻转。
 * 不翻会采到相邻素材：tap 变黄绿渐变、滑条变灰条纹、trace/slideEnd 整块透明。
 * （bot 的 OurNotesPreview 出图代码同此规则。）
 */
function spriteY(pack: NoteSkinPack, sp: NoteSkinSprite): number {
    return pack.atlasHeight - (sp.y + sp.height);
}

/** 九宫格横向拉伸：宽音符用左右边框、中间拉长；窄音符直接整张 */
function drawSkinSprite(ctx: CanvasRenderingContext2D, pack: NoteSkinPack, img: HTMLImageElement, sp: NoteSkinSprite, x: number, y: number, w: number, h: number): void {
    const { x: sx, width: sw, height: sh } = sp;
    if (sw <= 0 || sh <= 0) return;
    const sy = spriteY(pack, sp);
    const l = Math.min(sp.borderLeft, sw / 2);
    const r = Math.min(sp.borderRight, sw / 2);
    if (w <= l + r + 1 || l === 0 || r === 0) {
        ctx.drawImage(img, sx, sy, sw, sh, x, y, w, h);
        return;
    }
    const midW = w - l - r;
    const smidW = sw - l - r;
    ctx.drawImage(img, sx, sy, l, sh, x, y, l, h);
    ctx.drawImage(img, sx + l, sy, smidW, sh, x + l, y, midW, h);
    ctx.drawImage(img, sx + sw - r, sy, r, sh, x + w - r, y, r, h);
}

/**
 * 游戏里不画的点（combo / 隐藏点）在编辑器里的画法：**虚框**。
 * 它们仍然可选中、可编辑，但不用画成音符形状 —— 那会让人以为游戏里也看得见。
 */
function drawGhostBox(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number): void {
    ctx.save();
    ctx.fillStyle = withAlpha(colors.mute, 0.22);
    roundRect(ctx, x, y, w, h, 4);
    ctx.fill();
    ctx.setLineDash([3, 2]);
    ctx.strokeStyle = withAlpha(colors.mute, 0.8);
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();
}

function drawNote(ctx: CanvasRenderingContext2D, n: RawNote, v: Viewport, laneCount: number, order?: number): void {
    const h = noteH.value;
    const b = noteBox(n, v, laneCount, h);
    if (b.y + b.h < RULER_H || b.y > v.height + RULER_H) return;
    const selected = ed.selection.value.has(n.id);
    const combo = isComboOp(n.op);

    // 有官方皮肤就用官方精灵画（游戏里长什么样，这里就什么样）
    const skin = props.skin;
    const img = props.skinImage;
    let drewSkin = false;
    if (skin && img && ed.tool.value.showSkin && !combo) {
        const name = bodySpriteOf(n);
        const sp = name ? skin.sprites[name] : undefined;
        if (sp) {
            if (INVISIBLE_OPS.has(n.op)) {
                // 隐藏点：不画游戏精灵（那套素材是给判定音符看的），用虚框标出位置
                drawGhostBox(ctx, b.x, b.y, b.w, b.h);
                drewSkin = true;
            } else {
                ctx.save();
                drawSkinSprite(ctx, skin, img, sp, b.x, b.y, b.w, b.h);
                // 划键箭头：按宽度选素材（同游戏：窄音符用短箭头），叠在音符上
                if (n.op === 40 || n.op === 41 || n.op === 42) {
                    const dir = (n.direction ?? 'Normal') as 'Normal' | 'Left' | 'Right';
                    const lanes = n.laneEndFloat - n.laneStartFloat + 1;
                    const pick = skin.arrows[dir]?.find(a => lanes <= a.maxWidth) ?? skin.arrows[dir]?.slice(-1)[0];
                    const asp = pick ? skin.sprites[pick.sprite] : undefined;
                    if (asp && asp.width > 0) {
                        // 高度略大于音符（与游戏一致），宽度按素材固有比例 —— 素材已按音符宽度分档，不会过度拉伸
                        const ah = h * 1.3;
                        const aw = (asp.width / asp.height) * ah;
                        const cx = b.x + b.w / 2;
                        const cy = b.y + b.h / 2;
                        const asy = spriteY(skin, asp);
                        if (dir === 'Left') {
                            // 左划素材与右划同形（都朝右）：水平镜像让箭头指向滑动方向
                            ctx.save();
                            ctx.translate(cx, cy);
                            ctx.scale(-1, 1);
                            ctx.drawImage(img, asp.x, asy, asp.width, asp.height, -aw / 2, -ah / 2, aw, ah);
                            ctx.restore();
                        } else {
                            ctx.drawImage(img, asp.x, asy, asp.width, asp.height, cx - aw / 2, cy - ah / 2, aw, ah);
                        }
                    }
                }
                ctx.restore();
                drewSkin = true;
            }
        }
    }

    ctx.save();
    if (combo) {
        // combo 点（op120）游戏里同样不画 —— 与隐藏点一样先给虚框，菱形叠在框里做区分
        drawGhostBox(ctx, b.x, b.y, b.w, b.h);
        const cx = b.x + b.w / 2;
        const cy = b.y + b.h / 2;
        const r = 3.5;
        ctx.fillStyle = withAlpha(colors.warn, 0.8);
        ctx.beginPath();
        ctx.moveTo(cx, cy - r);
        ctx.lineTo(cx + r, cy);
        ctx.lineTo(cx, cy + r);
        ctx.lineTo(cx - r, cy);
        ctx.closePath();
        ctx.fill();
    } else if (!drewSkin) {
        // 注意 op101 是"判定但不显示"，画成隐藏态便于在编辑器里看见它
        const hidden = INVISIBLE_OPS.has(n.op) || combo;
        const flick = n.op === 40 || n.op === 41 || n.op === 42;
        const slide = n.op === 20 || n.op === 21 || n.op === 22;
        const trace = n.op === 60 || n.op === 61 || n.op === 63;
        ctx.fillStyle = hidden
            ? withAlpha(colors.mute, 0.3)
            : trace
              ? withAlpha(colors.accent3, 0.7)
              : slide
                ? withAlpha(colors.accent2, 0.9)
                : flick
                  ? withAlpha(colors.warn, 0.9)
                  : withAlpha(colors.accent, 0.9);
        roundRect(ctx, b.x, b.y, b.w, b.h, 4);
        ctx.fill();
        if (hidden) {
            // 与有皮肤那条路径一致：虚框（填充已在上面画过，这里补描边）
            ctx.setLineDash([3, 2]);
            ctx.strokeStyle = withAlpha(colors.mute, 0.8);
            ctx.lineWidth = 1;
            ctx.stroke();
            ctx.setLineDash([]);
        }
        // 滑动箭头：往 direction 指的方向画个小三角
        if (flick && b.w > 12) {
            ctx.fillStyle = withAlpha('#ffffff', 0.85);
            const dir = n.direction === 'Left' ? -1 : 1;
            const cx = b.x + b.w / 2 + dir * Math.min(6, b.w / 4);
            const cy = b.y + b.h / 2;
            ctx.beginPath();
            ctx.moveTo(cx + dir * 3, cy);
            ctx.lineTo(cx - dir * 3, cy - 3.5);
            ctx.lineTo(cx - dir * 3, cy + 3.5);
            ctx.closePath();
            ctx.fill();
        }
        if (n.critical) {
            ctx.strokeStyle = '#ffd166';
            ctx.lineWidth = 1.6;
            roundRect(ctx, b.x + 0.5, b.y + 0.5, b.w - 1, b.h - 1, 4);
            ctx.stroke();
        }
    }
    if (selected) {
        // 白描边 + accent 外圈（压在官方皮肤上也要看得清），右上角再挂一个序号角标 ——
        // 多选时一眼看清"选了哪几个、什么顺序"（序号按 时间→id 排）
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2.2;
        roundRect(ctx, b.x - 1, b.y - 1, b.w + 2, b.h + 2, 5);
        ctx.stroke();
        ctx.strokeStyle = colors.accent;
        ctx.lineWidth = 1.2;
        roundRect(ctx, b.x - 3, b.y - 3, b.w + 6, b.h + 6, 6);
        ctx.stroke();
        if (order !== undefined) {
            const label = String(order);
            ctx.font = 'bold 10px ui-monospace, monospace';
            const tw = ctx.measureText(label).width;
            const bx = b.x + b.w - tw - 2;
            const by = b.y - 12;
            ctx.fillStyle = colors.accent;
            roundRect(ctx, bx - 3, by, tw + 6, 12, 3);
            ctx.fill();
            ctx.fillStyle = '#ffffff';
            ctx.fillText(label, bx, by + 10);
        }
    }
    ctx.restore();
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
    const rr = Math.min(r, h / 2, w / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
}

// ---------------- 交互 ----------------

function pos(e: { clientX: number; clientY: number }): { x: number; y: number } {
    const rect = (canvas.value as HTMLCanvasElement).getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
}

function tickAtY(y: number): number {
    return tickAtMs(msAtY(y, vp.value), bpmSegments(ed.chart.value));
}

function onPointerDown(e: PointerEvent): void {
    const { x, y } = pos(e);
    try {
        (e.currentTarget as HTMLElement | null)?.setPointerCapture(e.pointerId);
    } catch {
        /* 合成事件没有活动指针，忽略 */
    }
    const chart = ed.chart.value;

    // 右键 = 橡皮擦
    if (e.button === 2) {
        mode.value = { kind: 'erase' };
        ed.beginGesture('擦除音符');
        eraseAt(x, y);
        return;
    }
    // 中键 = 拖时间（任何工具下都能用）
    if (e.button === 1) {
        e.preventDefault();
        mode.value = { kind: 'pan', startY: y, startMs: ed.playheadMs.value, startTopMs: ed.view.value.topMs };
        return;
    }
    if (e.button !== 0) return;

    // 左键点到别处就撤掉"已选中的那一段连接"（点带子时会重新选上）
    ed.setSegment(null);

    // 标尺：拖时间
    if (y < RULER_H) {
        mode.value = { kind: 'seek' };
        emit('seek', msAtY(y, vp.value));
        return;
    }

    const tool = ed.tool.value;
    // 拖时间工具：按住谱面直接拖时间轴（不碰音符）
    if (tool.mode === 'pan') {
        mode.value = { kind: 'pan', startY: y, startMs: ed.playheadMs.value, startTopMs: ed.view.value.topMs };
        return;
    }
    // 变速画笔：点在标记上 = 选中（可拖走），点空白 = 在这一小节加一个变速点
    if (tool.mode === 'bpm') {
        const target = bpmTargetAt(y);
        if (target) {
            ed.selectedBpmBar.value = target.bar;
            // 基准速度（第 0 小节）钉在原地：挪走它等于改整首的速度起点
            if (target.bar !== 0) mode.value = { kind: 'bpm', fromBar: target.bar, lastBar: target.bar };
        } else {
            const bar = barAtTick(tickAtY(y), sigSegments(chart), 1).bar;
            ed.addBpmPoint(bar);
            emit('timing');
        }
        return;
    }
    const hit = hitNote(chart.notes, x, y, vp.value, chart.laneCount, noteH.value);
    if (hit) {
        const edge = hitEdge(hit, x, vp.value, chart.laneCount, noteH.value);
        if (edge && ed.selection.value.has(hit.id)) {
            mode.value = { kind: 'resize', noteId: hit.id, edge };
            ed.beginGesture('调整宽度');
            return;
        }
        const wasSelected = ed.selection.value.has(hit.id);
        if (e.shiftKey || e.ctrlKey || e.metaKey) {
            ed.toggleSelect(hit.id);
        } else if (!wasSelected) {
            ed.setSelection([hit.id]);
        }
        // 点到的音符属于某条线才切换"当前滑条"；点不属于任何线的音符时**保留**当前线，
        // 否则「并入这条滑条」永远选不到目标（选中音符就把线清掉了）
        if ((hit.lineIds ?? []).length) ed.selectedLineId.value = (hit.lineIds ?? [])[0];
        mode.value = {
            kind: 'move',
            noteId: hit.id,
            wasSelected,
            lastTick: tickAtY(y),
            lastLane: xToLane(x, chart.laneCount, vp.value.width),
            moved: false,
        };
        ed.beginGesture('移动音符');
        return;
    }

    // 点在滑条**带子**上（不是在节点上）：
    //  - 选择工具 = 选中这一段连接（再按 Delete 断开）；Alt+点才是插中继节点
    //  - 画笔类工具 = 老习惯：插一个中继节点；按住 Alt 让给画笔放音符
    if (ed.tool.value.showLines) {
        const byId = new Map(chart.notes.map(n => [n.id, n]));
        const band = hitSlideBand(chart.lines ?? [], byId, x, y, vp.value, chart.laneCount);
        const insert = ed.tool.value.mode !== 'select' ? !e.altKey : e.altKey;
        if (band && insert) {
            const lane = xToLane(x, chart.laneCount, vp.value.width);
            const start = Math.max(0, Math.floor(lane));
            ed.addMiddleNode(band.lineId, tickAtMs(band.ms, bpmSegments(chart)), start, start);
            return;
        }
        if (band) {
            // 选中这一段：清空音符选区，免得 Delete 到底是"删音符"还是"断连接"说不清
            ed.setSegment({ lineId: band.lineId, ms: band.ms });
            ed.setSelection([]);
            ed.selectedLineId.value = band.lineId;
            return;
        }
    }

    // 空白：滑条工具拖出一头一尾 / 画笔放音符 / 其它情况框选
    const laneNow = xToLane(x, chart.laneCount, vp.value.width);
    if (tool.mode === 'slide') {
        const sig = sigSegments(chart);
        const tick0 = snapTick(tickAtY(y), tool.snap, sig);
        // 谱面开始之前拖不出滑条：两端都会被夹到 bar 0，变成一条零长度的废线
        if (tick0 < (sig[0]?.startTick ?? 0) - 1e-6) {
            ed.lastAction.value = '这里是谱面开始之前，拖不出长条（想整体平移就用「起始时间」）';
            return;
        }
        mode.value = { kind: 'slide', tick0, lane0: Math.round(laneNow), x0: x, y0: y, x1: x, y1: y };
        return;
    }
    if (tool.mode === 'note' && !e.shiftKey && !e.ctrlKey) {
        const sig = sigSegments(chart);
        // 先按分格吸，再看附近有没有现成音符：有就贴到它的**精确 tick**上
        // （多押、跟已有音符对齐时，这比任何分格都准）
        const mag = magnetTick(tickAtY(y), new Set());
        const tick = mag.hit ? mag.tick : snapTick(tickAtY(y), tool.snap, sig);
        mode.value = { kind: 'place', x0: x, x1: x, y0: y, tick, lane: laneNow };
        return;
    }

    ed.setSelection([]);
    ed.selectedLineId.value = null;
    mode.value = { kind: 'marquee', x0: x, y0: y, x1: x, y1: y };
}

function eraseAt(x: number, y: number): void {
    const chart = ed.chart.value;
    // 拿着 BPM 画笔时，右键擦的是变速点（擦音符留给别的工具，免得误删）
    if (ed.tool.value.mode === 'bpm') {
        // 删除是破坏性的：只认标记线本身（不套"同一小节也算"那层宽容），扫过去才擦得掉
        const point = bpmHitAt(y);
        if (point) {
            ed.removeBpmPoint(point.bar);
            emit('timing');
            requestDraw();
        }
        return;
    }
    const hit = hitNote(chart.notes, x, y, vp.value, chart.laneCount, noteH.value);
    if (!hit) return;
    ed.setSelection([hit.id]);
    ed.deleteSelection();
    ed.setSelection([]);
}

/** 磁吸：拖动时优先贴到附近音符的时间/轨道上（比网格更"懂你"），找不到才用网格 */
function magnetTick(tick: number, exclude: Set<number>): { tick: number; hit: boolean } {
    const v = vp.value;
    const chart = ed.chart.value;
    const sig = sigSegments(chart);
    const pxPerTick = (v.pxPerMs * 60000) / (bpmSegments(chart)[0].bpm * 480);
    const radiusTicks = Math.max(1, 7 / Math.max(pxPerTick, 1e-6));
    let best: number | null = null;
    let bestDist = Infinity;
    for (const n of chart.notes) {
        if (exclude.has(n.id)) continue;
        const t = noteTick(n, sig);
        const d = Math.abs(t - tick);
        if (d < radiusTicks && d < bestDist) {
            bestDist = d;
            best = t;
        }
    }
    return best === null ? { tick: snapTick(tick, ed.tool.value.snap, sig), hit: false } : { tick: best, hit: true };
}

function magnetLane(lane: number, exclude: Set<number>): number {
    const chart = ed.chart.value;
    let best: number | null = null;
    let bestDist = 0.3;
    for (const n of chart.notes) {
        if (exclude.has(n.id)) continue;
        for (const cand of [n.laneStartFloat, n.laneEndFloat + 1]) {
            const d = Math.abs(cand - lane);
            if (d < bestDist) {
                bestDist = d;
                best = cand;
            }
        }
    }
    return best ?? Math.round(lane * 4) / 4;
}

function onPointerMove(e: PointerEvent): void {
    const m = mode.value;
    const { x, y } = pos(e);
    if (m.kind === 'idle') {
        hover.value = { x, y };
        // 悬停在滑条带子上时高亮：提示这里可以点一下插中继节点
        const chart0 = ed.chart.value;
        hoverBand.value =
            y > RULER_H && ed.tool.value.showLines
                ? hitSlideBand(chart0.lines ?? [], new Map(chart0.notes.map(n => [n.id, n])), x, y, vp.value, chart0.laneCount)
                : null;
        requestDraw();
        return;
    }
    const chart = ed.chart.value;

    if (m.kind === 'erase') {
        eraseAt(x, y);
        return;
    }
    if (m.kind === 'pan') {
        const d = (y - m.startY) / vp.value.pxPerMs;
        if (ed.view.value.mode === 'fall') emit('seek', Math.max(0, m.startMs - d));
        else ed.view.value.topMs = Math.max(0, m.startTopMs - d);
        return;
    }
    if (m.kind === 'seek') {
        emit('seek', msAtY(y, vp.value));
        return;
    }
    if (m.kind === 'move') {
        const rawTick = tickAtY(y);
        const rawLane = xToLane(x, chart.laneCount, vp.value.width);
        let targetTick = rawTick;
        let targetLane = rawLane;
        if (!e.altKey) {
            // 先磁吸到附近音符，实在没有就落到网格上
            const mag = magnetTick(rawTick, ed.selection.value);
            targetTick = mag.hit ? mag.tick : snapTick(rawTick, ed.tool.value.snap, sigSegments(chart));
            targetLane = magnetLane(rawLane, ed.selection.value);
        }
        const dTick = targetTick - m.lastTick;
        const dLane = targetLane - m.lastLane;
        if (dTick || dLane) {
            ed.moveSelection(dTick, dLane);
            m.lastTick = targetTick;
            m.lastLane = targetLane;
            m.moved = true;
        }
        return;
    }
    if (m.kind === 'resize') {
        const lane = e.altKey
            ? xToLane(x, chart.laneCount, vp.value.width)
            : magnetLane(xToLane(x, chart.laneCount, vp.value.width), new Set([m.noteId]));
        ed.resizeNote(m.noteId, m.edge, lane);
        return;
    }
    if (m.kind === 'bpm') {
        // 拖动只预览：变速点一改就要重算全谱时间，等松手再落一次
        const bar = barAtTick(tickAtY(y), sigSegments(chart), 1).bar;
        const next = Math.max(1, bar);
        if (next !== m.lastBar) {
            m.lastBar = next;
            requestDraw();
        }
        return;
    }
    if (m.kind === 'marquee') {
        m.x1 = x;
        m.y1 = y;
        requestDraw();
        return;
    }
    if (m.kind === 'place') {
        m.x1 = x;
        requestDraw();
        return;
    }
    if (m.kind === 'slide') {
        m.x1 = x;
        m.y1 = y;
        requestDraw();
    }
}

function onPointerUp(e: PointerEvent): void {
    const m = mode.value;
    mode.value = { kind: 'idle' };
    const chart = ed.chart.value;

    if (m.kind === 'move') {
        ed.endGesture();
        if (!m.moved) {
            const note = chart.notes.find(n => n.id === m.noteId);
            const tool = ed.tool.value;
            if (note && tool.mode === 'note' && note.op !== tool.op) {
                // 涂改：拿着画笔画在已有音符上 → 直接改成这个类型（同一位置放不下第二个音符时就靠它）
                ed.changeOp(note.id, tool.op);
                ed.setSelection([note.id]);
            } else if (note && m.wasSelected) {
                // 点**已经选中**的音符（同类型画笔）→ 按类型链换形态，连点可以一直切
                ed.cycleNoteType(m.noteId);
            }
        }
        return;
    }
    if (m.kind === 'bpm') {
        if (m.lastBar !== m.fromBar) {
            ed.moveBpmPoint(m.fromBar, m.lastBar);
            emit('timing');
        }
        requestDraw();
        return;
    }
    if (m.kind === 'resize' || m.kind === 'erase') {
        ed.endGesture();
        return;
    }
    if (m.kind === 'pan') return;
    if (m.kind === 'slide') {
        const sig = sigSegments(chart);
        const laneEnd = Math.round(xToLane(m.x1, chart.laneCount, vp.value.width));
        const tickEnd = snapTick(tickAtMs(msAtY(m.y1, vp.value), bpmSegments(chart)), ed.tool.value.snap, sig);
        ed.createSlide(
            { tick: m.tick0, laneStart: m.lane0, laneEnd: m.lane0 },
            { tick: tickEnd, laneStart: laneEnd, laneEnd: laneEnd }
        );
        return;
    }
    if (m.kind === 'marquee') {
        const a = { ms: msAtY(m.y0, vp.value), lane: xToLane(m.x0, chart.laneCount, vp.value.width) };
        const b = { ms: msAtY(m.y1, vp.value), lane: xToLane(m.x1, chart.laneCount, vp.value.width) };
        const hit = notesInRect(chart.notes, a, b);
        if (hit.length) ed.setSelection(hit.map(n => n.id));
        requestDraw();
        return;
    }
    if (m.kind === 'place') {
        // 谱面开始之前放不了：那段时间没有谱面，放下去只会产生负时间
        if (m.tick < (sigSegments(chart)[0]?.startTick ?? 0) - 1e-6) {
            ed.lastAction.value = '这里是谱面开始之前，放不了音符（想整体平移就用「起始时间」）';
            return;
        }
        const laneNow = xToLane(m.x1, chart.laneCount, vp.value.width);
        if (Math.abs(laneNow - m.lane) > 0.2) {
            // 横向拖过：拖出来的范围就是占轨（一次点出多轨宽的音符）
            const laneA = Math.min(m.lane, laneNow);
            const laneB = Math.max(m.lane, laneNow);
            const start = Math.floor(laneA);
            const end = Math.max(start, Math.ceil(laneB) - 1);
            ed.placeNote(m.tick, start, end);
        } else {
            // 没拖：用**画笔占轨宽度**（右侧「音符」面板 / 工具栏上那个值）—— 点一下就出那么宽。
            // **以点击位置为音符中心**（以前是"点击处 = 音符左边缘"，落点和看到的位置差半格）。
            // 注意 `m.lane` 是连续坐标（轨道 N 覆盖 [N, N+1)），所以占 w 轨的音符跨度是
            // [start, start+w)、中心在 start + w/2 —— 反解出 start = lane − w/2。
            const width = Math.max(1, ed.tool.value.width);
            const start = Math.round(m.lane - width / 2);
            ed.placeNote(m.tick, start, start + width - 1);
        }
        void e;
    }
}

function onWheel(e: WheelEvent): void {
    e.preventDefault();
    const { y } = pos(e);
    if (e.ctrlKey || e.metaKey) {
        const anchorMs = msAtY(y, vp.value);
        const factor = Math.exp(-e.deltaY * 0.0015);
        const next = Math.max(0.005, Math.min(2, ed.view.value.pxPerMs * factor));
        ed.view.value.pxPerMs = next;
        if (ed.view.value.mode === 'roll') ed.view.value.topMs = Math.max(0, anchorMs - (y - RULER_H) / next);
        return;
    }
    if (ed.view.value.mode === 'fall') {
        // 下落视图：滚轮 = 拖时间轴（判定线不动，谱面走）。
        // **注意这条轴是翻转的**（`flip: true`：越晚的音符画得越高，它们才"往下落"）——
        // 所以"往下滚 = 看更早的内容"要把符号反过来，不然滚轮方向是反的。
        const dir = vp.value.flip ? -1 : 1;
        emit('seek', Math.max(0, ed.playheadMs.value + (dir * e.deltaY) / ed.view.value.pxPerMs));
    } else {
        ed.view.value.topMs = Math.max(0, ed.view.value.topMs + e.deltaY / ed.view.value.pxPerMs);
        ed.view.value.follow = false;
    }
    ed.view.value.topMs = Math.max(0, ed.view.value.topMs);
    requestDraw();
}

// ---------------- 尺寸与重绘 ----------------

let ro: ResizeObserver | null = null;
let themeObserver: MutationObserver | null = null;

function resize(): void {
    const el = host.value;
    const cv = canvas.value;
    if (!el || !cv) return;
    const rect = el.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    size.value = { w: Math.floor(rect.width), h: Math.floor(rect.height) };
    cv.width = Math.floor(rect.width * dpr);
    cv.height = Math.floor(rect.height * dpr);
    cv.style.width = `${Math.floor(rect.width)}px`;
    cv.style.height = `${Math.floor(rect.height)}px`;
    const ctx = cv.getContext('2d');
    ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
    requestDraw();
}

onMounted(() => {
    ro = new ResizeObserver(resize);
    if (host.value) ro.observe(host.value);
    resize();
    themeObserver = new MutationObserver(() => {
        colors = readColors();
        requestDraw();
    });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
});
onBeforeUnmount(() => {
    ro?.disconnect();
    themeObserver?.disconnect();
    if (raf) cancelAnimationFrame(raf);
});

// 播放头动 / 数据变 / 选区变 → 重绘
watch(
    () => ed.playheadMs.value,
    ms => {
        if (ed.view.value.mode === 'roll' && ed.view.value.follow) {
            const v = vp.value;
            const y = yOf(ms, v);
            if (y < RULER_H + 40 || y > size.value.h - 80) {
                ed.view.value.topMs = Math.max(0, ms - (size.value.h * 0.35) / v.pxPerMs);
            }
        }
        requestDraw();
    }
);
watch(
    [
        () => ed.dirty.value,
        () => ed.view.value.pxPerMs,
        () => ed.view.value.topMs,
        () => ed.view.value.mode,
        () => ed.selection.value,
        () => ed.selectedLineId.value,
        // 选中的那段连接（高亮画在带子上）
        () => ed.selectedSegment.value,
        // 变速点：选中/工具切换都要重画（BPM 画笔下还会画悬停预览）
        () => ed.selectedBpmBar.value,
        () => ed.tool.value.mode,
        // 画笔**操作码**：幽灵预览画的就是这个 op 的精灵，换音符类型必须重画
        // （以前没进这张表 —— 切到划键/轨迹，幽灵还是旧那张图，看着像"预览没更新"）
        () => ed.tool.value.op,
        // 画笔占轨宽度：幽灵预览与放置预览都要跟着变
        () => ed.tool.value.width,
        () => ed.tool.value.showHidden,
        () => ed.tool.value.showLines,
        () => ed.tool.value.showWaveform,
        () => ed.tool.value.showSkin,
        () => ed.tool.value.snap,
        // 皮肤包/图集是异步到的：到了要立刻把色块换成官方精灵（也会同步音符高度）
        () => props.skin,
        () => props.skinImage,
    ],
    requestDraw,
    { deep: true }
);

/** 快捷键 F：整首铺开（自动切到卷帘视图） */
function fit(): void {
    const span = Math.max(2000, ed.chart.value.lastNoteTimeMs ?? 0);
    ed.view.value.pxPerMs = Math.max(0.005, Math.min(2, (size.value.h - RULER_H - 40) / span));
    ed.view.value.mode = 'roll';
    ed.view.value.topMs = 0;
    requestDraw();
}

defineExpose({ requestDraw, fit });
</script>

<template>
    <div ref="host" class="canvas-host">
        <canvas
            ref="canvas"
            :class="{ pan: ed.tool.value.mode === 'pan' }"
            @pointerdown="onPointerDown"
            @pointermove="onPointerMove"
            @pointerup="onPointerUp"
            @pointercancel="onPointerUp"
            @pointerleave="hover = null"
            @wheel="onWheel"
            @contextmenu.prevent
        />
    </div>
</template>

<style scoped>
.canvas-host {
    position: relative;
    width: 100%;
    height: 100%;
    min-height: 320px;
    overflow: hidden;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-elev-1);
}
canvas {
    display: block;
    touch-action: none;
    cursor: crosshair;
}
canvas.pan { cursor: grab; }
canvas.pan:active { cursor: grabbing; }
</style>
