import type { Role } from '../constants';
import type { UserProfile } from './models';

/** 通过鉴权后挂在 req.user 上的账号快照(绝不含密码哈希) */
export interface AuthUser {
    id: number;
    username: string;
    nickname: string;
    avatarUrl?: string;
    role: Role;
    profile?: UserProfile;
}

/** JWT 载荷。sub 用字符串是 JWT 规范要求; tv 是 token_version, 用于即时吊销 */
export interface TokenPayload {
    sub: string;
    role: Role;
    tv: number;
}
