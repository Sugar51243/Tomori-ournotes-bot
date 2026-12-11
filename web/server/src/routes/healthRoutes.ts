import { Router } from 'express';
import { h } from '../http/errorHandler';
import { ok } from '../utils/response';
import { config } from '../config';
import { dbApiStatus } from '../db/apiClient';
import { botHealth } from '../upstream/botClient';
import { rateLimitBucketCount } from '../http/rateLimit';
import { httpsProbeStatus } from '../http/httpsRedirect';

/**
 * 站点自检。前端首页的"系统状态"卡片直接读这个 ——
 * 数据库或机器人挂了要在页面上看得见, 而不是等到用户点进某个版块才报错。
 */
export const healthRouter = Router();

const startedAt = Date.now();

healthRouter.get(
    '/',
    h(async (_req, res) => {
        // MySQL 与 Mongo 都经 database/ 的 API 提供; 这里保留 mysql/mongo 两个键的形状,
        // 前端状态卡片不用改 —— 两个子状态都来自 API 的 /api/health。
        const [dbApi, bot] = await Promise.all([dbApiStatus(), botHealth()]);
        const mysqlSvc = dbApi.mysql as { ok?: boolean; database?: string; error?: string } | undefined;
        const mongoSvc = dbApi.mongo as { ok?: boolean; database?: string; error?: string } | undefined;
        const mysql = {
            ok: !!mysqlSvc?.ok,
            database: mysqlSvc?.database,
            error: mysqlSvc?.error ?? dbApi.error,
        };
        const mongo = {
            ok: !!mongoSvc?.ok,
            database: mongoSvc?.database,
            error: mongoSvc?.error ?? dbApi.error,
        };
        ok(res, {
            ok: mysql.ok && mongo.ok && bot.ok,
            upTimeS: Math.round((Date.now() - startedAt) / 1000),
            defaultServer: config.defaultServer,
            services: {
                dbApi: { ok: dbApi.ok, baseUrl: dbApi.url, error: dbApi.error },
                mysql,
                mongo: { ok: mongo.ok, database: mongo.database, error: mongo.error },
                bot: { ok: bot.ok, baseUrl: config.bot.baseUrl, error: bot.error },
            },
            config: {
                allowRegister: config.registerEnabled,
                inviteRequired: !!config.inviteCode,
                cookieSecure: config.cookieSecure,
                // 对外 https 自动引导的现状（探测目标 / 结论 / 连续失败次数）
                httpsProbe: httpsProbeStatus(),
            },
            requestBuckets: rateLimitBucketCount(),
        });
    })
);
