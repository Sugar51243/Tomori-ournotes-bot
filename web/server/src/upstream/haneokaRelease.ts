import { keepAliveFetch } from '../http/keepAliveFetch';
import { config } from '../config';
import { logger, describeError } from '../logger';
import type { Server } from '../constants';

/**
 * haneoka.org 的「数据版本身份」（导出卡库 JSON 用）。
 *
 * haneoka 组队工具的卡库 JSON 里带一个 `releaseId`（形如 `r-` + 20 位 hex），
 * 对应它自己那份主数据的版本。导出时带上**当前**的它，对方导入才不用走
 * 「已保存卡片需要核对」的版本对齐流程。
 *
 * 地址是实测可用的公开端点（2026-10 起）：
 *   GET /api/v1/servers/{jp|intl}/release?projection=identity
 *   → 响应头 X-Haneoka-Release-Id / X-Haneoka-Source-Id
 * tw/en/kr 在 haneoka 侧没有对应区服（它只有 jp 与 intl 两份），一律映射到 intl。
 *
 * 这只是锦上添花：抓不到就省略 releaseId，导出照常 —— 绝不因为第三方站点不可用
 * 让用户导不出自己的数据。
 */

export type HaneokaRegion = 'jp' | 'intl';

export function haneokaRegion(server: Server): HaneokaRegion {
    return server === 'jp' ? 'jp' : 'intl';
}

export interface HaneokaRelease {
    region: HaneokaRegion;
    /** 数据版本号；取不到时 undefined */
    releaseId?: string;
    /** 数据来源指纹；取不到时 undefined */
    sourceId?: string;
}

/** 成功缓存一份（秒级配置）；失败也短缓存一下，上游挂掉时别每个导出请求都去敲一遍 */
const FAIL_TTL_MS = 60 * 1000;

const cache = new Map<HaneokaRegion, { at: number; ttl: number; value: HaneokaRelease }>();
const inflight = new Map<HaneokaRegion, Promise<HaneokaRelease>>();

async function fetchRelease(region: HaneokaRegion): Promise<HaneokaRelease> {
    const url = `${config.haneoka.baseUrl}/api/v1/servers/${region}/release?projection=identity`;
    try {
        const res = await keepAliveFetch(url, {
            signal: AbortSignal.timeout(config.haneoka.timeoutMs),
            headers: { Accept: 'application/json' },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const releaseId = res.headers.get('x-haneoka-release-id') ?? undefined;
        const sourceId = res.headers.get('x-haneoka-source-id') ?? undefined;
        return { region, releaseId, sourceId };
    } catch (e) {
        logger('haneoka', `数据版本探测失败(${region}): ${describeError(e)}`, 'warn');
        return { region };
    }
}

/** 取 haneoka 当前的数据版本身份。**不抛错** —— 顶多返回只有 region 的结果 */
export async function haneokaRelease(server: Server): Promise<HaneokaRelease> {
    const region = haneokaRegion(server);
    const hit = cache.get(region);
    if (hit && Date.now() - hit.at < hit.ttl) return hit.value;

    const running = inflight.get(region);
    if (running) return running;

    const task = (async () => {
        try {
            const value = await fetchRelease(region);
            const ttl = value.releaseId ? config.haneoka.releaseCacheS * 1000 : FAIL_TTL_MS;
            cache.set(region, { at: Date.now(), ttl, value });
            return value;
        } finally {
            inflight.delete(region);
        }
    })();
    inflight.set(region, task);
    return task;
}

/** 清进程内缓存（脚本/测试用） */
export function clearHaneokaRelease(): void {
    cache.clear();
    inflight.clear();
}
