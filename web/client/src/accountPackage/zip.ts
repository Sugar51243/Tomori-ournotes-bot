import { PackageError } from './types';

/**
 * 极简 ZIP 读取。只做账号包需要的那一点: 顺着中央目录把每个条目的**未压缩字节**取出来。
 *
 * 为什么不用现成的库: 这里只需要「读」, 而且格式固定 —— 引入一个 zip 库
 * 就为了读 3 个文件不划算。支持 method 0(存储) 与 8(deflate)。
 *
 * 注意上游 zip 是用 **反斜杠** 当路径分隔符的(取包工具在 Windows 上打的),
 * 所以文件名里会出现 `目录\文件`; 这里只取最后一段当显示名。
 */

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
/** EOCD 后面最多跟 65535 字节注释 */
const MAX_COMMENT = 65535;

export interface ZipEntry {
    /** 路径最后一段 */
    name: string;
    bytes: Uint8Array;
}

/** 判断是不是 zip(PK\x03\x04 / PK\x05\x06 / PK\x07\x08) */
export function looksLikeZip(bytes: Uint8Array): boolean {
    return bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 3 || bytes[2] === 5 || bytes[2] === 7);
}

async function inflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
    if (typeof DecompressionStream === 'undefined') {
        throw new PackageError('这个浏览器不支持解压所需的接口，请换新版 Chrome / Edge / Safari。');
    }
    try {
        const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
        return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch {
        throw new PackageError('压缩包里的数据解不开，可能文件损坏了。');
    }
}

/** 中央目录里记录的条目信息 */
interface CentralEntry {
    name: string;
    method: number;
    compressedSize: number;
    localOffset: number;
}

export async function readZip(buffer: ArrayBuffer): Promise<ZipEntry[]> {
    const view = new DataView(buffer);
    const bytes = new Uint8Array(buffer);

    // ---- 从尾部往前找 EOCD ----
    let eocd = -1;
    const from = Math.max(0, bytes.length - MAX_COMMENT - 22);
    for (let i = bytes.length - 22; i >= from; i--) {
        if (view.getUint32(i, true) === EOCD_SIG) {
            eocd = i;
            break;
        }
    }
    if (eocd < 0) throw new PackageError('这不是一个 zip 压缩包（找不到目录结尾标记）。');

    const count = view.getUint16(eocd + 10, true);
    let p = view.getUint32(eocd + 16, true);
    if (p + 46 > bytes.length) throw new PackageError('zip 目录位置不合法，文件可能损坏了。');

    // ---- 走中央目录 ----
    const entries: CentralEntry[] = [];
    for (let n = 0; n < count; n++) {
        if (p + 46 > bytes.length || view.getUint32(p, true) !== CEN_SIG) break;
        const flags = view.getUint16(p + 8, true);
        const method = view.getUint16(p + 10, true);
        const compressedSize = view.getUint32(p + 20, true);
        const nameLen = view.getUint16(p + 28, true);
        const extraLen = view.getUint16(p + 30, true);
        const commentLen = view.getUint16(p + 32, true);
        const localOffset = view.getUint32(p + 42, true);
        const rawName = new TextDecoder('utf-8').decode(bytes.subarray(p + 46, p + 46 + nameLen));

        if (flags & 0x1) throw new PackageError(`压缩包里的条目被加密了，读不了：${rawName}`);

        entries.push({
            // 取包工具用反斜杠当分隔符, 所以两种都切
            name: rawName.split(/[\\/]/).pop() || rawName,
            method,
            compressedSize,
            localOffset,
        });
        p += 46 + nameLen + extraLen + commentLen;
    }

    if (!entries.length) throw new PackageError('这个 zip 是空的。');

    // ---- 逐个取数据 ----
    const out: ZipEntry[] = [];
    for (const entry of entries) {
        const lo = entry.localOffset;
        if (lo + 30 > bytes.length) continue;
        // 本地头的名称/扩展区长度可能与中央目录不同, 必须以本地头为准
        const lNameLen = view.getUint16(lo + 26, true);
        const lExtraLen = view.getUint16(lo + 28, true);
        const start = lo + 30 + lNameLen + lExtraLen;
        const raw = bytes.subarray(start, start + entry.compressedSize);

        if (entry.method === 0) out.push({ name: entry.name, bytes: raw });
        else if (entry.method === 8) out.push({ name: entry.name, bytes: await inflateRaw(raw) });
        else throw new PackageError(`压缩包里有不支持的压缩方式（method=${entry.method}）`);
    }
    return out;
}
