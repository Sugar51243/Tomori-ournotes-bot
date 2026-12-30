/**
 * `Accept-Encoding` 协商。
 *
 * 只关心 br / gzip 两种（都是浏览器与 Node 原生支持的）：
 * 按 q 值选，q 相同或有通配符时优先 br（压缩率更好），不接受就返回 null。
 */
export type CompressionEncoding = 'br' | 'gzip';

interface ParsedEncoding {
    br: number;
    gzip: number;
    star: number;
}

function parseAcceptEncoding(header: string | string[] | undefined): ParsedEncoding {
    const raw = Array.isArray(header) ? header.join(',') : header ?? '';
    const out: ParsedEncoding = { br: 0, gzip: 0, star: 0 };
    for (const part of raw.split(',')) {
        const [rawName, ...params] = part.trim().toLowerCase().split(';');
        const name = rawName.trim();
        if (!name) continue;
        let q = 1;
        for (const param of params) {
            const p = param.trim();
            if (p.startsWith('q=')) {
                const v = Number(p.slice(2));
                q = Number.isFinite(v) ? v : 0;
            }
        }
        if (q <= 0) continue;
        if (name === 'br') out.br = Math.max(out.br, q);
        else if (name === 'gzip' || name === 'x-gzip') out.gzip = Math.max(out.gzip, q);
        else if (name === '*') out.star = Math.max(out.star, q);
    }
    return out;
}

/**
 * 选一个可用的压缩编码。
 *
 * `allow` 用来表示服务端这一份内容实际准备好了哪些编码（比如大 WASM 只准备了 gzip，
 * 或只压好了 gzip），没准备好的不会被选。
 */
export function negotiateEncoding(
    header: string | string[] | undefined,
    allow: { br?: boolean; gzip?: boolean } = { br: true, gzip: true }
): CompressionEncoding | null {
    const parsed = parseAcceptEncoding(header);
    const brQ = allow.br === false ? 0 : parsed.br || parsed.star;
    const gzipQ = allow.gzip === false ? 0 : parsed.gzip || parsed.star;
    if (brQ <= 0 && gzipQ <= 0) return null;
    if (brQ > 0 && brQ >= gzipQ) return 'br';
    return gzipQ > 0 ? 'gzip' : 'br';
}

/** 是否接受 gzip（只需要 gzip 的兜底路径用；与原来 responseGzip 的判定口径一致） */
export function acceptsGzip(header: string | string[] | undefined): boolean {
    return negotiateEncoding(header, { br: false, gzip: true }) !== null;
}
