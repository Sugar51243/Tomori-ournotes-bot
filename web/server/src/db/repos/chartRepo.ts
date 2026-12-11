import type { Role } from '../../constants';
import type { ChartRow } from '../../types/models';
import { apiCall } from '../apiClient';

/**
 * 自制谱读写 —— SQL 已搬去 database/ 项目, 这里只发语义化请求 + 行 -> 视图模型翻译。
 * 与 forumRepo 同一套脾气:
 *  - 作者信息一律 JOIN web_users 现取, 不冗余存昵称/头像;
 *  - 删除是软删(deleted_at), 所有查询都带 `deleted_at IS NULL`;
 *  - 列表不拉 chart_data(一份谱几百 KB, 一页 20 条就是十几 MB)。
 */

export type ChartSort = 'latest' | 'notes' | 'id';

export function normalizeSort(v: unknown): ChartSort {
    return v === 'notes' ? 'notes' : 'latest';
}

export interface ChartListItem {
    id: number;
    musicId: number;
    difficulty: string;
    /** 作者填的难度等级数字；没填是 null */
    displayLevel: number | null;
    title: string;
    songTitle: string;
    songArtist: string;
    description: string;
    noteCount: number;
    origin: 'official' | 'standalone';
    audioKind: 'upstream' | 'upload';
    coverFile: string | null;
    status: 'draft' | 'published';
    postId: number | null;
    authorId: number;
    authorNickname: string;
    authorAvatar: string | null;
    authorRole: Role;
    createdAt: Date;
    updatedAt: Date;
}

interface RawChartListItem extends Omit<ChartListItem, 'origin' | 'audioKind' | 'status' | 'createdAt' | 'updatedAt' | 'displayLevel'> {
    origin: string;
    audioKind: string;
    status: string;
    displayLevel: number | null;
    createdAt: Date;
    updatedAt: Date;
}

function toListItem(r: RawChartListItem): ChartListItem {
    return {
        ...r,
        id: Number(r.id),
        musicId: Number(r.musicId),
        displayLevel: r.displayLevel === null || r.displayLevel === undefined ? null : Number(r.displayLevel),
        noteCount: Number(r.noteCount),
        postId: r.postId === null || r.postId === undefined ? null : Number(r.postId),
        authorId: Number(r.authorId),
        origin: r.origin === 'standalone' ? 'standalone' : 'official',
        audioKind: r.audioKind === 'upload' ? 'upload' : 'upstream',
        status: r.status === 'published' ? 'published' : 'draft',
    };
}

/** 公开列表: 只有已发布且未删除的 */
export async function listPublished(opts: {
    like?: string;
    difficulty?: string;
    musicId?: number;
    sort: ChartSort;
    offset: number;
    limit: number;
}): Promise<{ items: ChartListItem[]; total: number }> {
    const { items, total } = await apiCall<{ items: RawChartListItem[]; total: number }>('charts', 'listPublished', {
        ...(opts.like !== undefined ? { like: opts.like } : {}),
        ...(opts.difficulty !== undefined ? { difficulty: opts.difficulty } : {}),
        ...(opts.musicId !== undefined ? { musicId: opts.musicId } : {}),
        sort: opts.sort,
        offset: opts.offset,
        limit: opts.limit,
    });
    return { items: items.map(toListItem), total };
}

/** 我的草稿箱: 作者自己的, 按状态筛 */
export async function listByAuthor(opts: {
    authorId: number;
    status?: 'draft' | 'published';
    offset: number;
    limit: number;
}): Promise<{ items: ChartListItem[]; total: number }> {
    const { items, total } = await apiCall<{ items: RawChartListItem[]; total: number }>('charts', 'listByAuthor', {
        authorId: opts.authorId,
        ...(opts.status !== undefined ? { status: opts.status } : {}),
        offset: opts.offset,
        limit: opts.limit,
    });
    return { items: items.map(toListItem), total };
}

/** 原始行(含 chart_data), 权限判断用; 不过滤 status —— 草稿也要能被作者取到 */
export async function getRow(id: number): Promise<ChartRow | undefined> {
    return (await apiCall<ChartRow | null>('charts', 'getRow', { id })) ?? undefined;
}

/** 详情: 行 + 作者信息 */
export async function getDetail(
    id: number
): Promise<{ row: ChartRow; authorNickname: string; authorAvatar: string | null; authorRole: Role } | undefined> {
    const r = await apiCall<
        (ChartRow & { authorNickname: string; authorAvatar: string | null; authorRole: Role }) | null
    >('charts', 'getDetail', { id });
    if (!r) return undefined;
    const { authorNickname, authorAvatar, authorRole, ...row } = r;
    return { row: row as ChartRow, authorNickname, authorAvatar, authorRole };
}

export interface CreateChartInput {
    authorId: number;
    musicId: number;
    difficulty: string;
    title: string;
    songTitle: string;
    songArtist: string;
    description: string | null;
    chartData: string;
    noteCount: number;
    origin: 'official' | 'standalone';
    audioKind: 'upstream' | 'upload';
    audioFile: string | null;
    audioDurationMs: number | null;
    audioSampleRate: number | null;
    coverFile: string | null;
}

export async function create(input: CreateChartInput): Promise<number> {
    const { id } = await apiCall<{ id: number }>('charts', 'create', { ...input });
    return id;
}

/** 局部更新。music_id 不可改(换了就是另一首谱, 该新建)；difficulty 由路由校验素材存在后再改 */
export async function update(
    id: number,
    fields: {
        title?: string;
        songTitle?: string;
        songArtist?: string;
        difficulty?: string;
        /** 难度等级数字；null = 清掉 */
        displayLevel?: number | null;
        description?: string | null;
        chartData?: string;
        noteCount?: number;
        audioKind?: 'upstream' | 'upload';
        audioFile?: string | null;
        audioDurationMs?: number | null;
        audioSampleRate?: number | null;
        coverFile?: string | null;
    }
): Promise<void> {
    const payload: Record<string, unknown> = { id };
    for (const [k, v] of Object.entries(fields)) if (v !== undefined) payload[k] = v;
    if (Object.keys(payload).length === 1) return;
    await apiCall('charts', 'update', payload);
}

export async function softDelete(id: number): Promise<boolean> {
    const { deleted } = await apiCall<{ deleted: boolean }>('charts', 'softDelete', { id });
    return deleted;
}

/** 只改状态(下架用); 论坛帖子保留为墓碑, 指向它的旧链接不会 404 */
export async function setStatus(id: number, status: 'draft' | 'published'): Promise<void> {
    await apiCall('charts', 'setStatus', { id, status });
}

/**
 * 发布: 置为 published 并保证论坛有一篇对应帖子(整段事务在对端执行)。
 * NOT_FOUND / CONFLICT 错误码原样透传, 调用方的错误处理不变。
 */
export async function publishWithPost(input: {
    id: number;
    authorId: number;
    boardId: number;
    title: string;
    content: string;
}): Promise<{ postId: number }> {
    return apiCall<{ postId: number }>('charts', 'publishWithPost', { ...input });
}

/** 已发布谱面改了标题/简介时, 同步到对应帖子(帖子不在或被锁就静默跳过) */
export async function syncPostContent(postId: number, fields: { title: string; content: string }): Promise<void> {
    await apiCall('charts', 'syncPostContent', { postId, title: fields.title, content: fields.content });
}

/** 音频清理用: 仍被未删除的自制谱引用的文件名 */
export async function listReferencedAudioFiles(): Promise<Set<string>> {
    const files = await apiCall<string[]>('charts', 'listReferencedAudioFiles');
    return new Set(files);
}

/** 封面清理用: 仍被未删除的自制谱引用的封面文件名 */
export async function listReferencedCoverFiles(): Promise<Set<string>> {
    const files = await apiCall<string[]>('charts', 'listReferencedCoverFiles');
    return new Set(files);
}
