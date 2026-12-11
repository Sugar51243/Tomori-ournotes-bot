import express, { Router } from 'express';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { h } from '../http/errorHandler';
import { ok } from '../utils/response';
import { requireAuth } from '../auth/guard';
import { rateLimit, limits } from '../http/rateLimit';
import { AppError } from '../http/errors';
import { config } from '../config';
import { forumMediaFilePath, forumMediaMime, saveForumImage, saveForumVideo } from '../services/forumMedia';

/**
 * 论坛媒体。上传要登录, **读取不需要** —— 帖子对游客开放, 正文里的图/视频跟着内容走,
 * 文件名是内容哈希、不可枚举, 所以公开无妨(与头像、谱面封面同性质)。
 * 注意本路由的 JSON 上限在 app.ts 里单独放宽过(图片走 data URL)。
 */
export const forumMediaRouter = Router();

/** 上传图片(data URL, 浏览器已压到最长边 1920; GIF 原样) */
forumMediaRouter.post(
    '/image',
    requireAuth,
    rateLimit(limits.forumImage),
    h(async (req, res) => {
        const media = await saveForumImage(req.body?.data);
        ok(res, { media }, 201);
    })
);

/** 上传视频(裸流直传, 只收 mp4/webm; 不转码, 大小上限见 WEB_FORUM_VIDEO_MAX_MB) */
forumMediaRouter.post(
    '/video',
    requireAuth,
    rateLimit(limits.forumVideo),
    express.raw({ type: () => true, limit: config.forumVideoMaxMb * 1024 * 1024 }),
    h(async (req, res) => {
        if (!config.forumVideoUpload) throw AppError.forbidden('本站已关闭视频上传');
        const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const media = await saveForumVideo(buf);
        ok(res, { media }, 201);
    })
);

/** 媒体本体, 支持 Range 拖动进度条(视频播放器要按片取) */
forumMediaRouter.get(
    '/:name',
    h(async (req, res) => {
        const name = String(req.params.name);
        const file = forumMediaFilePath(name);
        const stat = file ? await fsPromises.stat(file).catch(() => undefined) : undefined;
        if (!file || !stat) throw AppError.notFound('文件不存在');

        res.setHeader('Content-Type', forumMediaMime(name));
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');

        const range = /^bytes=(\d*)-(\d*)$/.exec(req.get('range')?.trim() ?? '');
        if (range) {
            const start = range[1] ? Number(range[1]) : Math.max(0, stat.size - Number(range[2]));
            const end = range[1] && range[2] ? Math.min(Number(range[2]), stat.size - 1) : stat.size - 1;
            if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= stat.size) {
                res.status(416).setHeader('Content-Range', `bytes */${stat.size}`);
                res.end();
                return;
            }
            res.status(206);
            res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
            res.setHeader('Content-Length', String(end - start + 1));
            await pipeline(fs.createReadStream(file, { start, end }), res).catch(() => (res.headersSent ? res.destroy() : res.status(502).end()));
            return;
        }
        res.setHeader('Content-Length', String(stat.size));
        await pipeline(fs.createReadStream(file), res).catch(() => (res.headersSent ? res.destroy() : res.status(502).end()));
    })
);
