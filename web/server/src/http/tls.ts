import { X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config';
import { describeError, logger } from '../logger';

/**
 * 自带的 https 监听（可选）。
 *
 * 配齐 `WEB_HTTPS_PORT` + `WEB_SSL_CERT` + `WEB_SSL_KEY` 就额外起一个 TLS 监听，和 http 端口同时在跑 ——
 * 两个端口都收得到，再由 `httpsRedirect` 把用户引导到该去的那一边。这样不依赖反代也能上 https
 * （局域网 / 单机部署）；正式对外仍然推荐反代（证书自动续期、HSTS、限流分层都更省心）。
 *
 * 三个原则：
 *  1. **证书只在启动时读一次**，读不到/起不来只是「没有 https 监听」，http 照常跑 ——
 *     证书配错不能把整个站点带走。
 *  2. **真在听了才算在听**：绑不上端口（443 要管理员/被占用）时要如实反馈，否则引导会把用户
 *     送到一个没人监听的地址上。
 *  3. **证书过期就不算可用**：过期证书上浏览器会拦（NET::ERR_CERT_DATE_INVALID），这时把用户
 *     从 http 强行引到 https 等于引到一堵警告墙。有效性按**当前时间**算，进程跑着的时候
 *     跨过有效期也会立刻生效。
 */
export interface TlsConfig {
    port: number;
    key: Buffer;
    cert: Buffer;
}

/** 证书有效性；`expiring` = 还在有效期但快到期了（仍可用，只提醒） */
export type CertState = 'ok' | 'expiring' | 'expired' | 'not-yet-valid' | 'unknown';

/** 距离过期不足这么多天就提前提醒 */
const EXPIRY_WARN_DAYS = 14;
const DAY_MS = 24 * 3600 * 1000;

let pending: TlsConfig | undefined;
let listening = false;
let certNotBefore: number | undefined;
let certNotAfter: number | undefined;
/** 已经就「过期」报过一次，别每次请求都刷日志 */
let warnedExpired = false;

/** 启动时调一次；返回 undefined = 没开 https 监听（没配 / 证书读不到） */
export function loadTlsConfig(): TlsConfig | undefined {
    const { httpsPort, sslCert, sslKey } = config;
    if (!httpsPort && !sslCert && !sslKey) return undefined;      // 完全没配 = 静默不启用
    const missing: string[] = [];
    if (!httpsPort) missing.push('WEB_HTTPS_PORT');
    if (!sslCert) missing.push('WEB_SSL_CERT');
    if (!sslKey) missing.push('WEB_SSL_KEY');
    if (missing.length) {
        logger('tls', `https 监听未启用：还缺 ${missing.join('、')}（三项要一起配）`, 'warn');
        return undefined;
    }
    try {
        // 相对路径按 web/server 解析（与 WEB_CLIENT_DIST 那批目录一条规矩）
        pending = {
            port: httpsPort,
            cert: fs.readFileSync(path.resolve(__dirname, '../..', sslCert)),
            key: fs.readFileSync(path.resolve(__dirname, '../..', sslKey)),
        };
    } catch (e) {
        logger('tls', `https 证书读取失败（cert=${sslCert} key=${sslKey}）: ${describeError(e)} —— 本次只跑 http`, 'warn');
        return undefined;
    }
    inspectCert(pending.cert, sslCert);
    logger('tls', `已加载证书 ${sslCert}，准备监听 ${config.location}:${httpsPort}`);
    return pending;
}

/** 读证书的有效期，并把「快过期 / 已过期」在启动时就说明白 */
function inspectCert(certPem: Buffer, certPath: string): void {
    try {
        const x509 = new X509Certificate(certPem);
        certNotBefore = new Date(x509.validFrom).getTime();
        certNotAfter = new Date(x509.validTo).getTime();
    } catch (e) {
        // 解析不了就无法保证有效性 —— 按「不可用」处理（宁可不引导，也不能把用户引到警告墙）
        certNotBefore = undefined;
        certNotAfter = undefined;
        logger('tls', `证书解析失败（${certPath}）: ${describeError(e)} —— 无法核对有效期，不会把 http 引导到 https`, 'warn');
        return;
    }
    const state = refreshCertState();
    const validTo = new Date(certNotAfter!).toISOString().slice(0, 10);
    const daysLeft = Math.floor((certNotAfter! - Date.now()) / DAY_MS);
    if (state === 'expired') {
        logger('tls', `证书已过期（有效期至 ${validTo}）—— 仍会监听 https，但不再把 http 请求引导过去`, 'warn');
    } else if (state === 'not-yet-valid') {
        logger('tls', `证书还没生效（生效时间 ${new Date(certNotBefore!).toISOString()}）—— 暂不把 http 请求引导过去`, 'warn');
    } else if (state === 'expiring') {
        logger('tls', `证书还有 ${daysLeft} 天到期（${validTo}）—— 记得续期；过期后会自动停止 https 引导`, 'warn');
    } else {
        logger('tls', `证书有效期至 ${validTo}（还有 ${daysLeft} 天）`);
    }
}

/** 按**当前时间**算证书状态（进程跑着的时候跨过有效期也会立刻反映出来） */
export function refreshCertState(): CertState {
    if (certNotAfter === undefined) return 'unknown';
    const now = Date.now();
    if (certNotBefore !== undefined && now < certNotBefore) return 'not-yet-valid';
    if (now >= certNotAfter) {
        if (!warnedExpired) {
            warnedExpired = true;
            logger('tls', '证书刚刚过期 —— 已停止把 http 请求引导到 https，换新证书后重启进程', 'warn');
        }
        return 'expired';
    }
    return certNotAfter - now < EXPIRY_WARN_DAYS * DAY_MS ? 'expiring' : 'ok';
}

/** 监听真的起来了（index.ts 在 listen 回调里调） */
export function noteTlsListening(port: number): void {
    listening = true;
    const state = refreshCertState();
    const usable = state === 'ok' || state === 'expiring';
    logger(
        'tls',
        `https 监听就绪：${config.location}:${port}（${usable ? 'http 请求会被引导过来' : `证书状态 ${state}，不做引导`}）`
    );
}

/** 监听起不来（端口被占 / 443 需要管理员权限等）：如实降级成「没有 https」，http 继续跑 */
export function noteTlsError(e: unknown): void {
    listening = false;
    logger('tls', `https 监听启动失败: ${describeError(e)} —— 只保留 http（引导不会启用）`, 'warn');
}

/**
 * 现状：
 *  - `enabled` = **确实在听**（不是「配了证书」）；
 *  - `cert` = 证书有效性（按当前时间算，含 `expiring`）；
 *  - `usable` = **可以拿它做 https 引导**（在听 且 证书当前有效）—— 引导只看它。
 */
export function tlsStatus(): { enabled: boolean; port?: number; cert: CertState; usable: boolean; validTo?: string } {
    const cert = refreshCertState();
    return {
        enabled: listening,
        port: listening ? pending?.port : undefined,
        cert,
        usable: listening && (cert === 'ok' || cert === 'expiring'),
        validTo: certNotAfter !== undefined ? new Date(certNotAfter).toISOString() : undefined,
    };
}

/** 配了证书、打算监听（但可能还没绑上端口）—— 只用来把启动日志说准，别拿它做判断 */
export function tlsConfigured(): { configured: boolean; port?: number } {
    return { configured: !!pending, port: pending?.port };
}
