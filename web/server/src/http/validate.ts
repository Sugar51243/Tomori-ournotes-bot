import { AppError } from './errors';

/**
 * 轻量参数校验: 出错立刻抛 AppError(400), 由 errorHandler 统一出口。
 * 刻意不引 express-validator —— 这里只需要"取一个合法值或报错"这一件事。
 */

type Body = Record<string, unknown> | undefined;

function label(field: string, alias?: string): string {
    return alias ?? field;
}

export function reqStr(body: Body, field: string, opts: { min?: number; max?: number; alias?: string } = {}): string {
    const raw = body?.[field];
    if (typeof raw !== 'string') throw AppError.validation(`缺少字段 ${label(field, opts.alias)}`);
    const v = raw.trim();
    const min = opts.min ?? 1;
    if (v.length < min) throw AppError.validation(`${label(field, opts.alias)}不能为空`);
    if (opts.max !== undefined && v.length > opts.max) {
        throw AppError.validation(`${label(field, opts.alias)}最多 ${opts.max} 个字符`);
    }
    return v;
}

export function optStr(body: Body, field: string, opts: { max?: number; alias?: string } = {}): string | undefined {
    const raw = body?.[field];
    if (raw === undefined || raw === null || raw === '') return undefined;
    if (typeof raw !== 'string') throw AppError.validation(`${label(field, opts.alias)}必须是文本`);
    const v = raw.trim();
    if (!v) return undefined;
    if (opts.max !== undefined && v.length > opts.max) {
        throw AppError.validation(`${label(field, opts.alias)}最多 ${opts.max} 个字符`);
    }
    return v;
}

export function reqInt(body: Body, field: string, opts: { min?: number; max?: number; alias?: string } = {}): number {
    const raw = body?.[field];
    const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
    if (typeof n !== 'number' || !Number.isFinite(n) || !Number.isInteger(n)) {
        throw AppError.validation(`${label(field, opts.alias)}必须是整数`);
    }
    if (opts.min !== undefined && n < opts.min) throw AppError.validation(`${label(field, opts.alias)}不能小于 ${opts.min}`);
    if (opts.max !== undefined && n > opts.max) throw AppError.validation(`${label(field, opts.alias)}不能大于 ${opts.max}`);
    return n;
}

export function optInt(body: Body, field: string, opts: { min?: number; max?: number; def?: number; alias?: string } = {}): number | undefined {
    const raw = body?.[field];
    if (raw === undefined || raw === null || raw === '') return opts.def;
    return reqInt(body, field, opts);
}

export function optBool(body: Body, field: string, def = false): boolean {
    const raw = body?.[field];
    if (raw === undefined || raw === null || raw === '') return def;
    if (typeof raw === 'boolean') return raw;
    if (raw === 'true' || raw === '1' || raw === 1) return true;
    if (raw === 'false' || raw === '0' || raw === 0) return false;
    throw AppError.validation(`${field} 必须是布尔值`);
}

/** 从请求路径里取正整数 ID(路由参数一律是字符串) */
export function pathId(value: string | undefined, alias = 'ID'): number {
    const n = Number(value);
    if (!Number.isInteger(n) || n <= 0) throw AppError.validation(`${alias} 不合法`);
    return n;
}

/** 分页: 页码从 1 开始, 每页条数带上限, 避免被一次性拉全表 */
export function pagination(
    body: Body,
    opts: { defaultSize?: number; maxSize?: number } = {}
): { page: number; pageSize: number; limit: number; offset: number } {
    const page = optInt(body, 'page', { min: 1, def: 1 }) ?? 1;
    const maxSize = opts.maxSize ?? 50;
    const pageSize = Math.min(optInt(body, 'pageSize', { min: 1, def: opts.defaultSize ?? 20 }) ?? 20, maxSize);
    // limit 是 pageSize 的同义词: SQL 那边习惯叫 limit, 响应体里叫 pageSize
    return { page, pageSize, limit: pageSize, offset: (page - 1) * pageSize };
}
