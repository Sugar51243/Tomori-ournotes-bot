import type { OptimizeInput, OptimizeResult } from './optimize';

/**
 * 组卡计算的后台线程客户端（页面 ⇄ `deckOptimize.worker.ts`）。
 *
 * - 一次只跑一个任务：新任务会先取消旧的（终止 Worker，避免旧计算占着 CPU）；
 * - 取消 = 直接 terminate Worker；下次运行时重建（浏览器对同 URL Worker 脚本有缓存，启动很快）；
 * - Worker 出错（脚本加载失败等）会让当前任务失败并丢弃 Worker，下次重试。
 */

export class DeckJobCancelledError extends Error {
    constructor() {
        super('计算已停止');
        this.name = 'DeckJobCancelledError';
    }
}

export function isDeckJobCancelled(e: unknown): boolean {
    return e instanceof DeckJobCancelledError || (e instanceof Error && e.name === 'DeckJobCancelledError');
}

interface WorkerLike {
    onmessage: ((event: MessageEvent) => void) | null;
    onerror: ((event: ErrorEvent) => void) | null;
    postMessage(message: unknown): void;
    terminate(): void;
}

interface PendingJob {
    id: number;
    resolve: (result: OptimizeResult) => void;
    reject: (error: unknown) => void;
}

let worker: WorkerLike | null = null;
let seq = 0;
let pending: PendingJob | null = null;

function spawnWorker(): WorkerLike {
    // Vite 会把 `new URL('./xxx.worker.ts', import.meta.url)` 识别为 Worker 入口并分别打包
    return new Worker(new URL('./deckOptimize.worker.ts', import.meta.url), { type: 'module' }) as unknown as WorkerLike;
}

function ensureWorker(): WorkerLike {
    if (worker) return worker;
    const w = spawnWorker();
    w.onmessage = (event: MessageEvent) => {
        if (worker !== w) return;
        const data = event.data as { type?: string; id?: number; result?: OptimizeResult; message?: string } | null;
        if (!pending || data?.id !== pending.id) return;
        const job = pending;
        pending = null;
        if (data.type === 'result' && data.result) job.resolve(data.result);
        else job.reject(new Error(data.message || '后台计算失败'));
    };
    w.onerror = (event: ErrorEvent) => {
        if (worker !== w) return;
        event.preventDefault?.();
        const job = pending;
        pending = null;
        try {
            w.terminate();
        } catch {
            /* 忽略 */
        }
        if (worker === w) worker = null;
        job?.reject(new Error(event.message || '后台计算线程出错'));
    };
    worker = w;
    return w;
}

/**
 * 发消息；如果输入里混进了不可结构化克隆的东西（典型是 Vue 响应式 Proxy），
 * 退化成 JSON 纯数据副本再发一次（正常路径不会走到，只在兜底时多花一点序列化时间）。
 */
function postToWorker(w: WorkerLike, message: Record<string, unknown>): void {
    try {
        w.postMessage(message);
        return;
    } catch (e) {
        const text = `${e instanceof Error ? e.name : ''} ${e instanceof Error ? e.message : String(e)}`;
        if (!/clone/i.test(text)) throw e;
    }
    const plain = JSON.parse(JSON.stringify(message)) as Record<string, unknown>;
    w.postMessage(plain);
}

/** 在后台线程里跑一次组卡计算；丢到 Worker 的输入是当前快照（之后改前台控件不影响本次计算） */
export function runDeckOptimizeInWorker(input: OptimizeInput): Promise<OptimizeResult> {
    cancelDeckOptimize();
    const w = ensureWorker();
    const id = ++seq;
    return new Promise<OptimizeResult>((resolve, reject) => {
        pending = { id, resolve, reject };
        try {
            postToWorker(w, { type: 'run', id, input });
        } catch (e) {
            pending = null;
            reject(e instanceof Error ? e : new Error('后台计算任务发送失败'));
        }
    });
}

/** 停止当前计算（没有在跑的任务时是空操作） */
export function cancelDeckOptimize(): void {
    const job = pending;
    const w = worker;
    pending = null;
    worker = null;
    if (w) {
        try {
            w.terminate();
        } catch {
            /* 忽略 */
        }
    }
    job?.reject(new DeckJobCancelledError());
}

/** 当前是否有计算在后台线程里跑 */
export function isDeckOptimizeRunning(): boolean {
    return pending !== null;
}
