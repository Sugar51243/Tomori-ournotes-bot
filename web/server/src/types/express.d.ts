import type { AuthUser } from './auth';

declare global {
    namespace Express {
        interface Request {
            /** 由 loadUser 中间件填充; 未登录/令牌无效时为 undefined */
            user?: AuthUser;
            /** 当前请求的 JWT 过期时间(秒); 供滑动续期判断 */
            tokenExp?: number;
        }
    }
}

export {};
