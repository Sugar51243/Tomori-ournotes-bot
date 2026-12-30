import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';

/**
 * 带长连接池的 fetch 兼容实现（Node 内置 http/https）。
 *
 * 为什么不用全局 `fetch`：Node 内置 undici 的默认 idle keep-alive 只有 **4 秒**。
 * 本站每个页面会打多次 database API，上游 metadata / assets / bdon 又是另一批域名；
 * 4 秒一过连接就被关掉，下一次请求要重新 TCP（HTTPS 还要重新 TLS）握手 ——
 * 跨境/公网链路下一来一回就是几百毫秒，表现就是「什么都慢半拍」。
 *
 * 这里用 http.Agent / https.Agent 把空闲连接留得更久，并复用同一组 socket；
 * 返回标准 `Response`（正文按需解压 gzip / deflate / br），调用方按原来的 fetch 写法用即可。
 */

const agentOptions = {
    keepAlive: true,
    keepAliveMsecs: 30_000,
    maxSockets: 64,
    maxFreeSockets: 32,
    scheduling: 'lifo' as const,
};

const httpAgent = new http.Agent(agentOptions);
const httpsAgent = new https.Agent(agentOptions);

const MAX_REDIRECTS = 5;

function abortReason(signal: AbortSignal): unknown {
    if (signal.reason !== undefined) return signal.reason;
    return new DOMException('This operation was aborted', 'AbortError');
}

type HeaderInput =
    | Headers
    | ReadonlyArray<readonly [string, string]>
    | string[][]
    | Record<string, string | readonly string[] | undefined>
    | undefined;

function toHeaderRecord(headers: HeaderInput): Record<string, string> {
    const out: Record<string, string> = {};
    if (!headers) return out;
    if (headers instanceof Headers) {
        headers.forEach((value, key) => {
            out[key.toLowerCase()] = value;
        });
    } else if (Array.isArray(headers)) {
        for (const pair of headers as unknown as ReadonlyArray<ReadonlyArray<string>>) {
            out[String(pair[0]).toLowerCase()] = String(pair[1]);
        }
    } else {
        for (const [key, value] of Object.entries(headers)) {
            if (value === undefined) continue;
            out[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
        }
    }
    return out;
}

function toRequestBody(body: unknown): { data: Buffer | string | undefined; length?: number } {
    if (body === undefined || body === null) return { data: undefined };
    if (typeof body === 'string') return { data: body, length: Buffer.byteLength(body) };
    if (Buffer.isBuffer(body)) return { data: body, length: body.length };
    if (body instanceof Uint8Array) return { data: Buffer.from(body.buffer, body.byteOffset, body.byteLength), length: body.byteLength };
    if (body instanceof URLSearchParams) {
        const text = body.toString();
        return { data: text, length: Buffer.byteLength(text) };
    }
    if (body instanceof ArrayBuffer) {
        const buf = Buffer.from(body);
        return { data: buf, length: buf.length };
    }
    // 本站没有传 ReadableStream 的调用方；真遇到时给出明确错误而不是把 [object Object] 发出去
    throw new TypeError('keepAliveFetch: unsupported request body type');
}

function responseFromNode(
    req: http.ClientRequest,
    incoming: http.IncomingMessage,
    method: string,
    signal: AbortSignal | undefined,
    cleanupRequest: () => void
): Response {
    const status = incoming.statusCode ?? 502;
    const headers = new Headers();
    for (const [key, value] of Object.entries(incoming.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
            for (const item of value) headers.append(key, item);
        } else {
            headers.set(key, value);
        }
    }

    const hasBody = method !== 'HEAD' && status !== 204 && status !== 205 && status !== 304;
    let body: ReadableStream | null = null;

    if (hasBody) {
        const encoding = String(incoming.headers['content-encoding'] ?? '').trim().toLowerCase();
        let stream: Readable = incoming;
        if (encoding === 'gzip' || encoding === 'x-gzip') {
            const decoder = zlib.createGunzip();
            incoming.on('error', e => decoder.destroy(e));
            decoder.on('error', () => undefined);
            stream = incoming.pipe(decoder);
            headers.delete('content-encoding');
            headers.delete('content-length');
        } else if (encoding === 'deflate') {
            const decoder = zlib.createInflate();
            incoming.on('error', e => decoder.destroy(e));
            decoder.on('error', () => undefined);
            stream = incoming.pipe(decoder);
            headers.delete('content-encoding');
            headers.delete('content-length');
        } else if (encoding === 'br') {
            const decoder = zlib.createBrotliDecompress();
            incoming.on('error', e => decoder.destroy(e));
            decoder.on('error', () => undefined);
            stream = incoming.pipe(decoder);
            headers.delete('content-encoding');
            headers.delete('content-length');
        }
        stream.on('error', () => undefined);

        if (signal) {
            const onAbort = (): void => {
                stream.destroy(abortReason(signal) as Error);
            };
            if (signal.aborted) onAbort();
            else signal.addEventListener('abort', onAbort, { once: true });
            stream.once('close', () => signal.removeEventListener('abort', onAbort));
        }
        body = Readable.toWeb(stream) as ReadableStream;
    } else {
        incoming.resume();
    }

    const done = (): void => cleanupRequest();
    incoming.once('end', done);
    incoming.once('close', done);
    incoming.once('error', done);
    void req;

    return new Response(body, { status, statusText: incoming.statusMessage ?? '', headers });
}

function requestOnce(
    url: URL,
    init: RequestInit,
    bodyInfo: { data: Buffer | string | undefined; length?: number },
    redirectCount: number
): Promise<Response> {
    const method = String(init.method ?? 'GET').toUpperCase();
    const signal = init.signal ?? undefined;
    const redirect = init.redirect ?? 'follow';

    return new Promise<Response>((resolve, reject) => {
        if (signal?.aborted) {
            reject(abortReason(signal));
            return;
        }

        const headers = toHeaderRecord(init.headers);
        if (!('accept-encoding' in headers)) headers['accept-encoding'] = 'gzip, deflate, br';
        if (bodyInfo.data !== undefined && !('content-length' in headers) && bodyInfo.length !== undefined) {
            headers['content-length'] = String(bodyInfo.length);
        }
        // 新请求不要继承上一跳的 host
        delete headers.host;

        const isHttps = url.protocol === 'https:';
        const lib = isHttps ? https : http;
        let settled = false;
        let aborted = false;

        const cleanupSignal = (): void => {
            signal?.removeEventListener('abort', onAbortEarly);
        };

        let req: http.ClientRequest;
        const onAbortEarly = (): void => {
            aborted = true;
            const err = abortReason(signal!);
            req.destroy(err as Error);
            if (!settled) {
                settled = true;
                cleanupSignal();
                reject(err);
            }
        };

        try {
            req = lib.request(
                url,
                {
                    method,
                    headers,
                    agent: isHttps ? httpsAgent : httpAgent,
                },
                incoming => {
                    const location = incoming.headers.location;
                    const isRedirect = [301, 302, 303, 307, 308].includes(incoming.statusCode ?? 0) && !!location;
                    if (isRedirect && redirect !== 'manual') {
                        incoming.on('error', () => undefined);
                        incoming.resume();
                        if (redirect === 'error') {
                            if (!settled) {
                                settled = true;
                                cleanupSignal();
                                reject(new TypeError('fetch failed: redirect not allowed'));
                            }
                            return;
                        }
                        if (redirectCount >= MAX_REDIRECTS) {
                            if (!settled) {
                                settled = true;
                                cleanupSignal();
                                reject(new TypeError('fetch failed: too many redirects'));
                            }
                            return;
                        }
                        let nextUrl: URL;
                        try {
                            nextUrl = new URL(String(location), url);
                        } catch {
                            if (!settled) {
                                settled = true;
                                cleanupSignal();
                                reject(new TypeError('fetch failed: invalid redirect location'));
                            }
                            return;
                        }
                        const nextInit: RequestInit = { ...init };
                        let nextBody = bodyInfo;
                        const code = incoming.statusCode ?? 0;
                        if (code === 303 || ((code === 301 || code === 302) && method === 'POST')) {
                            nextInit.method = 'GET';
                            const nextHeaders = { ...headers };
                            delete nextHeaders['content-length'];
                            delete nextHeaders['content-type'];
                            nextInit.headers = nextHeaders;
                            nextBody = { data: undefined };
                        }
                        cleanupSignal();
                        requestOnce(nextUrl, nextInit, nextBody, redirectCount + 1).then(
                            res => {
                                if (!settled) {
                                    settled = true;
                                    resolve(res);
                                }
                            },
                            err => {
                                if (!settled) {
                                    settled = true;
                                    reject(err);
                                }
                            }
                        );
                        return;
                    }

                    if (!settled) {
                        settled = true;
                    }
                    cleanupSignal();
                    // 响应正文期间仍要响应 abort：交给 responseFromNode 里挂在流上的监听器
                    try {
                        const response = responseFromNode(req, incoming, method, signal, () => undefined);
                        resolve(response);
                    } catch (e) {
                        incoming.resume();
                        reject(e);
                    }
                }
            );
        } catch (e) {
            cleanupSignal();
            reject(e);
            return;
        }

        signal?.addEventListener('abort', onAbortEarly, { once: true });
        if (signal?.aborted) {
            onAbortEarly();
            return;
        }

        req.on('error', err => {
            if (settled) return;
            settled = true;
            cleanupSignal();
            reject(aborted && signal ? abortReason(signal) : err);
        });

        if (bodyInfo.data !== undefined && method !== 'GET' && method !== 'HEAD') {
            req.end(bodyInfo.data);
        } else {
            req.end();
        }
    });
}

/**
 * 与全局 fetch 同签名的长连接版本。支持本站用到的子集：
 * GET/POST/PUT/DELETE、字符串/二进制请求体、AbortSignal、redirect: follow/error/manual、
 * gzip/deflate/br 自动解压、流式响应体（Response.body）。
 */
export function keepAliveFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
    let url: URL;
    try {
        url = input instanceof URL ? input : new URL(String(input));
    } catch (e) {
        return Promise.reject(e);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return Promise.reject(new TypeError(`keepAliveFetch: unsupported protocol ${url.protocol}`));
    }
    const bodyInfo = toRequestBody(init.body);
    return requestOnce(url, init, bodyInfo, 0);
}

/** 供测试/观测用：当前连接池里的空闲 socket 数 */
export function keepAlivePoolStats(): { httpFree: number; httpsFree: number } {
    const count = (agent: http.Agent): number =>
        Object.values(agent.freeSockets).reduce((n, list) => n + (list?.length ?? 0), 0);
    return { httpFree: count(httpAgent), httpsFree: count(httpsAgent) };
}
