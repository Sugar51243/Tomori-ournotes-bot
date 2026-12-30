import { Router } from 'express';
import { h } from '../http/errorHandler';
import { ok } from '../utils/response';
import { reqInt, optStr, pathId } from '../http/validate';
import { requireAuth } from '../auth/guard';
import { rateLimit, limits } from '../http/rateLimit';
import { AppError } from '../http/errors';
import { webIdentity } from '../constants';
import { normalizeStationTime } from '../utils/time';
import { assertClean } from '../services/sensitiveWords';
import * as stationRepo from '../db/repos/stationRepo';
import { toRoomJson } from './serialize';

/**
 * 车站。与 QQ 机器人共用 tomori.stations 集合 —— 网页提交的房号机器人也能看到,
 * 反之亦然。有效期长度(app 返回给前端做倒计时)由 database/ 统一持有, 经
 * stationRepo.stationTtlSeconds() 取回, 两侧不再是各配一份。
 */
export const stationRouter = Router();

async function listRooms() {
    const docs = await stationRepo.listStations();
    return docs.map(d =>
        toRoomJson({
            number: Number(d.number),
            rawMessage: d.rawMessage,
            source: d.source,
            userId: d.userId,
            userName: d.userName,
            time: d.time,
            avatarUrl: d.avatarUrl,
        })
    );
}

stationRouter.get(
    '/rooms',
    h(async (_req, res) => {
        const [items, ttlSeconds] = await Promise.all([listRooms(), stationRepo.stationTtlSeconds()]);
        ok(res, { items, ttlSeconds });
    })
);

/** 提交 / 刷新房号(同一房号重复提交 = 刷新有效期) */
stationRouter.post(
    '/rooms',
    requireAuth,
    rateLimit(limits.write),
    h(async (req, res) => {
        const user = req.user!;
        const number = reqInt(req.body, 'number', { min: 1, max: 99_999_999 });
        const message = optStr(req.body, 'message', { max: 400 });
        // 机器人那边的 rawMessage 是"整条原始消息"; 网页没有原始消息,
        // 就用用户填的留言, 没填给一句占位, 保证它永远非空。
        const rawMessage = message ?? `房间号 ${number}，快来！`;
        assertClean(rawMessage, '留言');

        const now = Date.now();
        await stationRepo.submitStation({
            number,
            rawMessage: rawMessage.slice(0, 500),
            source: 'web',
            userId: webIdentity(user.id),
            userName: user.nickname,
            time: now,
            timeMs: normalizeStationTime(now),
        });

        const [items, ttlSeconds] = await Promise.all([listRooms(), stationRepo.stationTtlSeconds()]);
        ok(res, { items, ttlSeconds }, 201);
    })
);

/** 撤下房号: 只能撤自己的; 管理员可以带 ?force=1 强制撤任意一条 */
stationRouter.delete(
    '/rooms/:number',
    requireAuth,
    h(async (req, res) => {
        const user = req.user!;
        const number = pathId(req.params.number, '房号');
        const force = req.query.force === '1' && user.role !== 'user';
        const removed = await stationRepo.deleteStationOwned(number, webIdentity(user.id), force);
        // 分不清"不存在"还是"不是你的" —— 都回同一句, 免得能靠它探测别人提交了什么
        if (!removed) throw AppError.notFound('这个房号不存在，或者不是由你提交的');
        ok(res, { deleted: true });
    })
);
