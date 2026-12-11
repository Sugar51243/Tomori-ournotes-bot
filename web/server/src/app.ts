import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config';
import { logger } from './logger';
import { loadUser, csrfGuard } from './auth/guard';
import { apiRouter } from './routes';
import { createSonolusRouter } from './sonolus';
import { errorHandler } from './http/errorHandler';
import { httpsRedirectMiddleware } from './http/httpsRedirect';
import { fail } from './utils/response';

export function createApp(): express.Express {
    const app = express();

    // 反代部署时 req.ip / req.protocol 才反映真实客户端; 限流、Secure Cookie 与 https 引导都依赖它
    if (config.trustProxy > 0) app.set('trust proxy', config.trustProxy);
    app.disable('x-powered-by');

    // 对外 https 自动引导: 挂在最前面 —— 要被跳走的请求不值得先解析正文/认身份
    app.use(httpsRedirectMiddleware());

    // 轻量存活端点: 「https 自动引导」拿它当探测目标, 也可给外部监控用。
    // 只回进程状态, 不查库也不带上游 —— 和 /api/health(站点自检, 会查库+问机器人)是两回事。
    app.get('/health', (_req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.json({ ok: true, service: 'tomori-web', upTimeS: Math.round(process.uptime()) });
    });

    // 自制谱的草稿可能几百 KB(官方谱最大实测 523KB, 转义后更大), 单独放宽到 8MB。
    // 必须挂在全局解析器**之前**: body-parser 解析过就置 req._body, 后面的会直接跳过。
    app.use('/api/charts/custom', express.json({ limit: '8mb' }));

    // 一份账号包解析后的结果是几百 KB(全卡账号上千条明细), 1MB 的全局上限不够。
    // 同样必须挂在全局解析器之前。
    app.use('/api/game-accounts', express.json({ limit: '4mb' }));

    // 论坛图片走 data URL(浏览器先压到最长边 1920, GIF 原样), 1MB 的全局上限不够;
    // 视频是裸流上传, 不受这里影响。同样必须挂在全局解析器之前。
    app.use('/api/forum/media', express.json({ limit: '12mb' }));

    // 出图结果与正文都可能比较大
    app.use(express.json({ limit: '1mb' }));

    // 极简请求日志: 只记 API 与慢请求, 静态资源不刷屏
    app.use((req, res, next) => {
        const started = Date.now();
        res.on('finish', () => {
            const ms = Date.now() - started;
            if (req.path.startsWith('/api') || ms > 1000) {
                logger('http', `${req.method} ${req.originalUrl} ${res.statusCode} ${ms}ms`, res.statusCode >= 500 ? 'error' : 'debug');
            }
        });
        next();
    });

    // 先认身份再校验 CSRF: CSRF 检查只针对写操作, 而写操作需要 req.user
    app.use(loadUser);
    app.use('/api', csrfGuard, apiRouter);

    // Sonolus 服务器: 客户端按固定路径 /sonolus/* 拉取, 响应是它自己的 schema。
    // 必须在下面的静态资源/SPA 兜底**之前**挂载, 否则会被 index.html 接走。
    if (config.sonolus.enabled) {
        // 客户端地址栏规范上填**站点根地址**，/sonolus 前缀由客户端自己拼；
        // 粘成 /sonolus/sonolus/* 的情况在 router 内部兼容（见 sonolus/index.ts）。
        app.use('/sonolus', createSonolusRouter());
    }

    // 前端构建产物: 存在就由本进程托管, 于是前后端同源 ——
    // Cookie 不用跨站、没有 CORS、也不需要单独的反代规则
    const dist = config.clientDist;
    const indexHtml = path.join(dist, 'index.html');
    if (fs.existsSync(indexHtml)) {
        app.use(express.static(dist, { index: false, maxAge: '1h' }));
        app.get('*', (_req, res) => res.sendFile(indexHtml));
        logger('app', `serving client build from ${dist}`);
    } else {
        app.get('/', (_req, res) => {
            res.type('text/plain').send(
                'Tomori偷摸零平台 后端已启动。\n' +
                    '前端构建产物尚未生成：在 web/client 下执行 npm run build，或用 npm run dev 起开发服务器。\n'
            );
        });
        logger('app', `未找到前端构建产物(${dist})，仅提供 /api`, 'warn');
    }

    app.use('/api', (_req, res) => fail(res, 'NOT_FOUND', '接口不存在', 404));
    app.use(errorHandler);

    return app;
}
