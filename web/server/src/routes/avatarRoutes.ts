import { Router } from 'express';
import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { h } from '../http/errorHandler';
import { AppError } from '../http/errors';
import { avatarFilePath, avatarMime } from '../services/avatarService';

/**
 * 头像文件。**不需要登录** —— 头像要显示在帖子列表、交友名片这些游客也能看的地方。
 * 文件名是内容哈希, 内容永不变, 所以可以放心长缓存。
 */
export const avatarRouter = Router();

avatarRouter.get(
    '/:name',
    h(async (req, res) => {
        const name = String(req.params.name);
        const file = avatarFilePath(name);
        // 名字不合法或文件不在, 一律 404; 不区分, 免得能被用来探测文件是否存在
        if (!file || !fs.existsSync(file)) throw AppError.notFound('头像不存在');

        res.setHeader('Content-Type', avatarMime(name));
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        // 用 pipeline：裸 .pipe() 的 'error' 没有监听器 = 未捕获异常 → 进程退出
        await pipeline(fs.createReadStream(file), res).catch(() => res.destroy());
    })
);
