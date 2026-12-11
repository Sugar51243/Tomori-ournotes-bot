/**
 * 图表的纯计算部分。逻辑移植自 bot 的 src/render/view/event/cutoffChart.ts ——
 * 网页图和机器人出的图必须用同一套刻度规则, 否则同一个活动两边看到的纵轴对不上。
 */

export interface Range {
    min: number;
    max: number;
    step: number;
}

/**
 * 纵轴**恒以 0 为基准**, 只按数据挑刻度间隔。
 * 步长只取 1 / 2 / 2.5 / 5 × 10^k, 这样刻度标签永远是"好看"的整数。
 */
export function zeroBasedRange(hi: number, targetTicks = 4): Range {
    if (!Number.isFinite(hi) || hi <= 0) return { min: 0, max: 1, step: 0.25 };
    const rawStep = hi / targetTicks;
    const pow = Math.pow(10, Math.floor(Math.log10(rawStep)));
    const norm = rawStep / pow;
    const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * pow;
    return { min: 0, max: Math.max(step, Math.ceil(hi / step) * step), step };
}

/** 刻度值序列 */
export function ticksOf(range: Range, maxTicks = 12): number[] {
    const out: number[] = [];
    for (let v = range.min, i = 0; v <= range.max + range.step / 1000 && i < maxTicks; v += range.step, i++) {
        out.push(Number(v.toFixed(6)));
    }
    return out;
}

/**
 * 异常值判定(Tukey 远端栅栏 Q3 + 3×IQR)。上游偶发脏数据 —— 值顶到 int32 极限,
 * 与真实分数差几个数量级 —— 让它们参与定标会把整张图压成一条平线。
 * 点太少(< 8)不判异常, 免得把正常的一大段都当成离群。
 */
export function outlierFence(scores: number[]): number {
    if (scores.length < 8) return Number.POSITIVE_INFINITY;
    const sorted = [...scores].sort((a, b) => a - b);
    const at = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1)))];
    const q1 = at(0.25);
    const q3 = at(0.75);
    return q3 + 3 * (q3 - q1);
}

/** 轴标签: 按刻度步长决定小数位, 免得相邻刻度都显示成同一个「万」 */
export function fmtAxis(v: number, step: number): string {
    const decimalsFor = (unit: number): number => {
        const s = step / unit;
        if (s >= 1) return 0;
        return Math.min(2, Math.ceil(-Math.log10(s)));
    };
    const abs = Math.abs(v);
    if (abs >= 1e8) return `${(v / 1e8).toFixed(decimalsFor(1e8))}亿`;
    if (abs >= 1e4) return `${(v / 1e4).toFixed(decimalsFor(1e4))}万`;
    if (abs >= 1e3) return `${(v / 1e3).toFixed(decimalsFor(1e3))}k`;
    return v.toFixed(step >= 1 ? 0 : Math.min(2, Math.ceil(-Math.log10(step))));
}

export interface Point {
    at: number;
    score: number;
}

/**
 * 图表的一条曲线。放在这里而不是 LineChart.vue 里 ——
 * `<script setup>` 不能写 export, 类型得从普通模块导出。
 */
export interface ChartSeries {
    id: string;
    label: string;
    color: string;
    points: Point[];
}

/**
 * 生成折线路径。采样有断档(机器人停机、降级)时**断开而不是直接连线** ——
 * 连起来会凭空造出一段并不存在的趋势。
 */
export function buildPath(
    points: Point[],
    xOf: (at: number) => number,
    yOf: (score: number) => number,
    gapMs = Number.POSITIVE_INFINITY
): string {
    if (!points.length) return '';
    let d = '';
    let prevAt: number | null = null;
    for (const p of points) {
        const x = xOf(p.at);
        const y = yOf(p.score);
        if (prevAt === null || p.at - prevAt > gapMs) d += `M${x.toFixed(2)},${y.toFixed(2)}`;
        else d += `L${x.toFixed(2)},${y.toFixed(2)}`;
        prevAt = p.at;
    }
    return d;
}

/** 二分找最近的采样点, 供悬浮时定位 */
export function nearestIndex(sortedAt: number[], t: number): number {
    if (!sortedAt.length) return -1;
    let lo = 0;
    let hi = sortedAt.length - 1;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (sortedAt[mid] < t) lo = mid + 1;
        else hi = mid;
    }
    if (lo > 0 && Math.abs(sortedAt[lo - 1] - t) <= Math.abs(sortedAt[lo] - t)) return lo - 1;
    return lo;
}

/**
 * 同一首曲的不同档位用同色系的深浅区分; 不同曲目用不同色。
 * 这套配色与 bot 出图保持一致, 两边看起来才是同一个产品。
 */
export const SONG_COLORS = ['#ff6b9d', '#57c8f5', '#b388ff', '#4ade80', '#fbbf24'];

const TIER_ALPHA = [1, 0.78, 0.58, 0.42, 0.3, 0.22];

export function colorFor(songIndex: number, tierIndex: number): string {
    const base = SONG_COLORS[songIndex % SONG_COLORS.length];
    const alpha = TIER_ALPHA[Math.min(tierIndex, TIER_ALPHA.length - 1)];
    if (alpha >= 1) return base;
    // 混进背景色做出深浅: 直接调透明度在深色底上会发灰
    const [r, g, b] = [1, 3, 5].map(i => parseInt(base.slice(i, i + 2), 16));
    const mix = (c: number) => Math.round(c * alpha + 20 * (1 - alpha));
    return `rgb(${mix(r)}, ${mix(g)}, ${mix(b)})`;
}
