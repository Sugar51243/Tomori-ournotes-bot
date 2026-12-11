import { cropGray, type GrayImage } from './image';

/**
 * 「Lv.NN」等级文字的识别。
 *
 * 两份实机样张定下来的版式：等级显示在卡片的左下角，白色数字 + 深色描边
 * （成员卡与留影卡两屏同款字体）。识别分两步：
 *
 *  1. **找字**：在格子的下半部分找「亮且紧邻很暗」的像素（白字黑边的经典特征），
 *     连通域归组成文字行，取最靠下、且像一行字的那条；
 *  2. **认字**：按列切开字形，归一化成固定尺寸后与**模板包**比对分类。
 *     模板包是拿实机样张离线抽出来的（scripts/build-digit-templates.ts + 人工标注），
 *     13 类：0~9 与 L、v、'.'（后三类只用来定位数字段的结尾）。
 *
 * 模板包缺失时一律返回 null（reason: 'template-pack-missing'），由编辑器兜底让用户补 ——
 * **绝不拿形状相近的猜测填数**。
 */

export const GLYPH_W = 16;
export const GLYPH_H = 22;

/** 找字阈值（可调，标定脚本会放宽它去别的白字区域取样本） */
export interface TextFindOptions {
    /** 文字行搜索宽度占格宽的比例（等级文字在左下角，默认只扫 62%） */
    widthFrac?: number;
    /** 「亮」的阈值 */
    bright?: number;
    /** 「暗（描边）」的阈值 */
    dark?: number;
}

const DEFAULT_FIND: Required<TextFindOptions> = { widthFrac: 0.62, bright: 170, dark: 70 };

export interface GlyphBitmap {
    /** GLYPH_W × GLYPH_H 的二值位图（每字节 0/1），行优先 */
    bits: Uint8Array;
}

export interface DigitTemplatePack {
    version: number;
    glyphW: number;
    glyphH: number;
    /** 类别 → 样本位图（base64，每字节 0/1） */
    classes: Array<{ label: string; samples: string[] }>;
}

/** 分类结果 */
export interface LevelReading {
    value: number | null;
    /** 分类把握（逐字相似度均值），value 为 null 时无意义 */
    confidence: number;
    reason?: string;
}

// ---------------------------------------------------------------- 字模板包

/** 模板包在 recognize.ts 里从 digit-templates.ts（生成物）取，这里是纯解码 */
function decodeSample(b64: string): GlyphBitmap {
    return { bits: new Uint8Array(Buffer.from(b64, 'base64')) };
}

// ---------------------------------------------------------------- 找字

interface Component {
    x0: number;
    y0: number;
    x1: number;
    y1: number;
    area: number;
}

/**
 * 在格子里找「最靠下的那一行白字」的连通域（相对格子的坐标）。
 * 返回 null 表示这格里没找到像等级文字的东西。
 */
interface TextLine {
    comps: Component[];
    /** 文字像素掩码（相对搜索区域） */
    mask: Uint8Array;
    maskW: number;
    maskH: number;
    /** 搜索区域相对格子的 y 偏移 */
    offsetY: number;
}

function findTextLine(
    gray: GrayImage,
    cell: { x: number; y: number; w: number; h: number },
    opts: Required<TextFindOptions>
): TextLine | null {
    // 只找卡片的**左下角**：等级文字在那里；右上角是加成百分比气泡、右下角是四叶草图标，
    // 全宽扫描会把它们一起收进来（实测过，字形里混进图标）。
    const region = cropGray(gray, cell.x, cell.y + cell.h * 0.45, cell.w * opts.widthFrac, cell.h * 0.55);
    const { w, h, data } = region;
    if (w < 8 || h < 8) return null;

    // 文字像素：足够亮，且邻域里存在很暗的像素（描边）。
    // 半径按格高缩放（实机上大约 2~3px）。
    const r = Math.max(2, Math.round(cell.h * 0.012));
    const isText = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            if (data[y * w + x] < opts.bright) continue;
            let dark = false;
            for (let dy = -r; dy <= r && !dark; dy++) {
                const yy = y + dy;
                if (yy < 0 || yy >= h) continue;
                for (let dx = -r; dx <= r; dx++) {
                    const xx = x + dx;
                    if (xx < 0 || xx >= w) continue;
                    if (data[yy * w + xx] < opts.dark) {
                        dark = true;
                        break;
                    }
                }
            }
            if (dark) isText[y * w + x] = 1;
        }
    }

    // 连通域（8 邻接，迭代式 flood fill）
    const comps: Component[] = [];
    const seen = new Uint8Array(w * h);
    const stack: number[] = [];
    const maxGlyphH = Math.max(8, Math.round(cell.h * 0.22));
    const maxGlyphW = Math.max(8, Math.round(cell.h * 0.22));
    for (let i = 0; i < isText.length; i++) {
        if (!isText[i] || seen[i]) continue;
        stack.length = 0;
        stack.push(i);
        seen[i] = 1;
        let x0 = i % w;
        let x1 = x0;
        let y0 = Math.floor(i / w);
        let y1 = y0;
        let area = 0;
        while (stack.length) {
            const p = stack.pop()!;
            const px = p % w;
            const py = Math.floor(p / w);
            area += 1;
            if (px < x0) x0 = px;
            if (px > x1) x1 = px;
            if (py < y0) y0 = py;
            if (py > y1) y1 = py;
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    const nx = px + dx;
                    const ny = py + dy;
                    if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
                    const q = ny * w + nx;
                    if (isText[q] && !seen[q]) {
                        seen[q] = 1;
                        stack.push(q);
                    }
                }
            }
        }
        const cw = x1 - x0 + 1;
        const ch = y1 - y0 + 1;
        // 字号过滤：太小是噪点，太大是卡面图案里的亮块
        if (cw > maxGlyphW || ch > maxGlyphH) continue;
        if (cw < 2 || ch < 3) continue;
        if (area < 4) continue;
        comps.push({ x0, y0, x1, y1, area });
    }
    if (comps.length < 2) return null;

    // 按行归组：中心 y 相近的算一行
    comps.sort((a, b) => a.y0 - b.y0);
    const lines: Component[][] = [];
    for (const c of comps) {
        const cy = (c.y0 + c.y1) / 2;
        const line = lines.find(ls => {
            const ref = ls[0];
            const refCy = (ref.y0 + ref.y1) / 2;
            const refH = Math.max(4, ref.y1 - ref.y0 + 1);
            return Math.abs(cy - refCy) <= refH * 0.7;
        });
        if (line) line.push(c);
        else lines.push([c]);
    }
    // 取最靠下、且至少 2 个字形的一行（等级行就在卡片底部）
    const usable = lines.filter(ls => ls.length >= 2).sort((a, b) => Math.max(...b.map(c => c.y1)) - Math.max(...a.map(c => c.y1)));
    let chosen = usable[0];
    if (!chosen) return null;
    chosen.sort((a, b) => a.x0 - b.x0);

    // 行内高度一致化：等级行的字高基本一致，把明显的异类（混进来的图标/装饰）剔掉
    const heights = chosen.map(c => c.y1 - c.y0 + 1).sort((a, b) => a - b);
    const medianH = heights[Math.floor(heights.length / 2)];
    chosen = chosen.filter(c => {
        const h = c.y1 - c.y0 + 1;
        return h >= medianH * 0.6 && h <= medianH * 1.6;
    });
    if (chosen.length < 2) return null;
    // 并且要靠近行基线（同一水平带）：以最高字形的底部为基准，容差半个字高
    const baseline = Math.max(...chosen.map(c => c.y1));
    chosen = chosen.filter(c => baseline - c.y1 <= medianH * 0.6);
    if (chosen.length < 2) return null;

    // **拆分粘连连通域**：两个数字挨在一起会连成一个宽块（"30" 粘成一个 ~2 字宽的长块）。
    // 宽度超过一个字形就沿掩码密度最低的列切开，递归到每个块都接近单字宽为止。
    const splitWide = (comps: Component[]): Component[] => {
        const out: Component[] = [];
        for (const c of comps) {
            const w = c.x1 - c.x0 + 1;
            const h = c.y1 - c.y0 + 1;
            if (w <= h * 0.95 || w < 8) {
                out.push(c);
                continue;
            }
            let cut = -1;
            let minCount = Infinity;
            for (let x = c.x0 + Math.floor(w * 0.3); x <= c.x0 + Math.ceil(w * 0.7); x++) {
                let count = 0;
                for (let y = c.y0; y <= c.y1; y++) if (isText[y * w0 + x]) count += 1;
                if (count < minCount) {
                    minCount = count;
                    cut = x;
                }
            }
            if (cut <= c.x0 || cut >= c.x1) {
                out.push(c);
                continue;
            }
            const left: Component = { x0: c.x0, y0: c.y0, x1: cut, y1: c.y1, area: Math.floor(c.area / 2) };
            const right: Component = { x0: cut + 1, y0: c.y0, x1: c.x1, y1: c.y1, area: Math.ceil(c.area / 2) };
            out.push(...splitWide([left, right]));
        }
        return out;
    };
    const w0 = region.w ?? 0;
    chosen = splitWide(chosen);
    chosen.sort((a, b) => a.x0 - b.x0);
    const oy = cell.h * 0.45;
    return {
        // comps 的 y 加上区域偏移（相对格子）；mask 仍相对搜索区域，回读时要减掉 offsetY
        comps: chosen.map(c => ({ x0: c.x0, y0: c.y0 + oy, x1: c.x1, y1: c.y1 + oy, area: c.area })),
        mask: isText,
        maskW: w,
        maskH: h,
        offsetY: oy,
    };
}

// ---------------------------------------------------------------- 认字

/**
 * 把连通域归一化成固定尺寸位图：直接在**文字掩码**上对 bbox 做盒式缩放（>50% 覆盖算命中）。
 *
 * 早先的写法是「按目标像素回原图重采样 + 重新判亮/暗」，笔画内部的像素因为 3×3 里
 * 找不到暗描边而被判空，字形被啃成一堆噪点（模板全废、识别清一色读成 '0'）——
 * 掩码在找字阶段已经逐像素判过，缩放它才是干净的。
 */
function bitmapOf(line: TextLine, c: Component): GlyphBitmap {
    const bits = new Uint8Array(GLYPH_W * GLYPH_H);
    const gw = c.x1 - c.x0 + 1;
    const gh = c.y1 - c.y0 + 1;
    for (let gy = 0; gy < GLYPH_H; gy++) {
        const sy0 = c.y0 + (gy * gh) / GLYPH_H;
        const sy1 = Math.max(sy0 + 1e-6, c.y0 + ((gy + 1) * gh) / GLYPH_H);
        for (let gx = 0; gx < GLYPH_W; gx++) {
            const sx0 = c.x0 + (gx * gw) / GLYPH_W;
            const sx1 = Math.max(sx0 + 1e-6, c.x0 + ((gx + 1) * gw) / GLYPH_W);
            let on = 0;
            let total = 0;
            for (let sy = Math.floor(sy0 - line.offsetY); sy < Math.ceil(sy1 - line.offsetY); sy++) {
                for (let sx = Math.floor(sx0); sx < Math.ceil(sx1); sx++) {
                    if (sx < 0 || sy < 0 || sx >= line.maskW || sy >= line.maskH) continue;
                    total += 1;
                    if (line.mask[sy * line.maskW + sx]) on += 1;
                }
            }
            bits[gy * GLYPH_W + gx] = total > 0 && on / total > 0.5 ? 1 : 0;
        }
    }
    return { bits };
}

/** 两个位图的相似度（1 = 完全相同） */
function similarity(a: GlyphBitmap, b: GlyphBitmap): number {
    let same = 0;
    for (let i = 0; i < a.bits.length; i++) if (a.bits[i] === b.bits[i]) same += 1;
    return same / a.bits.length;
}

export interface CellGlyphs {
    glyphs: GlyphBitmap[];
    boxes: Component[];
}

/** 找出格子里这条等级文字行的逐字位图（没找到返回 null） */
export function extractLevelGlyphs(
    gray: GrayImage,
    cell: { x: number; y: number; w: number; h: number },
    options: TextFindOptions = {}
): CellGlyphs | null {
    const opts = { ...DEFAULT_FIND, ...options };
    const line = findTextLine(gray, cell, opts);
    if (!line) return null;
    const glyphs = line.comps.map(c => bitmapOf(line, c));
    return { glyphs, boxes: line.comps };
}

/**
 * 分类一条字形序列，给出等级读数。
 * 规则：逐字对模板分类，**只有足够像某个数字（≥ DIGIT_MIN_SIM）才算数字**；
 * 取末尾连续的数字串（前面的 L、v、'.' 会被非数字类吸收或被阈值挡下）。
 * 阈值的作用是把模糊/错切出来的字形挡成 null 而不是读成一个像但不对的数。
 */
const DIGIT_MIN_SIM = 0.85;
export function readLevel(glyphs: GlyphBitmap[], pack: DigitTemplatePack): LevelReading {
    const decoded = pack.classes.map(c => ({ label: c.label, samples: c.samples.map(decodeSample) }));
    if (!decoded.length) return { value: null, confidence: 0, reason: 'template-pack-missing' };

    const labels: string[] = [];
    const scores: number[] = [];
    for (const g of glyphs) {
        let bestLabel = '';
        let bestScore = -1;
        for (const cls of decoded) {
            for (const sample of cls.samples) {
                const s = similarity(g, sample);
                if (s > bestScore) {
                    bestScore = s;
                    bestLabel = cls.label;
                }
            }
        }
        labels.push(bestLabel);
        scores.push(bestScore);
    }

    // 行尾连续的数字段（分数要过阈值才算数字）。
    // **必须贴到行尾**：最右那个字形被判成非数字时整段作废 —— 实测「30 的 0 被吃掉」
    // 会读出个 "3"，这种右端截断的误读比留空糟得多。
    const isDigit = (i: number): boolean => /^[0-9]$/.test(labels[i]) && scores[i] >= DIGIT_MIN_SIM;
    if (!labels.length || !isDigit(labels.length - 1)) return { value: null, confidence: 0, reason: 'right-end-not-digit' };
    let end = labels.length - 1;
    let start = end;
    while (start - 1 >= 0 && isDigit(start - 1)) start -= 1;

    const digits = labels.slice(start, end + 1).join('');
    const conf = scores.slice(start, end + 1).reduce((a, b) => a + b, 0) / (end - start + 1);
    const value = Number(digits);
    if (!Number.isInteger(value) || value < 1 || value > 999) return { value: null, confidence: conf, reason: 'implausible' };
    return { value, confidence: conf };
}


// ---------------------------------------------------------------- 整段数字匹配（主路径）

/**
 * 整段数字模板包：把「Lv.」后面的整个数字（1~2 位）当成一个模板。
 *
 * 为什么加这条路径：逐字分类对分割误差太敏感（一个字被切开或粘连，读数就崩）。
 * 数字的取值集很小（这份游戏里就是 1 与整十），整段匹配把它们当 8~10 个类别，
 * 拼字的相对误差被平均掉，实测比逐字稳得多。模板同样是从标注数据离线生成的。
 */
export const NUMBER_W = 40;
export const NUMBER_H = 22;

export interface NumberTemplatePack {
    version: number;
    w: number;
    h: number;
    /** 类别 = 等级字符串（"1"/"30"/"70"…） */
    classes: Array<{ label: string; samples: string[] }>;
}

/** 把末尾 k 个字形横着拼成一张位图（每个字形先各自缩到 NUMBER_W/k 宽） */
export function concatGlyphs(glyphs: GlyphBitmap[], w: number, h: number): GlyphBitmap {
    const n = Math.max(1, glyphs.length);
    const cellW = w / n;
    const out = new Uint8Array(w * h);
    for (let gi = 0; gi < glyphs.length; gi++) {
        const src = glyphs[gi];
        const ox = Math.round(gi * cellW);
        for (let y = 0; y < h; y++) {
            const sy = Math.min(GLYPH_H - 1, Math.floor((y * GLYPH_H) / h));
            for (let x = 0; x < Math.round(cellW); x++) {
                const gx = Math.min(GLYPH_W - 1, Math.floor((x * GLYPH_W) / Math.round(cellW)));
                const px = ox + x;
                if (px >= w) continue;
                out[y * w + px] = src.bits[sy * GLYPH_W + gx];
            }
        }
    }
    return { bits: out };
}

function similarityOf(a: Uint8Array, b: Uint8Array): number {
    let same = 0;
    for (let i = 0; i < a.length; i++) if (a[i] === b[i]) same += 1;
    return same / a.length;
}

export interface NumberReading {
    value: number | null;
    confidence: number;
    reason?: string;
}

/**
 * 整段数字读数：对「末尾 1 / 2 / 3 个字」三种切法各拼一张位图，取与模板包最像的那个；
 * 分数低于阈值或与第二名咬得太紧就返回 null（不猜）。
 */
export function readWholeNumber(glyphs: GlyphBitmap[], pack: NumberTemplatePack): NumberReading {
    if (!glyphs.length) return { value: null, confidence: 0, reason: 'not-found' };
    const decoded = pack.classes
        .map(c => ({ label: c.label, samples: c.samples.map(s => new Uint8Array(Buffer.from(s, 'base64'))) }))
        .filter(c => c.samples.length > 0);
    if (!decoded.length) return { value: null, confidence: 0, reason: 'template-pack-missing' };

    let best = { value: null as number | null, score: -1, second: -1 };
    for (const k of [2, 1, 3]) {
        if (glyphs.length < k) continue;
        const combined = concatGlyphs(glyphs.slice(glyphs.length - k), pack.w, pack.h);
        const scored: Array<{ label: string; score: number }> = [];
        for (const cls of decoded) {
            let top = 0;
            for (const sample of cls.samples) {
                const sc = similarityOf(combined.bits, sample);
                if (sc > top) top = sc;
            }
            scored.push({ label: cls.label, score: top });
        }
        scored.sort((a, b) => b.score - a.score);
        const first = scored[0];
        const second = scored[1]?.score ?? -1;
        if (first && first.score > best.score) best = { value: Number(first.label), score: first.score, second };
    }
    if (best.value === null || !Number.isInteger(best.value)) return { value: null, confidence: Math.max(0, best.score), reason: 'implausible' };
    // 宁可漏读不可错读：阈值按「模板包样本有限」的现状收紧过（误读一个数字比留空糟得多）
    if (best.score < 0.9) return { value: null, confidence: best.score, reason: 'low-similarity' };
    if (best.second >= 0 && best.score - best.second < 0.06) return { value: null, confidence: best.score, reason: 'ambiguous' };
    return { value: best.value, confidence: best.score };
}
