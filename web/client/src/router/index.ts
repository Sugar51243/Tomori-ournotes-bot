import { createRouter, createWebHistory, type RouteRecordRaw } from 'vue-router';
import { useAuthStore } from '@/stores/auth';
import { ROLE_RANK, type Role } from '@/types/api';

/**
 * 路由表。meta 里的 requiresAuth / minRole 由下面的守卫统一处理 ——
 * 页面组件里不用再写一遍权限判断。后端仍然会独立校验一次(前端守卫只是体验, 不是安全边界)。
 */
const routes: RouteRecordRaw[] = [
    { path: '/', name: 'home', component: () => import('@/views/HomeView.vue'), meta: { title: '主页' } },

    { path: '/login', name: 'login', component: () => import('@/views/LoginView.vue'), meta: { title: '登录', guestOnly: true } },
    { path: '/register', name: 'register', component: () => import('@/views/RegisterView.vue'), meta: { title: '注册', guestOnly: true } },
    { path: '/profile', name: 'profile', component: () => import('@/views/ProfileView.vue'), meta: { title: '我的账号', requiresAuth: true } },
    { path: '/u/:id', name: 'user-profile', component: () => import('@/views/UserProfileView.vue'), meta: { title: '用户资料' } },
    // 组卡器：拿导入的卡库算综合力与活动收益，计算全在浏览器里
    { path: '/deck', name: 'deck', component: () => import('@/views/account/DeckBuilderView.vue'), meta: { title: '组卡', requiresAuth: true } },
    // 关联与鸣谢：数据/素材/算法都来自别人，公开列出出处
    { path: '/credits', name: 'credits', component: () => import('@/views/CreditsView.vue'), meta: { title: '关联与鸣谢' } },

    // 通知（被艾特 / 被回复）。⚠ 与 /game/notice 的「公告」是两回事
    {
        path: '/notifications',
        name: 'notifications',
        component: () => import('@/views/NotificationView.vue'),
        meta: { title: '通知', requiresAuth: true },
    },
    // 华容道：以曲绘为底的滑块拼图，不需要登录
    { path: '/game/puzzle', name: 'puzzle', component: () => import('@/views/game/PuzzleView.vue'), meta: { title: '华容道' } },

    { path: '/game/notice', name: 'game-notice', component: () => import('@/views/game/AnnouncementView.vue'), meta: { title: '公告' } },
    { path: '/game/chart', name: 'game-chart', component: () => import('@/views/game/ChartBrowseView.vue'), meta: { title: '谱面' } },
    { path: '/game/chart/:musicId', name: 'game-chart-detail', component: () => import('@/views/game/ChartDetailView.vue'), meta: { title: '曲目详情' } },
    { path: '/game/query', name: 'game-query', component: () => import('@/views/game/QueryView.vue'), meta: { title: '查询' } },
    { path: '/game/cutoff', name: 'game-cutoff', component: () => import('@/views/game/CutoffView.vue'), meta: { title: '榜线' } },

    { path: '/community/search', name: 'community-search', component: () => import('@/views/community/CommunitySearchView.vue'), meta: { title: '社区搜索' } },
    { path: '/community/friend', name: 'community-friend', component: () => import('@/views/community/FriendView.vue'), meta: { title: '交友平台' } },
    { path: '/community/station', name: 'community-station', component: () => import('@/views/community/StationView.vue'), meta: { title: '车站' } },

    { path: '/community/forum', name: 'forum-index', component: () => import('@/views/community/ForumIndexView.vue'), meta: { title: '论坛' } },
    { path: '/community/forum/new', name: 'forum-new', component: () => import('@/views/community/ForumEditorView.vue'), meta: { title: '发帖', requiresAuth: true } },
    { path: '/community/forum/edit/:id', name: 'forum-edit', component: () => import('@/views/community/ForumEditorView.vue'), meta: { title: '编辑帖子', requiresAuth: true } },
    { path: '/community/forum/board/:slug', name: 'forum-board', component: () => import('@/views/community/ForumBoardView.vue'), meta: { title: '板块' } },
    { path: '/community/forum/post/:id', name: 'forum-post', component: () => import('@/views/community/ForumPostView.vue'), meta: { title: '帖子' } },

    // 自制谱: 列表 / 新建 / 编辑器 / 详情(编辑器放前面, 免得被 :id 吃掉)
    { path: '/community/selfmade', name: 'selfmade-list', component: () => import('@/views/selfmade/CustomChartListView.vue'), meta: { title: '自制谱' } },
    { path: '/community/selfmade/new', name: 'selfmade-new', component: () => import('@/views/selfmade/CustomChartCreateView.vue'), meta: { title: '制作自制谱', requiresAuth: true } },
    { path: '/community/selfmade/:id/edit', name: 'selfmade-edit', component: () => import('@/views/selfmade/ChartEditorView.vue'), meta: { title: '谱面编辑器', requiresAuth: true } },
    { path: '/community/selfmade/:id', name: 'selfmade-detail', component: () => import('@/views/selfmade/CustomChartDetailView.vue'), meta: { title: '自制谱详情' } },

    { path: '/admin', redirect: '/admin/users' },
    { path: '/admin/users', name: 'admin-users', component: () => import('@/views/admin/AdminUsersView.vue'), meta: { title: '账号管理', minRole: 'admin_low' } },
    { path: '/admin/notices', name: 'admin-notices', component: () => import('@/views/admin/AdminNoticesView.vue'), meta: { title: '网页公告', minRole: 'admin_low' } },
    { path: '/admin/sensitive-words', name: 'admin-sensitive-words', component: () => import('@/views/admin/AdminSensitiveWordsView.vue'), meta: { title: '敏感词库', minRole: 'admin_high' } },
    { path: '/admin/audit', name: 'admin-audit', component: () => import('@/views/admin/AdminAuditView.vue'), meta: { title: '审计日志', minRole: 'admin_low' } },

    { path: '/403', name: 'forbidden', component: () => import('@/views/ForbiddenView.vue'), meta: { title: '无权访问' } },
    { path: '/:pathMatch(.*)*', name: 'not-found', component: () => import('@/views/NotFoundView.vue'), meta: { title: '页面不存在' } },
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

router.beforeEach(async to => {
    const auth = useAuthStore();
    await auth.ensureLoaded();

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
});

router.afterEach(to => {
    const title = to.meta.title as string | undefined;
    document.title = title ? `${title} · Tomori偷摸零平台` : 'Tomori偷摸零平台';
});
