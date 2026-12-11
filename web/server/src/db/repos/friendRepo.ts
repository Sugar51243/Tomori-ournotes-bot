import type { FriendDoc } from '../../types/models';
import type { Server } from '../../constants';
import { apiCall } from '../apiClient';

/**
 * 交友集合(与 bot 共用的 tomori.friends) —— 读写已搬去 database/ 项目。
 * 字段契约(createdAt/updatedAt 等)在服务端复刻, 缺了会让记录在 bot 的出图排序里位置错乱。
 */

export async function listFriends(): Promise<FriendDoc[]> {
    return apiCall<FriendDoc[]>('friends', 'list');
}

export async function getFriend(userId: string): Promise<FriendDoc | undefined> {
    return (await apiCall<FriendDoc | null>('friends', 'get', { userId })) ?? undefined;
}

export interface FriendFields {
    userId: string;
    userName: string;
    avatarUrl?: string;
    playerId: string;
    server: Server;
}

export async function upsertFriend(fields: FriendFields): Promise<void> {
    await apiCall('friends', 'upsert', {
        userId: fields.userId,
        userName: fields.userName,
        ...(fields.avatarUrl ? { avatarUrl: fields.avatarUrl } : {}),
        playerId: fields.playerId,
        server: fields.server,
    });
}

/**
 * 按昵称或游戏 ID 搜索交友名片(社区快速搜索用)。
 * 正则的转义在服务端做(直接拿用户输入拼正则, 一个 `(a+)+` 就能灾难性回溯)。
 */
export async function searchFriends(pattern: string, limit: number): Promise<FriendDoc[]> {
    return apiCall<FriendDoc[]>('friends', 'search', { pattern, limit });
}

/**
 * 只改头像(账号换头像/撤下头像时同步到名片)。avatarUrl 缺省 = 清除。
 * 不影响名片其它字段与排序 —— 所以不走 upsert。
 */
export async function setFriendAvatar(userId: string, avatarUrl?: string): Promise<void> {
    await apiCall('friends', 'setAvatar', {
        userId,
        ...(avatarUrl ? { avatarUrl } : {}),
    });
}

export async function deleteFriend(userId: string): Promise<number> {
    const { removed } = await apiCall<{ removed: number }>('friends', 'remove', { userId });
    return removed;
}
