<script setup lang="ts">
import { onBeforeUnmount, onMounted } from 'vue';
import AppHeader from '@/components/layout/AppHeader.vue';
import SideMenu from '@/components/layout/SideMenu.vue';
import ToastHost from '@/components/ui/ToastHost.vue';
import BackgroundTaskHost from '@/components/ui/BackgroundTaskHost.vue';
import MusicPlayerDock from '@/components/chart/MusicPlayerDock.vue';
import { MOBILE_MEDIA_QUERY, useUiStore } from '@/stores/ui';
import { useAuthStore } from '@/stores/auth';
import { useMusicPlayerStore } from '@/stores/musicPlayer';

const ui = useUiStore();
const auth = useAuthStore();
const musicPlayer = useMusicPlayerStore();

// 判定口径与 store 同源（窄屏 或 触屏矮屏），别再各写一份
const MOBILE_QUERY = MOBILE_MEDIA_QUERY;
let mq: MediaQueryList | null = null;

function onViewportChange(e: MediaQueryListEvent | MediaQueryList): void {
    ui.setMobile(e.matches);
    // 切到窄屏时先把抽屉收起来, 否则一进页面就被菜单糊住
    if (e.matches) ui.closeSidebar();
}

onMounted(() => {
    mq = window.matchMedia(MOBILE_QUERY);
    onViewportChange(mq);
    mq.addEventListener('change', onViewportChange);
    // 启动就问一次"我是谁", 路由守卫也会等它
    void auth.ensureLoaded();
});

onBeforeUnmount(() => mq?.removeEventListener('change', onViewportChange));
</script>

<template>
    <AppHeader />

    <div class="shell">
        <SideMenu />
        <main class="main" :class="{ 'has-player': musicPlayer.hasTracks }">
            <RouterView v-slot="{ Component, route }">
                <!-- 页面切换立即生效（不做 out-in 退场等待）：先换上新页面，数据由各页 onMounted 再请求；
                     同页面换 query 不重挂载 -->
                <component :is="Component" :key="route.path" />
            </RouterView>
        </main>
    </div>

    <ToastHost />
    <BackgroundTaskHost />
    <MusicPlayerDock />
</template>

<style scoped>
.shell {
    display: flex;
    align-items: stretch;
    /* dvh：iOS 地址栏收起/展开时 100vh 会比可视区高出一截，页面每次都要多滚一下 */
    min-height: calc(100vh - var(--header-h));
    min-height: calc(100dvh - var(--header-h));
}

.main {
    flex: 1;
    min-width: 0;
}
/* 底部音频播放器出现时给页面留出空间，别挡住最后一段内容 */
.main.has-player { padding-bottom: 92px; }
@media (max-width: 900px) {
    .main.has-player { padding-bottom: 150px; }
}
</style>
