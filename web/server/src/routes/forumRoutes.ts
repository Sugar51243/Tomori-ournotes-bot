import { Router } from 'express';
import { h } from '../http/errorHandler';
import { ok } from '../utils/response';
import { reqStr, optStr, reqInt, optInt, pathId, pagination } from '../http/validate';
import { requireAuth, assertOwnerOrRole } from '../auth/guard';
import { rateLimit, limits } from '../http/rateLimit';
import { AppError } from '../http/errors';
import { stripControlChars } from '../utils/text';
import { assertClean } from '../services/sensitiveWords';
import { writeAudit } from '../db/repos/auditRepo';
import * as forum from '../db/repos/forumRepo';
import * as notifications from '../db/repos/notificationRepo';
import { toPostJson, toPostDetailJson, toCommentJson, toBoardJson } from './serialize';

/**
 * 论坛。读接口对游客开放, 写接口要登录。
 * 权限规则: 作者能改删自己的; 低级管理员能删任何人的(但不能改别人的正文 —— 那是篡改言论)。
 */

export const forumRouter = Router();

const TITLE_MAX = 120;
const CONTENT_MAX = 20000;
const COMMENT_MAX = 2000;

/**
 * 取一个**对用户可见**的板块。隐藏板块(如还没做的自制谱)一律按不存在处理:
 * 列表里不出现、不能发帖、也不能通过 board 参数翻到里面的帖子。
 * 已有的帖子详情仍然能打开(那条路径不经过这里) —— 藏的是入口, 不是内容。
 */
async function activeBoard(slug: string) {
    const board = await forum.getBoardBySlug(slug);
    if (!board || board.is_hidden) throw AppError.notFound('板块不存在或暂未开放');
    return board;
}

// ---------------- 板块 ----------------

forumRouter.get(
    '/boards',
    h(async (_req, res) => {
        const [boards, stats] = await Promise.all([forum.listBoards(), forum.boardStats()]);
        ok(res, { items: boards.map(b => toBoardJson(b, stats.get(Number(b.id)))) });
    })
);

// ---------------- 帖子 ----------------

forumRouter.get(
    '/posts',
    h(async (req, res) => {
        const q = req.query as Record<string, unknown>;
        const { offset, limit, page, pageSize } = pagination(q, { defaultSize: 20 });

        let boardId: number | undefined;
        const slug = typeof q.board === 'string' ? q.board.trim() : '';
        if (slug) boardId = Number((await activeBoard(slug)).id);

        const result = await forum.listPosts({
            boardId,
            sort: forum.normalizeSort(q.sort),
            offset,
            limit,
            viewerId: req.user?.id,
        });
        ok(res, { items: result.items.map(toPostJson), total: result.total, page, pageSize });
    })
);

forumRouter.get(
    '/posts/:id',
    h(async (req, res) => {
        const id = pathId(req.params.id, '帖子 ID');
        const post = await forum.getPostDetail(id, req.user?.id);
        if (!post) throw AppError.notFound('帖子不存在或已被删除');

        // 浏览计数不阻塞响应: 计数本身不重要, 失败了也不该让读帖失败
        void forum.incrementViewCount(id).catch(() => undefined);

        ok(res, { post: toPostDetailJson(post) });
    })
);

forumRouter.post(
    '/posts',
    requireAuth,
    rateLimit(limits.write),
    h(async (req, res) => {
        const user = req.user!;
        const slug = reqStr(req.body, 'board', { max: 32 });
        const board = await activeBoard(slug);
        if (board.is_locked) throw AppError.forbidden('该板块当前已锁定，无法发帖');

        const title = stripControlChars(reqStr(req.body, 'title', { max: TITLE_MAX }));
        const content = stripControlChars(reqStr(req.body, 'content', { min: 1, max: CONTENT_MAX }));
        assertClean(title, '标题');
        assertClean(content, '正文');

        const id = await forum.createPost({ boardId: Number(board.id), authorId: user.id, title, content });
        // 正文里 @ 到的人要收到通知。**只在新建时发**：编辑正文再加 @ 不补发，
        // 否则反复微调就能反复打扰同一批人（"一条信息只发一次通知"的口径）。
        // 不阻塞响应、失败也不该让发帖失败 —— 与下面的浏览计数同一个道理。
        void notifications
            .notifyForumActivity({ actorId: user.id, postId: id, commentId: 0, content, replyToUserId: null })
            .catch(() => undefined);
        const post = await forum.getPostDetail(id, user.id);
        ok(res, { post: post ? toPostDetailJson(post) : { id } }, 201);
    })
);

forumRouter.patch(
    '/posts/:id',
    requireAuth,
    h(async (req, res) => {
        const user = req.user!;
        const id = pathId(req.params.id, '帖子 ID');
        const row = await forum.getPostRow(id);
        if (!row) throw AppError.notFound('帖子不存在或已被删除');
        // 正文只能本人改; 管理员要改就去删, 免得出现"管理员篡改用户言论"
        assertOwnerOrRole(user, Number(row.author_id), 'admin_high', '帖子');

        const title = optStr(req.body, 'title', { max: TITLE_MAX });
        const content = optStr(req.body, 'content', { max: CONTENT_MAX });
        if (title === undefined && content === undefined) throw AppError.validation('没有要修改的内容');
        if (title !== undefined) assertClean(title, '标题');
        if (content !== undefined) assertClean(content, '正文');

        await forum.updatePost(id, {
            title: title === undefined ? undefined : stripControlChars(title),
            content: content === undefined ? undefined : stripControlChars(content),
        });
        const post = await forum.getPostDetail(id, user.id);
        ok(res, { post: post ? toPostDetailJson(post) : null });
    })
);

forumRouter.delete(
    '/posts/:id',
    requireAuth,
    h(async (req, res) => {
        const user = req.user!;
        const id = pathId(req.params.id, '帖子 ID');
        const row = await forum.getPostRow(id);
        if (!row) throw AppError.notFound('帖子不存在或已被删除');

        const isOwner = Number(row.author_id) === user.id;
        assertOwnerOrRole(user, Number(row.author_id), 'admin_low', '帖子');

        const removed = await forum.softDeletePost(id, user.id);
        if (!removed) throw AppError.notFound('帖子不存在或已被删除');

        if (!isOwner) {
            await writeAudit({
                actorId: user.id,
                actorRole: user.role,
                action: 'post.delete',
                targetType: 'post',
                targetId: id,
                detail: { authorId: Number(row.author_id), title: row.title },
                ip: req.ip,
            });
        }
        ok(res, { deleted: true });
    })
);

/** 置顶/锁定: 低级管理员即可 */
forumRouter.post(
    '/posts/:id/flags',
    requireAuth,
    h(async (req, res) => {
        const user = req.user!;
        if (user.role === 'user') throw AppError.forbidden('只有管理员可以置顶或锁定帖子');
        const id = pathId(req.params.id, '帖子 ID');
        const row = await forum.getPostRow(id);
        if (!row) throw AppError.notFound('帖子不存在或已被删除');

        const pinned = req.body?.pinned;
        const locked = req.body?.locked;
        await forum.setPostFlags(id, {
            isPinned: typeof pinned === 'boolean' ? pinned : undefined,
            isLocked: typeof locked === 'boolean' ? locked : undefined,
        });
        await writeAudit({
            actorId: user.id,
            actorRole: user.role,
            action: 'post.flags',
            targetType: 'post',
            targetId: id,
            detail: { pinned, locked },
            ip: req.ip,
        });
        ok(res, { updated: true });
    })
);

// ---------------- 评论 ----------------

forumRouter.get(
    '/posts/:id/comments',
    h(async (req, res) => {
        const id = pathId(req.params.id, '帖子 ID');
        const items = await forum.listComments(id, req.user?.id);
        ok(res, { items: items.map(toCommentJson) });
    })
);

forumRouter.post(
    '/posts/:id/comments',
    requireAuth,
    rateLimit(limits.write),
    h(async (req, res) => {
        const user = req.user!;
        const id = pathId(req.params.id, '帖子 ID');
        const post = await forum.getPostRow(id);
        if (!post) throw AppError.notFound('帖子不存在或已被删除');
        if (post.is_locked) throw AppError.forbidden('该帖子已锁定，无法回复');

        const content = stripControlChars(reqStr(req.body, 'content', { min: 1, max: COMMENT_MAX }));
        assertClean(content, '评论');
        const parentId = optInt(req.body, 'parentId', { min: 1 });
        /** 被回复的人：有 parentId 就是父评论的作者，否则是楼主（顶楼评论就是在回复楼主） */
        let replyToUserId: number | null = null;
        if (parentId !== undefined) {
            const parent = await forum.getCommentRow(parentId);
            if (!parent || Number(parent.post_id) !== id) throw AppError.validation('要回复的评论不存在');
            replyToUserId = Number(parent.author_id);
        } else {
            replyToUserId = Number(post.author_id);
        }

        const commentId = await forum.createComment({ postId: id, authorId: user.id, parentId, content });
        // 通知：被 @ 的人 ∪ 被回复的人（两者重合时只留一条，由数据库唯一键与
        // notifyForumActivity 里的合并一起保证）。同样不阻塞、不影响评论本身。
        void notifications
            .notifyForumActivity({ actorId: user.id, postId: id, commentId, content, replyToUserId })
            .catch(() => undefined);
        const items = await forum.listComments(id, user.id);
        const created = items.find(c => c.id === commentId);
        ok(res, { comment: created ? toCommentJson(created) : { id: commentId } }, 201);
    })
);

forumRouter.delete(
    '/comments/:id',
    requireAuth,
    h(async (req, res) => {
        const user = req.user!;
        const id = pathId(req.params.id, '评论 ID');
        const row = await forum.getCommentRow(id);
        if (!row) throw AppError.notFound('评论不存在或已被删除');

        const isOwner = Number(row.author_id) === user.id;
        assertOwnerOrRole(user, Number(row.author_id), 'admin_low', '评论');

        const removed = await forum.softDeleteComment(id, user.id);
        if (!removed) throw AppError.notFound('评论不存在或已被删除');

        if (!isOwner) {
            await writeAudit({
                actorId: user.id,
                actorRole: user.role,
                action: 'comment.delete',
                targetType: 'comment',
                targetId: id,
                detail: { authorId: Number(row.author_id), postId: Number(row.post_id) },
                ip: req.ip,
            });
        }
        ok(res, { deleted: true });
    })
);

// ---------------- 点赞 ----------------

forumRouter.post(
    '/like',
    requireAuth,
    h(async (req, res) => {
        const user = req.user!;
        const targetType = reqStr(req.body, 'targetType', { max: 16 });
        if (targetType !== 'post' && targetType !== 'comment') throw AppError.validation('targetType 只能是 post 或 comment');
        const targetId = reqInt(req.body, 'targetId', { min: 1 });

        // 点赞的目标必须真实存在(且未被删), 否则会攒出一堆指向空气的计数
        const exists = targetType === 'post' ? await forum.getPostRow(targetId) : await forum.getCommentRow(targetId);
        if (!exists) throw AppError.notFound('要点赞的内容不存在');

        const result = await forum.toggleLike(user.id, targetType, targetId);
        ok(res, result);
    })
);
