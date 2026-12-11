import { apiCall } from '../apiClient';

/**
 * 沙盒聊天室的存储 —— SQL 已搬去 database/ 项目, 这里只发语义化请求。
 * 现在每个账号只有一个 private 房间(slug = `u:<账号ID>`), 但表结构已经按
 * "多房间 + 多人"设计好了 —— 后续开多人房只要插入 kind='public' 的行。
 */

export interface ChatRoomRow {
    id: number;
    kind: 'private' | 'public';
    slug: string;
    title: string;
    owner_id: number | null;
    created_at: Date;
}

export interface ChatMessageRow {
    id: number;
    room_id: number;
    author_id: number | null;
    kind: 'text' | 'result' | 'error';
    content: string;
    attachment: string | null;
    created_at: Date;
}

/** 取房间; 不存在就建一个(首次进聊天室时发生) */
export async function ensurePrivateRoom(userId: number, title: string): Promise<ChatRoomRow> {
    return apiCall<ChatRoomRow>('chat', 'ensurePrivateRoom', { userId, title });
}

export async function getRoom(id: number): Promise<ChatRoomRow | undefined> {
    return (await apiCall<ChatRoomRow | null>('chat', 'getRoom', { id })) ?? undefined;
}

/** 历史消息: 倒序取最近 limit 条, 再翻回正序给前端 */
export async function listMessages(roomId: number, opts: { limit: number; beforeId?: number }): Promise<ChatMessageRow[]> {
    const rows = await apiCall<ChatMessageRow[]>('chat', 'listMessages', {
        roomId,
        limit: opts.limit,
        ...(opts.beforeId !== undefined ? { beforeId: opts.beforeId } : {}),
    });
    return rows.reverse();
}

export async function insertMessage(input: {
    roomId: number;
    authorId: number | null;
    kind: 'text' | 'result' | 'error';
    content: string;
    attachment?: string;
}): Promise<ChatMessageRow> {
    return apiCall<ChatMessageRow>('chat', 'insertMessage', {
        roomId: input.roomId,
        authorId: input.authorId,
        kind: input.kind,
        content: input.content,
        ...(input.attachment !== undefined ? { attachment: input.attachment } : {}),
    });
}

export async function clearMessages(roomId: number): Promise<number> {
    const { removed } = await apiCall<{ removed: number }>('chat', 'clearMessages', { roomId });
    return removed;
}

/** 清理孤儿附件记录(附件文件本身由定时任务按修改时间删) */
export async function findOldAttachments(olderThan: Date): Promise<string[]> {
    return apiCall<string[]>('chat', 'findOldAttachments', { olderThan: olderThan.toISOString() });
}
