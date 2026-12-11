import type { Response } from 'express';
import type { ErrorCode } from '../http/errors';

/**
 * 统一响应形状(与 bot 的 {status,data} 约定刻意不同, 这是面向浏览器的独立 API):
 *   成功 { ok: true,  data }
 *   失败 { ok: false, error: { code, message, fields? } }
 */
export function ok<T>(res: Response, data: T, status = 200): void {
    res.status(status).send({ ok: true, data });
}

export function fail(res: Response, code: ErrorCode, message: string, status: number, fields?: string[]): void {
    res.status(status).send({ ok: false, error: fields ? { code, message, fields } : { code, message } });
}
