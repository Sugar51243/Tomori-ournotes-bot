import { apiCall } from '../apiClient';
import { logger } from '../../logger';
import { extractMentionIds } from '../../services/mentions';
import * as userRepo from './userRepo';

/**
 * 用户通知（论坛里被艾特 / 被回复）—— SQL 在 database/ 项目里。
 *
 * ⚠ 别与 `noticeRepo.ts` 混：那个是管理员发的**站内公告**（web_notices，全站可见），
 * 这个是发给**某个用户个人**的提醒（web_notifications）。命名上刻意分成两套。
 */

export type NotificationKind = 'mention' | 'reply';

/**
 * 列表行：收件人视角的「谁、在哪个帖子、什么事」。
 *
 * 触发者与帖子/评论都是 LEFT JOIN 来的，**都可能是 null**（行被删干净了）——
 * 这不是多余的防御：靠 INNER JOIN 把它们滤掉会让「未读数」和「列表条数」对不上。
 */
export interface NotificationRow {
    id: number;
    kind: NotificationKind;
    postId: number;
    commentId: number;
    isRead: 0 | 1;
    createdAt: string | Date;
    actorId: number | null;
    actorNickname: string | null;
    actorAvatar: string | null;
    actorRole: string | null;
    postTitle: string | null;
    /** 帖子被软删后是 0，界面要据此改文案、别给个点进去 404 的链接 */
    postStatus: number | null;
    /** 同上，针对评论；commentId 为 0 时本来就没有对应评论，也会是 null */
    commentStatus: number | null;
}

export async function createNotification(input: {
    userId: number;
    actorId: number;
    kind: NotificationKind;
    postId: number;
    commentId: number;
}): Promise<boolean> {
    const res = await apiCall<{ created: boolean }>('notifications', 'createNotification', { ...input });
    return res.created;
}

export async function listNotifications(opts: {
    userId: number;
    limit: number;
    offset: number;
}): Promise<{ items: NotificationRow[]; total: number; unread: number }> {
    return apiCall<{ items: NotificationRow[]; total: number; unread: number }>('notifications', 'listNotifications', { ...opts });
}

export async function countUnread(userId: number): Promise<number> {
    const res = await apiCall<{ unread: number }>('notifications', 'countUnread', { userId });
    return res.unread;
}

export async function markRead(userId: number, ids: number[]): Promise<number> {
    const res = await apiCall<{ changed: number }>('notifications', 'markRead', { userId, ids });
    return res.changed;
}

export async function markAllRead(userId: number): Promise<number> {
    const res = await apiCall<{ changed: number }>('notifications', 'markAllRead', { userId });
    return res.changed;
}

/**
 * 一条论坛动态该通知谁 —— 判定 + 落库都在这儿。
 *
 * 收件人 = 正文里 @ 到的人 ∪ 被回复的人，**再减掉操作者自己**（自己 @ 自己、回复自己不通知）。
 * 一个人同时被 @ 又被回复时只留一条：这里用 `kind` 的覆盖来合并（回复优先，它更能说明
 * 发生了什么），而"同一条信息只发一次"最终由数据库唯一键兜底 —— 见 notifications 表。
 *
 * **绝不能让它连累发帖/评论**：调用方一律 `void … .catch()` 掉（与 incrementViewCount 同款）。
 */
export async function notifyForumActivity(input: {
    actorId: number;
    postId: number;
    /** 0 = 这条动态是帖子本身 */
    commentId: number;
    content: string;
    /** 被回复的人；顶楼评论时是帖子作者，没有则是 null */
    replyToUserId: number | null;
}): Promise<void> {
    // 先把人算出来再写：**不要按写入先后决定 kind**（那是不确定的），
    // 同一个人既被 @ 又被回复时，这里统一按「回复」记 —— 它更能说明发生了什么。
    const recipients = new Map<number, NotificationKind>();
    for (const id of extractMentionIds(input.content)) recipients.set(id, 'mention');
    if (input.replyToUserId) recipients.set(input.replyToUserId, 'reply');
    recipients.delete(input.actorId); // 自己 @ 自己、回复自己不通知
    if (!recipients.size) return;

    // @ 的 id 是从**正文里抄出来的**，可能是编的：不存在的用户直接丢掉，
    // 否则会攒下一堆永远没人认领、也没人清理的孤儿行。
    const known = await userRepo.findManyByIds([...recipients.keys()]);

    for (const [userId, kind] of recipients) {
        if (!known.has(userId)) continue;
        try {
            await createNotification({ userId, actorId: input.actorId, kind, postId: input.postId, commentId: input.commentId });
        } catch (e) {
            // 一个人写失败不该带走其余人；而且这整件事本来就不该影响发帖本身
            logger(
                'notification',
                `写入失败 user=${userId} post=${input.postId} comment=${input.commentId}: ${(e as Error).message}`,
                'warn'
            );
        }
    }
}
