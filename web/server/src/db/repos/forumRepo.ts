import type { Role } from '../../constants';
import type { BoardRow, PostRow, CommentRow } from '../../types/models';
import { apiCall } from '../apiClient';

/**
 * 论坛读写 —— SQL 已搬去 database/ 项目, 这里只发语义化请求 + 做行 -> 视图模型翻译。
 * (对端返回 SQL 原始行; 字段翻译留在本文件, 与直连时代逐字一致。)
 *
 * 作者信息一律 JOIN web_users 现取 —— 昵称/头像会变, 冗余存一份在帖子上迟早会与资料对不上。
 * 删除全部是软删(status=0 + deleted_by/deleted_at): 管理动作要留痕, 而且误删还能恢复。
 */

export type PostSort = 'new' | 'hot' | 'top';

export function normalizeSort(v: unknown): PostSort {
    return v === 'hot' || v === 'top' ? v : 'new';
}

// ---------------- 板块 ----------------

/**
 * 对外的板块列表。隐藏板块不在这里出现 —— 但 getBoardBySlug 仍能取到它们,
 * 这样指向旧帖子的链接不会因为板块被藏起来就断掉。
 */
export async function listBoards(): Promise<BoardRow[]> {
    return apiCall<BoardRow[]>('forum', 'listBoards');
}

export async function getBoardBySlug(slug: string): Promise<BoardRow | undefined> {
    return (await apiCall<BoardRow | null>('forum', 'getBoardBySlug', { slug })) ?? undefined;
}

export async function getBoardById(id: number): Promise<BoardRow | undefined> {
    return (await apiCall<BoardRow | null>('forum', 'getBoardById', { id })) ?? undefined;
}

/** 板块列表页要显示每个板块的帖子数与最后更新, 一次聚合出来 */
export async function boardStats(): Promise<Map<number, { posts: number; lastAt?: Date }>> {
    const rows = await apiCall<Array<{ board_id: number; n: number; last_at: Date | null }>>('forum', 'boardStats');
    const map = new Map<number, { posts: number; lastAt?: Date }>();
    for (const r of rows) map.set(Number(r.board_id), { posts: Number(r.n), lastAt: r.last_at ?? undefined });
    return map;
}

// ---------------- 帖子 ----------------

export interface PostListItem {
    id: number;
    boardId: number;
    boardSlug: string;
    boardName: string;
    authorId: number;
    authorNickname: string;
    authorAvatar: string | null;
    authorRole: Role;
    title: string;
    excerpt: string;
    isPinned: boolean;
    isLocked: boolean;
    viewCount: number;
    likeCount: number;
    commentCount: number;
    createdAt: Date;
    lastActivityAt: Date;
    liked: boolean;
}

interface RawPost extends Omit<PostListItem, 'isPinned' | 'isLocked' | 'liked' | 'createdAt' | 'lastActivityAt'> {
    is_pinned: number;
    is_locked: number;
    liked: number;
    created_at: Date;
    last_activity_at: Date;
}

function toListItem(r: RawPost): PostListItem {
    const { is_pinned, is_locked, liked, created_at, last_activity_at, ...rest } = r;
    return {
        ...rest,
        id: Number(rest.id),
        boardId: Number(rest.boardId),
        authorId: Number(rest.authorId),
        viewCount: Number(rest.viewCount),
        likeCount: Number(rest.likeCount),
        commentCount: Number(rest.commentCount),
        isPinned: !!is_pinned,
        isLocked: !!is_locked,
        liked: !!liked,
        createdAt: created_at,
        lastActivityAt: last_activity_at,
    };
}

export async function listPosts(opts: {
    boardId?: number;
    sort: PostSort;
    offset: number;
    limit: number;
    viewerId?: number;
}): Promise<{ items: PostListItem[]; total: number }> {
    const { items, total } = await apiCall<{ items: RawPost[]; total: number }>('forum', 'listPosts', {
        ...(opts.boardId !== undefined ? { boardId: opts.boardId } : {}),
        sort: opts.sort,
        offset: opts.offset,
        limit: opts.limit,
        ...(opts.viewerId !== undefined ? { viewerId: opts.viewerId } : {}),
    });
    return { items: items.map(toListItem), total };
}

export async function getPostRow(id: number): Promise<PostRow | undefined> {
    return (await apiCall<PostRow | null>('forum', 'getPostRow', { id })) ?? undefined;
}

export interface PostDetail extends PostListItem {
    content: string;
}

export async function getPostDetail(id: number, viewerId?: number): Promise<PostDetail | undefined> {
    const row = await apiCall<(RawPost & { content: string }) | null>('forum', 'getPostDetail', {
        id,
        ...(viewerId !== undefined ? { viewerId } : {}),
    });
    if (!row) return undefined;
    const item = toListItem(row);
    return { ...item, content: row.content };
}

/** 浏览计数: 直接自增, 不做去重(论坛不需要精确的 UV) */
export async function incrementViewCount(id: number): Promise<void> {
    await apiCall('forum', 'incrementViewCount', { id });
}

export async function createPost(input: { boardId: number; authorId: number; title: string; content: string }): Promise<number> {
    const { id } = await apiCall<{ id: number }>('forum', 'createPost', { ...input });
    return id;
}

export async function updatePost(id: number, fields: { title?: string; content?: string }): Promise<void> {
    if (fields.title === undefined && fields.content === undefined) return;
    await apiCall('forum', 'updatePost', {
        id,
        ...(fields.title !== undefined ? { title: fields.title } : {}),
        ...(fields.content !== undefined ? { content: fields.content } : {}),
    });
}

export async function softDeletePost(id: number, byUserId: number): Promise<boolean> {
    const { deleted } = await apiCall<{ deleted: boolean }>('forum', 'softDeletePost', { id, byUserId });
    return deleted;
}

export async function setPostFlags(id: number, flags: { isPinned?: boolean; isLocked?: boolean }): Promise<void> {
    if (flags.isPinned === undefined && flags.isLocked === undefined) return;
    await apiCall('forum', 'setPostFlags', {
        id,
        ...(flags.isPinned !== undefined ? { isPinned: flags.isPinned } : {}),
        ...(flags.isLocked !== undefined ? { isLocked: flags.isLocked } : {}),
    });
}

/**
 * 帖子搜索(标题 + 正文)。
 *
 * 搜索词必须由调用方先过 escapeLike, 否则一个 % 就等于全量返回。
 */
export async function searchPosts(opts: {
    like: string;
    limit: number;
    viewerId?: number;
}): Promise<PostListItem[]> {
    const rows = await apiCall<RawPost[]>('forum', 'searchPosts', {
        like: opts.like,
        limit: opts.limit,
        ...(opts.viewerId !== undefined ? { viewerId: opts.viewerId } : {}),
    });
    return rows.map(toListItem);
}

/** 某个作者的帖子(个人主页用) */
export async function listPostsByAuthor(opts: {
    authorId: number;
    offset: number;
    limit: number;
    viewerId?: number;
}): Promise<{ items: PostListItem[]; total: number }> {
    const { items, total } = await apiCall<{ items: RawPost[]; total: number }>('forum', 'listPostsByAuthor', {
        authorId: opts.authorId,
        offset: opts.offset,
        limit: opts.limit,
        ...(opts.viewerId !== undefined ? { viewerId: opts.viewerId } : {}),
    });
    return { items: items.map(toListItem), total };
}

/** 个人主页的活跃度统计 */
export async function countUserActivity(userId: number): Promise<{ posts: number; comments: number }> {
    return apiCall<{ posts: number; comments: number }>('forum', 'countUserActivity', { userId });
}

/** 管理后台的跨板块列表(不过滤板块, 但要能筛出已被删的) */
export async function listPostsForAdmin(opts: { offset: number; limit: number }): Promise<{ items: PostListItem[]; total: number }> {
    const { items, total } = await apiCall<{ items: RawPost[]; total: number }>('forum', 'listPostsForAdmin', {
        offset: opts.offset,
        limit: opts.limit,
    });
    return { items: items.map(toListItem), total };
}

// ---------------- 评论 ----------------

export interface CommentItem {
    id: number;
    postId: number;
    parentId: number | null;
    authorId: number;
    authorNickname: string;
    authorAvatar: string | null;
    authorRole: Role;
    content: string;
    likeCount: number;
    createdAt: Date;
    liked: boolean;
}

interface RawComment {
    id: number;
    postId: number;
    parentId: number | null;
    authorId: number;
    authorNickname: string;
    authorAvatar: string | null;
    authorRole: Role;
    content: string;
    likeCount: number;
    createdAt: Date;
    liked: number;
}

export async function listComments(postId: number, viewerId?: number): Promise<CommentItem[]> {
    const rows = await apiCall<RawComment[]>('forum', 'listComments', {
        postId,
        ...(viewerId !== undefined ? { viewerId } : {}),
    });
    return rows.map(r => ({
        ...r,
        id: Number(r.id),
        postId: Number(r.postId),
        authorId: Number(r.authorId),
        likeCount: Number(r.likeCount),
        liked: !!r.liked,
    }));
}

export async function createComment(input: { postId: number; authorId: number; parentId?: number; content: string }): Promise<number> {
    const { id } = await apiCall<{ id: number }>('forum', 'createComment', {
        postId: input.postId,
        authorId: input.authorId,
        ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
        content: input.content,
    });
    return id;
}

export async function getCommentRow(id: number): Promise<CommentRow | undefined> {
    return (await apiCall<CommentRow | null>('forum', 'getCommentRow', { id })) ?? undefined;
}

export async function softDeleteComment(id: number, byUserId: number): Promise<boolean> {
    const { deleted } = await apiCall<{ deleted: boolean }>('forum', 'softDeleteComment', { id, byUserId });
    return deleted;
}

// ---------------- 媒体 ----------------

/**
 * 未删除的帖子/评论正文里是否还有这个片段(上传媒体的清理判定用)。
 * 片段传文件名即可 —— 正文里引用媒体就是写着文件名的那串地址。
 */
export async function mediaReferenced(fragment: string): Promise<boolean> {
    const { referenced } = await apiCall<{ referenced: boolean }>('forum', 'contentContains', { fragment });
    return referenced;
}

// ---------------- 点赞 ----------------

export type LikeTarget = 'post' | 'comment';

export async function toggleLike(userId: number, targetType: LikeTarget, targetId: number): Promise<{ liked: boolean; count: number }> {
    return apiCall<{ liked: boolean; count: number }>('forum', 'toggleLike', { userId, targetType, targetId });
}
