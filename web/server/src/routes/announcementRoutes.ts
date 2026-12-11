import { Router } from 'express';
import { h } from '../http/errorHandler';
import { ok } from '../utils/response';
import { reqStr, optStr, optBool, pathId, pagination } from '../http/validate';
import { requireAuth, requireRole } from '../auth/guard';
import { AppError } from '../http/errors';
import { normalizeServer, SERVER_LIST, SERVER_LABELS } from '../constants';
import { listAnnouncements, getAnnouncement } from '../upstream/bdonClient';
import { stripControlChars } from '../utils/text';
import { assertClean } from '../services/sensitiveWords';
import { writeAudit } from '../db/repos/auditRepo';
import * as notices from '../db/repos/noticeRepo';
import { toNoticeJson } from './serialize';

/** 游戏公告: 直取上游结构化 JSON(标题/时间/正文), 网页自己渲染 HTML 而不是塞图 */
export const announcementRouter = Router();

function serverOf(raw: string | undefined) {
    const server = normalizeServer(raw);
    if (!server) {
        throw AppError.validation(`服务器只能是 ${SERVER_LIST.join(' / ')}（或其别名 hk / hk-tw-mo）`);
    }
    return server;
}

announcementRouter.get('/servers', (_req, res) => {
    ok(res, { items: SERVER_LIST.map(s => ({ key: s, label: SERVER_LABELS[s] })) });
});

announcementRouter.get(
    '/:server',
    h(async (req, res) => {
        const server = serverOf(req.params.server);
        const result = await listAnnouncements(server);
        // 列表不带正文(可能很长), 只给标题/时间/横幅
        ok(res, {
            server,
            stale: result.stale,
            items: result.announcements.map(a => ({
                id: a.id,
                category: a.category,
                title: a.title,
                startAt: a.startAt,
                endAt: a.endAt,
                lastUpdatedAt: a.lastUpdatedAt,
                bannerUrl: a.bannerUrl,
                pickupBannerUrl: a.pickupBannerUrl,
            })),
        });
    })
);

announcementRouter.get(
    '/:server/:id',
    h(async (req, res) => {
        const server = serverOf(req.params.server);
        const id = reqStr({ id: req.params.id }, 'id', { max: 32 });
        const item = await getAnnouncement(server, id);
        if (!item) throw AppError.notFound('该公告不存在');
        ok(res, { server, announcement: item });
    })
);

/** 网页公告: 平台自己发的, 存 MySQL */
export const noticeRouter = Router();

noticeRouter.get(
    '/',
    h(async (req, res) => {
        const { offset, limit, page, pageSize } = pagination(req.query as Record<string, unknown>, { defaultSize: 10 });
        const result = await notices.listNotices({ offset, limit, includeDrafts: false });
        ok(res, { items: result.items.map(n => toNoticeJson(n, { withContent: false })), total: result.total, page, pageSize });
    })
);

noticeRouter.get(
    '/:id',
    h(async (req, res) => {
        const id = pathId(req.params.id, '公告 ID');
        const row = await notices.getNotice(id, false);
        if (!row) throw AppError.notFound('公告不存在');
        ok(res, { notice: toNoticeJson(row, { withContent: true }) });
    })
);

/** 以下为管理操作: 低级管理员即可发布站内公告 */
noticeRouter.post(
    '/',
    requireAuth,
    requireRole('admin_low'),
    h(async (req, res) => {
        const user = req.user!;
        const title = stripControlChars(reqStr(req.body, 'title', { max: 120 }));
        const content = stripControlChars(reqStr(req.body, 'content', { min: 1, max: 20000 }));
        assertClean(title, '标题');
        assertClean(content, '正文');

        const id = await notices.createNotice({
            title,
            content,
            authorId: user.id,
            publish: optBool(req.body, 'publish', true),
            pinned: optBool(req.body, 'pinned', false),
        });
        await writeAudit({
            actorId: user.id,
            actorRole: user.role,
            action: 'notice.create',
            targetType: 'notice',
            targetId: id,
            ip: req.ip,
        });
        ok(res, { id }, 201);
    })
);

noticeRouter.patch(
    '/:id',
    requireAuth,
    requireRole('admin_low'),
    h(async (req, res) => {
        const user = req.user!;
        const id = pathId(req.params.id, '公告 ID');
        if (!(await notices.getNotice(id, true))) throw AppError.notFound('公告不存在');

        const nextTitle = optStr(req.body, 'title', { max: 120 });
        const nextContent = optStr(req.body, 'content', { max: 20000 });
        if (nextTitle !== undefined) assertClean(nextTitle, '标题');
        if (nextContent !== undefined) assertClean(nextContent, '正文');

        await notices.updateNotice(id, {
            title: nextTitle,
            content: nextContent,
            publish: typeof req.body?.publish === 'boolean' ? req.body.publish : undefined,
            pinned: typeof req.body?.pinned === 'boolean' ? req.body.pinned : undefined,
        });
        await writeAudit({
            actorId: user.id,
            actorRole: user.role,
            action: 'notice.update',
            targetType: 'notice',
            targetId: id,
            ip: req.ip,
        });
        ok(res, { updated: true });
    })
);

noticeRouter.delete(
    '/:id',
    requireAuth,
    requireRole('admin_low'),
    h(async (req, res) => {
        const user = req.user!;
        const id = pathId(req.params.id, '公告 ID');
        const removed = await notices.deleteNotice(id);
        if (!removed) throw AppError.notFound('公告不存在');
        await writeAudit({
            actorId: user.id,
            actorRole: user.role,
            action: 'notice.delete',
            targetType: 'notice',
            targetId: id,
            ip: req.ip,
        });
        ok(res, { deleted: true });
    })
);
