<script setup lang="ts">
import { onBeforeUnmount, onMounted } from 'vue';
import { useNotificationStore } from '@/stores/notification';
import { useAuthStore } from '@/stores/auth';
import NavIcon from './NavIcon.vue';

/**
 * 顶栏的通知铃铛：有未读就挂个红点。
 *
 * 只负责显示和轮询的启停，未读数本身由 notification store 管
 * （铃铛在每个页面上都会重建，数记在组件里等于每次跳页都重拉）。
 */
const auth = useAuthStore();
const notifications = useNotificationStore();

onMounted(() => {
    if (auth.isLoggedIn) notifications.start();
});
onBeforeUnmount(() => notifications.stop());
</script>

<template>
    <RouterLink v-if="auth.isLoggedIn" to="/notifications" class="icon-btn" title="通知" aria-label="通知">
        <NavIcon name="bell" :size="18" />
        <!-- 点而不是数字：未读多起来数字会撑破这个圆圈，而"有没有新东西"才是要传达的 -->
        <span v-if="notifications.hasUnread" class="dot" aria-hidden="true" />
    </RouterLink>
</template>

<style scoped>
/* 与顶栏那个主题切换按钮同款（AppHeader 里的 .icon-btn），挨着放才不会一高一低 */
.icon-btn {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 34px;
    height: 34px;
    border: 0;
    border-radius: var(--radius);
    background: none;
    color: var(--text-dim);
    transition: background var(--transition), color var(--transition);
}
/* 触屏：顶栏三个图标按钮挨得近，34px 手指很容易按错 */
@media (pointer: coarse) {
    .icon-btn { width: 42px; height: 42px; }
}
.icon-btn:hover {
    background: var(--bg-hover);
    color: var(--text);
}

.dot {
    position: absolute;
    top: 5px;
    right: 5px;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--danger);
    box-shadow: 0 0 0 3px var(--danger-soft);
}
</style>
