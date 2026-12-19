import { Router } from 'express';
import { h } from '../http/errorHandler';
import { ok } from '../utils/response';
import { pathId, pagination } from '../http/validate';
import { findById, toPublicUser } from '../db/repos/userRepo';
import { listPostsByAuthor, countUserActivity } from '../db/repos/forumRepo';
import { AppError } from '../http/errors';
import { toPostJson } from './serialize';
import { publicSummariesFor } from './gameAccountRoutes';

/** 公开的个人资料页 —— 不含任何私密信息(邮箱/登录名之外的东西一律不出) */
export const profileRouter = Router();

profileRouter.get(
    '/:id',
    h(async (req, res) => {
        const id = pathId(req.params.id, '用户 ID');
        const row = await findById(id);
        if (!row || row.status === 'banned') throw AppError.notFound('该用户不存在');

        const [activity, gameAccounts] = await Promise.all([
            countUserActivity(id).catch(() => ({ posts: 0, comments: 0 })),
            // 导入的游戏帐号摘要一并带上: 公开页和这个接口本来就是同一份数据,
            // 单独再开一个请求只会让公开页多一次往返。
            // 内部已按每条记录的可见性开关过滤, 隐藏的类别连计数都不会出现在这里。
            publicSummariesFor(id).catch(() => []),
        ]);
        ok(res, {
            user: toPublicUser(row, { postCount: activity.posts, commentCount: activity.comments, gameAccounts }),
        });
    })
);

profileRouter.get(
    '/:id/posts',
    h(async (req, res) => {
        const id = pathId(req.params.id, '用户 ID');
        const { offset, limit, page, pageSize } = pagination(req.query as Record<string, unknown>, { defaultSize: 20 });
        const result = await listPostsByAuthor({ authorId: id, offset, limit, viewerId: req.user?.id });
        ok(res, {
            items: result.items.map(toPostJson),
            total: result.total,
            page,
            pageSize,
        });
    })
);
