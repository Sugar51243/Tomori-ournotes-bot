import type { Request, Response } from 'express';
import { gzip, brotliCompress, constants as zlibConstants } from 'node:zlib';
import { promisify } from 'node:util';
import { negotiateEncoding } from './negotiate';

const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);

/**
 * 预先压好的 JSON 响应体：同一份内容被多次请求时（换版本/换参数之外），
 * 不再每个请求都重新 JSON.stringify + gzip/brotli —— 那些是 CPU 密集活，
 * 并发一高就把单线程事件循环堵死，所有接口一起变慢。
 */
export interface CompressedPayload {
    json: Buffer;
    gzip: Buffer;
    br?: Buffer;
}

export interface CompressedPayloadOptions {
    /** 大文件（几 MB）不压 brotli，省 CPU */
    brotli?: boolean;
    gzipLevel?: number;
}

export async function buildCompressedPayload(
    input: string | Buffer,
    opts: CompressedPayloadOptions = {}
): Promise<CompressedPayload> {
    const json = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
    const wantBr = opts.brotli !== false;
    const [gz, br] = await Promise.all([
        gzipAsync(json, { level: opts.gzipLevel ?? 5 }),
        wantBr
            ? brotliAsync(json, {
                  params: {
                      [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
                      [zlibConstants.BROTLI_PARAM_SIZE_HINT]: json.length,
                  },
              }).catch(() => undefined)
            : Promise.resolve(undefined),
    ]);
    return { json, gzip: gz, br };
}

/** 按客户端 Accept-Encoding 发预压缩响应；不调用 res.send，避免再被 responseGzip 压一遍 */
export function sendCompressedPayload(
    req: Request,
    res: Response,
    payload: CompressedPayload,
    contentType = 'application/json; charset=utf-8'
): void {
    res.setHeader('Content-Type', contentType);
    res.setHeader('Vary', 'Accept-Encoding');
    const encoding = negotiateEncoding(req.headers['accept-encoding'], {
        br: !!payload.br,
        gzip: true,
    });
    const body =
        encoding === 'br' && payload.br ? payload.br : encoding === 'gzip' || encoding === 'br' ? payload.gzip : payload.json;
    if (encoding && (encoding !== 'br' || payload.br)) res.setHeader('Content-Encoding', encoding);
    res.setHeader('Content-Length', String(body.length));
    res.status(200);
    res.end(req.method === 'HEAD' ? undefined : body);
}
