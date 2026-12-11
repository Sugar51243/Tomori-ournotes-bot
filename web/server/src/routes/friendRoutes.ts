import { Router } from 'express';
import { h } from '../http/errorHandler';
import { ok } from '../utils/response';
import { reqStr, optStr } from '../http/validate';
import { requireAuth } from '../auth/guard';
import { rateLimit, limits } from '../http/rateLimit';
import { AppError } from '../http/errors';
import { normalizeServer, webIdentity, SERVER_LIST } from '../constants';
import { assertClean } from '../services/sensitiveWords';
import { attachAccounts } from '../services/friendService';
import * as friendRepo from '../db/repos/friendRepo';
import { toFriendJson } from './serialize';

/**
 * 交友平台。数据与 QQ 机器人**共用同一个集合**(tomori.friends),
 * 网页用户的身份是 `web:<账号ID>`, 所以两边互相看得见、但不会互相覆盖。
 */
export const friendRouter = Router();

friendRouter.get(
    '/list',
    h(async (_req, res) => {
        const docs = await friendRepo.listFriends();
        const items = await attachAccounts(docs.map(toFriendJson));
        ok(res, { items, total: items.length });
    })
);

/** 我登记的名片 */
friendRouter.get(
    '/me',
    requireAuth,
    h(async (req, res) => {
        const doc = await friendRepo.getFriend(webIdentity(req.user!.id));
        ok(res, { friend: doc ? toFriendJson(doc) : null });
    })
);

/** 登记 / 更新(一人一条, 按 userId upsert) */
friendRouter.put(
    '/me',
    requireAuth,
    rateLimit(limits.write),
    h(async (req, res) => {
        const user = req.user!;
        const playerId = reqStr(req.body, 'playerId', { min: 1, max: 15 });
        if (!/^\d{1,15}$/.test(playerId)) throw AppError.validation('游戏 ID 必须是 1~15 位数字');

        const server = normalizeServer(req.body?.server);
        if (!server) throw AppError.validation(`游戏服务器只能是 ${SERVER_LIST.join(' / ')}`);

        const nickname = optStr(req.body, 'userName', { max: 32 }) ?? user.nickname;
        assertClean(nickname, '昵称');

        await friendRepo.upsertFriend({
            userId: webIdentity(user.id),
            userName: nickname,
            // 头像用网页账号的头像, 不接受请求里另传 —— 名片跟着账号走, 机器人出图也认这个地址
            avatarUrl: user.avatarUrl,
            playerId,
            server,
        });
        const doc = await friendRepo.getFriend(webIdentity(user.id));
        ok(res, { friend: doc ? toFriendJson(doc) : null });
    })
);

friendRouter.delete(
    '/me',
    requireAuth,
    h(async (req, res) => {
        const removed = await friendRepo.deleteFriend(webIdentity(req.user!.id));
        ok(res, { deleted: removed > 0 });
    })
);
