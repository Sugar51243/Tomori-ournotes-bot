import { crc32, deflateSync, inflateSync } from 'node:zlib';

/**
 * 最小的 PNG 解码/编码/拼接（只支持 8bit RGBA、非隔行）。
 *
 * 为什么需要它：Sonolus 的一张皮肤只能挂**一张**贴图，而官方音符图集（2048²）和引擎自带
 * 像素皮肤图集（128²，车道/判定线/舞台等标准精灵）是两张 —— 不拼成一张，车道与判定线会消失。
 * 两张都是 8bit RGBA 非隔行 PNG，所以这个子集够用；不需要 alpha 预乘之类的处理。
 */

export interface RgbaImage {
    width: number;
    height: number;
    /** RGBA，行优先，每像素 4 字节 */
    data: Buffer;
}

function paeth(a: number, b: number, c: number): number {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

export function decodePng(buf: Buffer): RgbaImage {
    if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('不是 PNG');
    let offset = 8;
    let width = 0;
    let height = 0;
    const idat: Buffer[] = [];
    while (offset + 8 <= buf.length) {
        const length = buf.readUInt32BE(offset);
        const type = buf.toString('latin1', offset + 4, offset + 8);
        const body = buf.subarray(offset + 8, offset + 8 + length);
        if (type === 'IHDR') {
            width = body.readUInt32BE(0);
            height = body.readUInt32BE(4);
            const [depth, colorType, , , interlace] = [body[8], body[9], body[10], body[11], body[12]];
            if (depth !== 8 || colorType !== 6 || interlace !== 0) {
                throw new Error(`不支持的 PNG 格式（depth=${depth} colorType=${colorType} interlace=${interlace}）`);
            }
        } else if (type === 'IDAT') {
            idat.push(body);
        } else if (type === 'IEND') {
            break;
        }
        offset += 12 + length; // length + type(4) + data + crc(4)
    }
    if (!width || !height || !idat.length) throw new Error('PNG 缺少 IHDR/IDAT');

    const raw = inflateSync(Buffer.concat(idat));
    const stride = width * 4;
    const out = Buffer.alloc(stride * height);
    let prev = Buffer.alloc(stride);
    for (let y = 0; y < height; y++) {
        const filter = raw[y * (stride + 1)];
        const line = raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride);
        const cur = out.subarray(y * stride, (y + 1) * stride);
        for (let i = 0; i < stride; i++) {
            const a = i >= 4 ? cur[i - 4] : 0;
            const b = prev[i];
            const c = i >= 4 ? prev[i - 4] : 0;
            const x = line[i];
            cur[i] = filter === 0 ? x : filter === 1 ? (x + a) & 0xff : filter === 2 ? (x + b) & 0xff : filter === 3 ? (x + ((a + b) >> 1)) & 0xff : (x + paeth(a, b, c)) & 0xff;
        }
        prev = cur;
    }
    return { width, height, data: out };
}

function chunk(type: string, body: Buffer): Buffer {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(body.length, 0);
    head.write(type, 4, 'latin1');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'latin1'), body])) >>> 0, 0);
    return Buffer.concat([head, body, crc]);
}

export function encodePng(img: RgbaImage): Buffer {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(img.width, 0);
    ihdr.writeUInt32BE(img.height, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // RGBA
    const stride = img.width * 4;
    // 每行前面加一个 filter 字节（0 = None），不折腾滤波器
    const raw = Buffer.alloc((stride + 1) * img.height);
    for (let y = 0; y < img.height; y++) {
        raw[y * (stride + 1)] = 0;
        img.data.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
    }
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', ihdr),
        chunk('IDAT', deflateSync(raw, { level: 9 })),
        chunk('IEND', Buffer.alloc(0)),
    ]);
}

/** 把 src 整块画到 dst 的 (x, y) 处（超出边界的部分裁掉） */
export function blit(dst: RgbaImage, src: RgbaImage, x: number, y: number): void {
    for (let row = 0; row < src.height; row++) {
        const dy = y + row;
        if (dy < 0 || dy >= dst.height) continue;
        const copyWidth = Math.min(src.width, dst.width - x);
        if (copyWidth <= 0) continue;
        src.data.copy(dst.data, (dy * dst.width + x) * 4, row * src.width * 4, (row * src.width + copyWidth) * 4);
    }
}
