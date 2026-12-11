import type { GrayImage } from './image';

/**
 * 游戏列表屏的「卡牌网格」候选检测。
 *
 * 目标屏由两份实机样张定下来：成员卡名單 8 列、留影（快照）清單 6 列，
 * 卡片等距铺开、行距也等距；底部常有一行被裁掉半截（照样保留，数值识别不出来时给 null）。
 *
 * 做法是投影 + 自相关找列距/行距，再在周期内找相位（第一格的边界）。
 * **这里只产出候选，不下结论** —— 实测两张样张的背景都很花，自相关的底噪整体抬高，
 * 「峰是否显著」分不干净；最终由识别管线拿每个候选去真正对卡，谁的匹配质量高用谁
 * （见 recognize.ts）。相位落在卡片上边框或下边框都可能，但格子框（整周期）里
 * 一定完整含着一张卡，运行时在格子中心多档裁剪即可兼容。
 */

export interface GridGeometry {
    /** 首格左边界（原图像素） */
    x0: number;
    /** 首格上边界 */
    y0: number;
    /** 列距（格宽 + 缝） */
    pitchX: number;
    /** 行距 */
    pitchY: number;
    cols: number;
    rows: number;
    /** 弱先验得分（自相关峰高），仅用于给候选排序，不当作「认出来了」的证据 */
    prior: number;
}

/** 列距的搜索范围（相对图宽）：太窄不是卡牌，太宽不是列表 */
const MIN_PITCH_FRAC = 1 / 24;
const MAX_PITCH_FRAC = 1 / 3;
const MIN_COLS = 3;
const MAX_COLS = 12;
const MIN_ROWS = 1;
const MAX_ROWS = 12;
/** 同一轴上候选周期的最小间隔（否则 200/201/202 会占满名额） */
const PITCH_MIN_SEPARATION = 10;
/** 被裁掉的行至少要露出这么多才算一格 */
const MIN_VISIBLE_ROW_FRAC = 0.35;

/** 竖直边缘能量按列求和（行同理）：相邻跳变，不算平滑渐变 */
export function columnProfile(img: GrayImage): Float64Array {
    const prof = new Float64Array(img.w);
    for (let y = 0; y < img.h; y++) {
        const row = y * img.w;
        for (let x = 1; x < img.w - 1; x++) {
            prof[x] += Math.abs(img.data[row + x + 1] - img.data[row + x - 1]);
        }
    }
    return prof;
}

export function rowProfile(img: GrayImage): Float64Array {
    const prof = new Float64Array(img.h);
    for (let y = 1; y < img.h - 1; y++) {
        const a = (y - 1) * img.w;
        const b = (y + 1) * img.w;
        let sum = 0;
        for (let x = 0; x < img.w; x++) sum += Math.abs(img.data[b + x] - img.data[a + x]);
        prof[y] = sum;
    }
    return prof;
}

export interface PitchPeak {
    period: number;
    score: number;
}

/** 自相关找前几名主周期（互不相邻），带抛物线插值到亚像素 */
export function pitchPeaks(prof: Float64Array, minPeriod: number, maxPeriod: number, limit: number): PitchPeak[] {
    const n = prof.length;
    const min = Math.max(4, Math.ceil(minPeriod));
    const max = Math.min(n - 2, Math.floor(maxPeriod));
    if (max <= min) return [];

    const scores: number[] = [];
    for (let p = min; p <= max; p++) {
        let sum = 0;
        for (let i = 0; i + p < n; i++) sum += prof[i] * prof[i + p];
        scores.push(sum / (n - p));
    }

    const picks: PitchPeak[] = [];
    const order = scores
        .map((s, i) => ({ s, p: min + i }))
        .sort((a, b) => b.s - a.s);
    for (const cand of order) {
        if (picks.length >= limit) break;
        if (picks.some(pk => Math.abs(pk.period - cand.p) < PITCH_MIN_SEPARATION)) continue;
        let period = cand.p;
        const idx = cand.p - min;
        if (idx > 0 && idx < scores.length - 1) {
            const a = scores[idx - 1];
            const b = scores[idx];
            const c = scores[idx + 1];
            const denom = a - 2 * b + c;
            if (Math.abs(denom) > 1e-9) {
                const delta = (0.5 * (a - c)) / denom;
                if (Math.abs(delta) < 1) period += delta;
            }
        }
        picks.push({ period, score: cand.s });
    }
    return picks;
}

/** 在 [0, period) 里找相位：把格线对准边缘最强的位置 */
export function findPhase(prof: Float64Array, period: number): number {
    const p = Math.max(1, Math.round(period));
    let bestPhase = 0;
    let bestScore = -1;
    for (let phase = 0; phase < p; phase++) {
        let sum = 0;
        for (let pos = phase; pos < prof.length; pos += p) sum += prof[pos];
        if (sum > bestScore) {
            bestScore = sum;
            bestPhase = phase;
        }
    }
    return bestPhase;
}

function buildGeometry(
    size: { w: number; h: number },
    col: PitchPeak,
    row: PitchPeak,
    colProf: Float64Array,
    rowProf: Float64Array
): GridGeometry | null {
    const x0 = findPhase(colProf, col.period);
    const y0 = findPhase(rowProf, row.period);
    const cols = Math.floor((size.w - x0) / col.period);
    // 底部被裁掉的行也收进来（至少露出 MIN_VISIBLE_ROW_FRAC 个格高）
    const rowsVisible = (size.h - y0) / row.period;
    const rows = Math.floor(rowsVisible - 1 + MIN_VISIBLE_ROW_FRAC) + 1;
    if (cols < MIN_COLS || cols > MAX_COLS || rows < MIN_ROWS || rows > MAX_ROWS) return null;
    return {
        x0,
        y0,
        pitchX: col.period,
        pitchY: row.period,
        cols,
        rows,
        prior: Math.min(col.score, row.score),
    };
}

/**
 * 产出候选网格（按弱先验排序）。`kind` 只做宽高比合理性检查：
 * 留影卡是横向卡（格高明显小于格宽），成员卡是竖/近方卡。
 */
export function gridCandidates(img: GrayImage, kind: 'members' | 'snapshots', limit = 6): GridGeometry[] {
    const colProf = columnProfile(img);
    const rowProf = rowProfile(img);

    const colPeaks = pitchPeaks(colProf, img.w * MIN_PITCH_FRAC, img.w * MAX_PITCH_FRAC, limit);
    if (!colPeaks.length) return [];
    // 行距搜索范围从**列峰值的整体区间**推（别拿最后一个峰当上界 —— 峰值按分数排序，
    // 最后一个可能是小周期，会把真实行距排除在外，踩过：留影卡 176 被 543*0.4 卡掉）
    const minCol = Math.min(...colPeaks.map(p => p.period));
    const maxCol = Math.max(...colPeaks.map(p => p.period));
    const rowPeaks = pitchPeaks(rowProf, minCol * 0.3, maxCol * 2.5, limit);
    if (!rowPeaks.length) return [];

    const out: GridGeometry[] = [];
    for (const col of colPeaks) {
        for (const row of rowPeaks) {
            const aspect = row.period / col.period;
            const aspectOk = kind === 'snapshots' ? aspect < 1.15 : aspect > 0.75 && aspect < 2.6;
            if (!aspectOk) continue;
            const geometry = buildGeometry(img, col, row, colProf, rowProf);
            if (!geometry) continue;
            if (out.some(g => Math.abs(g.x0 - geometry.x0) < 4 && Math.abs(g.y0 - geometry.y0) < 4 && Math.abs(g.pitchX - geometry.pitchX) < 4 && Math.abs(g.pitchY - geometry.pitchY) < 4)) continue;
            out.push(geometry);
        }
    }
    return out.sort((a, b) => b.prior - a.prior).slice(0, limit);
}
