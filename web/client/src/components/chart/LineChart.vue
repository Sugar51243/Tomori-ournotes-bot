<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import { buildPath, fmtAxis, nearestIndex, ticksOf, zeroBasedRange, type ChartSeries } from './chartScale';
import { formatScore, formatDateShort, formatDay, formatMonthDay } from '@/utils/format';

/**
 * 交互式折线图。自绘 SVG 而不引图表库 —— 只有这一处要画图,
 * 为一个折线图拉进几百 KB 的依赖不划算, 而且这里的规则(0 基准、好看步长、断档断线、异常值贴顶)
 * 是从 bot 的出图逻辑移植的, 用通用图表库反而要绕开它自带的一套。
 */
const props = withDefaults(
    defineProps<{
        series: ChartSeries[];
        height?: number;
        /** 横轴范围(毫秒); 缺省按数据取 */
        domainStart?: number;
        domainEnd?: number;
        /** 采样间隔(毫秒), 超过它的 gapFactor 倍就断线 */
        sampleIntervalMs?: number;
        gapFactor?: number;
        hidden?: string[];
        /** 横轴格式: datetime = 月-日 时:分(榜线); date = 只显示日期(按天汇总的统计图) */
        xFormat?: 'datetime' | 'date';
        /** 图表的无障碍名称 */
        ariaLabel?: string;
    }>(),
    { height: 340, sampleIntervalMs: 3600_000, gapFactor: 3, hidden: () => [], xFormat: 'datetime', ariaLabel: '折线图' }
);

const emit = defineEmits<{ 'update:hidden': [string[]] }>();

const wrap = ref<HTMLElement | null>(null);
const width = ref(760);
let ro: ResizeObserver | null = null;

onMounted(() => {
    if (!wrap.value) return;
    ro = new ResizeObserver(entries => {
        const w = entries[0]?.contentRect.width ?? 0;
        if (w > 0) width.value = w;
    });
    ro.observe(wrap.value);
    width.value = wrap.value.clientWidth || 760;
});
onBeforeUnmount(() => ro?.disconnect());

const PAD = { top: 16, right: 18, bottom: 30, left: 62 };
const innerW = computed(() => Math.max(120, width.value - PAD.left - PAD.right));
const innerH = computed(() => Math.max(80, props.height - PAD.top - PAD.bottom));

const visible = computed(() => props.series.filter(s => !props.hidden.includes(s.id)));

/** 纵轴定标: 异常值不参与, 否则整张图会被一个脏点压平 */
const yRange = computed(() => {
    let hi = 0;
    for (const s of visible.value) {
        for (const p of s.points) {
            if (Number.isFinite(p.score) && p.score > hi && p.score < 2_147_483_647) hi = p.score;
        }
    }
    return zeroBasedRange(hi * 1.02, 4);
});

const yTicks = computed(() => ticksOf(yRange.value).map(v => ({ v, label: fmtAxis(v, yRange.value.step) })));

const xDomain = computed<[number, number]>(() => {
    if (props.domainStart !== undefined && props.domainEnd !== undefined && props.domainEnd > props.domainStart) {
        return [props.domainStart, props.domainEnd];
    }
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    for (const s of props.series) {
        for (const p of s.points) {
            if (p.at < min) min = p.at;
            if (p.at > max) max = p.at;
        }
    }
    if (!Number.isFinite(min) || !Number.isFinite(max)) return [Date.now() - 3600_000, Date.now()];
    if (min === max) return [min - 1800_000, max + 1800_000];
    const pad = (max - min) * 0.02;
    return [min - pad, max + pad];
});

const DAY_MS = 86_400_000;
const DATE_TICK_STEPS = [1, 2, 3, 5, 7, 10, 14, 15, 30, 60, 90];

const xTicks = computed(() => {
    const [a, b] = xDomain.value;
    // 按天统计的图: 刻度落在整天边界上(0, 1, 2… 天), 不能像时间轴那样等分 ——
    // 等分点会落在中午, 只显示日期时标签和 00:00 的数据点就对不上了。
    if (props.xFormat === 'date' && b - a >= DAY_MS * 0.9) {
        const spanDays = Math.max(1, Math.round((b - a) / DAY_MS));
        const maxTicks = width.value < 520 ? 4 : 8;
        const step =
            DATE_TICK_STEPS.find(s => Math.floor(spanDays / s) + 1 <= maxTicks) ??
            Math.ceil(spanDays / Math.max(1, maxTicks - 1));
        const ticks: number[] = [];
        for (let d = 0; d <= spanDays; d += step) ticks.push(a + d * DAY_MS);
        // 末日不一定落在整步长上: 离前一个刻度太近就替换掉它, 否则补上末日
        const rest = b - ticks[ticks.length - 1];
        if (rest > 0) {
            if (rest > step * 0.5 * DAY_MS) ticks.push(b);
            else ticks[ticks.length - 1] = b;
        }
        return ticks;
    }
    const count = width.value < 520 ? 3 : 5;
    return Array.from({ length: count }, (_, i) => a + ((b - a) * i) / (count - 1));
});

function xOf(at: number): number {
    const [a, b] = xDomain.value;
    return PAD.left + ((at - a) / (b - a)) * innerW.value;
}
function yOf(score: number): number {
    const r = yRange.value;
    const clamped = Math.max(r.min, Math.min(score, r.max));
    return PAD.top + innerH.value - ((clamped - r.min) / (r.max - r.min)) * innerH.value;
}

const GAP_MS = computed(() => props.sampleIntervalMs * props.gapFactor);

const paths = computed(() =>
    visible.value.map(s => ({
        id: s.id,
        color: s.color,
        d: buildPath(s.points, xOf, yOf, GAP_MS.value),
        // 点位太密时画圆点只会糊成一片, 按平均间距决定
        showDots: s.points.length > 0 && innerW.value / Math.max(1, s.points.length - 1) >= 6,
        points: s.points,
    }))
);

/** 贴顶的异常点(值超出纵轴上界): 用 ▲ 标出来, 数据一条不丢 */
const clippedMarks = computed(() => {
    const r = yRange.value;
    const out: Array<{ x: number; y: number; color: string; score: number }> = [];
    for (const s of visible.value) {
        for (const p of s.points) {
            if (p.score > r.max) out.push({ x: xOf(p.at), y: PAD.top, color: s.color, score: p.score });
        }
    }
    return out;
});

// ---------------- 悬浮 ----------------
const hover = shallowRef<{ at: number; x: number; items: Array<{ label: string; color: string; score: number }> } | null>(null);

/** 所有可见序列的时间轴并集(二分查找用) */
const allTimes = computed(() => {
    const set = new Set<number>();
    for (const s of visible.value) for (const p of s.points) set.add(p.at);
    return [...set].sort((a, b) => a - b);
});

function onMove(e: PointerEvent): void {
    // 触屏：点一下读数（Android Chrome 不会把点按合成为 mousemove，以前完全读不出数值）
    if (e.pointerType === 'touch' && e.type !== 'pointerdown') return;
    const rect = (e.currentTarget as SVGElement).getBoundingClientRect();
    const px = e.clientX - rect.left;
    if (px < PAD.left || px > PAD.left + innerW.value) return void (hover.value = null);

    const [a, b] = xDomain.value;
    const at = a + ((px - PAD.left) / innerW.value) * (b - a);
    const idx = nearestIndex(allTimes.value, at);
    if (idx < 0) return void (hover.value = null);
    const snappedAt = allTimes.value[idx];

    const items = visible.value
        .map(s => {
            const p = s.points.find(pt => pt.at === snappedAt);
            return p ? { label: s.label, color: s.color, score: p.score } : null;
        })
        .filter((i): i is { label: string; color: string; score: number } => i !== null)
        .sort((x, y) => y.score - x.score);

    hover.value = items.length ? { at: snappedAt, x: xOf(snappedAt), items } : null;
}

function toggle(id: string): void {
    const next = props.hidden.includes(id) ? props.hidden.filter(h => h !== id) : [...props.hidden, id];
    emit('update:hidden', next);
}

const allHidden = computed(() => props.hidden.length >= props.series.length && props.series.length > 0);
</script>

<template>
    <div ref="wrap" class="chart-wrap">
        <svg
            class="chart"
            :width="width"
            :height="height"
            :viewBox="`0 0 ${width} ${height}`"
            role="img"
            :aria-label="ariaLabel"
            @pointermove="onMove"
            @pointerdown="onMove"
            @pointerleave="hover = null"
        >
            <!-- 横向网格与纵轴刻度 -->
            <g class="grid">
                <line v-for="t in yTicks" :key="`g${t.v}`" :x1="PAD.left" :x2="PAD.left + innerW" :y1="yOf(t.v)" :y2="yOf(t.v)" />
            </g>
            <g class="axis-label">
                <text v-for="t in yTicks" :key="`y${t.v}`" :x="PAD.left - 8" :y="yOf(t.v) + 4" text-anchor="end">{{ t.label }}</text>
            </g>

            <!-- 横轴刻度 -->
            <g class="axis-label">
                <text v-for="(t, i) in xTicks" :key="`x${i}`" :x="xOf(t)" :y="height - 10" text-anchor="middle">
                    {{ xFormat === 'date' ? formatMonthDay(t) : formatDateShort(t) }}
                </text>
            </g>

            <!-- 数据线 -->
            <g>
                <path v-for="p in paths" :key="p.id" :d="p.d" :stroke="p.color" class="line" />
            </g>

            <!-- 数据点: 间距够大时才画 -->
            <g>
                <template v-for="p in paths" :key="`d${p.id}`">
                    <circle v-for="(pt, i) in p.showDots ? p.points : []" :key="i" :cx="xOf(pt.at)" :cy="yOf(pt.score)" r="2.4" :fill="p.color" />
                </template>
            </g>

            <!-- 超出上界的异常点: 贴顶标 ▲ -->
            <g>
                <path
                    v-for="(m, i) in clippedMarks"
                    :key="`c${i}`"
                    :d="`M${m.x},${m.y + 9} l4.5,8 h-9 Z`"
                    :fill="m.color"
                    opacity="0.9"
                >
                    <title>异常值 {{ formatScore(m.score) }}（超出图表范围，未参与纵轴定标）</title>
                </path>
            </g>

            <!-- 悬浮准线 -->
            <g v-if="hover">
                <line class="cursor" :x1="hover.x" :x2="hover.x" :y1="PAD.top" :y2="PAD.top + innerH" />
                <circle
                    v-for="(item, i) in hover.items"
                    :key="i"
                    :cx="hover.x"
                    :cy="yOf(item.score)"
                    r="4"
                    :fill="item.color"
                    stroke="var(--bg-elev-1)"
                    stroke-width="2"
                />
            </g>
        </svg>

        <!-- tooltip 用 HTML 覆盖层: 文字排版交给浏览器, 不用手算换行 -->
        <div v-if="hover" class="tooltip" :style="{ left: `${Math.min(Math.max(hover.x, 80), width - 80)}px` }">
            <div class="tt-time">{{ xFormat === 'date' ? formatDay(hover.at) : formatDateShort(hover.at) }}</div>
            <div v-for="(item, i) in hover.items" :key="i" class="tt-row">
                <span class="swatch" :style="{ background: item.color }" />
                <span class="tt-label">{{ item.label }}</span>
                <span class="tt-score mono">{{ formatScore(item.score) }}</span>
            </div>
        </div>

        <!-- 图例放在 SVG 外面: 能折行、能聚焦、能点击 -->
        <div v-if="series.length > 1" class="legend">
            <button v-for="s in series" :key="s.id" class="legend-item" :class="{ off: hidden.includes(s.id) }" @click="toggle(s.id)">
                <span class="swatch" :style="{ background: s.color }" />
                {{ s.label }}
            </button>
            <button v-if="hidden.length" class="legend-reset" @click="emit('update:hidden', [])">全部显示</button>
            <span v-if="allHidden" class="muted xs">（所有曲线都被隐藏了）</span>
        </div>
    </div>
</template>

<style scoped>
.chart-wrap { position: relative; width: 100%; }

.chart { display: block; overflow: visible; }

.grid line { stroke: var(--border-subtle); stroke-width: 1; }
.axis-label text {
    fill: var(--text-mute);
    font-size: 11px;
    font-family: var(--font-sans);
}

.line {
    fill: none;
    stroke-width: 2;
    stroke-linejoin: round;
    stroke-linecap: round;
}

.cursor { stroke: var(--text-mute); stroke-width: 1; stroke-dasharray: 3 3; }

.tooltip {
    position: absolute;
    top: 8px;
    transform: translateX(-50%);
    pointer-events: none;
    background: var(--bg-elev-3);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    box-shadow: var(--shadow);
    padding: var(--space-2) var(--space-3);
    font-size: var(--text-xs);
    min-width: 150px;
    max-width: 280px;
    z-index: 2;
}
.tt-time { color: var(--text-mute); margin-bottom: var(--space-1); }
.tt-row { display: flex; align-items: center; gap: var(--space-2); }
.tt-label { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-dim); }
.tt-score { color: var(--text); }

.swatch { width: 9px; height: 9px; border-radius: 2px; flex: none; }

.legend { display: flex; flex-wrap: wrap; gap: var(--space-2); margin-top: var(--space-3); }
.legend-item {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-pill);
    padding: 3px var(--space-3);
    font-size: var(--text-xs);
    color: var(--text-dim);
    transition: opacity var(--transition), border-color var(--transition);
}
.legend-item:hover { border-color: var(--border-strong); color: var(--text); }
.legend-item.off { opacity: 0.4; }
.legend-reset {
    background: none;
    border: 0;
    color: var(--accent-2);
    font-size: var(--text-xs);
    padding: 3px var(--space-2);
}
</style>
