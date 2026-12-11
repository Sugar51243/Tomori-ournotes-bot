import { Router } from 'express';
import { requireAuth } from '../auth/guard';
import { h } from '../http/errorHandler';
import { AppError } from '../http/errors';
import { pagination } from '../http/validate';
import { ok } from '../utils/response';
import { toNotificationJson } from './serialize';
import * as notifications from '../db/repos/notificationRepo';

/**
 * 取一个正整数 id 数组。web/server 的 validate.ts 里还没有数组版帮手（database 那边有），
 * 就地写一份够用的：调用方只有一个，没必要为它去扩公共模块。
 */
function readIdList(body: unknown, field: string, max: number): number[] {
    const raw = (body as Record<string, unknown> | undefined)?.[field];
    if (!Array.isArray(raw)) throw AppError.validation(`${field} 必须是数组`);
    if (raw.length > max) throw AppError.validation(`${field} 一次最多 ${max} 条`);
    return raw.map(v => {
        const n = typeof v === 'number' ? v : Number(v);
        if (!Number.isInteger(n) || n <= 0) throw AppError.validation(`${field} 必须是正整数数组`);
        return n;
    });
}

/**
 * 用户通知（论坛里被艾特 / 被回复）。
 *
 * ⚠ 别与 `/api/notices` 混：那个是站内公告（全站可见、管理员发），
 * 这里是**个人的**提醒。两套东西，命名刻意分开。
 *
 * 收件人一律取 `req.user!.id` —— **绝不接受客户端传进来的 userId**，
 * 否则谁都能读别人的通知、也能把别人的标记成已读。
 */
export const notificationRouter = Router();

notificationRouter.get(
    '/',
    requireAuth,
    h(async (req, res) => {
        const q = req.query as Record<string, unknown>;
        const { offset, limit, page, pageSize } = pagination(q, { defaultSize: 20, maxSize: 50 });
        const result = await notifications.listNotifications({ userId: req.user!.id, limit, offset });
        ok(res, {
            items: result.items.map(toNotificationJson),
            total: result.total,
            unread: result.unread,
            page,
            pageSize,
        });
    })
);

/** 顶栏红点轮询用。单独一个轻接口，免得为了一个数字把整页列表拉下来 */
notificationRouter.get(
    '/unread',
    requireAuth,
    h(async (req, res) => {
        ok(res, { unread: await notifications.countUnread(req.user!.id) });
    })
);

/** 指定若干条已读 */
notificationRouter.post(
    '/read',
    requireAuth,
    h(async (req, res) => {
        const ids = readIdList(req.body, 'ids', 200);
        ok(res, { changed: await notifications.markRead(req.user!.id, ids) });
    })
);

/** 一键已读 */
notificationRouter.post(
    '/read-all',
    requireAuth,
    h(async (req, res) => {
        ok(res, { changed: await notifications.markAllRead(req.user!.id) });
    })
);
