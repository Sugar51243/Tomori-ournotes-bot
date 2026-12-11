import { defineStore } from 'pinia';
import { ref } from 'vue';

export type ToastKind = 'success' | 'error' | 'info' | 'warn';

export interface Toast {
    id: number;
    kind: ToastKind;
    message: string;
}

let seq = 0;

/** 全局提示条。表单提交成功/失败都走这里, 免得每个页面各写一套。 */
export const useToastStore = defineStore('toast', () => {
    const items = ref<Toast[]>([]);

    function push(message: string, kind: ToastKind = 'info', durationMs = 3200): number {
        const id = ++seq;
        items.value.push({ id, kind, message });
        if (durationMs > 0) setTimeout(() => dismiss(id), durationMs);
        return id;
    }

    function dismiss(id: number): void {
        items.value = items.value.filter(t => t.id !== id);
    }

    return {
        items,
        dismiss,
        success: (m: string) => push(m, 'success'),
        error: (m: string) => push(m, 'error', 5000),
        warn: (m: string) => push(m, 'warn', 4200),
        info: (m: string) => push(m, 'info'),
        push,
    };
});
