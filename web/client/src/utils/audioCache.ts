/**
 * 曲目音频的会话内 Blob 缓存（底部播放器提前缓存用）。
 *
 * 流式 `<audio>` 每次切歌/拖动进度条都要等网络（服务端还要回源上游），听着就是卡顿。
 * 这里把整首音频 fetch 成 Blob 并在内存里留住 ObjectURL：下一首在后台提前抓好，
 * 切过去直接本地解码播放，拖动也无需再发 Range 请求。
 *
 * - 只活在当前页面会话（不落 IndexedDB / localStorage，关页面即释放）；
 * - 同一个地址的并发预取会合并成一次请求；
 * - 按最近最少使用淘汰，控制内存占用（音频一首约 2~4 MB）。
 */

interface CacheEntry {
    url: string;
    bytes: number;
}

/** 最多保留的曲目数 / 总字节数；超出后按 LRU 淘汰并 revoke ObjectURL */
const MAX_ENTRIES = 24;
const MAX_BYTES = 96 * 1024 * 1024;

/** Map 的插入顺序即 LRU 顺序（越靠后越新） */
const entries = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<string>>();

function trim(): void {
    let total = 0;
    for (const entry of entries.values()) total += entry.bytes;
    while ((entries.size > MAX_ENTRIES || total > MAX_BYTES) && entries.size > 1) {
        const oldestKey = entries.keys().next().value as string | undefined;
        if (oldestKey === undefined) break;
        const oldest = entries.get(oldestKey);
        if (!oldest) break;
        entries.delete(oldestKey);
        total -= oldest.bytes;
        URL.revokeObjectURL(oldest.url);
    }
}

/** 取已缓存的本地可播放地址；未缓存返回 null。命中会刷新 LRU 位置 */
export function getCachedAudioUrl(url: string): string | null {
    const hit = entries.get(url);
    if (!hit) return null;
    entries.delete(url);
    entries.set(url, hit);
    return hit.url;
}

export interface PreloadAudioOptions {
    /** 网络优先级：后台预取下一首时用 low，别抢当前正在播放曲目的带宽 */
    priority?: 'low' | 'high';
    /** 取消预取（切歌/暂停时不再把带宽浪费在上一首的下一曲上） */
    signal?: AbortSignal;
}

/**
 * 提前下载整首音频并缓存，解析为可直接塞给 `<audio>` 的 blob URL。
 * 失败时 reject（调用方可以退回原始流式地址）；不会留下半截缓存。
 */
export function preloadAudio(url: string, opts: PreloadAudioOptions = {}): Promise<string> {
    const hit = getCachedAudioUrl(url);
    if (hit) return Promise.resolve(hit);
    const pending = inflight.get(url);
    if (pending) return pending;

    const init: RequestInit & { priority?: string } = { credentials: 'same-origin' };
    if (opts.priority) init.priority = opts.priority;
    if (opts.signal) init.signal = opts.signal;

    const task = (async () => {
        const res = await fetch(url, init);
        if (!res.ok) throw new Error(`音频缓存失败（HTTP ${res.status}）`);
        const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
        // 出错时后端可能回 JSON 信封 / 代理回 HTML，别把它们当音频缓存
        if (contentType.startsWith('text/') || contentType.includes('json')) {
            throw new Error('音频缓存失败：响应不是音频');
        }
        const blob = await res.blob();
        if (!blob.size) throw new Error('音频缓存失败：响应为空');

        const existing = entries.get(url);
        if (existing) {
            entries.delete(url);
            entries.set(url, existing);
            return existing.url;
        }
        const objectUrl = URL.createObjectURL(blob);
        entries.set(url, { url: objectUrl, bytes: blob.size });
        trim();
        return objectUrl;
    })().finally(() => {
        inflight.delete(url);
    });
    inflight.set(url, task);
    return task;
}

/** 清空并释放全部缓存（测试 / 需要立即腾内存时用） */
export function clearAudioCache(): void {
    for (const entry of entries.values()) URL.revokeObjectURL(entry.url);
    entries.clear();
    inflight.clear();
}
