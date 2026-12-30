import { Router } from 'express';
import { h } from '../http/errorHandler';
import { ok } from '../utils/response';
import { reqStr } from '../http/validate';
import { AppError } from '../http/errors';
import { rateLimit, limits } from '../http/rateLimit';
import { recordPageView } from '../services/usageAnalytics';

/**
 * 前端页面访问上报。游客也会触发, 所以不要求登录; 只接受合法标识符,
 * 并按 IP 限流, 免得被单个客户端无脑刷高计数。真正写入在后台批量完成,
 * 数据库暂时不可用时本接口照样返回成功（计数留在内存里）。
 */
export const usageRouter = Router();

const PAGE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

usageRouter.post(
    '/pageview',
    rateLimit(limits.pageview),
    h(async (req, res) => {
        const page = reqStr(req.body, 'page', { max: 64 });
        if (!PAGE_NAME_RE.test(page)) throw AppError.validation('页面标识不合法');
        recordPageView(page);
        res.setHeader('Cache-Control', 'no-store');
        ok(res, { recorded: true });
    })
);
