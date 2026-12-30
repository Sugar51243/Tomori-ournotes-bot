import { keepAliveFetch } from './keepAliveFetch';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { config } from '../config';
import { describeError, logger } from '../logger';
import { tlsConfigured, tlsStatus } from './tls';

/**
 * 对外 https 自动引导。
 *
 * 「https 到底能不能用」有两个来源，**本机在听就是铁的**：
 *  1. 本进程自己起了 https 监听（`WEB_HTTPS_PORT` + 证书，见 tls.ts）→ 直接可用；
 *     跳转目标就是**同一个主机名 + 那个 https 端口**，连反代都不需要。
 *  2. 否则靠**探测**：定期请求对外地址（`WEB_PUBLIC_URL`）上的 `/health`（本服务的存活端点，
 *     不查库、不带上游）—— 这是给「https 挂在反代/隧道后面」的部署用的。
 * 判定可用就把 http 请求 307 到 https；判定不可用再把 https 请求引回 http。
 *
 * 四条安全线，避免把用户带到打不开的地址上：
 *  1. 没有任何来源能给出结论 → 完全不动（功能默认静默，不影响现有部署）。
 *  2. 走探测那条路时**只在正式域名上跳** —— 局域网 IP / 其他端口访问原样放行（那些地址大概率没证书）。
 *  3. 失败要**连续 N 次**才改判（一次网络抖动不会把 https 用户踢回 http）。
 *  4. 「不可用」只在**探测成功过之后**才可能判定 —— 有的机器从内网访问不了自己的公网地址
 *     （NAT 回环/DNS），那会一直探不通；这种假阴性绝不能把真实用户降级到 http。
 *
 * 跳转用 307（保留请求方法与请求体）而不是 301：可用性是会变的，301 会被浏览器长期记住。
 */
const FAILURE_THRESHOLD = 3;

/** 站点对外地址；undefined = 没配（或配得不合法），功能关闭 */
let publicUrl: URL | undefined;
/** 最近一次探测结论；undefined = 还没探到（启动初期不动请求） */
let available: boolean | undefined;
/** 连续失败次数 */
let failures = 0;
/** 有没有探测成功过（安全线 4） */
let everAvailable = false;
let probing = false;
let timer: NodeJS.Timeout | undefined;
/** 自定义重引导落点（见 config.redirectHttps / redirectHttp）：配了就按它跳，不看来访主机名 */
let redirectHttps: URL | undefined;
let redirectHttp: URL | undefined;

/** 解析一个 http(s) 绝对地址；不合法就告警并当作没配 */
function resolveBaseUrl(raw: string, key: string): URL | undefined {
    if (!raw) return undefined;
    try {
        const url = new URL(raw);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') {
            throw new Error(`不支持的协议 ${url.protocol}`);
        }
        return url;
    } catch (e) {
        logger('https', `${key} 不是合法 URL（${raw}）: ${describeError(e)}，按未配置处理`, 'warn');
        return undefined;
    }
}

/** 对外地址：WEB_PUBLIC_URL 优先，其次 WEB_PUBLIC_ORIGIN 里第一个 https 地址，最后退回重引导的 https 落点 */
function resolvePublicUrl(): URL | undefined {
    const raw = config.publicUrl || config.publicOrigins.find(o => o.startsWith('https://')) || config.redirectHttps;
    if (!raw) return undefined;
    return resolveBaseUrl(raw, 'WEB_PUBLIC_URL');
}

/** 地址的端口（没写端口就用协议默认：http 80 / https 443） */
function effectivePort(url: URL): number {
    if (url.port) return Number(url.port);
    return url.protocol === 'https:' ? 443 : 80;
}

/**
 * 重引导落点与「本机在听的端口」对不上时提醒一句：
 * 比如 WEB_REDIRECT_HTTPS 写成 443 但本机 https 监听在 8443，跳过去就是打不开的地址。
 */
function warnPortMismatch(target: URL, listeningPort: number, key: string): void {
    if (effectivePort(target) === listeningPort) return;
    logger(
        'https',
        `${key}(${target.origin}) 的端口与本机监听(:${listeningPort}) 不一致 —— 会被引到 ${target.origin}，` +
            '请确认那个地址确实在服务',
        'warn'
    );
}

/**
 * 探测目标 = 对外地址的 **https** 形态 + `/health`。
 * 注意端口是照抄对外地址的：https 挂在别的端口时（比如对外地址写了 `http://host:3003`），
 * 请直接把站点正式地址写成 `https://host` 这种能探通的形态。
 */
function probeTarget(): URL {
    const target = new URL('/health', publicUrl!);
    target.protocol = 'https:';
    target.search = '';
    target.hash = '';
    return target;
}

/** 云厂商的 ICP 备案拦截页（国内服务器上没备案的域名打 80/443 会被边缘挡成这样） */
const ICP_BLOCK_RE = /non-compliance icp|icp filing|beian\.miit\.gov\.cn|ICP备案/i;
let warnedIcp = false;

async function probeOnce(): Promise<void> {
    if (probing || !publicUrl) return;
    probing = true;
    const target = probeTarget();
    const abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(), Math.max(500, config.httpsProbeTimeoutMs));
    try {
        const res = await keepAliveFetch(target, {
            method: 'GET',
            // 跟随跳转会把「另一头其实没通」伪装成成功（比如反代自己把 http 跳回 https）
            redirect: 'manual',
            signal: abort.signal,
            headers: { accept: 'application/json', 'user-agent': 'tomori-web/https-probe' },
        });
        const text = await res.text().catch(() => '');
        if (res.ok) {
            // 必须真的答上本服务的存活端点：CDN/隧道边缘的 4xx、5xx 不算 https 可用
            const body = ((): { ok?: boolean } | undefined => {
                try {
                    return JSON.parse(text) as { ok?: boolean };
                } catch {
                    return undefined;
                }
            })();
            if (body?.ok === true) {
                markAvailable(target);
                return;
            }
            markFailed(`HTTP ${res.status}（响应不是本服务的 /health）`);
            return;
        }
        if (ICP_BLOCK_RE.test(text)) {
            // 这不是「https 坏了」，而是域名压根没被放行 —— 说清楚，省得去折腾证书
            if (!warnedIcp) {
                warnedIcp = true;
                logger(
                    'https',
                    `对外地址 ${target.origin} 返回的是云厂商的备案拦截页（Non-compliance ICP Filing）—— ` +
                        '域名大概率还没完成 ICP 备案，https 引导不会生效；Sonolus / 其它客户端请先用 IP 直连',
                    'warn'
                );
            }
            markFailed(`HTTP ${res.status}：云厂商备案拦截页（域名未备案）`);
            return;
        }
        markFailed(`HTTP ${res.status}`);
    } catch (e) {
        markFailed(describeError(e));
    } finally {
        clearTimeout(timeout);
        probing = false;
    }
}

function markAvailable(target: URL): void {
    failures = 0;
    if (available === true) return;
    const back = everAvailable && available === false;
    everAvailable = true;
    available = true;
    logger('https', `探测通过：${target.origin} 的 https 可用${back ? '（已恢复）' : ''}`);
}

function markFailed(reason: string): void {
    if (available === false) return;    // 已经是「不可用」，不用反复报
    failures++;
    if (failures < FAILURE_THRESHOLD) {
        logger('https', `探测失败（${failures}/${FAILURE_THRESHOLD}）: ${reason}`, 'debug');
        return;
    }
    if (!everAvailable) {
        // 从没探通过：多半是这台机器访问不了自己的公网地址，或证书/反代还没配好。
        // 这种假阴性不能据此把用户降级到 http，保持「不做任何引导」。
        logger(
            'https',
            `https 探测一直失败（${reason}）—— 服务端可能访问不了自己的对外地址，自动引导保持关闭（不跳转）`,
            'warn'
        );
        return;
    }
    available = false;
    logger('https', `连续 ${failures} 次探测失败，判定 https 不可用（${reason}）：https 请求将跳回 http`, 'warn');
}

/**
 * 结论：
 *  - 本机 https 在听**且证书当前有效** → 可用（不用等探测）；
 *  - 本机在听但证书过期/还没生效 → **不可用** —— 过期证书上浏览器会拦，把 http 用户引过去
 *    就是引到一堵警告墙（这正是加证书有效期检查的原因）；
 *  - 没开本机监听 → 用探测结论（undefined = 还没探到 / 没得探）。
 */
function effectiveAvailability(): boolean | undefined {
    const tls = tlsStatus();
    if (tls.enabled) return tls.usable;
    return available;
}

/**
 * 这个请求是不是 https。
 *
 * 除了 `req.protocol`（信任反代层数后才反映真实协议），也认反代头的提示：反代忘了配
 * `WEB_TRUST_PROXY` 时 `req.protocol` 会把 https 请求看成 http，照它再跳一次 https 就是
 * **死循环**（浏览器报「重定向过多」）。这里宁可「少跳一次」也不能循环 ——
 * 伪造这个头最多让用户少被跳一次，没有风险；反过来（伪造 http）只会多跳一次，也无害。
 */
function isHttpsRequest(req: Request): boolean {
    if (req.protocol === 'https') return true;
    const header = req.headers['x-forwarded-proto'];
    const value = Array.isArray(header) ? header[0] : header;
    return typeof value === 'string' && value.split(',')[0].trim().toLowerCase() === 'https';
}

/** 启动探测循环（index.ts 在 listen 之后调用）；探到结果前不影响任何请求 */
export function startHttpsProbe(): void {
    if (config.httpsRedirect !== 'auto') {
        logger('https', 'https 自动引导已关闭（WEB_HTTPS_REDIRECT=off）');
        return;
    }
    // 自定义落点先解析出来（两个方向独立，谁配了谁生效）
    redirectHttps = resolveBaseUrl(config.redirectHttps, 'WEB_REDIRECT_HTTPS');
    redirectHttp = resolveBaseUrl(config.redirectHttp, 'WEB_REDIRECT_HTTP');
    const tls = tlsConfigured();
    if (tls.port !== undefined) {
        if (redirectHttps) warnPortMismatch(redirectHttps, tls.port, 'WEB_REDIRECT_HTTPS');
        if (redirectHttp) warnPortMismatch(redirectHttp, config.port, 'WEB_REDIRECT_HTTP');
    }

    publicUrl = resolvePublicUrl();
    if (!publicUrl) {
        if (tls.configured) {
            logger('https', `未配置对外地址：只按本机 https 监听（:${tls.port}）把 http 请求引到 https，不做公网探测`);
        } else {
            logger('https', '未配置对外地址、也没开 https 监听，https 自动引导关闭');
        }
        return;
    }
    const every = Math.max(10, config.httpsProbeIntervalS) * 1000;
    void probeOnce();
    timer = setInterval(() => void probeOnce(), every);
    timer.unref();
    const localPort = tlsConfigured().port;
    const targets = [
        redirectHttps ? `→ https 落点 ${redirectHttps.origin}` : '',
        redirectHttp ? `→ http 落点 ${redirectHttp.origin}` : '',
    ].filter(Boolean);
    logger(
        'https',
        `https 自动引导已启用：${localPort ? `本机 https(${localPort}) 为准，` : ''}每 ${Math.round(every / 1000)}s 探测 ` +
            `${probeTarget().origin}，http 请求会跳到 https（判定不可用时反过来）` +
            (targets.length ? `；自定义落点 ${targets.join('，')}` : '')
    );
}

/** 当前状态（/api/health 会带出去，方便在页面/接口上确认引导有没有生效） */
export function httpsProbeStatus(): {
    enabled: boolean;
    publicUrl?: string;
    available?: boolean;
    failures: number;
    local: { enabled: boolean; port?: number; cert: string; usable: boolean; validTo?: string };
    redirect: { https?: string; http?: string };
} {
    const local = tlsStatus();
    return {
        enabled: config.httpsRedirect === 'auto' && (!!publicUrl || local.enabled),
        publicUrl: publicUrl ? probeTarget().origin : undefined,
        available: effectiveAvailability(),
        failures,
        local,
        redirect: { https: redirectHttps?.origin, http: redirectHttp?.origin },
    };
}

/**
 * 引导中间件：请求的协议与结论不一致时跳到另一种协议。
 * 挂在**最前面**（body 解析之前）—— 要被跳走的请求不值得先解析一遍正文。
 *
 * 跳转目标（按优先级）：
 *  1. `WEB_REDIRECT_HTTPS` / `WEB_REDIRECT_HTTP` 配了 → 用这个地址（路径与查询照搬，
 *     **任何来访主机名**都引过去，IP / 内网名访问也走正式域名）；
 *  2. 本机有 https 监听 → **同一个主机名** + 目标协议的端口（https 走 WEB_HTTPS_PORT、http 走 WEB_PORT）；
 *  3. 否则 → **对外地址的同源地址**换协议（端口照抄对外地址），所以想让它跳 `https://域名/...`
 *     就把对外地址写成 `https://域名`（别带 http 那边的端口）。
 *
 * 注意：本机监听在、但**证书过期**时结论是「不可用」，此时 http 请求原样放行（不再强行引到警告墙），
 * https 请求会被引回 http 端口。
 */
export function httpsRedirectMiddleware(): RequestHandler {
    return (req: Request, res: Response, next: NextFunction) => {
        if (config.httpsRedirect !== 'auto') return next();
        const verdict = effectiveAvailability();
        if (verdict === undefined) return next();
        // 探测端点自己不能被跳：否则探测跟着跳到 http，结论就永远测不准
        if (req.path === '/health') return next();
        // Sonolus 客户端不是浏览器：它按添加服务器时填的地址（http / https 都可能）直连，
        // 307 会把它引到另一个地址（甚至是没备案/没证书的域名），payload 里的资源地址（相对路径）
        // 也跟着换基址 —— 游戏直接「无法连接至服务器」。所以这一整块原样放行、不问协议。
        if (req.path === '/sonolus' || req.path.startsWith('/sonolus/')) return next();
        if (isHttpsRequest(req) === verdict) return next();
        // originalUrl 以 `//` 开头时会被当成协议相对地址解析到外站（开放重定向），先收敛成一个斜杠
        const path = req.originalUrl.replace(/^\/+/, '/');
        const local = tlsStatus();
        const custom = verdict ? redirectHttps : redirectHttp;
        let target: URL;
        try {
            if (custom) {
                // 自定义落点：路径与查询照搬，**不要求主机名一致**（IP / 内网名访问也引到正式域名）
                target = new URL(path, custom);
            } else if (local.enabled) {
                if (!req.hostname) return next();
                target = new URL(path, `${verdict ? 'https' : 'http'}://${req.hostname}`);
                target.port = String(verdict ? local.port : config.port);   // 443 / 80 时 URL 会自己省掉端口
            } else {
                if (!publicUrl || req.hostname !== publicUrl.hostname) return next();
                target = new URL(path, publicUrl);
                target.protocol = verdict ? 'https:' : 'http:';
            }
        } catch {
            return next();      // 主机名怪到拼不出 URL（比如 IPv6 字面量）就干脆不跳
        }
        logger('https', `${req.method} ${req.originalUrl} → ${target.toString()}（https ${verdict ? '可用' : '不可用'}）`, 'debug');
        res.redirect(307, target.toString());
    };
}
