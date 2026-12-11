import { ref, shallowRef, type Ref } from 'vue';
import { ApiError } from '@/api/http';

export interface UseAsyncReturn<T> {
    data: Ref<T | null>;
    error: Ref<string | null>;
    /** 上一次请求的错误码, 页面可据此区分"没权限"和"加载失败" */
    errorCode: Ref<string | null>;
    loading: Ref<boolean>;
    run: (fn?: () => Promise<T>) => Promise<T | null>;
}

/**
 * 把"加载中/失败/成功"三态收进一个 composable。
 * 每次页面都要手写这三个 ref 太啰嗦, 而且很容易漏掉 loading 的复位。
 */
export function useAsync<T>(fn: () => Promise<T>): UseAsyncReturn<T> {
    const data = shallowRef<T | null>(null);
    const error = ref<string | null>(null);
    const errorCode = ref<string | null>(null);
    const loading = ref(false);
    /** 只有最后一次发起的请求可以写结果, 防止快速切换时旧响应覆盖新的 */
    let seq = 0;

    async function run(fnOverride?: () => Promise<T>): Promise<T | null> {
        const my = ++seq;
        loading.value = true;
        error.value = null;
        errorCode.value = null;
        try {
            const result = await (fnOverride ?? fn)();
            if (my !== seq) return null;
            data.value = result;
            return result;
        } catch (e) {
            if (my !== seq) return null;
            const message = e instanceof ApiError ? e.message : '加载失败了，请稍后再试';
            error.value = message;
            errorCode.value = e instanceof ApiError ? e.code : 'INTERNAL';
            return null;
        } finally {
            if (my === seq) loading.value = false;
        }
    }

    return { data, error, errorCode, loading, run };
}
