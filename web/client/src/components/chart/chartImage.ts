import type { NoteSkinPack, RawChart, RawLine, RawNote } from '@/types/chart';
import { bpmSegments as rawBpmSegments } from './chartGeometry';
import {
    drawCriticalGlow,
    drawFlickArrow,
    drawSkinSprite,
    drawTapDecoration,
    roundRectPath,
    type NoteSkinImage,
} from '../editor/noteSkinDraw';

/**
 * 谱面预览图（本地 canvas 渲染）—— 逻辑移植自 bot 的
 * `src/render/component/OurNotesPreview.ts`，网页和机器人出的图保持同一套版式：
 * 顶部信息条 + 多列折行的演奏区、官方音符皮肤、长条带、节拍线 / BPM 变更线 /
 * 50 音符计数线 / fever 背景带。
 *
 * 与 bot 的差别只有「运行环境」：
 *  - 浏览器 canvas 的内存有上限，画布面积预算比 bot 的 130M 保守（桌面 48M、触屏 24M），
 *    超了自动按预算降低「每秒高度」并在信息条里标注实际流速；
 *  - 所有外部图片（音符图集、封面）都必须是同源 blob / bitmap，否则 canvas 会污染、
 *    `toBlob` 导出 PNG 会直接报错。
 */

export const NOTE_SPEED_DEFAULT = 7.5;
export const NOTE_SPEED_MIN = 1;
export const NOTE_SPEED_MAX = 12;
/** 可选流速档位（下拉框） */
export const NOTE_SPEED_OPTIONS = [2, 3, 4, 5, 6, 7.5, 9, 10.5, 12];

export interface ChartImageHeader {
    id: number;
    title: string;
    artist: string;
    author: string;
    /** 难度显示文本（e.g. EXPERT / 26）；颜色按小写查表 */
    difficulty: string;
    level?: number | string | null;
    cover?: CanvasImageSource | null;
}

export interface ChartImageOptions {
    chart: RawChart;
    header: ChartImageHeader;
    /** 音频时长（ms，决定折列与时间轴）；没有就按最后一个音符估 */
    durationMs?: number;
    skin?: NoteSkinPack | null;
    skinImage?: NoteSkinImage | null;
    noteSpeed?: number;
    /** 画布面积预算（px）；缺省按设备类型取 48M / 24M */
    maxCanvasPixels?: number;
    signal?: AbortSignal;
    onProgress?: (phase: string) => void;
}

export interface ChartImageResult {
    blob: Blob;
    width: number;
    height: number;
    colCount: number;
    /** 实际每秒像素（预算回落时小于 NOTE_SPEED×系数） */
    heightPerSecond: number;
    elapsedMs: number;
}

const LANE_WIDTH = 26;
const BLOCK_DISTANCE = 32;
const MIN_HEIGHT = 500;
const MAX_COLUMNS = 60;
const HEADER_MARGIN = 16;
const HEADER_COVER = 132;
const HEADER_INFO_X = HEADER_MARGIN + HEADER_COVER + HEADER_MARGIN;
const HEADER_COL_GAP = 16;
const HEADER_COLUMNS = 3;
const HEADER_VIEWPORT_W = 1000;
const HEADER_SCALE_FACTOR = 0.75;
const PX_PER_SEC_PER_SPEED = 129.6;

const FONT_STACK =
    '"Microsoft YaHei", "PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", "Malgun Gothic", "Segoe UI Symbol", "Segoe UI Emoji", "SimHei", Arial, sans-serif';

const PLAYFIELD_BG = '#0B1129';
const PLAYFIELD_EDGE = 'rgba(120, 170, 220, 0.55)';
const LANE_LINE = 'rgba(255, 255, 255, 0.07)';
const LANE_LINE_STRONG = 'rgba(255, 255, 255, 0.14)';
const SLIDE_FILL = 'rgba(150, 165, 245, 0.16)';
const SLIDE_EDGE = 'rgba(175, 190, 255, 0.5)';
const NODE_BRIGHT_FILL: Record<string, string> = {
    Trace: 'rgba(214, 208, 255, 0.96)',
    SlideConnect: 'rgba(160, 180, 252, 0.96)',
};
const CRITICAL_GOLD = '#FFC94A';
const BPM_LINE = '#E060C8';
const BEAT_LINE = 'rgba(120, 190, 235, 0.35)';
const BEAT_LINE_HALF = 'rgba(120, 190, 235, 0.16)';

const DIFF_COLORS: Record<string, string> = {
    easy: 'rgb(87, 192, 201)',
    normal: 'rgb(138, 201, 87)',
    hard: 'rgb(239, 161, 25)',
    expert: 'rgb(199, 96, 96)',
    special: 'rgb(195, 96, 199)',
};

// ---------------- 谱面 → 绘制模型 ----------------

type CanonicalType = 'Tap' | 'Flick' | 'SlideBegin' | 'SlideBeginFlick' | 'SlideConnect' | 'SlideEnd' | 'SlideEndFlick' | 'Trace' | 'Combo';

interface CanonicalNote {
    id: number;
    type: CanonicalType;
    timeMs: number;
    laneStartFloat: number;
    laneEndFloat: number;
    critical: boolean;
    direction?: 'Left' | 'Right';
}

interface SlideChain {
    beginMs: number;
    endMs: number;
    points: Array<{ timeMs: number; left: number; right: number }>;
}

interface RenderModel {
    laneCount: number;
    durationMs: number;
    notes: CanonicalNote[];
    slides: SlideChain[];
    bpm: Array<{ bpm: number; timeStartMs: number; timeEndMs: number }>;
    fever: Array<{ startMs: number; endMs: number }>;
    judgementCount: number;
}

const OP_CLASSIFY: Record<string, CanonicalType> = {
    Normal: 'Tap',
    Flick: 'Flick',
    SlideBegin: 'SlideBegin',
    SlideBeginFlick: 'SlideBeginFlick',
    SlideConnection: 'SlideConnect',
    SlideEnd: 'SlideEnd',
    SlideEndFlick: 'SlideEndFlick',
    Combo: 'Combo',
};
const TRACE_OPS = new Set([60, 61, 62, 63, 104, 105]);
const NON_JUDGEMENT_OPS = new Set([80, 82, 100, 103, 122]);

function isJudged(n: RawNote): boolean {
    if (typeof n.judgement === 'boolean') return n.judgement;
    return !NON_JUDGEMENT_OPS.has(n.op);
}

function canonicalTypeOf(n: RawNote): CanonicalType {
    const byName = OP_CLASSIFY[n.opName];
    if (byName) return byName;
    if (TRACE_OPS.has(n.op)) return 'Trace';
    if (n.flick) return 'Flick';
    if (n.judgementType === 'SlideBegin') return 'SlideBegin';
    if (n.judgementType === 'SlideEnd') return 'SlideEnd';
    if (n.judgementType === 'Trace') return 'Trace';
    return 'Tap';
}

function isSlideNodeName(n: RawNote): boolean {
    return (
        n.opName === 'SlideBegin' ||
        n.opName === 'SlideBeginFlick' ||
        n.opName === 'SlideConnection' ||
        n.opName === 'SlideEnd' ||
        n.opName === 'SlideEndFlick' ||
        n.op === 20 ||
        n.op === 21 ||
        n.op === 22 ||
        n.op === 41 ||
        n.op === 42
    );
}

function buildModel(chart: RawChart, durationMsIn?: number): RenderModel {
    const laneCount = chart.laneCount || 24;
    const lastMs = chart.lastNoteTimeMs ?? chart.notes.reduce((m, n) => Math.max(m, Number(n.timeMs) || 0), 0);
    const durationMs = Math.max(1000, Number.isFinite(durationMsIn) && (durationMsIn ?? 0) > 0 ? (durationMsIn as number) : lastMs + 1000);

    const byId = new Map<number, RawNote>();
    for (const n of chart.notes) byId.set(n.id, n);

    // 判定音符（含 Combo，绘制时跳过）
    const notes: CanonicalNote[] = [];
    for (const n of chart.notes) {
        if (!isJudged(n)) continue;
        notes.push({
            id: n.id,
            type: canonicalTypeOf(n),
            timeMs: Number(n.timeMs) || 0,
            laneStartFloat: Number(n.laneStartFloat) || 0,
            laneEndFloat: Number(n.laneEndFloat) || 0,
            critical: !!n.critical,
            direction: n.direction === 'Left' || n.direction === 'Right' ? n.direction : undefined,
        });
    }
    notes.sort((a, b) => a.timeMs - b.timeMs || a.id - b.id);

    const slides: SlideChain[] = [];
    const lines: RawLine[] = Array.isArray(chart.lines) ? chart.lines : [];
    const toPoints = (rawPoints: RawNote[]) =>
        rawPoints
            .map(n => ({ timeMs: Number(n.timeMs) || 0, left: Number(n.laneStartFloat) || 0, right: (Number(n.laneEndFloat) || 0) + 1 }))
            .sort((a, b) => a.timeMs - b.timeMs);
    if (lines.length) {
        for (const line of lines) {
            const nodes = (line.noteIds ?? [])
                .map(id => byId.get(id))
                .filter((n): n is RawNote => !!n)
                .sort((a, b) => (a.timeMs ?? 0) - (b.timeMs ?? 0) || a.id - b.id);
            if (!nodes.length) continue;
            const trace = (line.comboIds ?? [])
                .map(id => byId.get(id))
                .filter((n): n is RawNote => !!n);
            const points = toPoints([...nodes, ...trace]);
            slides.push({ beginMs: nodes[0].timeMs, endMs: nodes[nodes.length - 1].timeMs, points });
        }
    } else {
        // 无 lines 字段时的回退：按 note.lineIds 分组
        const grouped = new Map<number, RawNote[]>();
        for (const n of chart.notes) {
            if (!isSlideNodeName(n)) continue;
            for (const lid of n.lineIds ?? []) {
                const arr = grouped.get(lid) ?? [];
                arr.push(n);
                grouped.set(lid, arr);
            }
        }
        for (const [lid, group] of grouped) {
            group.sort((a, b) => (a.timeMs ?? 0) - (b.timeMs ?? 0) || a.id - b.id);
            const trace = chart.notes.filter(
                n => (n.opName === 'Combo' || n.opName === 'Hidden' || n.op === 120 || n.op === 122) && (n.lineIds ?? []).includes(lid)
            );
            const points = toPoints([...group, ...trace]);
            slides.push({ beginMs: group[0].timeMs, endMs: group[group.length - 1].timeMs, points });
        }
    }

    // BPM 分段
    const bpmRaw = rawBpmSegments(chart);
    const bpm = bpmRaw.map((seg, i) => ({
        bpm: seg.bpm,
        timeStartMs: Number(seg.timeMs) || 0,
        timeEndMs: i + 1 < bpmRaw.length ? Number(bpmRaw[i + 1].timeMs) || 0 : durationMs,
    }));

    // fever 段：优先用 chart.fever，否则由音符的 fever 标记推
    const fever: Array<{ startMs: number; endMs: number }> = [];
    if (Array.isArray(chart.fever) && chart.fever.length) {
        for (const f of chart.fever) {
            const s = Number((f as { start?: { timeMs?: number } })?.start?.timeMs);
            const e = Number((f as { end?: { timeMs?: number } })?.end?.timeMs);
            if (Number.isFinite(s) && Number.isFinite(e)) fever.push({ startMs: s, endMs: e });
        }
    } else {
        let open: number | undefined;
        for (const n of [...chart.notes].sort((a, b) => (a.timeMs ?? 0) - (b.timeMs ?? 0))) {
            if (n.fever === 1 && open === undefined) open = n.timeMs;
            else if (n.fever === 2 && open !== undefined) {
                fever.push({ startMs: open, endMs: n.timeMs });
                open = undefined;
            }
        }
        if (open !== undefined) fever.push({ startMs: open, endMs: durationMs });
    }

    return {
        laneCount,
        durationMs,
        notes,
        slides,
        bpm: bpm.length ? bpm : [{ bpm: 120, timeStartMs: 0, timeEndMs: durationMs }],
        fever,
        judgementCount: chart.judgementNoteCount ?? notes.length,
    };
}

// ---------------- 文本工具（移植自 bot render/component/draw.ts） ----------------

function cleanText(text: string): string {
    return text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, '');
}

function wrapTextLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, maxLines = 2): string[] {
    if (!text) return [];
    const all: string[] = [];
    for (const paragraph of cleanText(text).split('\n')) {
        let current = '';
        for (const ch of paragraph) {
            if (ctx.measureText(current + ch).width > maxWidth && current.length > 0) {
                let head = current;
                let rest = ch;
                if (/[0-9A-Za-z)\]]/.test(current[current.length - 1]) && /[0-9A-Za-z(]/.test(ch)) {
                    const sp = current.lastIndexOf(' ');
                    if (sp > 0 && current.length - sp <= 24) {
                        head = current.slice(0, sp);
                        rest = current.slice(sp + 1) + ch;
                    }
                }
                all.push(head);
                current = rest;
            } else {
                current += ch;
            }
        }
        if (current) all.push(current);
    }
    if (all.length <= maxLines) return all;
    const kept = all.slice(0, maxLines);
    const last = kept[maxLines - 1];
    if (last.length > 1) kept[maxLines - 1] = last.slice(0, last.length - 1) + '…';
    return kept;
}

function adaptText(ctx: CanvasRenderingContext2D, fontSize: number, y: number, height: number): void {
    if (y <= fontSize / 2) ctx.textBaseline = 'top';
    else if (y >= height - fontSize / 2) ctx.textBaseline = 'bottom';
    else ctx.textBaseline = 'middle';
}

function formatTime(ms: number): string {
    const totalSec = Math.floor(ms / 1000);
    return `${Math.floor(totalSec / 60)}:${String(totalSec % 60).padStart(2, '0')}`;
}

// ---------------- 头部信息条 ----------------

interface HeaderTextBlock {
    kind: 'text';
    size: number;
    lineH: number;
    color: string;
    bold?: boolean;
    lines: string[];
    gapBefore: number;
}

interface HeaderTableBlock {
    kind: 'table';
    size: number;
    lineH: number;
    labelColor: string;
    valueColor: string;
    labelW: number;
    rows: { label: string; lines: string[] }[];
    gapBefore: number;
}

type HeaderBlock = HeaderTextBlock | HeaderTableBlock;

interface HeaderLayout {
    height: number;
    colW: number;
    columns: HeaderBlock[][];
}

function headerScaleFor(width: number): number {
    return Math.max(1, width / HEADER_VIEWPORT_W) * HEADER_SCALE_FACTOR;
}

function layoutHeader(
    header: ChartImageHeader,
    model: RenderModel,
    scale: number,
    contentWidth: number,
    noteSpeed: number,
    heightPerSecond: number
): HeaderLayout {
    const s = scale;
    const colW = Math.floor((contentWidth - HEADER_INFO_X - HEADER_MARGIN - HEADER_COL_GAP * (HEADER_COLUMNS - 1)) / HEADER_COLUMNS);
    const probe = document.createElement('canvas').getContext('2d');
    if (!probe) throw new Error('浏览器不支持 canvas 2D');
    const wrap = (text: string, size: number, maxLines: number, width = colW): string[] => {
        probe.font = `${size * s}px ${FONT_STACK}`;
        return wrapTextLines(probe, text, Math.max(20, width * s), maxLines);
    };

    const columns: HeaderBlock[][] = [
        [{ kind: 'text', size: 26, lineH: 34, color: '#FFF', bold: true, lines: wrap(header.title || '未命名谱面', 26, 2), gapBefore: 0 }],
    ];
    if (header.artist) {
        columns[0].push({ kind: 'text', size: 16, lineH: 24, color: '#BBB', lines: wrap(header.artist, 16, 2), gapBefore: 4 });
    }
    const authorLines: string[] = [];
    for (const line of (header.author || '').split('\n')) {
        if (!line) continue;
        for (const wrapped of wrap(line, 14, 2)) authorLines.push(wrapped);
        if (authorLines.length >= 6) break;
    }
    columns[0].push({ kind: 'text', size: 14, lineH: 20, color: '#9aa4b2', lines: authorLines, gapBefore: 8 });

    const bpms = model.bpm.map(b => b.bpm);
    const bpmRange = bpms.length <= 1 ? `${bpms[0] ?? '—'}` : `${Math.min(...bpms)}~${Math.max(...bpms)}`;
    const speedText =
        Math.abs(heightPerSecond - PX_PER_SEC_PER_SPEED * noteSpeed) > 1
            ? `${noteSpeed.toFixed(2)} (降为 ${(heightPerSecond / PX_PER_SEC_PER_SPEED).toFixed(2)})`
            : noteSpeed.toFixed(2);
    const stats: [string, string][] = [
        ['BPM', bpmRange],
        ['时长', formatTime(model.durationMs)],
        ['音符', String(model.judgementCount)],
        ['长条', String(model.slides.length)],
        ['预览流速', speedText],
    ];
    const statsSize = 24;
    probe.font = `${statsSize * s}px ${FONT_STACK}`;
    const labelW = Math.ceil(Math.max(...stats.map(([label]) => probe.measureText(label).width)) / s) + 14;
    const valueW = Math.max(40, colW - labelW);
    columns.push([
        {
            kind: 'table',
            size: statsSize,
            lineH: 32,
            gapBefore: 0,
            labelColor: '#9aa4b2',
            valueColor: '#FFF',
            labelW,
            rows: stats.map(([label, value]) => ({ label, lines: wrap(value, statsSize, 3, valueW) })),
        },
    ]);

    columns.push([
        {
            kind: 'text',
            size: 11,
            lineH: 15,
            color: '#777',
            lines: wrap('本图由 Tomori 本地渲染生成 · 谱面与素材来自 BanG Dream! Our Notes · 仅供学习交流使用', 11, 4),
            gapBefore: 0,
        },
    ]);

    let textH = 0;
    for (const col of columns) {
        let h = 0;
        for (const block of col) {
            h +=
                block.gapBefore +
                (block.kind === 'table'
                    ? block.rows.reduce((sum, row) => sum + row.lines.length * block.lineH, 0)
                    : block.lines.length * block.lineH);
        }
        textH = Math.max(textH, h);
    }
    const height = Math.max((HEADER_COVER + HEADER_MARGIN * 2) * s, textH * s + HEADER_MARGIN * 2 * s);
    return { height, colW, columns };
}

function drawHeader(ctx: CanvasRenderingContext2D, header: ChartImageHeader, layout: HeaderLayout, scale: number): void {
    const s = scale;
    const margin = HEADER_MARGIN * s;
    const coverW = HEADER_COVER * s;
    const colW = layout.colW * s;
    const colX = (i: number) => (HEADER_INFO_X + i * (layout.colW + HEADER_COL_GAP)) * s;
    ctx.fillStyle = '#151515';
    ctx.fillRect(0, 0, ctx.canvas.width, layout.height);
    ctx.fillStyle = 'rgba(255,255,255,0.12)';
    ctx.fillRect(0, layout.height - Math.max(1, s), ctx.canvas.width, Math.max(1, s));

    // 封面 + id / 难度徽章
    ctx.fillStyle = '#222';
    ctx.fillRect(margin, margin, coverW, coverW);
    if (header.cover) {
        try {
            ctx.drawImage(header.cover, margin, margin, coverW, coverW);
        } catch {
            /* 封面失败画占位 */
        }
    }
    ctx.fillStyle = '#1f1e33';
    ctx.fillRect(margin, margin, 96 * s, 22 * s);
    ctx.fillStyle = '#FFF';
    ctx.font = `${15 * s}px Arial, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(header.id), margin + 48 * s, margin + 11 * s, 96 * s);
    const diffKey = header.difficulty.toLowerCase();
    ctx.fillStyle = DIFF_COLORS[diffKey] ?? DIFF_COLORS.expert;
    ctx.fillRect(margin + coverW - 100 * s, margin + coverW - 26 * s, 100 * s, 26 * s);
    ctx.fillStyle = '#FFF';
    ctx.font = `bold ${16 * s}px Arial, sans-serif`;
    const diffLabel = `${header.difficulty.toUpperCase()}${header.level !== undefined && header.level !== null && header.level !== '' ? ` ${header.level}` : ''}`;
    ctx.fillText(diffLabel, margin + coverW - 50 * s, margin + coverW - 13 * s, 100 * s);

    // 信息区各列
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    layout.columns.forEach((blocks, i) => {
        let y = margin;
        for (const block of blocks) {
            y += block.gapBefore * s;
            if (block.kind === 'table') {
                for (const row of block.rows) {
                    const rowTop = y;
                    ctx.fillStyle = block.labelColor;
                    ctx.font = `${block.size * s}px ${FONT_STACK}`;
                    ctx.fillText(row.label, colX(i), rowTop, block.labelW * s);
                    ctx.fillStyle = block.valueColor;
                    for (const line of row.lines) {
                        ctx.fillText(line, colX(i) + block.labelW * s, y, (colW - block.labelW) * s);
                        y += block.lineH * s;
                    }
                }
            } else {
                ctx.fillStyle = block.color;
                ctx.font = `${block.bold ? 'bold ' : ''}${block.size * s}px ${FONT_STACK}`;
                for (const line of block.lines) {
                    ctx.fillText(line, colX(i), y, colW);
                    y += block.lineH * s;
                }
            }
        }
    });
}

// ---------------- 音符 / 长条带绘制 ----------------

function pickBodySprite(pack: NoteSkinPack, note: CanonicalNote): string | undefined {
    const b = pack.bodies;
    switch (note.type) {
        case 'Tap':
            return b.tap;
        case 'SlideBegin':
            return b.slide;
        case 'SlideConnect':
            return b.slideConnect;
        case 'SlideEnd':
            return b.slideEnd;
        case 'Trace':
            return b.trace;
        case 'Flick':
        case 'SlideBeginFlick':
        case 'SlideEndFlick':
            if (note.direction === 'Left') return b.flickLeft ?? b.flick;
            if (note.direction === 'Right') return b.flickRight ?? b.flick;
            return b.flick;
        default:
            return undefined;
    }
}

function isFlickType(type: CanonicalType): boolean {
    return type === 'Flick' || type === 'SlideBeginFlick' || type === 'SlideEndFlick';
}

const FLICK_FALLBACK: Record<string, string> = {
    Normal: 'rgba(240, 200, 127, 0.92)',
    Left: 'rgba(135, 215, 170, 0.92)',
    Right: 'rgba(241, 173, 188, 0.92)',
};

function fallbackFill(type: CanonicalType, direction?: 'Left' | 'Right'): string {
    switch (type) {
        case 'Flick':
        case 'SlideBeginFlick':
        case 'SlideEndFlick':
            return FLICK_FALLBACK[direction ?? 'Normal'] ?? FLICK_FALLBACK.Normal;
        case 'SlideBegin':
            return 'rgba(160, 180, 250, 0.92)';
        case 'SlideConnect':
            return 'rgba(135, 159, 242, 0.85)';
        case 'SlideEnd':
            return 'rgba(93, 128, 227, 0.92)';
        case 'Trace':
            return 'rgba(206, 193, 255, 0.75)';
        default:
            return 'rgba(178, 211, 228, 0.92)';
    }
}

interface DrawEnv {
    colCount: number;
    secondsPerCol: number;
    xOf: (lane: number, col: number) => number;
    yOf: (tMs: number) => number;
}

function drawNote(
    ctx: CanvasRenderingContext2D,
    note: CanonicalNote,
    pack: NoteSkinPack | null | undefined,
    img: NoteSkinImage | null | undefined,
    env: DrawEnv
): void {
    if (note.type === 'Combo') return;
    const col = Math.min(env.colCount - 1, Math.max(0, Math.floor(note.timeMs / 1000 / env.secondsPerCol)));
    const x = env.xOf(note.laneStartFloat, col);
    const w = Math.max(LANE_WIDTH * 0.6, (note.laneEndFloat - note.laneStartFloat + 1) * LANE_WIDTH);
    const centerY = env.yOf(note.timeMs);
    const skin = pack && img ? pack : null;
    const spriteName = skin ? pickBodySprite(skin, note) : undefined;
    const sprite = spriteName ? skin?.sprites[spriteName] : undefined;
    const isNode = note.type === 'SlideConnect' || note.type === 'Trace';

    if (isNode) {
        const h = LANE_WIDTH * 0.7;
        const sw = Math.max(LANE_WIDTH * 0.6, w * 0.85);
        const sx = x + (w - sw) / 2;
        const sy = centerY - h / 2;
        ctx.save();
        ctx.shadowColor = 'rgba(190, 180, 255, 0.75)';
        ctx.shadowBlur = 4;
        ctx.fillStyle = NODE_BRIGHT_FILL[note.type] ?? NODE_BRIGHT_FILL.Trace;
        roundRectPath(ctx, sx, sy, sw, h, 3);
        ctx.fill();
        ctx.restore();
        if (sprite && skin && img) {
            ctx.save();
            ctx.globalAlpha = 0.55;
            drawSkinSprite(ctx, skin, img, sprite, sx, sy, sw, h);
            ctx.restore();
        }
        return;
    }

    const h = LANE_WIDTH * 0.86;
    const y = centerY - h / 2;
    if (sprite && skin && img) {
        drawSkinSprite(ctx, skin, img, sprite, x, y, w, h);
    } else {
        ctx.fillStyle = fallbackFill(note.type, note.direction);
        roundRectPath(ctx, x, y, w, h, 4);
        ctx.fill();
    }

    if (isFlickType(note.type)) {
        drawFlickArrow(ctx, skin ?? null, img ?? null, x + w / 2, centerY, note.direction ?? 'Normal', w / LANE_WIDTH, h);
    }
    if (note.type === 'Tap' && skin && img) {
        drawTapDecoration(ctx, skin, img, x, y, w, h, LANE_WIDTH);
    }
    if (note.critical) drawCriticalGlow(ctx, x, y, w, h);
}

interface RibbonEnv extends DrawEnv {
    colOf: (tMs: number) => number;
    colLeft: (col: number) => number;
    playfieldW: number;
    top: number;
    pfHeight: number;
    yOfCol: (tMs: number, col: number) => number;
}

function drawSlideRibbon(ctx: CanvasRenderingContext2D, slide: SlideChain, env: RibbonEnv): void {
    if (slide.points.length < 2) return;
    const startCol = env.colOf(slide.beginMs);
    const endCol = env.colOf(Math.max(slide.beginMs, slide.endMs - 1));
    for (let col = startCol; col <= endCol; col++) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(env.colLeft(col) - 2, env.top, env.playfieldW + 4, env.pfHeight);
        ctx.clip();
        ctx.beginPath();
        slide.points.forEach((p, i) => {
            const x = env.xOf(p.left, col);
            const y = env.yOfCol(p.timeMs, col);
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
        });
        for (let i = slide.points.length - 1; i >= 0; i--) {
            const p = slide.points[i];
            ctx.lineTo(env.xOf(p.right, col), env.yOfCol(p.timeMs, col));
        }
        ctx.closePath();
        ctx.fillStyle = SLIDE_FILL;
        ctx.fill();
        ctx.strokeStyle = SLIDE_EDGE;
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.restore();
    }
}

// ---------------- 主渲染入口 ----------------

function defaultMaxPixels(): number {
    const coarse = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
    return coarse ? 24_000_000 : 48_000_000;
}

function yieldFrame(): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, 0));
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string): Promise<Blob> {
    return new Promise((resolve, reject) => {
        try {
            canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error('导出图片失败（画布可能超出了浏览器上限）'))), type);
        } catch (e) {
            reject(e instanceof Error ? e : new Error('导出图片失败'));
        }
    });
}

export async function renderChartImage(opts: ChartImageOptions): Promise<ChartImageResult> {
    const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const signal = opts.signal;
    const progress = opts.onProgress ?? (() => undefined);
    const abortIf = () => {
        if (signal?.aborted) throw new DOMException('cancelled', 'AbortError');
    };

    progress('准备谱面数据…');
    await yieldFrame();
    abortIf();

    const chart = opts.chart;
    const model = buildModel(chart, opts.durationMs);
    const laneCount = model.laneCount;
    const chartLengthSec = Math.max(1, model.durationMs / 1000);
    const speed = Math.min(NOTE_SPEED_MAX, Math.max(NOTE_SPEED_MIN, opts.noteSpeed ?? NOTE_SPEED_DEFAULT));
    const maxPixels = Math.max(4_000_000, opts.maxCanvasPixels ?? defaultMaxPixels());
    const originalWidth = BLOCK_DISTANCE * 2 + LANE_WIDTH * laneCount;
    const wanted = PX_PER_SEC_PER_SPEED * speed;
    const budget = maxPixels / (originalWidth * chartLengthSec);
    const heightPerSecond = Math.max(40, Math.min(wanted, budget));
    const originalHeight = heightPerSecond * chartLengthSec;

    const foldColumns = (headerH: number) => {
        let w = BLOCK_DISTANCE * 2 + originalWidth;
        let h = originalHeight + headerH;
        let cols = 1;
        while (w / h < 16 / 9) {
            if (w / h > 4 / 3) break;
            if (Math.ceil(originalHeight / (cols + 1)) < MIN_HEIGHT) break;
            const newW = BLOCK_DISTANCE * 2 + originalWidth * (cols + 1);
            const newH = originalHeight / (cols + 1) + headerH;
            if (newH - headerH < MIN_HEIGHT) break;
            cols++;
            w = newW;
            h = newH;
        }
        if (cols > MAX_COLUMNS) throw new Error('谱面太长，折列数超出上限，无法生成图片');
        return { colCount: cols, width: w, height: h };
    };

    let headerScale = headerScaleFor(BLOCK_DISTANCE * 2 + originalWidth);
    let headerLayout = layoutHeader(opts.header, model, headerScale, (BLOCK_DISTANCE * 2 + originalWidth) / headerScale, speed, heightPerSecond);
    let folded = foldColumns(headerLayout.height);
    for (let i = 0; i < 3; i++) {
        const s = headerScaleFor(folded.width);
        if (Math.abs(s - headerScale) < 0.01) break;
        headerScale = s;
        headerLayout = layoutHeader(opts.header, model, headerScale, folded.width / headerScale, speed, heightPerSecond);
        folded = foldColumns(headerLayout.height);
    }
    const headerH = headerLayout.height;
    const pfHeight = folded.height - headerH;
    const colCount = folded.colCount;
    const secondsPerCol = chartLengthSec / colCount;
    const playfieldW = LANE_WIDTH * laneCount;

    const colOf = (tMs: number) => Math.min(colCount - 1, Math.max(0, Math.floor(tMs / 1000 / secondsPerCol)));
    const colLeft = (col: number) => BLOCK_DISTANCE + col * originalWidth + BLOCK_DISTANCE;
    const xOf = (laneFloat: number, col: number) => colLeft(col) + laneFloat * LANE_WIDTH;
    const yOf = (tMs: number) => headerH + pfHeight - (((tMs / 1000) * heightPerSecond) % pfHeight);
    const yOfCol = (tMs: number, col: number) => headerH + pfHeight * (col + 1) - (tMs / 1000) * heightPerSecond;

    const canvasW = Math.ceil(folded.width);
    const canvasH = Math.ceil(folded.height);
    if (canvasW > 16384 || canvasH > 16384) throw new Error('谱面图片尺寸超出浏览器上限，请降低预览流速后重试');

    progress('创建画布…');
    await yieldFrame();
    abortIf();
    const canvas = document.createElement('canvas');
    canvas.width = canvasW;
    canvas.height = canvasH;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('浏览器不支持 canvas 2D');

    // ---- 背景 ----
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, canvasW, canvasH);

    // ---- 演奏区底板 + 轨道线 ----
    for (let col = 0; col < colCount; col++) {
        const x = colLeft(col);
        ctx.fillStyle = PLAYFIELD_BG;
        ctx.fillRect(x, headerH, playfieldW, pfHeight);
        for (let lane = 1; lane < laneCount; lane++) {
            ctx.fillStyle = lane % 6 === 0 ? LANE_LINE_STRONG : LANE_LINE;
            ctx.fillRect(x + LANE_WIDTH * lane, headerH, 1, pfHeight);
        }
        ctx.fillStyle = PLAYFIELD_EDGE;
        ctx.fillRect(x - 2, headerH, 2, pfHeight);
        ctx.fillRect(x + playfieldW, headerH, 2, pfHeight);
    }

    // ---- fever 背景带 ----
    for (const seg of model.fever) {
        const lastCol = colOf(Math.max(seg.startMs, seg.endMs - 1));
        for (let col = colOf(seg.startMs); col <= lastCol; col++) {
            const yStart = yOfCol(seg.startMs, col);
            const yEnd = yOfCol(seg.endMs, col);
            const top = Math.max(headerH, Math.min(yStart, yEnd));
            const bottom = Math.min(canvasH, Math.max(yStart, yEnd));
            if (bottom - top < 1) continue;
            const grd = ctx.createLinearGradient(0, yStart, 0, yEnd);
            grd.addColorStop(0, 'rgba(255, 110, 170, 0.18)');
            grd.addColorStop(1, 'rgba(255, 110, 170, 0.07)');
            ctx.fillStyle = grd;
            ctx.fillRect(colLeft(col), top, playfieldW, bottom - top);
        }
    }

    // ---- 节拍线 ----
    for (const seg of model.bpm) {
        const beatMs = 60000 / seg.bpm;
        for (let beat = 0; ; beat += 0.5) {
            const tMs = seg.timeStartMs + beat * beatMs;
            if (tMs >= seg.timeEndMs || tMs >= model.durationMs) break;
            const col = colOf(tMs);
            const y = yOf(tMs);
            ctx.save();
            ctx.strokeStyle = beat % 1 === 0 ? BEAT_LINE : BEAT_LINE_HALF;
            ctx.lineWidth = 1;
            if (beat % 1 !== 0) ctx.setLineDash([5, 5]);
            ctx.beginPath();
            ctx.moveTo(colLeft(col), y);
            ctx.lineTo(colLeft(col) + playfieldW, y);
            ctx.stroke();
            ctx.restore();
        }
    }

    // ---- 时间轴 ----
    ctx.save();
    ctx.textAlign = 'right';
    for (let tMs = 0; tMs <= model.durationMs; tMs += 5000) {
        const col = colOf(tMs);
        const y = yOf(tMs);
        ctx.font = '17px Arial, sans-serif';
        ctx.fillStyle = 'rgba(255,255,255,0.85)';
        adaptText(ctx, 17, y, canvasH);
        ctx.fillText(formatTime(tMs), colLeft(col) - 8, y);
    }
    ctx.restore();

    abortIf();
    progress('绘制长条与音符…');
    await yieldFrame();
    abortIf();

    // ---- 滑条长条带（音符之下） ----
    for (const slide of model.slides) {
        drawSlideRibbon(ctx, slide, { colCount, secondsPerCol, colOf, colLeft, xOf, yOf, yOfCol, playfieldW, top: headerH, pfHeight });
    }

    // ---- BPM 变更线 ----
    for (const seg of model.bpm) {
        const col = colOf(seg.timeStartMs);
        const y = yOf(seg.timeStartMs);
        ctx.fillStyle = BPM_LINE;
        ctx.fillRect(colLeft(col), y - 1, playfieldW, 2);
        ctx.font = '17px Arial, sans-serif';
        ctx.fillStyle = '#FFF';
        ctx.textAlign = 'left';
        adaptText(ctx, 17, y, canvasH);
        ctx.fillText(String(seg.bpm), colLeft(col) + playfieldW + 8, y);
    }

    // ---- 每 50 音符计数线 ----
    {
        const ordered = [...model.notes].sort((a, b) => a.timeMs - b.timeMs);
        ordered.forEach((note, i) => {
            const n = i + 1;
            if (n % 50 !== 0) return;
            const col = colOf(note.timeMs);
            const y = yOf(note.timeMs);
            ctx.fillStyle = 'rgba(150, 150, 150, 0.45)';
            ctx.fillRect(colLeft(col), y - 1, playfieldW, 2);
            ctx.font = '17px Arial, sans-serif';
            ctx.fillStyle = '#FFF';
            ctx.textAlign = 'left';
            adaptText(ctx, 17, y, canvasH);
            ctx.fillText(String(n), colLeft(col) + playfieldW + 8, y);
        });
    }

    // ---- 音符 ----
    const env: DrawEnv = { colCount, secondsPerCol, xOf, yOf };
    for (const note of model.notes) drawNote(ctx, note, opts.skin, opts.skinImage, env);

    abortIf();
    progress('绘制信息条…');
    await yieldFrame();
    abortIf();

    // ---- 头部信息区 ----
    drawHeader(ctx, opts.header, headerLayout, headerScale);

    abortIf();
    progress('编码 PNG…');
    await yieldFrame();
    abortIf();
    const blob = await canvasToBlob(canvas, 'image/png');
    abortIf();
    const elapsedMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - started;
    // 释放画布内存（大图在移动端很占显存）
    canvas.width = 0;
    canvas.height = 0;
    return { blob, width: canvasW, height: canvasH, colCount, heightPerSecond, elapsedMs };
}

/** 加载一张图用于 canvas 绘制（fetch→blob→bitmap，避免跨域污染画布导致 toBlob 失败） */
export async function loadImageForCanvas(url: string, signal?: AbortSignal): Promise<ImageBitmap | null> {
    const get = async (u: string) => {
        const res = await fetch(u, { signal });
        if (!res.ok) throw new Error(`图片加载失败（${res.status}）`);
        return res;
    };
    try {
        let res: Response;
        try {
            res = await get(url);
        } catch (e) {
            if (signal?.aborted) throw e;
            res = await get(`${url}${url.includes('?') ? '&' : '?'}cb=${Date.now()}`);
        }
        const blob = await res.blob();
        return await createImageBitmap(blob);
    } catch (e) {
        if (signal?.aborted) throw e;
        return null;
    }
}
