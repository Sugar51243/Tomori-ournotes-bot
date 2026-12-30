/**
 * 网页数据统计的「名称表」与接口归类。
 *
 *  - 页面: 前端路由切换时上报 route.name（见 client/src/api/usage.ts），
 *    这里的 PAGE_LABELS 负责把路由名翻成管理后台显示的中文名。
 *    新增页面忘了登记也不会丢数据，表里会用原始路由名兜底显示。
 *  - 接口: 服务端中间件按 /api 路径前缀归到某个功能键（API_LABELS）。
 *    归类之外的基础性/内部请求（健康检查、机器人专用接口、头像静态文件、统计自身）
 *    直接不计入，免得噪声盖住真实的功能使用情况。
 */

export const PAGE_LABELS: Record<string, string> = {
    home: '主页',
    login: '登录',
    register: '注册',
    profile: '我的账号',
    'user-profile': '用户资料',
    deck: '组卡',
    credits: '关联与鸣谢',
    notifications: '通知',
    puzzle: '华容道',
    'game-notice': '公告',
    'game-chart': '谱面',
    'game-chart-detail': '曲目详情',
    'game-query': '查询',
    'game-cutoff': '榜线',
    'community-search': '社区搜索',
    'community-friend': '交友平台',
    'community-station': '车站',
    'forum-index': '论坛',
    'forum-new': '发帖',
    'forum-edit': '编辑帖子',
    'forum-board': '板块',
    'forum-post': '帖子',
    'selfmade-list': '自制谱',
    'selfmade-new': '制作自制谱',
    'selfmade-edit': '谱面编辑器',
    'selfmade-detail': '自制谱详情',
    'admin-users': '账号管理',
    'admin-notices': '网页公告',
    'admin-sensitive-words': '敏感词库',
    'admin-audit': '审计日志',
    'admin-usage': '网页数据',
    forbidden: '无权访问',
};

export const API_LABELS: Record<string, string> = {
    auth: '登录与注册',
    profile: '个人账号与资料',
    announcements: '公告',
    notifications: '通知',
    chat: '查询',
    cutoff: '榜线',
    friend: '交友平台',
    station: '车站',
    forum: '论坛',
    search: '社区搜索',
    charts: '谱面与播放',
    selfmade: '自制谱',
    puzzles: '华容道',
    accounts: '账号包导入与组卡',
    'deck-exact': '精确组卡 / 最大出分',
    admin: '管理后台',
    other: '其他接口',
};

export function pageLabel(name: string): string {
    return PAGE_LABELS[name] ?? name;
}

export function apiLabel(name: string): string {
    return API_LABELS[name] ?? name;
}

/**
 * 把完整的 /api 请求路径归到一个功能键; 返回 null 表示不计入统计。
 * 入参是「挂载前缀 + 路径」(例如 /api/forum/media/xxx)。
 */
export function classifyApiPath(fullPath: string): string | null {
    let p = fullPath;
    if (p === '/api') p = '/';
    else if (p.startsWith('/api/')) p = p.slice(4);

    // ---- 不计入：系统自检 / bot 内部 / 统计自身 / 头像静态文件 ----
    if (p === '/health' || p.startsWith('/health/')) return null;
    if (p === '/bot' || p.startsWith('/bot/')) return null;
    if (p === '/usage' || p.startsWith('/usage/')) return null;
    if (p === '/admin/usage' || p.startsWith('/admin/usage/')) return null;
    if (p === '/avatars' || p.startsWith('/avatars/')) return null;

    // ---- 细分：谱面 vs 自制谱；账号包 vs 精确组卡 ----
    if (p === '/charts/custom' || p.startsWith('/charts/custom/')) return 'selfmade';
    if (p === '/charts' || p.startsWith('/charts/')) return 'charts';
    if (
        p.startsWith('/game-accounts/deck-') ||
        p === '/game-accounts/live-score-kit' ||
        p.startsWith('/game-accounts/live-score-kit/')
    ) {
        return 'deck-exact';
    }
    if (p === '/game-accounts' || p.startsWith('/game-accounts/')) return 'accounts';

    // ---- 其余一级模块 ----
    if (p.startsWith('/announcements') || p.startsWith('/notices')) return 'announcements';
    if (p.startsWith('/auth')) return 'auth';
    if (p.startsWith('/profile')) return 'profile';
    if (p.startsWith('/notifications')) return 'notifications';
    if (p.startsWith('/chat')) return 'chat';
    if (p.startsWith('/cutoff')) return 'cutoff';
    if (p.startsWith('/friend')) return 'friend';
    if (p.startsWith('/station')) return 'station';
    if (p.startsWith('/forum')) return 'forum';
    if (p.startsWith('/search')) return 'search';
    if (p.startsWith('/puzzles')) return 'puzzles';
    if (p.startsWith('/admin')) return 'admin';

    return 'other';
}
