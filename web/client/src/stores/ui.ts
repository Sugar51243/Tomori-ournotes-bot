import { defineStore } from 'pinia';
import { ref, watch } from 'vue';

const THEME_KEY = 'tomori-theme';
const SIDEBAR_KEY = 'tomori-sidebar-open';

/**
 * 「移动端布局」的判定口径（App.vue 也用它监听）。
 *
 * 不只是看宽度：**横屏手机**宽度轻松超过 900px（932×430），按桌面布局摆一条 232px 的常驻侧栏，
 * 只剩 ~700px 高，编辑器/播放器这类页面基本没法用。所以触屏 + 矮屏也算移动端。
 * 用 `pointer: coarse`（主指针）而不是 `any-pointer`，免得触摸笔记本被误判。
 * CSS 里的断点约定见 styles/tokens.css。
 */
export const MOBILE_MEDIA_QUERY = '(max-width: 900px), ((pointer: coarse) and (max-height: 560px))';

/**
 * 界面状态: 侧边栏开合、主题。都持久化到 localStorage ——
 * 刷新一下侧边栏缩回去、主题跳回深色, 是很烦人的体验。
 */
export const useUiStore = defineStore('ui', () => {
    const sidebarOpen = ref(readBool(SIDEBAR_KEY, true));
    /** 移动端是抽屉, 打开时压一层遮罩; 桌面端是常驻栏 */
    const isMobile = ref(typeof window !== 'undefined' ? window.matchMedia(MOBILE_MEDIA_QUERY).matches : false);
    const theme = ref<'dark' | 'light'>(
        (typeof document !== 'undefined' && (document.documentElement.dataset.theme as 'dark' | 'light')) || 'dark'
    );

    function readBool(key: string, fallback: boolean): boolean {
        try {
            const v = localStorage.getItem(key);
            return v === null ? fallback : v === '1';
        } catch {
            return fallback;
        }
    }

    watch(sidebarOpen, v => {
        try {
            localStorage.setItem(SIDEBAR_KEY, v ? '1' : '0');
        } catch {
            /* 隐私模式下写不了, 忽略 */
        }
    });

    watch(theme, v => {
        if (typeof document !== 'undefined') document.documentElement.dataset.theme = v;
        try {
            localStorage.setItem(THEME_KEY, v);
        } catch {
            /* 同上 */
        }
    });

    function toggleSidebar(): void {
        sidebarOpen.value = !sidebarOpen.value;
    }

    function closeSidebar(): void {
        // 桌面端"关闭"是指收起成图标条, 移动端才是真的隐藏
        sidebarOpen.value = false;
    }

    function openSidebar(): void {
        sidebarOpen.value = true;
    }

    function toggleTheme(): void {
        theme.value = theme.value === 'dark' ? 'light' : 'dark';
    }

    function setMobile(v: boolean): void {
        isMobile.value = v;
    }

    return { sidebarOpen, isMobile, theme, toggleSidebar, closeSidebar, openSidebar, toggleTheme, setMobile };
});
