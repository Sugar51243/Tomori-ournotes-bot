import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { authApi } from '@/api/auth';
import { resetAuthExpiredNotice } from '@/api/http';
import { ROLE_RANK, type PublicUser, type UserProfile } from '@/types/api';

/**
 * 登录态。令牌在 httpOnly Cookie 里, 前端拿不到也不需要 ——
 * 这里只缓存"当前是谁", 页面刷新时靠 GET /api/auth/me 重新问一次。
 */
export const useAuthStore = defineStore('auth', () => {
    const user = ref<PublicUser | null>(null);
    const allowRegister = ref(true);
    const inviteRequired = ref(false);
    const ready = ref(false);

    /** 并发调用 ensureLoaded 时共用同一个请求(应用启动时几个组件会同时问) */
    let inflight: Promise<void> | null = null;

    const isLoggedIn = computed(() => user.value !== null);
    const isAdmin = computed(() => (user.value ? ROLE_RANK[user.value.role] >= ROLE_RANK.admin_low : false));
    const isSuperAdmin = computed(() => user.value?.role === 'admin_high');
    /** 游客只能看, 登录后才能在社区里发布/评论/点赞 */
    const canInteract = computed(() => user.value !== null);

    function apply(u: PublicUser | null): void {
        user.value = u;
    }

    async function ensureLoaded(): Promise<void> {
        if (ready.value) return;
        inflight ??= authApi
            .me()
            .then(state => {
                user.value = state.user;
                allowRegister.value = state.allowRegister;
                inviteRequired.value = state.inviteRequired;
                ready.value = true;
            })
            .catch(() => {
                // 后端不可用时也要把应用放出来, 只是没有登录态
                user.value = null;
                ready.value = true;
            })
            .finally(() => {
                inflight = null;
            });
        return inflight;
    }

    /** 任何接口返回 401 时调用: 本地登录态已经失效, 清掉免得界面还在假装已登录 */
    function invalidate(): void {
        user.value = null;
        ready.value = true;
    }

    /**
     * 强制重新问一次 `/api/auth/me`。
     * 用于「服务端改了资料但客户端不知道」的场景 —— 比如用户在另一个标签页或
     * 绑定接口里改了 profile, 这里的缓存就旧了。
     */
    async function reload(): Promise<void> {
        ready.value = false;
        inflight = null;
        await ensureLoaded();
    }

    async function login(username: string, password: string): Promise<void> {
        const res = await authApi.login({ username, password });
        apply(res.user);
        ready.value = true;
        // 新的会话开始了：下次再失效时还要能触发"跳登录页"（见 api/http.ts）
        resetAuthExpiredNotice();
    }

    async function register(input: { username: string; nickname?: string; password: string; inviteCode?: string }): Promise<void> {
        const res = await authApi.register(input);
        apply(res.user);
        ready.value = true;
        resetAuthExpiredNotice();
    }

    async function logout(): Promise<void> {
        await authApi.logout().catch(() => undefined);
        apply(null);
    }

    async function updateProfile(input: { nickname?: string; avatarUrl?: string | null; profile?: UserProfile }): Promise<void> {
        const res = await authApi.updateProfile(input);
        apply(res.user);
    }

    /** 头像走单独的接口: 前端已经缩到 256px, 这里传的是 data URL */
    async function uploadAvatar(dataUrl: string): Promise<void> {
        const res = await authApi.uploadAvatar(dataUrl);
        apply(res.user);
    }

    async function removeAvatar(): Promise<void> {
        const res = await authApi.removeAvatar();
        apply(res.user);
    }

    /** 改密码后所有登录态都失效(包括当前这台), 所以直接把本地也清掉 */
    async function changePassword(oldPassword: string, newPassword: string): Promise<void> {
        await authApi.changePassword({ oldPassword, newPassword });
        apply(null);
    }

    return {
        user,
        allowRegister,
        inviteRequired,
        ready,
        isLoggedIn,
        isAdmin,
        isSuperAdmin,
        canInteract,
        ensureLoaded,
        invalidate,
        reload,
        login,
        register,
        logout,
        updateProfile,
        uploadAvatar,
        removeAvatar,
        changePassword,
    };
});
