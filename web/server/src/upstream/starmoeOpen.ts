import { gunzipSync } from 'node:zlib';
import { config } from '../config';
import { logger, describeError } from '../logger';
import { AppError } from '../http/errors';
import type { Server } from '../constants';

/**
 * StarMoe 开放平台：读取用户已上传并授权给本站的云存档。
 *
 * 流程（见开放平台文档「存档授权与下载」）：
 *  1. 用户用 StarMoe Box 读取本机存档并上传到自己的 StarMoe 账号（1.3.1 起需要 Root / 虚拟机，
 *     官方指引见 WEB_STARMOE_BOX_GUIDE_URL）；
 *  2. 用户打开带 `?invite=<clientID>` 的 StarMoe 账号页，勾选要授权的存档并确认；
 *  3. 本站服务端凭应用 Secret 请求
 *     `GET {openApiBase}/api/open/v1/saves/{saveServer}/{accountID}`，
 *     响应体是**原始 gzip 字节**（没有 Content-Encoding，需要自己解压），解压后是存档的 `_player` JSON。
 *
 * 密钥只保存在服务端；两项都没配时整个功能视为未启用（前端不显示入口）。
 */

/** StarMoe Box 官方下载（GitHub Releases 最新版）；与前端教程里的链接保持一致 */
export const STARMOE_BOX_DOWNLOAD = 'https://github.com/StarMoe-org/StarMoe-box/releases/latest/download/app-release.apk';

const INT64_MAX = 9223372036854775807n;

export interface StarMoeStatus {
    enabled: boolean;
    /** 公开的 clientID；未启用为 null */
    clientId: string | null;
    /** 已拼好 `?invite=<clientId>` 的授权页地址；未启用为 null */
    inviteUrl: string | null;
    guideUrl: string;
    boxDownloadUrl: string;
}

export function isStarMoeOpenEnabled(): boolean {
    return Boolean(config.starmoe.openClientId && config.starmoe.openClientSecret);
}

export function starMoeStatus(): StarMoeStatus {
    const enabled = isStarMoeOpenEnabled();
    const clientId = enabled ? config.starmoe.openClientId : null;
    let inviteUrl: string | null = null;
    if (enabled && clientId) {
        try {
            const url = new URL(config.starmoe.invitePage);
            url.searchParams.set('invite', clientId);
            inviteUrl = url.toString();
        } catch {
            logger('starmoe', `WEB_STARMOE_OPEN_INVITE_PAGE 不是合法 URL: ${config.starmoe.invitePage}`, 'warn');
            inviteUrl = null;
        }
    }
    return {
        enabled,
        clientId,
        inviteUrl,
        guideUrl: config.starmoe.guideUrl,
        boxDownloadUrl: STARMOE_BOX_DOWNLOAD,
    };
}

/** 游戏服 → 存档服务器（国际服客户端统一上传为 intl；日服为 jp） */
export function saveServerOf(server: Server): 'jp' | 'intl' {
    return server === 'jp' ? 'jp' : 'intl';
}

/** 存档的 accountID 就是游戏内玩家 ID（存档顶层的 `_profileId`）：正整数 int64 */
export function normalizeSaveAccountId(raw: unknown): string {
    const value = typeof raw === 'string' ? raw.trim() : typeof raw === 'number' && Number.isSafeInteger(raw) ? String(raw) : '';
    if (!/^[1-9]\d{0,18}$/.test(value) || BigInt(value) > INT64_MAX) {
        throw AppError.validation('存档账号 ID（玩家 ID）必须是 1~19 位数字');
    }
    return value;
}

export interface FetchedStarMoeSave {
    /** 解压后的原始 `_player` JSON 文本（可能超过 2^53 的整数没加引号，交给客户端 quoteBigInts 处理） */
    text: string;
    saveServer: 'jp' | 'intl';
    accountId: string;
}

/** 仅供测试注入 fetch；正常运行走全局 fetch */
export interface FetchStarMoeOptions {
    fetch?: typeof fetch;
}

export async function fetchStarMoeSave(
    server: Server,
    rawAccountId: unknown,
    options: FetchStarMoeOptions = {}
): Promise<FetchedStarMoeSave> {
    if (!isStarMoeOpenEnabled()) {
        throw AppError.validation('本站尚未启用 StarMoe 云存档导入（站长需要先配置开放平台应用密钥）。');
    }
    const accountId = normalizeSaveAccountId(rawAccountId);
    const saveServer = saveServerOf(server);
    const url = `${config.starmoe.openApiBase}/api/open/v1/saves/${saveServer}/${accountId}`;
    const fetcher = options.fetch ?? fetch;

    let res: Response;
    try {
        res = await fetcher(url, {
            headers: {
                Authorization: `Bearer ${config.starmoe.openClientSecret}`,
                Accept: 'application/json',
                'User-Agent': 'tomori-web',
            },
            redirect: 'error',
            signal: AbortSignal.timeout(config.starmoe.timeoutMs),
        });
    } catch (e) {
        logger('starmoe', `存档下载失败(${saveServer}/${accountId}): ${describeError(e)}`, 'warn');
        throw AppError.upstream('StarMoe 服务暂时不可用，请稍后再试');
    }

    if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        let code = '';
        try {
            const j = JSON.parse(bodyText) as { error?: unknown };
            if (typeof j?.error === 'string') code = j.error;
        } catch {
            /* 不是 JSON 错误体也无妨 */
        }
        logger(
            'starmoe',
            `存档下载被拒(${saveServer}/${accountId}): HTTP ${res.status}${code ? ` ${code}` : ''}`,
            res.status === 404 ? 'info' : 'warn'
        );
        if (res.status === 404) {
            // 按开放平台契约，未授权 / 存档不存在 / 所有权失效统一返回 404
            throw AppError.validation(
                '没有找到这份存档，或者它还没有授权给本站。请确认已用 StarMoe Box 上传该存档，' +
                    '并在 StarMoe 授权页勾选它（或重新授权）后再试。'
            );
        }
        if (res.status === 401 || res.status === 403) {
            throw AppError.upstream('StarMoe 开放平台拒绝了请求（应用密钥无效或没有 saves:read 权限），请联系站长检查配置。');
        }
        if (res.status === 413) {
            throw AppError.validation('这份存档超过了 StarMoe 的大小上限，无法读取。');
        }
        if (res.status === 429) {
            throw AppError.upstream('StarMoe 开放平台请求太频繁了，请稍后再试');
        }
        throw AppError.upstream('StarMoe 服务暂时不可用，请稍后再试');
    }

    let gz: Buffer;
    try {
        gz = Buffer.from(await res.arrayBuffer());
    } catch (e) {
        logger('starmoe', `存档响应读取失败(${saveServer}/${accountId}): ${describeError(e)}`, 'warn');
        throw AppError.upstream('StarMoe 服务暂时不可用，请稍后再试');
    }
    if (!gz.length) throw AppError.upstream('StarMoe 返回了空存档', 'UPSTREAM_BAD_RESPONSE');
    if (gz.length > config.starmoe.maxGzipBytes) {
        throw AppError.validation('这份存档超过了 StarMoe 的大小上限，无法读取。');
    }
    // 响应本身是 gzip 文件（Content-Type: application/gzip），不是 HTTP 传输层压缩
    if (gz.length < 2 || gz[0] !== 0x1f || gz[1] !== 0x8b) {
        logger(
            'starmoe',
            `存档响应不是 gzip(${saveServer}/${accountId}), content-type=${res.headers.get('content-type') ?? ''}`,
            'warn'
        );
        throw AppError.upstream('StarMoe 返回的存档格式不正确', 'UPSTREAM_BAD_RESPONSE');
    }

    let json: Buffer;
    try {
        json = gunzipSync(gz, { maxOutputLength: config.starmoe.maxJsonBytes });
    } catch (e) {
        const errCode = (e as { code?: unknown }).code;
        logger('starmoe', `存档解压失败(${saveServer}/${accountId}): ${describeError(e)}`, 'warn');
        if (errCode === 'ERR_BUFFER_TOO_LARGE') {
            throw AppError.validation('这份存档解压后超过了大小上限，无法读取。');
        }
        throw AppError.upstream('StarMoe 返回的存档解压失败', 'UPSTREAM_BAD_RESPONSE');
    }
    if (json.length > config.starmoe.maxJsonBytes) {
        throw AppError.validation('这份存档解压后超过了大小上限，无法读取。');
    }

    let text: string;
    try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(json);
    } catch {
        throw AppError.upstream('StarMoe 返回的存档不是合法的 UTF-8 文本', 'UPSTREAM_BAD_RESPONSE');
    }
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    if (!text.trimStart().startsWith('{')) {
        throw AppError.upstream('StarMoe 返回的存档内容不是 JSON 对象', 'UPSTREAM_BAD_RESPONSE');
    }
    return { text, saveServer, accountId };
}
