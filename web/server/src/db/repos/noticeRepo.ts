import type { NoticeRow } from '../../types/models';
import { apiCall } from '../apiClient';

/**
 * 网页公告(平台自己的公告, 与「游戏公告」是两码事) —— SQL 已搬去 database/ 项目。
 * status: 0 = 草稿, 1 = 已发布。游客只看得到已发布的。
 */

export async function listNotices(opts: { offset: number; limit: number; includeDrafts: boolean }): Promise<{ items: NoticeRow[]; total: number }> {
    return apiCall<{ items: NoticeRow[]; total: number }>('notices', 'listNotices', {
        offset: opts.offset,
        limit: opts.limit,
        includeDrafts: opts.includeDrafts,
    });
}

export async function getNotice(id: number, includeDrafts = false): Promise<NoticeRow | undefined> {
    return (await apiCall<NoticeRow | null>('notices', 'getNotice', { id, includeDrafts })) ?? undefined;
}

export async function createNotice(input: { title: string; content: string; authorId: number; publish: boolean; pinned: boolean }): Promise<number> {
    const { id } = await apiCall<{ id: number }>('notices', 'createNotice', { ...input });
    return id;
}

export async function updateNotice(
    id: number,
    fields: { title?: string; content?: string; publish?: boolean; pinned?: boolean }
): Promise<void> {
    const payload: Record<string, unknown> = { id };
    for (const [k, v] of Object.entries(fields)) if (v !== undefined) payload[k] = v;
    if (Object.keys(payload).length === 1) return;
    await apiCall('notices', 'updateNotice', payload);
}

export async function deleteNotice(id: number): Promise<boolean> {
    const { deleted } = await apiCall<{ deleted: boolean }>('notices', 'deleteNotice', { id });
    return deleted;
}
