import type { ServerKey } from '@/types/api';
import type { AnalyzedAccount } from './types';

/**
 * 账号包解析/换算 Worker 的浏览器端封装（页面 ⇄ `import.worker.ts`）。
 *
 * 与 `deckJob.ts` 同一套思路：模块级单例 Worker，按消息 id 对应请求与结果。
 * Worker 里保留最近一次解析出的原始玩家数据，切服务器重算时不需要重新上传/解压。
 */

export type ImportSource = { kind: 'text'; text: string } | { kind: 'file'; file: File; fileName?: string };

export interface ImportRawInfo {
    pkg: string;
    serverHint?: 'jp' | 'intl';
    sourceLabel?: string;
}

interface WorkerLike {
    onmessage: ((event: MessageEvent) => void) | null;
    onerror: ((event: ErrorEvent) => void) | null;
    postMessage(message: unknown): void;
    terminate(): void;
}

interface Pending {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    onProgress?: (message: string) => void;
}

let worker: WorkerLike | null = null;
let seq = 0;
const pending = new Map<number, Pending>();

function failAll(message: string): void {
    const list = [...pending.values()];
    pending.clear();
    for (const p of list) p.reject(new Error(message));
}

function ensureWorker(): WorkerLike {
    if (worker) return worker;
    const w = new Worker(new URL('./import.worker.ts', import.meta.url), { type: 'module' }) as unknown as WorkerLike;
    w.onmessage = (event: MessageEvent) => {
        if (worker !== w) return;
        const data = event.data as {
            type?: string;
            id?: number;
            message?: string;
            rawInfo?: ImportRawInfo;
            preview?: AnalyzedAccount;
        } | null;
        if (!data || typeof data.id !== 'number') return;
        const job = pending.get(data.id);
        if (!job) return;
        if (data.type === 'progress') {
            if (typeof data.message === 'string') job.onProgress?.(data.message);
            return;
        }
        pending.delete(data.id);
        if (data.type === 'parsed' && data.rawInfo) job.resolve(data.rawInfo);
        else if (data.type === 'analyzed' && data.preview) job.resolve(data.preview);
        else job.reject(new Error(data.message || '账号包解析失败'));
    };
    w.onerror = (event: ErrorEvent) => {
        if (worker !== w) return;
        event.preventDefault?.();
        const message = event.message || '后台解析线程出错';
        try {
            w.terminate();
        } catch {
            /* 忽略 */
        }
        if (worker === w) worker = null;
        failAll(message);
    };
    worker = w;
    return w;
}

function send<T>(message: Record<string, unknown>, onProgress?: (message: string) => void): Promise<T> {
    const w = ensureWorker();
    const id = ++seq;
    return new Promise<T>((resolve, reject) => {
        pending.set(id, { resolve: resolve as (value: unknown) => void, reject, onProgress });
        try {
            w.postMessage({ ...message, id });
        } catch (e) {
            pending.delete(id);
            reject(e instanceof Error ? e : new Error('后台解析任务发送失败'));
        }
    });
}

/** 解开账号包（zip / 加密存档 / JSON / 文本）并留在 Worker 里，返回展示用的小摘要 */
export function parseImportSource(source: ImportSource): Promise<ImportRawInfo> {
    return send<ImportRawInfo>({ type: 'parse', source });
}

/** 用 Worker 里已解开的原始数据按指定服务器换算成预览结果 */
export function analyzeHeldImport(server: ServerKey, onProgress?: (message: string) => void): Promise<AnalyzedAccount> {
    return send<AnalyzedAccount>({ type: 'analyze', server }, onProgress);
}

/** 清掉 Worker 里留存的原始数据（取消/关闭导入面板时释放内存） */
export function clearHeldImport(): void {
    worker?.postMessage({ type: 'clear' });
}
