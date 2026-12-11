import { computed, ref } from 'vue';
import { defineStore } from 'pinia';
import { notificationApi } from '@/api/notification';
import { ApiError } from '@/api/http';
import { useAuthStore } from './auth';

/**
 * 未读数（顶栏红点）的唯一来源。
 *
 * 放在 store 而不是某个组件里：铃铛在**每一个页面**上，路由一切换组件就重建，
 * 记在组件里等于每次跳页都重新拉一遍。
 *
 * 轮询口径（照着 StationView 那套静默刷新改的，另外补了三条）：
 * - 只登录后才轮；没登录连请求都不发。
 * - **页面在后台时不轮**：切到别的标签页还每秒打接口纯属浪费，
 *   切回来时（visibilitychange）立刻补一次，红点不会滞后。
 * - **吞掉鉴权错误**：登录过期是全局该处理的事，不该由一个轮询器冒泡到界面上
 *   （客户端没有全局 401 拦截器，这里不吞就是一串报错）。
 */

const POLL_MS = 45_000;

export const useNotificationStore = defineStore('notification', () => {
    const auth = useAuthStore();
    const unread = ref(0);
    /** 拉取中（首次进页面时别让红点闪一下没有→有） */
    const loading = ref(false);
    const hasUnread = computed(() => unread.value > 0);

    let timer: ReturnType<typeof setInterval> | null = null;
    let started = false;

    async function refresh(): Promise<void> {
        if (!auth.isLoggedIn) {
            unread.value = 0;
            return;
        }
        loading.value = true;
        try {
            const res = await notificationApi.unread();
            unread.value = res.unread;
        } catch (e) {
            // 登录过期交给别处处理，轮询器自己安静点
            if (e instanceof ApiError && e.isAuthError) unread.value = 0;
        } finally {
            loading.value = false;
        }
    }

    function onVisibility(): void {
        if (!document.hidden) void refresh();
    }

    /** 顶栏挂载时调；重复调用无副作用 */
    function start(): void {
        if (started) return;
        started = true;
        void refresh();
        timer = setInterval(() => {
            if (!document.hidden) void refresh();
        }, POLL_MS);
        document.addEventListener('visibilitychange', onVisibility);
    }

    function stop(): void {
        started = false;
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
        document.removeEventListener('visibilitychange', onVisibility);
    }

    /** 读了之后本地直接把数减掉，不用等下一次轮询（点一条红点立刻变） */
    function markLocally(n: number): void {
        unread.value = Math.max(0, unread.value - n);
    }

    function clearLocal(): void {
        unread.value = 0;
    }

    return { unread, loading, hasUnread, refresh, start, stop, markLocally, clearLocal };
});
