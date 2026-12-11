import { Router } from 'express';
import { h } from '../http/errorHandler';
import { ok } from '../utils/response';
import { optInt } from '../http/validate';
import { AppError } from '../http/errors';
import { normalizeServer, isCutoffTier, SERVER_LIST, SERVER_LABELS, type CutoffTier } from '../constants';
import { listCutoffEvents } from '../db/repos/cutoffRepo';
import { getSeries } from '../services/cutoffService';

/**
 * 榜线。数值经数据库 API 读取(bot 采样的榜线表), 前端自己画交互图 ——
 * 而不是拿 bot 渲染好的图片(那样没法悬浮看数值, 也没法按档位筛选)。
 */
export const cutoffRouter = Router();

cutoffRouter.get('/servers', (_req, res) => {
    ok(res, { items: SERVER_LIST.map(s => ({ key: s, label: SERVER_LABELS[s] })) });
});

function serverOf(raw: unknown) {
    const server = normalizeServer(raw);
    if (!server) throw AppError.validation(`服务器只能是 ${SERVER_LIST.join(' / ')}`);
    return server;
}

/** 有采样记录的活动列表(没有记录的活动不显示 —— 上游本来就没有历史接口) */
cutoffRouter.get(
    '/events',
    h(async (req, res) => {
        const server = serverOf(req.query.server);
        const limit = optInt(req.query as Record<string, unknown>, 'limit', { min: 1, max: 100, def: 30 }) ?? 30;
        const items = await listCutoffEvents(server, limit);
        ok(res, { server, items });
    })
);

cutoffRouter.get(
    '/series',
    h(async (req, res) => {
        const q = req.query as Record<string, unknown>;
        const server = serverOf(q.server);
        const eventId = optInt(q, 'eventId', { min: 1 });
        if (eventId === undefined) throw AppError.validation('缺少 eventId');

        let tiers: CutoffTier[] | undefined;
        if (typeof q.tiers === 'string' && q.tiers.trim()) {
            tiers = q.tiers
                .split(',')
                .map(s => Number(s.trim()))
                .filter(isCutoffTier);
            if (!tiers.length) throw AppError.validation('tiers 里没有任何合法的档位');
        }

        ok(res, await getSeries(server, eventId, tiers));
    })
);
