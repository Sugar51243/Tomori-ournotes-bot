<script setup lang="ts">
import { useUiStore } from '@/stores/ui';
import AccountMenu from './AccountMenu.vue';
import NavIcon from './NavIcon.vue';
import NotificationBell from './NotificationBell.vue';

/**
 * 顶部标题栏。
 * 左: 菜单按钮(开合侧边栏) + 站名; 右: 主题切换 + 账号入口。
 * 站名点击回主页 —— 这是所有网站都有的肌肉记忆。
 */
const ui = useUiStore();
</script>

<template>
    <header class="header">
        <div class="left">
            <button class="icon-btn" :aria-expanded="ui.sidebarOpen" aria-label="打开/收起菜单" @click="ui.toggleSidebar()">
                <NavIcon :name="ui.sidebarOpen && ui.isMobile ? 'close' : 'menu'" :size="20" />
            </button>

            <RouterLink to="/" class="brand">
                <span class="logo" aria-hidden="true">T</span>
                <span class="title">Tomori偷摸零平台</span>
            </RouterLink>
        </div>

        <div class="right">
            <NotificationBell />
            <button class="icon-btn" :aria-label="ui.theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'" @click="ui.toggleTheme()">
                <NavIcon :name="ui.theme === 'dark' ? 'sun' : 'moon'" :size="18" />
            </button>
            <AccountMenu />
        </div>
    </header>
</template>

<style scoped>
.header {
    position: sticky;
    top: 0;
    z-index: var(--z-header);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-4);
    height: var(--header-h);
    /* 横屏刘海机上菜单键会被刘海盖住（index.html 开了 viewport-fit=cover，安全区要自己让） */
    padding: 0 max(var(--space-4), env(safe-area-inset-right)) 0 max(var(--space-4), env(safe-area-inset-left));
    background: color-mix(in srgb, var(--bg-elev-1) 88%, transparent);
    backdrop-filter: blur(12px);
    border-bottom: 1px solid var(--border);
}

.left { display: flex; align-items: center; gap: var(--space-2); min-width: 0; }
.right { display: flex; align-items: center; gap: var(--space-2); }

.icon-btn {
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
.icon-btn:hover { background: var(--bg-hover); color: var(--text); }

.brand {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    min-width: 0;
    color: var(--text);
}
.brand:hover { color: var(--text); }

.logo {
    display: grid;
    place-items: center;
    width: 28px;
    height: 28px;
    flex: none;
    border-radius: 9px;
    background: linear-gradient(135deg, var(--accent), var(--accent-3));
    color: #fff;
    font-weight: 800;
    font-size: 16px;
    line-height: 1;
    box-shadow: var(--shadow-sm);
}

.title {
    font-size: var(--text-md);
    font-weight: 700;
    letter-spacing: 0.2px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

/* 触屏：菜单/主题两个图标按钮挨得近，34px 手指很容易按错 */
@media (pointer: coarse) {
    .icon-btn { width: 42px; height: 42px; }
}

@media (max-width: 560px) {
    .title { font-size: var(--text-base); }
}
</style>
