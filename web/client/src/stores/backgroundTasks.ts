import { ref } from 'vue';

/**
 * 全局「后台任务」列表。
 *
 * 页面里的后台处理（预取数据、浏览器内重计算、导入换算、精确搜索…）统一登记到这里，
 * 由 `BackgroundTaskHost` 在页面上持续显示：正在做什么、做到哪一步、能不能取消。
 * 这样用户不会因为按钮点下去暂时没反应就以为页面坏了；任务本身也尽量放到 Worker
 * 或异步流程里跑，不阻塞前台操作。
 *
 * 用模块级 ref 而不是 Pinia store：`http.ts` 等底层模块可能在 pinia 激活前就被调用，
 * 这里只要 vue 的响应式即可（worker 里不会 import 这个文件）。
 */

export type BackgroundTaskKind = 'compute' | 'search' | 'data' | 'import' | 'export' | 'other';

export interface BackgroundTask {
    id: number;
    kind: BackgroundTaskKind;
    title: string;
    detail: string;
    /** 0~100；null = 进度不确定（只转圈） */
    progress: number | null;
    startedAt: number;
    cancelLabel: string | null;
    cancel: (() => void) | null;
}

export interface BackgroundTaskPatch {
    title?: string;
    detail?: string;
    progress?: number | null;
}

export interface BackgroundTaskHandle {
    readonly id: number;
    /** 更新标题/说明/进度；任务已结束时是空操作 */
    update(patch: BackgroundTaskPatch): void;
    /** 设置/清除取消按钮（例如计算开始后才拿得到取消函数） */
    setCancel(cancel: (() => void) | null, label?: string): void;
    /** 标记结束并从提示里移除；可重复调用 */
    done(): void;
}

/** 当前正在运行的后台任务（按开始先后排列） */
export const backgroundTasks = ref<BackgroundTask[]>([]);

let seq = 0;

export interface BeginTaskOptions {
    kind?: BackgroundTaskKind;
    detail?: string;
    progress?: number | null;
    cancel?: () => void;
    cancelLabel?: string;
}

export function beginBackgroundTask(title: string, options: BeginTaskOptions = {}): BackgroundTaskHandle {
    const id = ++seq;
    const cancel = options.cancel ?? null;
    const task: BackgroundTask = {
        id,
        kind: options.kind ?? 'other',
        title,
        detail: options.detail ?? '',
        progress: options.progress ?? null,
        startedAt: Date.now(),
        cancel,
        cancelLabel: cancel ? (options.cancelLabel ?? '取消') : null,
    };
    backgroundTasks.value = [...backgroundTasks.value, task];

    let closed = false;
    const patch = (next: Partial<BackgroundTask>): void => {
        if (closed) return;
        backgroundTasks.value = backgroundTasks.value.map(t => (t.id === id ? { ...t, ...next } : t));
    };

    return {
        id,
        update(p) {
            if (closed) return;
            const next: Partial<BackgroundTask> = {};
            if (p.title !== undefined) next.title = p.title;
            if (p.detail !== undefined) next.detail = p.detail;
            if (p.progress !== undefined) next.progress = p.progress;
            if (Object.keys(next).length) patch(next);
        },
        setCancel(fn, label) {
            patch({ cancel: fn ?? null, cancelLabel: fn ? (label ?? '取消') : null });
        },
        done() {
            if (closed) return;
            closed = true;
            backgroundTasks.value = backgroundTasks.value.filter(t => t.id !== id);
        },
    };
}
