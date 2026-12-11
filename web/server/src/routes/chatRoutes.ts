import { Router, type Request } from 'express';
import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { h } from '../http/errorHandler';
import { ok } from '../utils/response';
import { pathId, optStr, optInt } from '../http/validate';
import { requireAuth } from '../auth/guard';
import { rateLimit, limits } from '../http/rateLimit';
import { AppError } from '../http/errors';
import { normalizeServer } from '../constants';
import { CHAT_FUNCTIONS, GROUP_LABELS } from '../upstream/botPaths';
import * as chatRepo from '../db/repos/chatRepo';
import * as chat from '../services/chatService';

/** 沙盒聊天室。房间与历史都要登录 —— 游客没有可归属的聊天记录 */
export const chatRouter = Router();

/**
 * 功能选择器的选项; 游客也能看(页面要先把界面画出来)。
 * 说明文字与参数定义都在服务端的 BOT_ENDPOINTS 里, 前端只负责渲染。
 */
chatRouter.get('/functions', (_req, res) => {
    ok(res, {
        groups: GROUP_LABELS,
        items: [
            {
                key: 'auto',
                label: '自动识别',
                kind: 'auto',
                group: 'other',
                desc: '直接输入歌名、角色名、活动名或一串数字 ID，后端会判断该查什么。不确定用哪个功能时选这个',
                options: [],
            },
            ...CHAT_FUNCTIONS,
        ],
    });
});

chatRouter.get(
    '/rooms',
    requireAuth,
    h(async (req, res) => {
        const user = req.user!;
        const room = await chat.getRoom(user);
        ok(res, {
            items: [
                {
                    id: Number(room.id),
                    kind: room.kind,
                    title: room.title,
                    createdAt: new Date(room.created_at).getTime(),
                },
            ],
        });
    })
);

/** 取房间并校验归属, 各接口共用 */
async function roomFor(req: Request): Promise<chatRepo.ChatRoomRow> {
    const user = req.user!;
    const room = await chatRepo.getRoom(pathId(req.params.id, '房间 ID'));
    if (!room) throw AppError.notFound('房间不存在');
    chat.assertRoomAccess(room, user.id);
    return room;
}

chatRouter.get(
    '/rooms/:id/messages',
    requireAuth,
    h(async (req, res) => {
        const room = await roomFor(req);
        const limit = optInt(req.query as Record<string, unknown>, 'limit', { min: 1, max: 100, def: 50 }) ?? 50;
        const beforeId = optInt(req.query as Record<string, unknown>, 'before', { min: 1 });
        const rows = await chatRepo.listMessages(Number(room.id), { limit, beforeId });
        ok(res, { items: rows.map(chat.toMessageJson) });
    })
);

chatRouter.post(
    '/rooms/:id/messages',
    requireAuth,
    rateLimit(limits.query),
    h(async (req, res) => {
        const user = req.user!;
        const room = await roomFor(req);

        const fn = optStr(req.body, 'fn', { max: 32 }) ?? 'auto';
        const text = optStr(req.body, 'text', { max: 200 });
        const server = normalizeServer(req.body?.server);
        const options = req.body?.options && typeof req.body.options === 'object'
            ? (req.body.options as Record<string, unknown>)
            : undefined;

        // 出图可能要好几十秒, 别让反代先超时把连接掐了
        res.setTimeout(60_000);

        const result = await chat.runQuery(room, user, { fn, text, server, options });
        ok(res, result);
    })
);

chatRouter.delete(
    '/rooms/:id/messages',
    requireAuth,
    h(async (req, res) => {
        const user = req.user!;
        const room = await chatRepo.getRoom(pathId(req.params.id, '房间 ID'));
        if (!room) throw AppError.notFound('房间不存在');
        // 只有私人房间的主人能清空; 多人房间将来要另定规则
        chat.assertRoomAccess(room, user.id);
        const removed = await chatRepo.clearMessages(Number(room.id));
        ok(res, { removed });
    })
);

/**
 * 出图结果。附件名是内容哈希, 所以内容永不改变 —— 可以放心长缓存。
 */
chatRouter.get(
    '/attachments/:name',
    requireAuth,
    h(async (req, res) => {
        const name = req.params.name;
        const file = chat.attachmentFilePath(name);
        if (!file) throw AppError.notFound('附件不存在');
        if (!fs.existsSync(file)) throw AppError.notFound('附件已被清理');

        res.setHeader('Content-Type', chat.extensionMime(name));
        res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
        // 用 pipeline：裸 .pipe() 的 'error' 没有监听器 = 未捕获异常 → 进程退出
        await pipeline(fs.createReadStream(file), res).catch(() => res.destroy());
    })
);
