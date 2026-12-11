import jwt from 'jsonwebtoken';
import { config, jwtSecret } from '../config';
import { isRole, type Role } from '../constants';
import type { TokenPayload } from '../types/auth';

/** 签发登录令牌。载荷只放 id/role/tv —— 昵称头像随时会变, 一律从库里现读 */
export function signToken(user: { id: number; role: Role; tokenVersion: number }): string {
    const payload: TokenPayload = {
        sub: String(user.id),
        role: user.role,
        tv: user.tokenVersion,
    };
    return jwt.sign(payload, jwtSecret(), { algorithm: 'HS256', expiresIn: config.jwtTtlS });
}

/** 校验结果; exp 由 jsonwebtoken 自动写入, 用于判断要不要滑动续期 */
export type VerifiedToken = TokenPayload & { exp?: number };

/** 校验令牌; 任何异常(过期/篡改/格式不符)一律返回 undefined */
export function verifyToken(token: string): VerifiedToken | undefined {
    try {
        const decoded = jwt.verify(token, jwtSecret(), { algorithms: ['HS256'] });
        if (typeof decoded !== 'object' || decoded === null) return undefined;
        const { sub, role, tv, exp } = decoded as Partial<VerifiedToken>;
        if (typeof sub !== 'string' || !isRole(role) || typeof tv !== 'number') return undefined;
        return { sub, role, tv, exp: typeof exp === 'number' ? exp : undefined };
    } catch {
        return undefined;
    }
}

/** 令牌剩余寿命不足一半时滑动续期, 免得用户用到第 7 天被突然踢下线 */
export function shouldRefresh(exp: number | undefined): boolean {
    if (!exp) return false;
    const remaining = exp * 1000 - Date.now();
    return remaining > 0 && remaining < (config.jwtTtlS * 1000) / 2;
}
