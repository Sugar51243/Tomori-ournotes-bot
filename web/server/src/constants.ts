/**
 * 域常量。这些值必须与 bot 保持一致(它写进数据库/上游用的就是这些),
 * 改动前先看 bot 的 src/features/types/Server.ts 与 src/features/types/Cutoff.ts。
 */

export const SERVER_LIST = ['tw', 'jp', 'kr', 'en'] as const;
export type Server = (typeof SERVER_LIST)[number];

export const SERVER_LABELS: Record<Server, string> = {
    tw: '港澳台服',
    jp: '日服',
    kr: '韩服',
    en: '国际服',
};

/** 与 bot 的 normalizeServer 同义: 大小写/空白不敏感, hk 与 hk-tw-mo 都归到 tw */
const SERVER_ALIASES: Record<string, Server> = {
    tw: 'tw',
    jp: 'jp',
    kr: 'kr',
    en: 'en',
    hk: 'tw',
    'hk-tw-mo': 'tw',
};

export function normalizeServer(value: unknown): Server | undefined {
    if (typeof value !== 'string') return undefined;
    return SERVER_ALIASES[value.trim().toLowerCase()];
}

export function isServer(value: unknown): value is Server {
    return normalizeServer(value) !== undefined;
}

/** bot 支持的榜线档位; 实际可用的档位由数据决定(上游每曲榜只有前 100 名) */
export const CUTOFF_TIERS = [1, 2, 3, 10, 100, 1000, 5000, 10000] as const;
export type CutoffTier = (typeof CUTOFF_TIERS)[number];

export function isCutoffTier(value: unknown): value is CutoffTier {
    return typeof value === 'number' && (CUTOFF_TIERS as readonly number[]).includes(value);
}

/** 账号角色。用有序等级比较权限, 与数据库 ENUM 的字符串值一一对应 */
export const ROLES = ['user', 'admin_low', 'admin_high'] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_RANK: Record<Role, number> = { user: 1, admin_low: 2, admin_high: 3 };

export const ROLE_LABELS: Record<Role, string> = {
    user: '注册用户',
    admin_low: '管理员',
    admin_high: '超级管理员',
};

export function isRole(value: unknown): value is Role {
    return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

export function roleAtLeast(role: Role, min: Role): boolean {
    return ROLE_RANK[role] >= ROLE_RANK[min];
}

/** 社区数据里网页用户的身份前缀: bot 侧 QQ 号是纯数字, 两者永不冲突 */
export const WEB_IDENTITY_PREFIX = 'web:';

export function webIdentity(userId: number): string {
    return `${WEB_IDENTITY_PREFIX}${userId}`;
}

export function isWebIdentity(userId: string): boolean {
    return userId.startsWith(WEB_IDENTITY_PREFIX);
}
