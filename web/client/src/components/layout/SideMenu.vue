<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { useUiStore } from '@/stores/ui';
import { useScrollLock } from '@/composables/useScrollLock';
import { useAuthStore } from '@/stores/auth';
import { navForRole, matchNavKey, groupOfNavKey, type NavItem } from '@/router/nav';
import NavIcon from './NavIcon.vue';

/**
 * 侧边菜单。宽屏是常驻栏(可收起), 窄屏是覆盖式抽屉。
 * 分组展开状态跟着当前路由走 —— 进到"榜线"时"游戏信息"自动展开, 不用用户再点一次。
 */
const route = useRoute();
const ui = useUiStore();
const auth = useAuthStore();

const items = computed<NavItem[]>(() => navForRole(auth.user?.role ?? null));

// 抽屉打开时锁住背景滚动（手机上手指在抽屉上滑，会把背后的页面一起滚走）
useScrollLock(() => ui.isMobile && ui.sidebarOpen);
const activeKey = computed(() => matchNavKey(route.path));

const expanded = ref<Set<string>>(new Set());
watch(
    () => activeKey.value,
    key => {
        const group = groupOfNavKey(key);
        if (group) expanded.value = new Set([...expanded.value, group]);
    },
    { immediate: true }
);

function toggleGroup(key: string): void {
    const next = new Set(expanded.value);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    expanded.value = next;
}

/** 窄屏点完就收起抽屉, 免得挡住内容 */
function onNavigate(): void {
    if (ui.isMobile) ui.closeSidebar();
}

function isGroupOpen(item: NavItem): boolean {
    return expanded.value.has(item.key);
}

function childActive(item: NavItem): boolean {
    return !!item.to && (route.path === item.to || (item.to !== '/' && route.path.startsWith(`${item.to}/`)));
}
</script>

<template>
    <!-- 窄屏抽屉的遮罩 -->
    <Transition name="fade">
        <div v-if="ui.isMobile && ui.sidebarOpen" class="scrim" @click="ui.closeSidebar()" />
    </Transition>

    <aside class="side" :class="{ open: ui.sidebarOpen, mobile: ui.isMobile }">
        <nav class="nav">
            <template v-for="item in items" :key="item.key">
                <!-- 无子项: 直接是个链接 -->
                <RouterLink v-if="!item.children && item.to" :to="item.to" class="entry" :class="{ on: activeKey === item.key }" @click="onNavigate">
                    <NavIcon :name="item.icon ?? 'info'" :size="17" />
                    <span>{{ item.label }}</span>
                </RouterLink>

                <!-- 有子项: 可折叠分组 -->
                <div v-else class="group">
                    <button class="entry group-head" :class="{ on: isGroupOpen(item) }" :aria-expanded="isGroupOpen(item)" @click="toggleGroup(item.key)">
                        <NavIcon :name="item.icon ?? 'info'" :size="17" />
                        <span class="grow">{{ item.label }}</span>
                        <NavIcon name="chevron" :size="14" class="arrow" :class="{ down: isGroupOpen(item) }" />
                    </button>

                    <div v-show="isGroupOpen(item)" class="children">
                        <RouterLink v-for="child in item.children" :key="child.key" :to="child.to!" class="child" :class="{ on: childActive(child) }" @click="onNavigate">
                            <span class="dot" aria-hidden="true" />
                            {{ child.label }}
                        </RouterLink>
                    </div>
                </div>
            </template>
        </nav>

        <div class="foot">
            <RouterLink to="/game/notice" class="foot-link" @click="onNavigate">游戏公告</RouterLink>
            <span class="sep">·</span>
            <a href="https://bdon.moe" target="_blank" rel="noopener noreferrer" class="foot-link">
                数据来源 bdon.moe
            </a>        </div>
    </aside>
</template>

<style scoped>
.side {
    width: var(--sidebar-w);
    flex: none;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    gap: var(--space-4);
    padding: var(--space-4) var(--space-3);
    border-right: 1px solid var(--border);
    background: var(--bg-elev-1);
    overflow-y: auto;
    transition: width var(--transition), transform var(--transition), opacity var(--transition);
}

/* 宽屏收起: 整个栏滑走, 内容区占满 —— 比留一条图标条更好懂 */
.side:not(.open):not(.mobile) {
    width: 0;
    padding-left: 0;
    padding-right: 0;
    border-right-color: transparent;
    opacity: 0;
    overflow: hidden;
}

.side.mobile {
    position: fixed;
    top: var(--header-h);
    bottom: 0;
    left: 0;
    z-index: var(--z-sidebar);
    box-shadow: var(--shadow-lg);
    /* 手势条会盖住底部的「游戏公告 / bdon.moe」，把安全区让出来 */
    padding-bottom: calc(var(--space-4) + env(safe-area-inset-bottom));
    padding-left: calc(var(--space-3) + env(safe-area-inset-left));
}
.side.mobile:not(.open) { transform: translateX(-100%); }

.scrim {
    position: fixed;
    inset: var(--header-h) 0 0 0;
    z-index: calc(var(--z-sidebar) - 1);
    background: var(--bg-overlay);
}

.nav { display: flex; flex-direction: column; gap: 2px; }

.entry {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    width: 100%;
    padding: var(--space-2) var(--space-3);
    border: 0;
    border-radius: var(--radius);
    background: none;
    color: var(--text-dim);
    font-size: var(--text-base);
    text-align: left;
    white-space: nowrap;
    transition: background var(--transition), color var(--transition);
}
.entry:hover { background: var(--bg-hover); color: var(--text); }
.entry.on { color: var(--accent); }
.entry.on > span { font-weight: 600; }

.group-head .grow { flex: 1; }
.arrow { transition: transform var(--transition); }
.arrow.down { transform: rotate(90deg); }

.children {
    display: flex;
    flex-direction: column;
    gap: 1px;
    margin: 2px 0 var(--space-2) calc(var(--space-3) + 17px);
    padding-left: var(--space-3);
    border-left: 1px solid var(--border);
}

.child {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    padding: 6px var(--space-2);
    border-radius: var(--radius-sm);
    color: var(--text-dim);
    font-size: var(--text-sm);
    white-space: nowrap;
    transition: background var(--transition), color var(--transition);
}
.child:hover { background: var(--bg-hover); color: var(--text); }
.child.on { color: var(--accent); font-weight: 600; background: var(--accent-soft); }

.dot {
    width: 5px;
    height: 5px;
    flex: none;
    border-radius: 50%;
    background: currentColor;
    opacity: 0.5;
}
.child.on .dot { opacity: 1; }

.foot {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-2) var(--space-3) 0;
    border-top: 1px solid var(--border-subtle);
    font-size: var(--text-xs);
    color: var(--text-mute);
}
.foot-link { color: var(--text-mute); }
.foot-link:hover { color: var(--accent-2); }
.sep { opacity: 0.5; }
</style>
