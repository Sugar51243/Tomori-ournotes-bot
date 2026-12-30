import { keepAliveFetch } from '../http/keepAliveFetch';
import { config } from '../config';
import { logger, describeError } from '../logger';
import { AppError } from '../http/errors';
import { BOT_ENDPOINTS, type BotEndpointKey } from './botPaths';

/**
 * bot 代理客户端。浏览器与 bot 之间隔着这一层是必须的:
 * bot 没有任何 CORS 头、默认只听 127.0.0.1, 而且它的 /friend/delete 之类是弱鉴权,
 * 绝不能把它直接暴露出去。所以 web/server 是唯一的公网入口, 且只转发白名单路径。
 */

export type BotItem = { type: 'text'; text: string } | { type: 'image'; base64: string; mime: string };

export type BotResult =
    | { kind: 'image'; items: BotItem[] }
    | { kind: 'json'; data: unknown }
    /** bot 明确报的领域错误(如「没有搜索到符合条件的活动」) —— 不是故障, 不需要重试 */
    | { kind: 'domainError'; message: string };

/** 出图端点不返回 MIME, 只能从 base64 头部认(compress=false 是 PNG, true 是 JPEG) */
function detectMime(base64: string): string {
    if (base64.startsWith('iVBORw0KGgo')) return 'image/png';
    if (base64.startsWith('/9j/')) return 'image/jpeg';
    if (base64.startsWith('R0lGOD')) return 'image/gif';
    if (base64.startsWith('UklGR')) return 'image/webp';
    return 'image/png';
}

/** 解析 tsugu 出图包络 [{type:'string'|'base64', string}] */
function decodeImageEnvelope(payload: unknown): BotItem[] | undefined {
    if (!Array.isArray(payload)) return undefined;
    const items: BotItem[] = [];
    for (const raw of payload) {
        if (!raw || typeof raw !== 'object') return undefined;
        const { type, string: value } = raw as { type?: unknown; string?: unknown };
        if (typeof value !== 'string') return undefined;
        if (type === 'base64') items.push({ type: 'image', base64: value, mime: detectMime(value) });
        else items.push({ type: 'text', text: value });
    }
    return items;
}

export interface CallBotOptions {
    timeoutMs?: number;
    /** 只对幂等读有意义; 出图/拉谱面重, 默认不重试 */
    retries?: number;
}

export async function callBot(key: BotEndpointKey, body: Record<string, unknown> = {}, opts: CallBotOptions = {}): Promise<BotResult> {
    const ep = BOT_ENDPOINTS[key];
    const url = `${config.bot.baseUrl}${ep.path}`;
    const timeoutMs = opts.timeoutMs ?? config.bot.timeoutMs;
    const attempts = (opts.retries ?? 0) + 1;

    let lastError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
            const res = await keepAliveFetch(url, {
                method: ep.method,
                headers: ep.method === 'POST' ? { 'Content-Type': 'application/json' } : undefined,
                body: ep.method === 'POST' ? JSON.stringify(body) : undefined,
                signal: AbortSignal.timeout(timeoutMs),
            });

            if (!res.ok) {
                // 400 是参数校验失败, 属于"我们传错了", 不是服务故障
                const text = await res.text().catch(() => '');
                if (res.status === 400) {
                    return { kind: 'domainError', message: `参数不被接受：${text.slice(0, 200)}` };
                }
                lastError = new Error(`HTTP ${res.status}`);
                continue;
            }

            const payload: unknown = await res.json().catch(() => undefined);
            if (payload === undefined) {
                return { kind: 'domainError', message: '查询服务返回了无法解析的内容' };
            }

            if (ep.kind === 'json') {
                const obj = payload as { status?: unknown; data?: unknown };
                if (obj && obj.status === 'failed') {
                    return { kind: 'domainError', message: typeof obj.data === 'string' ? obj.data : '查询失败' };
                }
                return { kind: 'json', data: obj && 'data' in obj ? obj.data : payload };
            }

            const items = decodeImageEnvelope(payload);
            if (!items) {
                // 形状不认识: 可能是参数错误对象
                const obj = payload as { data?: unknown };
                const msg = typeof obj?.data === 'string' ? obj.data : '查询服务返回了无法解析的内容';
                return { kind: 'domainError', message: msg };
            }
            // 整包只有一个 string 元素且以「错误」开头 → 领域错误
            if (items.length === 1 && items[0].type === 'text' && /^错误[:：]/.test(items[0].text)) {
                return { kind: 'domainError', message: items[0].text };
            }
            return { kind: 'image', items };
        } catch (e) {
            lastError = e;
            const name = (e as { name?: string }).name;
            // 超时不重试: bot 内部已经在拉上游, 再叠一次只会把队列压得更长
            if (name === 'TimeoutError' || name === 'AbortError') break;
        }

        if (attempt < attempts) await new Promise(r => setTimeout(r, 300 * attempt));
    }

    const name = (lastError as { name?: string })?.name;
    if (name === 'TimeoutError' || name === 'AbortError') {
        throw new AppError('UPSTREAM_TIMEOUT', '查询超时了，请稍后再试');
    }
    logger('bot', `调用 ${ep.path} 失败: ${describeError(lastError)}`, 'warn');
    throw new AppError('UPSTREAM_UNAVAILABLE', '查询服务暂时不可用，请稍后再试');
}

/** /health 探测; 不抛错, 供 /api/health 汇总 */
export async function botHealth(): Promise<{ ok: boolean; detail?: unknown; error?: string }> {
    try {
        const res = await keepAliveFetch(`${config.bot.baseUrl}/health`, { signal: AbortSignal.timeout(3000) });
        if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
        return { ok: true, detail: await res.json() };
    } catch (e) {
        return { ok: false, error: describeError(e) };
    }
}
