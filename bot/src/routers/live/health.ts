import express from 'express';
import { config } from '../../config';
import { getVersionManifest } from '../../db/adapter';
import { SERVER_LIST, Server, serverProfile } from '../../features/types/Server';
import { gatewayConfigured } from '../../upstream/adapter';
import { webPlatformConfigured } from '../../webPlatform/client';

/**
 * 健康检查接口。
 *
 *  这是静态接口，返回接口运行状态相关Json
 */

const router = express.Router();

router.get('/', async (_req, res) => {
    // 网页平台状态与主数据无关, 放 try 外面算 —— 主数据挂掉(500)时也要能报告:
    // Koishi 插件按它决定「需要网页端的指令」是照常注册还是占位(见插件 features/webStatus.ts)
    const webPlatform = { connected: webPlatformConfigured(), siteUrl: config.webSiteUrl };
    try {
        const manifest = await getVersionManifest(true);
        const regions: Record<string, { version: string; resourceVersion: string }> = {};
        for (const server of SERVER_LIST) {
            const info = manifest.regions[serverProfile(server).masterdataKey];
            if (info) regions[server] = { version: info.dataVersion, resourceVersion: info.resourceVersion };
        }
        res.send({
            status: 'success',
            data: {
                ok: true,
                // 保留旧的单值字段, 便于既有监控继续工作
                region: config.defaultServer,
                defaultServer: config.defaultServer,
                servers: SERVER_LIST as unknown as Server[],
                regions,
                playerGateway: gatewayConfigured(),
                upTimeS: Math.floor(process.uptime()),
                webPlatform
            }
        });
    } catch (e) {
        // 失败路径也带上 webPlatform(顶层, 与成功路径的 data 里同名字段对应)
        res.status(500).send({ status: 'failed', data: '内部错误', webPlatform });
    }
});

export { router as apiHealthRouter };