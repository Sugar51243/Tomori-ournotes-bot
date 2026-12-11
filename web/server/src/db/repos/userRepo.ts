import { config } from '../../config';
import type { Role } from '../../constants';
import type { UserRow, UserProfile, PublicUser } from '../../types/models';
import { apiCall } from '../apiClient';

/**
 * web_users 的全部读写 —— SQL 已搬去 database/ 项目, 这里只发语义化请求。
 *
 * 会话微缓存留在本进程: 所有变更都会顺手清掉, 这样封禁/改角色最多在
 * sessionCacheMs 内生效, 而不是拖到缓存自然过期。
 */

interface CacheEntry {
    row: UserRow | undefined;
    at: number;
}

const cache = new Map<number, CacheEntry>();
const MISS = Symbol('miss');

export function invalidateUser(id: number): void {
    cache.delete(id);
}

function cacheGet(id: number): UserRow | undefined | typeof MISS {
    const hit = cache.get(id);
    if (!hit) return MISS;
    if (Date.now() - hit.at > config.sessionCacheMs) {
        cache.delete(id);
        return MISS;
    }
    return hit.row;
}

/** JSON 列按驱动版本可能是对象也可能是字符串, 两种都接住 */
/** profile 列可能是 JSON 字符串, 统一解析; 坏数据当没有 */
export function parseProfile(v: unknown): UserProfile | undefined {
    if (!v) return undefined;
    if (typeof v === 'string') {
        try {
            return JSON.parse(v) as UserProfile;
        } catch {
            return undefined;
        }
    }
    if (typeof v === 'object') return v as UserProfile;
    return undefined;
}

export function toPublicUser(row: UserRow, extra: Partial<PublicUser> = {}): PublicUser {
    return {
        id: Number(row.id),
        username: row.username,
        nickname: row.nickname,
        avatarUrl: row.avatar_url ?? undefined,
        role: row.role,
        profile: parseProfile(row.profile),
        createdAt: row.created_at ? new Date(row.created_at).getTime() : undefined,
        ...extra,
    };
}

export async function findById(id: number): Promise<UserRow | undefined> {
    const cached = cacheGet(id);
    if (cached !== MISS) return cached;
    const row = (await apiCall<UserRow | null>('users', 'findById', { id })) ?? undefined;
    cache.set(id, { row, at: Date.now() });
    return row;
}

/** 改密码时校验旧密码用: 必须绕过缓存, 否则 5 秒内连续改两次会用上旧的哈希 */
export async function findFreshForAuth(id: number): Promise<UserRow | undefined> {
    const row = (await apiCall<UserRow | null>('users', 'findById', { id })) ?? undefined;
    if (row) cache.set(id, { row, at: Date.now() });
    return row;
}

/** 登录用: 必须绕过缓存拿最新的 password_hash 与 status */
export async function findByUsername(username: string): Promise<UserRow | undefined> {
    const row = (await apiCall<UserRow | null>('users', 'findByUsername', { username })) ?? undefined;
    if (row) cache.set(Number(row.id), { row, at: Date.now() });
    return row;
}

/**
 * 按昵称/用户名搜索账号(社区快速搜索用)。
 * 只返回未封禁的 —— 被封的账号不该还能被人搜到。
 * `like` 由调用方先过 escapeLike。
 */
export async function searchUsers(opts: { like: string; limit: number }): Promise<UserRow[]> {
    return apiCall<UserRow[]>('users', 'searchUsers', { like: opts.like, limit: opts.limit });
}

/** 批量取(社区列表里要把 `web:<id>` 的记录还原成站点账号信息) */
export async function findManyByIds(ids: number[]): Promise<Map<number, UserRow>> {
    const out = new Map<number, UserRow>();
    if (!ids.length) return out;
    const rows = await apiCall<UserRow[]>('users', 'findManyByIds', { ids });
    for (const row of rows) out.set(Number(row.id), row);
    return out;
}

export async function usernameExists(username: string): Promise<boolean> {
    return apiCall<boolean>('users', 'usernameExists', { username });
}

export async function createUser(input: {
    username: string;
    nickname: string;
    passwordHash: string;
    role?: Role;
    avatarUrl?: string;
}): Promise<number> {
    const { id } = await apiCall<{ id: number }>('users', 'createUser', { ...input });
    return id;
}

export async function touchLastLogin(id: number): Promise<void> {
    await apiCall('users', 'touchLastLogin', { id });
    invalidateUser(id);
}

export async function updateProfileFields(
    id: number,
    fields: { nickname?: string; avatarUrl?: string | null; profile?: UserProfile }
): Promise<void> {
    if (fields.nickname === undefined && fields.avatarUrl === undefined && fields.profile === undefined) return;
    await apiCall('users', 'updateProfileFields', {
        id,
        ...(fields.nickname !== undefined ? { nickname: fields.nickname } : {}),
        ...(fields.avatarUrl !== undefined ? { avatarUrl: fields.avatarUrl } : {}),
        ...(fields.profile !== undefined ? { profile: fields.profile } : {}),
    });
    invalidateUser(id);
}

/** 改密码一律顺带 bump token_version: 所有旧登录态立即失效 */
export async function updatePassword(id: number, passwordHash: string): Promise<void> {
    await apiCall('users', 'updatePassword', { id, passwordHash });
    invalidateUser(id);
}

export async function bumpTokenVersion(id: number): Promise<void> {
    await apiCall('users', 'bumpTokenVersion', { id });
    invalidateUser(id);
}

export async function setRole(id: number, role: Role): Promise<void> {
    await apiCall('users', 'setRole', { id, role });
    invalidateUser(id);
}

/** 封禁/解封; 封禁即时踢下线(token_version +1), 解封保留原 token_version */
export async function setStatus(id: number, status: 'active' | 'banned', reason?: string | null): Promise<void> {
    await apiCall('users', 'setStatus', { id, status, reason: reason ?? null });
    invalidateUser(id);
}

export async function countByRole(role: Role): Promise<number> {
    return apiCall<number>('users', 'countByRole', { role });
}

/** 管理后台的用户列表; q 同时匹配用户名与昵称 */
export async function listUsers(opts: { q?: string; offset: number; limit: number }): Promise<{ rows: UserRow[]; total: number }> {
    return apiCall<{ rows: UserRow[]; total: number }>('users', 'listUsers', {
        ...(opts.q !== undefined ? { q: opts.q } : {}),
        offset: opts.offset,
        limit: opts.limit,
    });
}
