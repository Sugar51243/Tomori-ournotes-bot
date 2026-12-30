import { keepAliveFetch } from '../http/keepAliveFetch';
import { config } from '../config';
import { logger } from '../logger';
import { AppError, type ErrorCode } from '../http/errors';

/**
 * 数据库 API 客户端。全部 MySQL/MongoDB 行为都在「数据库 API」独立进程里
 * (database/ 项目), 本站只发 POST /v1/<module>/<op> 的语义化请求。
 *
 * - 网络层失败(连不上/超时) → AppError('DB_UNAVAILABLE')(与原先直连 MySQL 掉线同码, 503)
 * - 对端业务错误 → 原码重抛 AppError, 上层(路由/服务)看到的错误语义与直连时代一致
 * - Date 字段: 对端把 Date 编码成 {$date: ISO}, 这里解码回 Date —— 保证
 *   `row.created_at.toISOString()` 这类既有调用一字不改
 */

const DATE_TAG = '$date';

/** 深度解码 {$date: ISO} → Date(与 database/ 的 utils/dates.ts 对称) */
function reviveDates(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(reviveDates);
    if (value !== null && typeof value === 'object') {
        const obj = value as Record<string, unknown>;
        const keys = Object.keys(obj);
        if (keys.length === 1 && typeof obj[DATE_TAG] === 'string') return new Date(obj[DATE_TAG] as string);
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(obj)) out[k] = reviveDates(v);
        return out;
    }
    return value;
}

/** 对端返回的 error.code 只认我们自己的错误码; 未知码按 INTERNAL 处理 */
const KNOWN_CODES = new Set<string>([
    'VALIDATION', 'UNAUTHENTICATED', 'TOKEN_REVOKED', 'BANNED', 'FORBIDDEN', 'NOT_FOUND', 'CONFLICT',
    'RATE_LIMITED', 'DB_UNAVAILABLE', 'UPSTREAM_TIMEOUT', 'UPSTREAM_UNAVAILABLE', 'UPSTREAM_BAD_RESPONSE',
    'DOMAIN_ERROR', 'INTERNAL',
]);

interface Envelope {
    ok?: boolean;
    data?: unknown;
    error?: { code?: string; message?: string; fields?: string[] };
}

/**
 * 调一个 op。任何失败都抛 AppError —— 路由/服务层的错误处理保持原样。
 * 刻意不自动重试(与 bot 侧同规矩): 写操作重试会把"已成功但响应丢了"变成重复提交。
 */
export async function apiCall<T>(module: string, op: string, params: Record<string, unknown> = {}): Promise<T> {
    const url = `${config.dbApi.baseUrl}/v1/${encodeURIComponent(module)}/${encodeURIComponent(op)}`;
    let res: Response;
    try {
        res = await keepAliveFetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${config.dbApi.token}`,
            },
            body: JSON.stringify(params),
            signal: AbortSignal.timeout(config.dbApi.timeoutMs),
        });
    } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        logger('dbapi', `请求失败 (${module}.${op}): ${msg}`, 'error');
        throw new AppError('DB_UNAVAILABLE', '数据库服务暂时不可用，请稍后再试');
    }

    let body: Envelope | undefined;
    try {
        body = (await res.json()) as Envelope;
    } catch {
        body = undefined;
    }

    if (res.ok && body?.ok === true) {
        return reviveDates(body.data) as T;
    }

    const code = body?.error?.code;
    const message = body?.error?.message ?? `HTTP ${res.status}`;
    if (code && KNOWN_CODES.has(code)) {
        throw new AppError(code as ErrorCode, message, { fields: body?.error?.fields });
    }
    logger('dbapi', `异常响应 (${module}.${op}): ${res.status} ${message}`, 'error');
    throw new AppError('DB_UNAVAILABLE', '数据库服务暂时不可用，请稍后再试');
}

/** 供 /api/health 用: 探一次数据库 API 的自检端点(不抛错) */
export async function dbApiStatus(): Promise<{ ok: boolean; url: string; mysql?: unknown; mongo?: unknown; error?: string }> {
    try {
        const res = await keepAliveFetch(`${config.dbApi.baseUrl}/api/health`, { signal: AbortSignal.timeout(config.dbApi.timeoutMs) });
        const body = (await res.json()) as { ok?: boolean; services?: { mysql?: unknown; mongo?: unknown } };
        return { ok: !!body.ok, url: config.dbApi.baseUrl, mysql: body.services?.mysql, mongo: body.services?.mongo };
    } catch (e) {
        return { ok: false, url: config.dbApi.baseUrl, error: e instanceof Error ? e.message : String(e) };
    }
}
