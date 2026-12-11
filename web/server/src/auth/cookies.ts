import type { Request, Response } from 'express';
import { config } from '../config';

/**
 * 自己解析 Cookie 而不是引 cookie-parser —— 需要的只有"读一个值"这一件事。
 * (res.cookie 是 Express 内置的, 设置端不用自己动手。)
 */
export function parseCookies(header: string | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    if (!header) return out;
    for (const part of header.split(';')) {
        const idx = part.indexOf('=');
        if (idx < 0) continue;
        const key = part.slice(0, idx).trim();
        if (!key || key in out) continue;
        const raw = part.slice(idx + 1).trim();
        try {
            out[key] = decodeURIComponent(raw);
        } catch {
            out[key] = raw;
        }
    }
    return out;
}

export function readCookie(req: Request, name: string): string | undefined {
    return parseCookies(req.headers.cookie)[name];
}

export function readAuthToken(req: Request): string | undefined {
    return readCookie(req, config.cookieName);
}

/**
 * httpOnly 让 JS 读不到 → XSS 拿不走令牌;
 * SameSite=Lax 挡住跨站 POST → 绝大多数 CSRF 在浏览器层就被拦掉(再叠一层 Origin 校验)。
 */
export function setAuthCookie(res: Response, token: string, maxAgeS = config.jwtTtlS): void {
    res.cookie(config.cookieName, token, {
        httpOnly: true,
        sameSite: 'lax',
        secure: config.cookieSecure,
        path: '/',
        maxAge: maxAgeS * 1000,
    });
}

export function clearAuthCookie(res: Response): void {
    res.clearCookie(config.cookieName, {
        httpOnly: true,
        sameSite: 'lax',
        secure: config.cookieSecure,
        path: '/',
    });
}
