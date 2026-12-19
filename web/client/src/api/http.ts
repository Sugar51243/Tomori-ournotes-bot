import { beginHttpActivity, endHttpActivity } from '@/utils/activity';

/**
 * 与后端约定的统一信封:
 *   成功 { ok: true,  data }
 *   失败 { ok: false, error: { code, message, fields? } }
 * 这里把它解包成"要么返回 data, 要么抛 ApiError", 调用方不用每次判 ok。
 */

export class ApiError extends Error {
    readonly code: string;
    readonly status: number;
    readonly fields?: string[];

    constructor(code: string, message: string, status: number, fields?: string[]) {
        super(message);
        this.name = 'ApiError';
        this.code = code;
        this.status = status;
        this.fields = fields;
    }

    /** 未登录 / 登录已失效 */
    get isAuthError(): boolean {
        return this.code === 'UNAUTHENTICATED' || this.code === 'TOKEN_REVOKED';
    }

    get isForbidden(): boolean {
        return this.code === 'FORBIDDEN' || this.code === 'BANNED';
    }

    get isOffline(): boolean {
        return this.code === 'NETWORK';
    }
}

/*
 * 会话失效（401）的统一出口。
 *
 * api 层不能直接 import auth store（store 又 import api，会成环），所以这里只"喊一声"，
 * 由 main.ts 注册的处理函数去清登录态 + 跳登录页。以前 `auth.invalidate()` 定义了却没人调用，
 * 会话过期后界面一直假装已登录：顶栏头像还在、按钮点下去只弹一句红字。
 */
let authExpiredHandler: (() => void) | null = null;
/** 同一次会话失效只提醒一次（一个页面往往有好几个请求同时拿到 401） */
let authExpiredNotified = false;

export function setAuthExpiredHandler(handler: (() => void) | null): void {
    authExpiredHandler = handler;
}

/** 登录成功后调一次：下次会话再失效时还能触发 */
export function resetAuthExpiredNotice(): void {
    authExpiredNotified = false;
}

function notifyAuthExpired(err: ApiError): void {
    if (!err.isAuthError || authExpiredNotified) return;
    authExpiredNotified = true;
    authExpiredHandler?.();
}

type Body = Record<string, unknown> | undefined;

interface RequestOptions {
    /** 传给 AbortSignal */
    signal?: AbortSignal;
    /** 查询串; undefined / '' 的值会被丢掉 */
    query?: Record<string, string | number | boolean | undefined>;
}

function withQuery(path: string, query?: RequestOptions['query']): string {
    if (!query) return path;
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === '') continue;
        params.set(key, String(value));
    }
    const qs = params.toString();
    return qs ? `${path}?${qs}` : path;
}

/** 把一次响应(状态码 + 文本体)按统一信封拆包; 失败一律抛 ApiError */
function unwrap<T>(method: string, path: string, status: number, text: string): T {
    // 204 或空响应体
    if (!text) {
        if (status >= 200 && status < 300) return undefined as T;
        throw new ApiError('INTERNAL', `请求失败（HTTP ${status}）`, status);
    }

    let payload: unknown;
    try {
        payload = JSON.parse(text);
    } catch {
        // 后端没起来时反代会返回 HTML, 这里给一句人话而不是 JSON 解析错误
        throw new ApiError('INTERNAL', `服务器返回了非预期的内容（HTTP ${status}）`, status);
    }

    const envelope = payload as { ok?: boolean; data?: T; error?: { code?: string; message?: string; fields?: string[] } };
    if (envelope.ok) return envelope.data as T;

    const err = envelope.error;
    // 回包既不是成功也不是错误信封 —— 说明这个端点没按约定包 {ok,data}。
    // 带上路径与状态码, 否则只报一句「请求失败」, 排查时完全看不出是谁的问题。
    // (账号包的主数据端点就这么漏过一次: 它发了裸 JSON, 前端拆不到 data。)
    const noEnvelope = !envelope.error;
    const message = noEnvelope
        ? `响应格式不正确：${method} ${path} 返回了 HTTP ${status}，但没有带上 {ok,data} 信封`
        : (err?.message ?? `请求失败（HTTP ${status}）`);
    throw new ApiError(err?.code ?? 'INTERNAL', message, status, err?.fields);
}

async function send<T>(method: string, path: string, init: RequestInit): Promise<T> {
    // 在途请求计数（全局「正在请求数据…」提示用）；任何退出路径都要减回去
    beginHttpActivity();
    try {
        let res: Response;
        try {
            res = await fetch(withQuery(path, (init as { query?: RequestOptions['query'] }).query), {
                // 同源请求也要带上 Cookie —— 登录态就靠它
                credentials: 'same-origin',
                ...init,
            });
        } catch (e) {
            if ((e as Error)?.name === 'AbortError') throw e;
            throw new ApiError('NETWORK', '网络连接失败，请检查网络后重试', 0);
        }

        try {
            return unwrap<T>(method, path, res.status, await res.text());
        } catch (e) {
            if (e instanceof ApiError) notifyAuthExpired(e);
            throw e;
        }
    } finally {
        endHttpActivity();
    }
}

function request<T>(method: string, path: string, body?: Body, opts: RequestOptions = {}): Promise<T> {
    return send<T>(method, path, {
        method,
        headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: opts.signal,
        query: opts.query,
    } as RequestInit);
}

/**
 * 直传二进制并回报上传进度。**用 XHR** —— fetch 至今没有上传进度事件,
 * 传一个上百 MB 的视频没有进度条, 用户会以为页面卡死了。
 * 响应仍是统一信封, 拆包规则与 fetch 版逐字一致(错误一律 ApiError)。
 */
export function postRawWithProgress<T>(
    path: string,
    body: Blob,
    contentType: string,
    onProgress?: (percent: number) => void,
    signal?: AbortSignal
): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        // 上传也可能耗时很久，计入全局在途请求数（退出路径可能多次触发，只减一次）
        beginHttpActivity();
        let settled = false;
        const finish = (): void => {
            if (settled) return;
            settled = true;
            endHttpActivity();
        };

        const xhr = new XMLHttpRequest();
        xhr.open('POST', path);
        xhr.setRequestHeader('Content-Type', contentType);
        // 同源请求本来就会带 Cookie; 这里只是把语义写明
        xhr.withCredentials = true;

        xhr.upload.onprogress = e => {
            if (e.lengthComputable && onProgress) onProgress(Math.round((e.loaded / e.total) * 100));
        };
        xhr.onload = () => {
            finish();
            try {
                resolve(unwrap<T>('POST', path, xhr.status, xhr.responseText));
            } catch (e) {
                if (e instanceof ApiError) notifyAuthExpired(e);
                reject(e);
            }
        };
        xhr.onerror = () => {
            finish();
            reject(new ApiError('NETWORK', '网络连接失败，请检查网络后重试', 0));
        };
        xhr.onabort = () => {
            finish();
            reject(new DOMException('aborted', 'AbortError'));
        };
        signal?.addEventListener('abort', () => xhr.abort(), { once: true });

        try {
            xhr.send(body);
        } catch (e) {
            finish();
            reject(e);
        }
    });
}

export const http = {
    get: <T>(path: string, opts?: RequestOptions) => request<T>('GET', path, undefined, opts),
    post: <T>(path: string, body?: Body, opts?: RequestOptions) => request<T>('POST', path, body, opts),
    put: <T>(path: string, body?: Body, opts?: RequestOptions) => request<T>('PUT', path, body, opts),
    patch: <T>(path: string, body?: Body, opts?: RequestOptions) => request<T>('PATCH', path, body, opts),
    del: <T>(path: string, opts?: RequestOptions) => request<T>('DELETE', path, undefined, opts),
    /** 直传二进制(自制谱 mp3 上传用); 响应仍是统一信封 */
    postRaw: <T>(path: string, body: Blob | ArrayBuffer, contentType: string, opts?: RequestOptions) =>
        send<T>('POST', path, {
            method: 'POST',
            headers: { 'Content-Type': contentType },
            body: body as BodyInit,
            signal: opts?.signal,
            query: opts?.query,
        } as RequestInit),
};
