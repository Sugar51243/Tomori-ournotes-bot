import { Router } from 'express';
import { h } from '../http/errorHandler';
import { ok } from '../utils/response';
import { optStr, optInt, pathId, pagination } from '../http/validate';
import { requireAuth, requireRole } from '../auth/guard';
import { AppError } from '../http/errors';
import { isRole, ROLE_RANK, type Role } from '../constants';
import { hashPassword } from '../auth/password';
import { passwordPolicyError, isValidNickname } from '../utils/text';
import { writeAudit, listAudit } from '../db/repos/auditRepo';
import { assertClean, getWordList as getSensitiveWordList, setFileWords as setSensitiveWords, sensitiveWordCount } from '../services/sensitiveWords';
import * as userRepo from '../db/repos/userRepo';
import * as forumRepo from '../db/repos/forumRepo';
import * as noticeRepo from '../db/repos/noticeRepo';
import { toPublicUser } from '../db/repos/userRepo';
import { toPostJson, toNoticeJson } from './serialize';
import { getUsageReport } from '../services/usageAnalytics';

/**
 * 管理后台。
 *   admin_low  —— 看用户列表、看审计、删社区内容、发网页公告(这些在各自的路由里)
 *   admin_high —— 额外能改任意账号的角色/密码/封禁状态
 *
 * 两条不可逾越的护栏: 不能改自己的角色(否则一次误操作就把自己降权锁死),
 * 不能把最后一个高级管理员降级(否则没人能再任命管理员了)。
 */
export const adminRouter = Router();

adminRouter.use(requireAuth, requireRole('admin_low'));

adminRouter.get(
    '/stats',
    h(async (_req, res) => {
        const [users, boards] = await Promise.all([
            userRepo.listUsers({ offset: 0, limit: 1 }),
            forumRepo.listBoards(),
        ]);
        const posts = await forumRepo.listPostsForAdmin({ offset: 0, limit: 1 });
        const notices = await noticeRepo.listNotices({ offset: 0, limit: 1, includeDrafts: true });
        ok(res, {
            userCount: users.total,
            postCount: posts.total,
            noticeCount: notices.total,
            boardCount: boards.length,
            adminHighCount: await userRepo.countByRole('admin_high'),
            adminLowCount: await userRepo.countByRole('admin_low'),
        });
    })
);

adminRouter.get(
    '/users',
    h(async (req, res) => {
        const q = req.query as Record<string, unknown>;
        const { offset, limit, page, pageSize } = pagination(q, { defaultSize: 20, maxSize: 100 });
        const keyword = optStr(q, 'q', { max: 32 });
        const result = await userRepo.listUsers({ q: keyword, offset, limit });
        ok(res, {
            items: result.rows.map(r => ({
                ...toPublicUser(r),
                status: r.status,
                banReason: r.ban_reason ?? undefined,
                lastLoginAt: r.last_login_at ? new Date(r.last_login_at).getTime() : undefined,
            })),
            total: result.total,
            page,
            pageSize,
        });
    })
);

/** 改角色/封禁/重置密码 —— 仅高级管理员 */
adminRouter.patch(
    '/users/:id',
    requireRole('admin_high'),
    h(async (req, res) => {
        const actor = req.user!;
        const id = pathId(req.params.id, '用户 ID');
        const target = await userRepo.findById(id);
        if (!target) throw AppError.notFound('用户不存在');

        const detail: Record<string, unknown> = {};

        // ---- 角色 ----
        const roleRaw = optStr(req.body, 'role', { max: 16 });
        if (roleRaw !== undefined) {
            if (!isRole(roleRaw)) throw AppError.validation('角色只能是 user / admin_low / admin_high');
            const nextRole: Role = roleRaw;

            if (id === actor.id) throw AppError.forbidden('不能修改自己的角色');
            // 降掉最后一个高级管理员 = 以后没人能再任命管理员了
            if (ROLE_RANK[target.role] >= ROLE_RANK.admin_high && ROLE_RANK[nextRole] < ROLE_RANK.admin_high) {
                if ((await userRepo.countByRole('admin_high')) <= 1) {
                    throw AppError.forbidden('这是最后一个高级管理员，不能降级');
                }
            }
            if (nextRole !== target.role) {
                await userRepo.setRole(id, nextRole);
                detail.role = { from: target.role, to: nextRole };
            }
        }

        // ---- 封禁 ----
        const statusRaw = optStr(req.body, 'status', { max: 16 });
        if (statusRaw !== undefined) {
            if (statusRaw !== 'active' && statusRaw !== 'banned') throw AppError.validation('状态只能是 active 或 banned');
            if (id === actor.id) throw AppError.forbidden('不能封禁自己');
            if (target.role === 'admin_high' && (await userRepo.countByRole('admin_high')) <= 1 && statusRaw === 'banned') {
                throw AppError.forbidden('这是最后一个高级管理员，不能封禁');
            }
            const reason = optStr(req.body, 'banReason', { max: 255 });
            if (statusRaw !== target.status) {
                await userRepo.setStatus(id, statusRaw, reason);
                detail.status = { from: target.status, to: statusRaw, reason };
            }
        }

        // ---- 重置密码 ----
        const newPassword = optStr(req.body, 'newPassword', { max: 128 });
        if (newPassword !== undefined) {
            const policyError = passwordPolicyError(newPassword, target.username);
            if (policyError) throw AppError.validation(policyError);
            await userRepo.updatePassword(id, await hashPassword(newPassword));
            detail.password = 'reset';
        }

        // ---- 昵称 ----
        const nickname = optStr(req.body, 'nickname', { max: 32 });
        if (nickname !== undefined) {
            if (!isValidNickname(nickname)) throw AppError.validation('昵称不合法');
            assertClean(nickname, '昵称');
            await userRepo.updateProfileFields(id, { nickname });
            detail.nickname = nickname;
        }

        if (!Object.keys(detail).length) throw AppError.validation('没有要修改的内容');

        await writeAudit({
            actorId: actor.id,
            actorRole: actor.role,
            action: 'user.update',
            targetType: 'user',
            targetId: id,
            detail,
            ip: req.ip,
        });
        const updated = await userRepo.findFreshForAuth(id);
        ok(res, { user: updated ? toPublicUser(updated) : null });
    })
);

/** 社区内容总览(含已删除的, 方便复核误删) */
adminRouter.get(
    '/posts',
    h(async (req, res) => {
        const { offset, limit, page, pageSize } = pagination(req.query as Record<string, unknown>, { defaultSize: 20, maxSize: 100 });
        const result = await forumRepo.listPostsForAdmin({ offset, limit });
        ok(res, { items: result.items.map(toPostJson), total: result.total, page, pageSize });
    })
);

/**
 * 网页公告(含草稿)。**带上正文** —— 列表本身就是编辑入口,
 * 少了正文的话点"编辑"还得再查一次, 而草稿在公开详情接口里是取不到的。
 */
adminRouter.get(
    '/notices',
    h(async (req, res) => {
        const { offset, limit, page, pageSize } = pagination(req.query as Record<string, unknown>, { defaultSize: 20, maxSize: 100 });
        const result = await noticeRepo.listNotices({ offset, limit, includeDrafts: true });
        ok(res, {
            items: result.items.map(n => ({
                ...toNoticeJson(n, { withContent: true }),
                authorId: n.author_id === null ? undefined : Number(n.author_id),
            })),
            total: result.total,
            page,
            pageSize,
        });
    })
);

/**
 * 敏感词库。**只有高级管理员**能看和改 ——
 * 这是全站的内容策略配置, 与"删一条帖子"不是一个量级的操作。
 * 词库本身仍然存在文本文件里(界面只是改写它), 所以手改文件也照常生效。
 */
adminRouter.get(
    '/sensitive-words',
    requireRole('admin_high'),
    h(async (_req, res) => {
        ok(res, { ...getSensitiveWordList(), count: sensitiveWordCount() });
    })
);

adminRouter.put(
    '/sensitive-words',
    requireRole('admin_high'),
    h(async (req, res) => {
        const actor = req.user!;
        const before = sensitiveWordCount();
        const result = setSensitiveWords(req.body?.words);

        await writeAudit({
            actorId: actor.id,
            actorRole: actor.role,
            action: 'sensitive.update',
            targetType: 'config',
            targetId: 0,
            detail: { words: { from: before, to: result.count } },
            ip: req.ip,
        });
        ok(res, { count: result.count });
    })
);

adminRouter.get(
    '/audit',
    h(async (req, res) => {
        const q = req.query as Record<string, unknown>;
        const { offset, limit, page, pageSize } = pagination(q, { defaultSize: 30, maxSize: 100 });
        const action = optStr(q, 'action', { max: 64 });
        const result = await listAudit({ offset, limit, action });
        ok(res, {
            items: result.items.map(a => ({
                id: Number(a.id),
                actor: { id: Number(a.actor_id), nickname: a.actor_nickname ?? '(已注销)', role: a.actor_role },
                action: a.action,
                targetType: a.target_type,
                targetId: a.target_id === null ? undefined : Number(a.target_id),
                detail: a.detail,
                ip: a.ip ?? undefined,
                createdAt: new Date(a.created_at).getTime(),
            })),
            total: result.total,
            page,
            pageSize,
        });
    })
);

/**
 * 网页数据: 按请求次数统计各页面与功能的使用情况（折线序列 + 具体数字）。
 * **仅超级管理员**可看 —— 属于全站运营数据, 低级管理员的管理台不显示入口, 接口也拦。
 */
adminRouter.get(
    '/usage',
    requireRole('admin_high'),
    h(async (req, res) => {
        const q = req.query as Record<string, unknown>;
        const days = optInt(q, 'days', { min: 1, max: 90, def: 7 }) ?? 7;
        // 浏览器用 -getTimezoneOffset() 传当地偏移(东八区 = 480); 缺省按 480
        const tzOffset = optInt(q, 'tzOffset', { min: -840, max: 840, def: 480 }) ?? 480;
        const focusKindRaw = optStr(q, 'focusKind', { max: 16 });
        if (focusKindRaw !== undefined && focusKindRaw !== 'page' && focusKindRaw !== 'api') {
            throw AppError.validation('focusKind 必须是 page 或 api');
        }
        const focusName = focusKindRaw ? optStr(q, 'focusName', { max: 64 }) : undefined;
        if (focusKindRaw && !focusName) throw AppError.validation('缺少 focusName');
        const report = await getUsageReport({
            days,
            tzOffsetMinutes: tzOffset,
            focusKind: focusKindRaw as 'page' | 'api' | undefined,
            focusName,
        });
        res.setHeader('Cache-Control', 'no-store');
        ok(res, report);
    })
);
