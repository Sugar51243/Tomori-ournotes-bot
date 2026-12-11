import type { ErrorRequestHandler, RequestHandler } from 'express';
import { AppError } from './errors';
import { fail } from '../utils/response';
import { logger, describeError } from '../logger';

/**
 * 异步路由包装。Express 4 不会自动捕获 async handler 的 rejection ——
 * 不包这一层, 一个没写 try/catch 的 await 就会变成挂起的请求(而不是 500)。
 */
export function h(fn: (req: Parameters<RequestHandler>[0], res: Parameters<RequestHandler>[1], next: Parameters<RequestHandler>[2]) => Promise<unknown>): RequestHandler {
    return (req, res, next) => {
        void fn(req, res, next).catch(next);
    };
}

/**
 * 数据库连接类错误: 后端挂了不等于请求写错了, 要报 503 而不是 500。
 *
 * **不能用 `code.startsWith('ER_')` 一刀切**: MySQL 的服务端错误全是 ER_ 开头, 里面
 * 混着 ER_DUP_ENTRY / ER_DATA_TOO_LONG 这类「请求本身有问题」的。一刀切会把它们连
 * 原始 SQL 报错一起, 以「数据库暂时不可用」的 503 甩给用户 —— 明明是数据冲突, 看起来
 * 却像服务挂了, 用户只能反复重试(曾经就是这样把撞唯一键报成 503 的)。
 * 数据冲突归各 repo 显式转成 AppError(例: accounts.updateVisibility 撞唯一键走合并)。
 */
const DB_DOWN_CODES = new Set([
    // 连不上 / 连接被掐
    'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EHOSTUNREACH',
    'PROTOCOL_CONNECTION_LOST', 'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR',
    // 权限 / 库不存在 / 连接数打满 / 服务端正在关
    'ER_ACCESS_DENIED_ERROR', 'ER_BAD_DB_ERROR', 'ER_CON_COUNT_ERROR', 'ER_SERVER_SHUTDOWN',
    // 瞬时锁冲突: 重试就有机会成功
    'ER_LOCK_WAIT_TIMEOUT', 'ER_LOCK_DEADLOCK',
]);

function isDbDownError(e: unknown): boolean {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && (DB_DOWN_CODES.has(code) || code === 'MongoNetworkError' || code === 'MongoServerSelectionError')) {
        return true;
    }
    const name = (e as { name?: unknown }).name;
    return name === 'MongoNetworkError' || name === 'MongoServerSelectionError' || name === 'MongoTimeoutError';
}

/** 统一错误出口: 只在这里决定给客户端看什么, op 里抛出的原始错误不会漏到响应体 */
export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
    if (res.headersSent) return next(err);

    const where = `${req.method} ${req.originalUrl}${req.dbClient ? ` [${req.dbClient}]` : ''}`;

    if (err instanceof AppError) {
        if (err.httpStatus >= 500) logger('op', `${where} → ${err.code}: ${err.message}`, 'warn');
        return fail(res, err.code, err.message, err.httpStatus, err.fields);
    }

    // 请求体不是合法 JSON(express.json 抛的)
    if (err instanceof SyntaxError && 'body' in err) {
        return fail(res, 'VALIDATION', '请求体不是合法的 JSON', 400);
    }

    // 请求体超过 body-parser 的 limit
    if ((err as { type?: string }).type === 'entity.too.large') {
        return fail(res, 'VALIDATION', '提交的内容太大了', 413);
    }

    if (isDbDownError(err)) {
        logger('op', `${where} 数据库不可用: ${describeError(err)}`, 'error');
        return fail(res, 'DB_UNAVAILABLE', '数据库暂时不可用，请稍后再试', 503);
    }

    logger('op', `${where} 未捕获的错误: ${(err as Error)?.stack ?? describeError(err)}`, 'error');
    fail(res, 'INTERNAL', '服务器内部错误', 500);
};
