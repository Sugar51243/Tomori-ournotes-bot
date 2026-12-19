import https from 'node:https';
import { config, assertConfig } from './config';
import { logger, describeError } from './logger';
import { createApp } from './app';
import { loadTlsConfig, noteTlsError, noteTlsListening } from './http/tls';
import { startBootstrap } from './bootstrap';
import { startAttachmentCleanup } from './services/chatService';
import { startChartAudioCleanup } from './services/chartAudio';
import { startChartCoverCleanup } from './services/chartCover';
import { startForumMediaCleanup } from './services/forumMedia';
import { startSonolusAssetCleanup } from './sonolus/srl';
import { startHttpsProbe } from './http/httpsRedirect';
import { initSensitiveWords } from './services/sensitiveWords';
import { startUsageAnalytics, flushUsage } from './services/usageAnalytics';

/**
 * 进程兜底：未捕获异常 / 未处理的 Promise 拒绝**不该把整个站点带走**。
 *
 * 2026-10-06 出过一次：上游音频流中断，转发用的裸 `.pipe()` 抛出没有监听器的 'error' →
 * 进程退出 → Sonolus 客户端看到「无法连接至服务器」，网页端也一起挂。那些流现在都改成了
 * `pipeline()`（会正常传播错误），这里再兜一层：留下 error 级日志，但保持服务存活。
 */
process.on('uncaughtException', e => logger('process', `未捕获异常（已兜住，未退出）: ${describeError(e)}`, 'error'));
process.on('unhandledRejection', e => logger('process', `未处理的 Promise 拒绝（已兜住）: ${describeError(e)}`, 'error'));

async function main(): Promise<void> {
    assertConfig();

    if (!config.jwtSecret) {
        logger('config', 'WEB_JWT_SECRET 未配置，正在使用开发用固定密钥（切勿用于公网）', 'warn');
    }

    const app = createApp();
    // 控制台窗口标题(Windows 上 process.title 即设置控制台标题): 便于按标题精确定位/结束进程,
// 避免 taskkill /IM node.exe 误杀所有 Node 实例 —— 见根 README「进程管理与防误杀」。
try {
    process.title = `Tomori Web [${config.port}]`;
} catch { /* 个别平台不支持则忽略 */ }

const server = app.listen(config.port, config.location, () => {
        logger('app', `listening on ${config.location}:${config.port} (env=${config.nodeEnv})`);
        if (config.location !== '127.0.0.1' && config.location !== 'localhost') {
            logger(
                'app',
                `服务对外监听。公网部署请确认：1) 挂了 https（本进程的 WEB_HTTPS_PORT 或前面的反代）` +
                    '2) WEB_COOKIE_SECURE=true 3) WEB_TRUST_PROXY 与反代层数一致',
                'warn'
            );
        }
    });

    // 自带 https 监听（可选）：和 http 端口同时开着, 证书读不到/绑不上就只少一个监听, http 照常。
    // 起了它，「https 可用」就是确定的事实（不必等探测）, http 请求会被 307 引过来。
    const tls = loadTlsConfig();
    let httpsServer: https.Server | undefined;
    if (tls) {
        try {
            httpsServer = https.createServer({ key: tls.key, cert: tls.cert }, app);
            httpsServer.on('error', e => noteTlsError(e));
            httpsServer.listen(tls.port, config.location, () => noteTlsListening(tls.port));
        } catch (e) {
            noteTlsError(e);
        }
    }

    // 对外 https 探测/引导：探到结果前不跳转, 起不来也只是不引导, 不能拖慢启动
    startHttpsProbe();

    // 建表 + 首个管理员种子：失败不阻塞启动, 后台每 30 秒重试
    startBootstrap();
    startAttachmentCleanup();
    startChartAudioCleanup();
    startChartCoverCleanup();
    startForumMediaCleanup();
    startSonolusAssetCleanup();
    initSensitiveWords();
    startUsageAnalytics();

    const shutdown = (signal: string): void => {
        logger('app', `收到 ${signal}，正在关闭…`);
        httpsServer?.close();
        // 退出前尽量把内存里还没落库的使用统计刷出去: 若已有一轮在写, 等它写完再补刷一次
        // 期间新攒下的计数(数据库不可用时不等, 由下面的兜底超时收尾)
        const drainUsage = (): Promise<void> => flushUsage().then(() => flushUsage());
        void drainUsage();
        server.close(() => {
            void drainUsage().finally(() => process.exit(0));
        });
        // 兜底: 10 秒还没关干净就强退, 免得卡住重启流程
        setTimeout(() => process.exit(0), 10_000).unref();
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch(e => {
    logger('app', `启动失败: ${describeError(e)}`, 'error');
    process.exit(1);
});
