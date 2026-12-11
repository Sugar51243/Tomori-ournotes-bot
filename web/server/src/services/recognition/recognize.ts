import type { RgbaImage } from '../../sonolus/vendor/png';
import { AppError } from '../../http/errors';
import type { Server } from '../../constants';
import { cropGray, resizeGray, toGray, type GrayImage } from './image';
import { gridCandidates, type GridGeometry } from './grid';
import { cardSignatureIndex, MEMBER_SIG, SUPPORT_SIG, type CardRef, type SignatureIndex } from './index';
import { extractLevelGlyphs, readLevel } from './ocr';
import { DIGIT_TEMPLATES } from './digit-templates';

/**
 * 截图识别主流程（第二版，按实机样张 + 账号包真值标定过）：
 *
 *  解码好的 PNG → 灰度 → 网格候选 → 对每个候选再搜一个「内容框」（cell 里真正是卡面
 *  的那块矩形，UI 恒定但相位随截图滚动而变）→ 用**窗口对齐后的像素 NCC**对卡 →
 *  挑 (网格, 内容框) 组合里质量最高的 → 全格子出结果（卡 id + 候选 + 等级读数）。
 *
 * 判别力来自「对齐」：参照图与运行时都用同一口径裁出来（见 index.ts 的标定结论），
 * 对齐后真卡 NCC 0.6~0.85、别的卡 ≤0.5，断层明显；换成哈希或粗灰度是分不出来的。
 */

export const ALGORITHM = 'tomori-recognition/2';

/** 认卡阈值（样张标定：真卡 ≥0.6，错的 ≤0.5） */
const NCC_ACCEPT = 0.58;
/** 第一名与第二名的差距小于它 = 不确定，只给候选不给结论 */
const NCC_MARGIN = 0.04;
/** 网格候选保留几个 */
const MAX_GRID_TRIALS = 4;
/** 内容框搜索：cell 内的相对矩形（fx/fy 左上角、fw/fh 宽高） */
const BOX_FX = [0, 0.05, 0.1, 0.15];
const BOX_FY = [0, 0.1, 0.2, 0.3];
const BOX_FW = [0.7, 0.85, 1.0];
const BOX_FH = [0.7, 0.85, 1.0];
/** 打分时每个网格抽查几个格子 */
const QUALITY_SAMPLE = 4;

interface Box {
    fx: number;
    fy: number;
    fw: number;
    fh: number;
}

interface CellBox {
    x: number;
    y: number;
    w: number;
    h: number;
}

export interface RecognizeFieldReading {
    value: number | null;
    reason?: string;
}

export interface RecognizeObservation {
    /** 相对整图裁剪框 [x, y, w, h]（内容框），前端拿它画覆盖框 */
    bbox: [number, number, number, number];
    cardId: number | null;
    candidates: Array<{ cardId: number; score: number }>;
    fields: { level: RecognizeFieldReading };
}

export interface RecognizeResult {
    algorithm: string;
    width: number;
    height: number;
    kind: 'members' | 'snapshots';
    grid: { x0: number; y0: number; pitchX: number; pitchY: number; cols: number; rows: number } | null;
    observations: RecognizeObservation[];
    notes: string[];
}

// ---------------------------------------------------------------- NCC 匹配

interface PreparedRef {
    id: number;
    gray: Uint8Array;
    mean: number;
    norm: number;
}

let preparedKey = '';
let preparedMembers: PreparedRef[] = [];
let preparedSupports: PreparedRef[] = [];

/** 参照图的均值/模长只算一次（比对时省两趟） */
function prepare(index: SignatureIndex): void {
    const key = `${index.server}:${index.v}`;
    if (key === preparedKey) return;
    const prep = (refs: CardRef[]): PreparedRef[] =>
        refs.map(ref => {
            let sum = 0;
            for (const v of ref.gray) sum += v;
            const mean = sum / ref.gray.length;
            let norm = 0;
            for (const v of ref.gray) {
                const d = v - mean;
                norm += d * d;
            }
            return { id: ref.id, gray: ref.gray, mean, norm: Math.sqrt(norm) };
        });
    preparedMembers = prep(index.members);
    preparedSupports = prep(index.supports);
    preparedKey = key;
}

/** 把窗口灰度缩到参照图尺寸，做 NCC，返回前 3 名 */
function matchWindow(window: GrayImage, refs: PreparedRef[], sig: { w: number; h: number }): Array<{ cardId: number; score: number }> {
    const q = resizeGray(window, sig.w, sig.h);
    let qsum = 0;
    for (const v of q.data) qsum += v;
    const qmean = qsum / q.data.length;
    let qnorm = 0;
    for (const v of q.data) {
        const d = v - qmean;
        qnorm += d * d;
    }
    qnorm = Math.sqrt(qnorm);
    if (qnorm < 1e-6) return [];

    const scored: Array<{ cardId: number; score: number }> = [];
    for (const ref of refs) {
        if (ref.norm < 1e-6) continue;
        let cross = 0;
        for (let i = 0; i < q.data.length; i++) cross += (q.data[i] - qmean) * (ref.gray[i] - ref.mean);
        scored.push({ cardId: ref.id, score: cross / (qnorm * ref.norm) });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, 3);
}

function cellRect(grid: GridGeometry, row: number, col: number, img: { width: number; height: number }): CellBox | null {
    const x = grid.x0 + col * grid.pitchX;
    const y = grid.y0 + row * grid.pitchY;
    const w = Math.min(grid.pitchX, img.width - x);
    const h = Math.min(grid.pitchY, img.height - y);
    if (w < 16 || h < 16) return null;
    return { x, y, w, h };
}

function boxRect(cell: CellBox, box: Box): CellBox {
    return { x: cell.x + cell.w * box.fx, y: cell.y + cell.h * box.fy, w: cell.w * box.fw, h: cell.h * box.fh };
}

/**
 * 网格的「等级文字」证据：文字行相对于格子的偏移要**整屏一致**。
 *
 * 行距错半格时，文字仍可能落在每格的下半区被找到，但相对格子的位置会逐行漂移；
 * 行距对时偏移是常数（实测 9FF2：正确行距 257 时三行偏移都是 240px，错成 288 时
 * 漂移 240/209/178）。所以打分 = 落在中位偏移 ±8px 内的格子数。
 */
function textLineEvidence(gray: GrayImage, grid: GridGeometry, img: { width: number; height: number }): { hits: number; consistent: number } {
    const offsets: Array<{ dy: number }> = [];
    let hits = 0;
    for (let r = 0; r < grid.rows; r++) {
        for (let c = 0; c < grid.cols; c++) {
            const cell = cellRect(grid, r, c, img);
            if (!cell) continue;
            const found = extractLevelGlyphs(gray, cell);
            if (!found) continue;
            hits += 1;
            const mid = found.boxes[Math.floor(found.boxes.length / 2)];
            offsets.push({ dy: (mid.y0 + mid.y1) / 2 });
        }
    }
    if (offsets.length < 2) return { hits, consistent: hits };
    const sorted = offsets.map(o => o.dy).sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    const consistent = offsets.filter(o => Math.abs(o.dy - median) <= 8).length;
    return { hits, consistent };
}

/**
 * 给一个 (网格, 内容框) 组合打分。
 *
 * 取抽查格子里的**最大值**（有把握的那个格子得多少分）而不是平均值：
 * 网格/相位差半格时，一行对得准、另一行偏了，平均会把正确的组合拖平；
 * 而「至少有一格能断层匹配上」恰恰是「这个组合是对的」的强证据。
 */
function scoreCombo(
    gray: GrayImage,
    grid: GridGeometry,
    box: Box,
    refs: PreparedRef[],
    sig: { w: number; h: number },
    img: { width: number; height: number }
): { score: number; hits: number; samples: number } {
    const cells: CellBox[] = [];
    for (let r = 0; r < grid.rows; r++) {
        for (let c = 0; c < grid.cols; c++) {
            const cell = cellRect(grid, r, c, img);
            if (cell) cells.push(cell);
        }
    }
    if (!cells.length) return { score: 0, hits: 0, samples: 0 };
    const step = Math.max(1, Math.floor(cells.length / QUALITY_SAMPLE));
    const sample = cells.filter((_, i) => i % step === 0).slice(0, QUALITY_SAMPLE);

    let score = -1;
    let hits = 0;
    for (const cell of sample) {
        const rect = boxRect(cell, box);
        const top = matchWindow(cropGray(gray, rect.x, rect.y, rect.w, rect.h), refs, sig);
        const first = top[0];
        const second = top[1];
        if (first && first.score >= NCC_ACCEPT && (!second || first.score - second.score >= NCC_MARGIN)) {
            hits += 1;
            if (first.score > score) score = first.score;
        }
    }
    // 最高分 + 命中数加成：行距偏时只有一行碰得上（hits=1），行距对时整列都命中
    return { score: (score > 0 ? score : 0) + 0.1 * hits, hits, samples: sample.length };
}

/**
 * 内容框局部细化（坐标下降爬山）。
 *
 * NCC 的对齐盆地很窄：框偏 3~5px 就会从「断层第一」掉到「谁都像」。
 * 粗搜只能给个大概，这里以「抽检格的最高分 + 命中加成」为准则在四参数上爬山，
 * 步长从大到小，直到不再变好。
 */
function refineBox(
    gray: GrayImage,
    grid: GridGeometry,
    box: Box,
    refs: PreparedRef[],
    sig: { w: number; h: number },
    img: { width: number; height: number }
): { box: Box; score: number } {
    let current = { ...box };
    let currentScore = scoreCombo(gray, grid, current, refs, sig, img).score;
    for (const step of [0.04, 0.02, 0.01]) {
        for (let improved = true; improved; ) {
            improved = false;
            for (const [key, delta] of [
                ['fx', -step], ['fx', step],
                ['fy', -step], ['fy', step],
                ['fw', -step], ['fw', step],
                ['fh', -step], ['fh', step],
            ] as Array<[keyof Box, number]>) {
                const candidate = { ...current, [key]: current[key] + delta };
                if (candidate.fx < 0 || candidate.fy < 0 || candidate.fw < 0.5 || candidate.fh < 0.5) continue;
                if (candidate.fx + candidate.fw > 1.05 || candidate.fy + candidate.fh > 1.05) continue;
                const { score } = scoreCombo(gray, grid, candidate, refs, sig, img);
                if (score > currentScore + 1e-6) {
                    current = candidate;
                    currentScore = score;
                    improved = true;
                }
            }
        }
    }
    return { box: current, score: currentScore };
}

// ---------------------------------------------------------------- 主流程

export async function recognizeImage(img: RgbaImage, server: Server, kind: 'members' | 'snapshots'): Promise<RecognizeResult> {
    const gray = toGray(img);
    const index = await cardSignatureIndex(server);
    prepare(index);
    const refs = kind === 'members' ? preparedMembers : preparedSupports;
    const sig = kind === 'members' ? MEMBER_SIG : SUPPORT_SIG;
    const notes: string[] = [];
    if (!refs.length) throw new AppError('UPSTREAM_UNAVAILABLE', '卡面识别数据暂时不可用，请稍后再试');
    if (!DIGIT_TEMPLATES.classes.some(c => /^[0-9]$/.test(c.label) && c.samples.length)) {
        notes.push('数字模板包为空，等级一律识别不出（请在编辑器里补填）');
    }

    const grids = gridCandidates(gray, kind, MAX_GRID_TRIALS);
    if (!grids.length) {
        return { algorithm: ALGORITHM, width: img.width, height: img.height, kind, grid: null, observations: [], notes: ['未识别出卡牌列表，可以把截图裁到只含卡片列表再试'] };
    }

    // 网格排序证据：等级文字行的「整屏一致偏移」格数优先，其次命中数，再按自相关先验
    const ranked = grids
        .map(grid => ({ grid, ...textLineEvidence(gray, grid, img) }))
        .sort((a, b) => b.consistent - a.consistent || b.hits - a.hits || b.grid.prior - a.grid.prior)
        .slice(0, 3);

    // 对每个候选网格搜内容框（先粗后细），组合分 = 最高匹配分 + 命中加成
    let bestGrid: GridGeometry | null = null;
    let bestBox: Box = { fx: 0, fy: 0, fw: 1, fh: 1 };
    let bestScore = -Infinity;
    const coarseBoxes: Box[] = [
        { fx: 0, fy: 0, fw: 1, fh: 1 },
        { fx: 0.05, fy: 0.15, fw: 0.85, fh: 0.85 },
        { fx: 0, fy: 0.2, fw: 1, fh: 0.8 },
    ];
    for (const { grid } of ranked) {
        for (const box of coarseBoxes) {
            const { score } = scoreCombo(gray, grid, box, refs, sig, img);
            if (score > bestScore) {
                bestScore = score;
                bestGrid = grid;
                bestBox = box;
            }
        }
    }
    if (!bestGrid || bestScore < NCC_ACCEPT) {
        return { algorithm: ALGORITHM, width: img.width, height: img.height, kind, grid: null, observations: [], notes: ['没能把卡片和主数据对上，可以把截图裁到只含卡片列表再试'] };
    }

    // 内容框爬山细化（在粗搜选出的组合上）——NCC 盆地窄，必须细调
    {
        const refined = refineBox(gray, bestGrid, bestBox, refs, sig, img);
        if (refined.score > bestScore) {
            bestScore = refined.score;
            bestBox = refined.box;
        }
    }

    // 内容框细搜（在该网格上；别的网格若更优也会被换掉）
    for (const { grid } of ranked) {
        for (const fx of BOX_FX) {
            for (const fy of BOX_FY) {
                for (const fw of BOX_FW) {
                    for (const fh of BOX_FH) {
                        if (fx + fw > 1.001 || fy + fh > 1.001) continue;
                        if (grid === bestGrid && fx === bestBox.fx && fy === bestBox.fy && fw === bestBox.fw && fh === bestBox.fh) continue;
                        const { score } = scoreCombo(gray, grid, { fx, fy, fw, fh }, refs, sig, img);
                        if (score > bestScore) {
                            bestScore = score;
                            bestGrid = grid;
                            bestBox = { fx, fy, fw, fh };
                        }
                    }
                }
            }
        }
    }

    // 全格子出结果
    const observations: RecognizeObservation[] = [];
    for (let r = 0; r < bestGrid.rows; r++) {
        for (let c = 0; c < bestGrid.cols; c++) {
            const cell = cellRect(bestGrid, r, c, img);
            if (!cell) continue;
            const rect = boxRect(cell, bestBox);
            const candidates = matchWindow(cropGray(gray, rect.x, rect.y, rect.w, rect.h), refs, sig);
            const first = candidates[0];
            const second = candidates[1];
            const confident = !!first && first.score >= NCC_ACCEPT && (!second || first.score - second.score >= NCC_MARGIN);

            let level: RecognizeFieldReading = { value: null, reason: 'not-found' };
            const glyphs = extractLevelGlyphs(gray, rect);
            if (glyphs) {
                // 整段数字模板的样本还不够稳，先只走逐字分类（误读比留空糟）；
                // 等样本补齐后再启用整段识别。
                const reading = readLevel(glyphs.glyphs, DIGIT_TEMPLATES);
                level = { value: reading.value, ...(reading.reason ? { reason: reading.reason } : {}) };
            }

            observations.push({
                bbox: [Math.round(rect.x), Math.round(rect.y), Math.round(rect.w), Math.round(rect.h)],
                cardId: confident ? first!.cardId : null,
                candidates,
                fields: { level },
            });
        }
    }

    const recognized = observations.filter(o => o.cardId !== null).length;
    if (recognized === 0) notes.push('没有识别出任何卡片，可以把截图裁到只含卡片列表再试');
    else if (recognized < observations.length) notes.push(`${observations.length - recognized} 张卡片没有把握，请在编辑器里核对`);

    return {
        algorithm: ALGORITHM,
        width: img.width,
        height: img.height,
        kind,
        grid: {
            x0: Math.round(bestGrid.x0),
            y0: Math.round(bestGrid.y0),
            pitchX: Math.round(bestGrid.pitchX),
            pitchY: Math.round(bestGrid.pitchY),
            cols: bestGrid.cols,
            rows: bestGrid.rows,
        },
        observations,
        notes,
    };
}
