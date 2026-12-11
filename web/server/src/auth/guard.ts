import type { RequestHandler } from 'express';
import { config } from '../config';
import { AppError } from '../http/errors';
import { roleAtLeast, type Role } from '../constants';
import { readAuthToken, setAuthCookie, clearAuthCookie } from './cookies';
import { verifyToken, signToken, shouldRefresh } from './jwt';
import { findById, parseProfile } from '../db/repos/userRepo';
import type { AuthUser } from '../types/auth';

/**
 * 鉴权中间件。
 * loadUser 挂在所有 /api 路由之前(游客也走一遍), 它只做一件事:
 * 令牌有效就把 req.user 填上, 无效就当游客 —— 由具体的 requireAuth/requireRole 决定拦不拦。
 * 这样"未登录也能看的接口"不需要任何额外处理。
 */
export const loadUser: RequestHandler = (req, res, next) => {
    void (async () => {
        const token = readAuthToken(req);
        if (!token) return next();

        const payload = verifyToken(token);
        if (!payload) return next();

        const id = Number(payload.sub);
        if (!Number.isInteger(id) || id <= 0) return next();

        const row = await findById(id).catch(() => undefined);
        if (!row) return next();

        // 封禁: 立即当作未登录(封禁时 token_version 也 +1 了, 这里是双保险)
        if (row.status !== 'active') {
            clearAuthCookie(res);
            return next();
        }
        // 改密码/强制下线后旧令牌作废
        if (payload.tv !== Number(row.token_version)) {
            clearAuthCookie(res);
            return next();
        }

        req.user = {
            id: Number(row.id),
            username: row.username,
            nickname: row.nickname,
            avatarUrl: row.avatar_url ?? undefined,
            role: row.role,
            // profile 得带上: GET /api/auth/me 直接回这个对象, 少了它前端永远读不到
            // 已保存的昵称/游戏 ID/服务器/简介(资料表单会显示成空的, 一保存就把原值覆盖掉),
            // 账号包绑定写进去的 gameUid 也在这里。
            profile: parseProfile(row.profile),
        };
        req.tokenExp = payload.exp;

        if (shouldRefresh(payload.exp)) {
            setAuthCookie(res, signToken({ id: Number(row.id), role: row.role, tokenVersion: Number(row.token_version) }));
        }
        next();
    })().catch(next);
};

export const requireAuth: RequestHandler = (req, _res, next) => {
    if (!req.user) return next(new AppError('UNAUTHENTICATED', '请先登录'));
    next();
};

/** 两级管理员靠等级比较: requireRole('admin_low') 同时放行低级与高级 */
export function requireRole(min: Role): RequestHandler {
    return (req, _res, next) => {
        if (!req.user) return next(new AppError('UNAUTHENTICATED', '请先登录'));
        if (!roleAtLeast(req.user.role, min)) return next(AppError.forbidden('权限不足'));
        next();
    };
}

/** 作者本人或达到 min 等级的管理员才能改删; 资源不存在时按 404 处理 */
export function assertOwnerOrRole(user: AuthUser | undefined, ownerId: number, min: Role, what = '内容'): void {
    if (!user) throw new AppError('UNAUTHENTICATED', '请先登录');
    if (user.id === ownerId) return;
    if (roleAtLeast(user.role, min)) return;
    throw AppError.forbidden(`只能操作自己发布的${what}`);
}

/** **仅本人**可操作（管理员也不例外）—— 用于导出完整账号包、签发 bot 绑定码这类私密操作 */
export function assertOwner(user: AuthUser | undefined, ownerId: number, what = '内容'): void {
    if (!user) throw new AppError('UNAUTHENTICATED', '请先登录');
    if (user.id === ownerId) return;
    throw AppError.forbidden(`只能操作自己的${what}`);
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Origin 与本站 Host 相同(反代保持 Host 头时成立) */
function isSameOrigin(req: Parameters<RequestHandler>[0]): boolean {
    const origin = req.get('origin');
    if (!origin) return false;
    try {
        const o = new URL(origin);
        const host = req.get('host');
        return !!host && o.host === host;
    } catch {
        return false;
    }
}

/**
 * CSRF 防护: SameSite=Lax 挡住浏览器发起的跨站 POST, 这里再校验一次
 * Origin/Referer 作为纵深。两者都没有的请求(如 curl)放行 —— 那类客户端本来
 * 就不带 Cookie 自动发送的语义。
 */
export const csrfGuard: RequestHandler = (req, _res, next) => {
    if (SAFE_METHODS.has(req.method)) return next();
    if (isSameOrigin(req)) return next();

    const origin = req.get('origin');
    if (origin) {
        if (config.publicOrigins.includes(origin)) return next();
        return next(AppError.forbidden('请求来源不被允许'));
    }

    const referer = req.get('referer');
    if (referer) {
        try {
            if (config.publicOrigins.includes(new URL(referer).origin)) return next();
        } catch {
            /* 解析不了就当不合法 */
        }
        return next(AppError.forbidden('请求来源不被允许'));
    }

    next();
};
