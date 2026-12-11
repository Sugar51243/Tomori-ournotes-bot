import { getCurrentScope, onScopeDispose, ref, watch, type Ref } from 'vue';

/** 搜索框防抖的默认时长（全站统一：以前 300 这个数字在 4 个文件里各抄了一遍） */
export const SEARCH_DEBOUNCE_MS = 300;

/**
 * 防抖：`debounced.value` 只在 `source` 停下 `ms` 之后才跟上。
 * 用于搜索框 —— 别每敲一个字就打一次接口。
 */
export function useDebounced<T>(source: Ref<T>, ms: number = SEARCH_DEBOUNCE_MS): Ref<T> {
    const debounced = ref(source.value) as Ref<T>;
    let timer: ReturnType<typeof setTimeout> | null = null;

    watch(source, v => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
            timer = null;
            debounced.value = v;
        }, ms);
    });

    if (getCurrentScope()) {
        onScopeDispose(() => {
            if (timer) clearTimeout(timer);
        });
    }
    return debounced;
}

/**
 * 用法同 `useDebounced`，但直接给你一个"跑一次"的函数（适合放进 watch 里）。
 * 返回值带 `cancel()`，组件卸载时自动取消。
 */
export function useDebounceFn(fn: () => void, ms: number = SEARCH_DEBOUNCE_MS): { run: () => void; cancel: () => void } {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cancel = () => {
        if (timer) clearTimeout(timer);
        timer = null;
    };
    const run = () => {
        cancel();
        timer = setTimeout(() => {
            timer = null;
            fn();
        }, ms);
    };
    if (getCurrentScope()) onScopeDispose(cancel);
    return { run, cancel };
}
