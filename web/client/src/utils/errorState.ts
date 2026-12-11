import { ApiError } from '@/api/http';

/**
 * 把「加载失败」分成两种，交给 `StateBlock` 展示：
 *
 *  - `NOT_FOUND`：这东西**本来就不存在**（曲子下架了、帖子被删了、用户没这个 id）——
 *    这是**空态**，给重试按钮只会让人点一辈子都是同一个错。
 *  - 其它（网络/服务端）：**出错**，给重试。
 *
 * 以前"曲目详情""帖子""用户主页"都不认 NOT_FOUND，一律显示"加载失败 + 重试"。
 */
export function errorBlockOf(
    code: string | null | undefined,
    message: string | null | undefined,
    notFoundTitle = '内容不存在或已被删除'
): { state: 'empty' | 'error'; title: string; retryable: boolean } {
    if (code === 'NOT_FOUND') return { state: 'empty', title: message || notFoundTitle, retryable: false };
    return { state: 'error', title: message || '加载失败', retryable: true };
}

/** 从捕获的异常里取出错误码（非 ApiError 一律按未知错误处理） */
export function errorCodeOf(e: unknown): string | null {
    return e && typeof e === 'object' && 'code' in e ? String((e as ApiError).code) : null;
}

/** 网页 API 错误的默认文案：ApiError 用服务端 message，其它异常用调用方给的兜底 */
export function apiErrorMessage(e: unknown, fallback: string): string {
    return e instanceof ApiError ? e.message : fallback;
}
