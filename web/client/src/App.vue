<script setup lang="ts">
import { onBeforeUnmount, onMounted } from 'vue';
import AppHeader from '@/components/layout/AppHeader.vue';
import SideMenu from '@/components/layout/SideMenu.vue';
import ToastHost from '@/components/ui/ToastHost.vue';
import { MOBILE_MEDIA_QUERY, useUiStore } from '@/stores/ui';
import { useAuthStore } from '@/stores/auth';

const ui = useUiStore();
const auth = useAuthStore();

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
        <main class="main">
            <RouterView v-slot="{ Component, route }">
                <!-- 换页面时给个淡入, 让切换有"发生了"的感觉; 同页面换 query 不重挂载 -->
                <Transition name="fade" mode="out-in">
                    <component :is="Component" :key="route.path" />
                </Transition>
            </RouterView>
        </main>
    </div>

    <ToastHost />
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
</style>
