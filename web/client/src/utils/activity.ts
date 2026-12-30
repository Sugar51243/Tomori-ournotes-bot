/**
 * 极简的「在途 HTTP 请求」计数（**零依赖**，故意不 import vue / pinia）。
 *
 * 为什么单独拆出来：
 *  - `api/http.ts` 要在每次 fetch 前后计数，而它也会在 Web Worker 里被 import
 *    （账号包解析 Worker 会自己拉主数据 bundle）；worker 里不该把 vue 运行时拖进来。
 *  - 视图层（`BackgroundTaskHost.vue`）订阅这个计数，显示「正在请求数据…」的全局提示。
 *
 * 计数是模块级单例：主线程一份、每个 worker 各自一份（worker 里没人订阅，只是自增自减）。
 */

type Listener = (pending: number) => void;

let pending = 0;
const listeners = new Set<Listener>();

export function getPendingRequestCount(): number {
    return pending;
}

/** 订阅计数变化；返回取消订阅函数 */
export function subscribePendingRequests(fn: Listener): () => void {
    listeners.add(fn);
    return () => listeners.delete(fn);
}

function emit(): void {
    for (const fn of listeners) {
        try {
            fn(pending);
        } catch {
            /* 订阅方出错不影响计数 */
        }
    }
}

export function beginHttpActivity(): void {
    pending += 1;
    emit();
}

export function endHttpActivity(): void {
    pending = Math.max(0, pending - 1);
    emit();
}
