import type { RgbaImage } from '../../sonolus/vendor/png';

/**
 * 截图识别的图像基础件（纯函数，全部在 CPU 上对小尺寸灰度图做）。
 *
 * 刻意不引任何图像库：解码用仓库里现成的 sonolus/vendor/png（只吃 8bit RGBA 非隔行 ——
 * 客户端上传前一律用 canvas 重编码成 PNG，正好落在这个子集里），其余就是灰度、
 * 缩放、裁切、签名这几步。
 */

/** 灰度图，值域 0~255（Float32Array：中间计算不丢精度，最后量化） */
export interface GrayImage {
    w: number;
    h: number;
    data: Float32Array;
}

/**
 * RGBA → 灰度。alpha 按**白底**合成 —— 卡面缩略图带透明边角，截图与缩略图两边
 * 用同一个口径合成，比对才有意义。想改口径必须两边一起改。
 */
export function toGray(img: RgbaImage): GrayImage {
    const { width: w, height: h, data } = img;
    const out = new Float32Array(w * h);
    for (let i = 0, p = 0; i < out.length; i++, p += 4) {
        const a = data[p + 3] / 255;
        const r = data[p] * a + 255 * (1 - a);
        const g = data[p + 1] * a + 255 * (1 - a);
        const b = data[p + 2] * a + 255 * (1 - a);
        out[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    }
    return { w, h, data: out };
}

/** 裁切（越界自动夹到图内；夹完为空返回 1×1 的均值像素） */
export function cropGray(src: GrayImage, x: number, y: number, w: number, h: number): GrayImage {
    const x0 = Math.max(0, Math.min(src.w - 1, Math.floor(x)));
    const y0 = Math.max(0, Math.min(src.h - 1, Math.floor(y)));
    const x1 = Math.max(x0 + 1, Math.min(src.w, Math.ceil(x + w)));
    const y1 = Math.max(y0 + 1, Math.min(src.h, Math.ceil(y + h)));
    const out = new Float32Array((x1 - x0) * (y1 - y0));
    for (let yy = y0; yy < y1; yy++) {
        out.set(src.data.subarray(yy * src.w + x0, yy * src.w + x1), (yy - y0) * (x1 - x0));
    }
    return { w: x1 - x0, h: y1 - y0, data: out };
}

/** 按比例裁切（0~1 的相对坐标） */
export function cropRel(src: GrayImage, fx: number, fy: number, fw: number, fh: number): GrayImage {
    return cropGray(src, fx * src.w, fy * src.h, fw * src.w, fh * src.h);
}

/** 盒式缩放（对缩略图识别足够，且没有采样相位问题） */
export function resizeGray(src: GrayImage, w: number, h: number): GrayImage {
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
        const sy0 = Math.floor((y * src.h) / h);
        const sy1 = Math.max(sy0 + 1, Math.floor(((y + 1) * src.h) / h));
        for (let x = 0; x < w; x++) {
            const sx0 = Math.floor((x * src.w) / w);
            const sx1 = Math.max(sx0 + 1, Math.floor(((x + 1) * src.w) / w));
            let sum = 0;
            let n = 0;
            for (let sy = sy0; sy < sy1 && sy < src.h; sy++) {
                const row = sy * src.w;
                for (let sx = sx0; sx < sx1 && sx < src.w; sx++) {
                    sum += src.data[row + sx];
                    n += 1;
                }
            }
            out[y * w + x] = n ? sum / n : 0;
        }
    }
    return { w, h, data: out };
}

/** 签名的小图尺寸（80 字节/张，全库 ~136 张 => 索引只有十几 KB） */
export const SIG_W = 8;
export const SIG_H = 10;

/**
 * 把一块灰度图压成**零均值归一化**的 8×10 向量。
 * 归一化让匹配对亮度/对比度差异不敏感（截图有叠加蒙层、缩略图则没有）。
 */
export function signatureVector(gray: GrayImage): Uint8Array {
    const small = resizeGray(gray, SIG_W, SIG_H);
    const n = small.data.length;
    let mean = 0;
    for (let i = 0; i < n; i++) mean += small.data[i];
    mean /= n;
    let variance = 0;
    for (let i = 0; i < n; i++) {
        const d = small.data[i] - mean;
        variance += d * d;
    }
    const std = Math.sqrt(variance / n) || 1;
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
        // z 分数（-3.2~3.2 左右）映射到 0~255，两端夹住
        const z = (small.data[i] - mean) / std;
        out[i] = Math.max(0, Math.min(255, Math.round(128 + z * 40)));
    }
    return out;
}

/** dHash64（9×8 灰度相邻比较），十六进制串。只用于粗筛，不用它定案 */
export function dHashHex(gray: GrayImage): string {
    const small = resizeGray(gray, 9, 8);
    let bits = 0n;
    for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x++) {
            const left = small.data[y * 9 + x];
            const right = small.data[y * 9 + x + 1];
            bits = (bits << 1n) | (left > right ? 1n : 0n);
        }
    }
    return bits.toString(16).padStart(16, '0');
}

/** dHash 的汉明距离 */
export function hammingHex(a: string, b: string): number {
    let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
    let count = 0;
    while (x) {
        count += Number(x & 1n);
        x >>= 1n;
    }
    return count;
}
