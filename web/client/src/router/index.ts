import { createRouter, createWebHistory, type RouteLocationRaw, type RouteRecordRaw } from 'vue-router';
import { useAuthStore } from '@/stores/auth';
import { ROLE_RANK, type Role } from '@/types/api';
import { trackPageView } from '@/api/usage';

/*
 * 页面组件全部**静态导入**（不再用 `() => import(...)` 懒加载）。
 *
 * 懒加载的代价是每次点导航链接都要先等这个页面的 JS chunk 下载完，路由才会切换 ——
 * 网络慢一点（或部署后旧 chunk 已不存在）时表现就是「点了没反应 / 页面切不过去 / 切换延迟」。
 * 静态导入后页面切换是同步的：**先切到新页面，再由各页的 onMounted 去请求数据刷新内容**，
 * 不会再出现「先请求数据（组件/接口）再切换页面」的等待。打包后体积靠服务端 gzip 压住。
 */
import HomeView from '@/views/HomeView.vue';
import LoginView from '@/views/LoginView.vue';
import RegisterView from '@/views/RegisterView.vue';
import ProfileView from '@/views/ProfileView.vue';
import UserProfileView from '@/views/UserProfileView.vue';
import DeckBuilderView from '@/views/account/DeckBuilderView.vue';
import CreditsView from '@/views/CreditsView.vue';
import NotificationView from '@/views/NotificationView.vue';
import PuzzleView from '@/views/game/PuzzleView.vue';
import AnnouncementView from '@/views/game/AnnouncementView.vue';
import ChartBrowseView from '@/views/game/ChartBrowseView.vue';
import ChartDetailView from '@/views/game/ChartDetailView.vue';
import QueryView from '@/views/game/QueryView.vue';
import CutoffView from '@/views/game/CutoffView.vue';
import CommunitySearchView from '@/views/community/CommunitySearchView.vue';
import FriendView from '@/views/community/FriendView.vue';
import StationView from '@/views/community/StationView.vue';
import ForumIndexView from '@/views/community/ForumIndexView.vue';
import ForumEditorView from '@/views/community/ForumEditorView.vue';
import ForumBoardView from '@/views/community/ForumBoardView.vue';
import ForumPostView from '@/views/community/ForumPostView.vue';
import CustomChartListView from '@/views/selfmade/CustomChartListView.vue';
import CustomChartCreateView from '@/views/selfmade/CustomChartCreateView.vue';
import ChartEditorView from '@/views/selfmade/ChartEditorView.vue';
import CustomChartDetailView from '@/views/selfmade/CustomChartDetailView.vue';
import AdminUsersView from '@/views/admin/AdminUsersView.vue';
import AdminNoticesView from '@/views/admin/AdminNoticesView.vue';
import AdminSensitiveWordsView from '@/views/admin/AdminSensitiveWordsView.vue';
import AdminAuditView from '@/views/admin/AdminAuditView.vue';
import AdminUsageView from '@/views/admin/AdminUsageView.vue';
import ForbiddenView from '@/views/ForbiddenView.vue';
import NotFoundView from '@/views/NotFoundView.vue';

/**
 * 路由表。meta 里的 requiresAuth / minRole 由下面的守卫统一处理 ——
 * 页面组件里不用再写一遍权限判断。后端仍然会独立校验一次(前端守卫只是体验, 不是安全边界)。
 */
const routes: RouteRecordRaw[] = [
    { path: '/', name: 'home', component: HomeView, meta: { title: '主页' } },

    { path: '/login', name: 'login', component: LoginView, meta: { title: '登录', guestOnly: true } },
    { path: '/register', name: 'register', component: RegisterView, meta: { title: '注册', guestOnly: true } },
    { path: '/profile', name: 'profile', component: ProfileView, meta: { title: '我的账号', requiresAuth: true } },
    { path: '/u/:id', name: 'user-profile', component: UserProfileView, meta: { title: '用户资料' } },
    // 组卡器：拿导入的卡库算综合力与活动收益，计算全在浏览器里
    { path: '/deck', name: 'deck', component: DeckBuilderView, meta: { title: '组卡', requiresAuth: true } },
    // 关联与鸣谢：数据/素材/算法都来自别人，公开列出出处
    { path: '/credits', name: 'credits', component: CreditsView, meta: { title: '关联与鸣谢' } },

    // 通知（被艾特 / 被回复）。⚠ 与 /game/notice 的「公告」是两回事
    {
        path: '/notifications',
        name: 'notifications',
        component: NotificationView,
        meta: { title: '通知', requiresAuth: true },
    },
    // 华容道：以曲绘为底的滑块拼图，不需要登录
    { path: '/game/puzzle', name: 'puzzle', component: PuzzleView, meta: { title: '华容道' } },

    { path: '/game/notice', name: 'game-notice', component: AnnouncementView, meta: { title: '公告' } },
    { path: '/game/chart', name: 'game-chart', component: ChartBrowseView, meta: { title: '谱面' } },
    { path: '/game/chart/:musicId', name: 'game-chart-detail', component: ChartDetailView, meta: { title: '曲目详情' } },
    { path: '/game/query', name: 'game-query', component: QueryView, meta: { title: '查询' } },
    { path: '/game/cutoff', name: 'game-cutoff', component: CutoffView, meta: { title: '榜线' } },

    { path: '/community/search', name: 'community-search', component: CommunitySearchView, meta: { title: '社区搜索' } },
    { path: '/community/friend', name: 'community-friend', component: FriendView, meta: { title: '交友平台' } },
    { path: '/community/station', name: 'community-station', component: StationView, meta: { title: '车站' } },

    { path: '/community/forum', name: 'forum-index', component: ForumIndexView, meta: { title: '论坛' } },
    { path: '/community/forum/new', name: 'forum-new', component: ForumEditorView, meta: { title: '发帖', requiresAuth: true } },
    { path: '/community/forum/edit/:id', name: 'forum-edit', component: ForumEditorView, meta: { title: '编辑帖子', requiresAuth: true } },
    { path: '/community/forum/board/:slug', name: 'forum-board', component: ForumBoardView, meta: { title: '板块' } },
    { path: '/community/forum/post/:id', name: 'forum-post', component: ForumPostView, meta: { title: '帖子' } },

    // 自制谱: 列表 / 新建 / 编辑器 / 详情(编辑器放前面, 免得被 :id 吃掉)
    { path: '/community/selfmade', name: 'selfmade-list', component: CustomChartListView, meta: { title: '自制谱' } },
    { path: '/community/selfmade/new', name: 'selfmade-new', component: CustomChartCreateView, meta: { title: '制作自制谱', requiresAuth: true } },
    { path: '/community/selfmade/:id/edit', name: 'selfmade-edit', component: ChartEditorView, meta: { title: '谱面编辑器', requiresAuth: true } },
    { path: '/community/selfmade/:id', name: 'selfmade-detail', component: CustomChartDetailView, meta: { title: '自制谱详情' } },

    { path: '/admin', redirect: '/admin/users' },
    { path: '/admin/users', name: 'admin-users', component: AdminUsersView, meta: { title: '账号管理', minRole: 'admin_low' } },
    { path: '/admin/notices', name: 'admin-notices', component: AdminNoticesView, meta: { title: '网页公告', minRole: 'admin_low' } },
    { path: '/admin/sensitive-words', name: 'admin-sensitive-words', component: AdminSensitiveWordsView, meta: { title: '敏感词库', minRole: 'admin_high' } },
    { path: '/admin/audit', name: 'admin-audit', component: AdminAuditView, meta: { title: '审计日志', minRole: 'admin_low' } },
    // 网页数据: 按请求次数看各页面与功能的使用情况, 仅超级管理员可进入
    { path: '/admin/usage', name: 'admin-usage', component: AdminUsageView, meta: { title: '网页数据', minRole: 'admin_high' } },

    { path: '/403', name: 'forbidden', component: ForbiddenView, meta: { title: '无权访问' } },
    { path: '/:pathMatch(.*)*', name: 'not-found', component: NotFoundView, meta: { title: '页面不存在' } },
];

export const router = createRouter({
    history: createWebHistory(),
    routes,
    scrollBehavior(to, from, saved) {
        // 带锚点的（通知点进来就是 `…/post/12#comment-99`）交给浏览器定位。
        // 帖子正文是异步加载的，这一下多半落空 —— 真正兜住的是 ForumPostView 里
        // 加载完之后自己滚一次，这里只是别抢在它前面跳到顶部。
        if (to.hash) return { el: to.hash, behavior: 'auto' };
        if (saved) return saved;
        // 同一页面内换 query(如论坛翻页)不跳回顶部
        if (to.path === from.path) return {};
        return { top: 0 };
    },
});

router.beforeEach(to => {
    const auth = useAuthStore();

    const check = (): boolean | RouteLocationRaw => {
        if (to.meta.guestOnly && auth.isLoggedIn) return { path: '/' };

        if (to.meta.requiresAuth && !auth.isLoggedIn) {
            return { path: '/login', query: { next: to.fullPath } };
        }

        const minRole = to.meta.minRole as Role | undefined;
        if (minRole) {
            if (!auth.isLoggedIn) return { path: '/login', query: { next: to.fullPath } };
            if (ROLE_RANK[auth.user!.role] < ROLE_RANK[minRole]) return { path: '/403' };
        }

        return true;
    };

    // 必须知道登录角色才能决定去向的（登录/注册页、管理后台）：等登录态就绪再放行
    if (to.meta.guestOnly || to.meta.minRole) {
        return auth.ready ? check() : auth.ensureLoaded().then(check);
    }

    if (auth.ready) return check();

    // 登录态还在后台请求中：**不阻塞页面切换**——先把页面切过去，内容立即可见，
    // 登录态由 /api/auth/me 回来后再刷新顶栏/侧栏/页面里依赖用户的部分。
    void auth.ensureLoaded();
    if (to.meta.requiresAuth) {
        // 需要登录的页面：若后台确认其实没登录，再补一次跳登录页（页面本身不白等）
        void auth.ensureLoaded().then(() => {
            if (auth.isLoggedIn) return;
            const cur = router.currentRoute.value;
            if (cur.matched.some(r => r.meta.requiresAuth)) {
                void router.replace({ path: '/login', query: { next: cur.fullPath } });
            }
        });
    }
    return true;
});

router.afterEach(to => {
    const title = to.meta.title as string | undefined;
    document.title = title ? `${title} · Tomori偷摸零平台` : 'Tomori偷摸零平台';
    // 页面访问统计: 用路由名(稳定标识, 不含具体 ID/查询串)上报，游客也计
    if (typeof to.name === 'string' && to.name !== 'not-found') trackPageView(to.name);
});
