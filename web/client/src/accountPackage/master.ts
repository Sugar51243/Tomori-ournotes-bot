import { http } from '@/api/http';
import type { ServerKey } from '@/types/api';
import { BUNDLE_FORMAT, type MasterBundle } from './types';

/**
 * 主数据 bundle 的获取与缓存。
 *
 * 几十 KB、只随游戏版本变，所以存一份 IndexedDB 作为离线兜底；
 * 每次获取仍会带 ETag 回源校核（见 `fetchMasterBundle`），版本一致时只花一次 304。
 *
 * 用 IndexedDB 而不是 localStorage: 后者的配额通常只有 5MB 且是同步 API,
 * 塞 JSON 会卡主线程。
 */

const DB_NAME = 'tomori-account-package';
const STORE = 'kv';
/**
 * 缓存键**必须带上格式版本**：bundle 的元组布局一改，旧副本用新代码去读就会读到错位的字段
 * （不会报错，只会静默算错）。带上版本号之后，改格式等于换了一把新钥匙，旧副本自然用不上。
 */
const KEY = (server: ServerKey) => `master-bundle/${server}/${BUNDLE_FORMAT}`;

function openDb(): Promise<IDBDatabase | null> {
    return new Promise(resolve => {
        if (typeof indexedDB === 'undefined') return resolve(null);
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
            if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
        };
        req.onsuccess = () => resolve(req.result);
        // 隐私模式 / 禁用存储时不该让整个导入功能挂掉 —— 退回纯内存
        req.onerror = () => resolve(null);
    });
}

interface CachedBundle {
    v: string;
    data: MasterBundle;
}

async function readCache(server: ServerKey): Promise<CachedBundle | null> {
    const db = await openDb();
    if (!db) return null;
    return new Promise(resolve => {
        try {
            const tx = db.transaction(STORE, 'readonly');
            const req = tx.objectStore(STORE).get(KEY(server));
            req.onsuccess = () => resolve((req.result as CachedBundle) ?? null);
            req.onerror = () => resolve(null);
        } catch {
            resolve(null);
        }
    });
}

async function writeCache(server: ServerKey, value: CachedBundle): Promise<void> {
    const db = await openDb();
    if (!db) return;
    await new Promise<void>(resolve => {
        try {
            const tx = db.transaction(STORE, 'readwrite');
            tx.objectStore(STORE).put(value, KEY(server));
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
        } catch {
            resolve();
        }
    });
}

/**
 * 进程内再缓存一层: 同一次导入里 panels 可能问好几次。
 *
 * ⚠ 这一层**必须有 TTL**：它活在整个 SPA 会话里，而下面的 `fetchMasterBundle` 是
 * 「每次调用都回源校核」。没有 TTL 时，页面只要一直开着（组卡器 → 账号导入来回切），
 * 游戏更新后的新卡就永远进不来 —— 看起来像服务端没更新，其实是浏览器内存里的旧副本。
 */
const MEMORY_TTL_MS = 5 * 60 * 1000;
const memory = new Map<ServerKey, { at: number; bundle: MasterBundle }>();
/**
 * 正在飞的那一次请求。`memory` 要等响应回来才填得上，光靠它挡不住并发调用
 * （组卡器进页面预热 + 切记录预热就会连着问两次），这里按 server 合成一次。
 */
const inflight = new Map<ServerKey, Promise<MasterBundle>>();

export async function loadMasterBundle(server: ServerKey, onProgress?: (msg: string) => void): Promise<MasterBundle> {
    const hit = memory.get(server);
    if (hit && Date.now() - hit.at < MEMORY_TTL_MS) return hit.bundle;
    const running = inflight.get(server);
    if (running) return running;

    const task = fetchMasterBundle(server, onProgress).finally(() => inflight.delete(server));
    inflight.set(server, task);
    return task;
}

async function fetchMasterBundle(server: ServerKey, onProgress?: (msg: string) => void): Promise<MasterBundle> {

    const cached = await readCache(server);

    onProgress?.(cached?.data ? '正在校核游戏数据…' : '正在下载游戏数据（首次约 30KB）…');
    // fmt 要带上: 服务端据此拒绝读不懂的版本, 同时它也是缓存键的一部分
    //
    // ⚠ **每次都要回源校核**：服务端给这份数据带了 ETag 与 must-revalidate，
    // 版本没变时浏览器直接吃 304（几乎不花流量），变了才真下载。
    // 早先的写法是「缓存的版本号与缓存自己记录的一致就直接用」——这条件恒真，
    // 于是游戏数据更新（新卡、**新活动的加成条件行**）之后，页面会拿着旧表算：
    // 加成全 0、综合力偏低，而界面上看不出任何异样。踩过一次，别再改回去。
    let res: MasterBundle | null = null;
    try {
        res = await http.get<MasterBundle>('/api/game-accounts/master-bundle', {
            query: { server, fmt: BUNDLE_FORMAT },
        });
    } catch (e) {
        // 网页服务端还是旧版时只认它自己的 fmt（会 400）—— 退回不带 fmt 再试一次：
        // v3→v4 是**尾部追加的可读兼容改动**，旧版数据照常能算，只是 live 技能基准回退 +60%
        // （见 types.ts liveSkillRatios 的说明）。两次都失败才走缓存/报错。
        try {
            res = await http.get<MasterBundle>('/api/game-accounts/master-bundle', { query: { server } });
        } catch {
            // 校核失败（离线等）就用缓存顶一下，总比整个组卡器不可用强
            if (cached?.data && cached.data.fmt <= BUNDLE_FORMAT) {
                // 离线兜底：记一个刚过期的时刻，网络一恢复就立刻重试（别把兜底副本也钉 5 分钟）
                memory.set(server, { at: Date.now() - MEMORY_TTL_MS + 30_000, bundle: cached.data });
                return cached.data;
            }
            throw e;
        }
    }
    if (!res || !Array.isArray(res.t)) throw new Error('游戏数据格式不正确');
    if (res.fmt > BUNDLE_FORMAT) {
        throw new Error(`游戏数据格式（v${res.fmt}）比这个页面（v${BUNDLE_FORMAT}）新，请刷新页面后重试。`);
    }
    memory.set(server, { at: Date.now(), bundle: res });
    if (cached?.v !== res.v) void writeCache(server, { v: res.v, data: res });
    return res;
}

/** 文本池取词, 越界/缺失回退 */
export function text(bundle: MasterBundle, idx: number): string {
    return idx >= 0 && idx < bundle.t.length ? bundle.t[idx] : '';
}

/**
 * 把「累计 exp 阈值数组」换成等级:
 * level = 阈值里 ≤ exp 的个数, 钳到 [1, 长度]。
 * 等级 1 的阈值是 0, 所以 exp=0 得到 1 级。
 */
export function levelFromExp(thresholds: number[] | undefined, exp: number): number {
    if (!thresholds || !thresholds.length) return 1;
    let lo = 0;
    let hi = thresholds.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (thresholds[mid] <= exp) lo = mid + 1;
        else hi = mid;
    }
    return Math.min(Math.max(lo, 1), thresholds.length);
}
