import type { Role } from '@/types/api';
import { ROLE_RANK } from '@/types/api';

/**
 * 侧边菜单结构。**这里加一项, 侧边栏和移动端抽屉就都有了** ——
 * 新增版块时不用去改两处导航。
 */
export interface NavItem {
    key: string;
    label: string;
    /** 内联 SVG 的 path 数据(见 components/layout/NavIcon.vue) */
    icon?: string;
    to?: string;
    children?: NavItem[];
    /** 低于这个角色就不显示 */
    minRole?: Role;
}

export const NAV: NavItem[] = [
    { key: 'home', label: '主页', icon: 'home', to: '/' },
    { key: 'profile', label: 'Profile', icon: 'user', to: '/profile' },
    // 通知（被艾特 / 被回复）。⚠ 与「游戏信息 → 公告」是两回事，命名上刻意分开
    { key: 'notifications', label: '通知', icon: 'bell', to: '/notifications' },
    { key: 'deck', label: '组卡', icon: 'game', to: '/deck' },
    {
        key: 'game',
        label: '游戏信息',
        icon: 'game',
        children: [
            { key: 'notice', label: '公告', to: '/game/notice' },
            { key: 'chartbrowse', label: '谱面', to: '/game/chart' },
            { key: 'query', label: '查询', to: '/game/query' },
            { key: 'cutoff', label: '榜线', to: '/game/cutoff' },
            { key: 'puzzle', label: '华容道', to: '/game/puzzle' },
        ],
    },
    {
        key: 'community',
        label: '社区',
        icon: 'community',
        children: [
            { key: 'community-search', label: '搜索', to: '/community/search' },
            { key: 'friend', label: '交友平台', to: '/community/friend' },
            { key: 'station', label: '车站', to: '/community/station' },
            { key: 'selfmade', label: '自制谱', to: '/community/selfmade' },
            { key: 'forum', label: '论坛', to: '/community/forum' },
        ],
    },
    // 数据来源与算法出处。放在管理后台之前，作为「关于本站」性质的一项
    { key: 'credits', label: '关联与鸣谢', icon: 'info', to: '/credits' },
    {
        key: 'admin',
        label: '管理后台',
        icon: 'shield',
        minRole: 'admin_low',
        children: [
            { key: 'admin-users', label: '账号管理', to: '/admin/users' },
            { key: 'admin-notices', label: '网页公告', to: '/admin/notices' },
            { key: 'admin-audit', label: '审计日志', to: '/admin/audit' },
            // 网页数据只对高级(超级)管理员开放
            { key: 'admin-usage', label: '网页数据', to: '/admin/usage', minRole: 'admin_high' },
            // 敏感词库只对高级管理员开放, 这一项也跟着按角色隐藏
            { key: 'admin-sensitive-words', label: '敏感词库', to: '/admin/sensitive-words', minRole: 'admin_high' },
        ],
    },
];

/** 按当前角色过滤掉够不着的项(空的分组也一并去掉) */
export function navForRole(role: Role | null): NavItem[] {
    const rank = role ? ROLE_RANK[role] : 0;
    return NAV.map(item => {
        if (item.minRole && rank < ROLE_RANK[item.minRole]) return null;
        if (item.children) {
            const children = item.children.filter(c => !c.minRole || rank >= ROLE_RANK[c.minRole]);
            return children.length ? { ...item, children } : null;
        }
        return item;
    }).filter((i): i is NavItem => i !== null);
}

/** 某个路径属于导航里的哪一项(用于高亮) */
export function matchNavKey(path: string): string | undefined {
    for (const item of NAV) {
        if (item.to && (path === item.to || (item.to !== '/' && path.startsWith(item.to)))) return item.key;
        for (const child of item.children ?? []) {
            if (child.to && (path === child.to || path.startsWith(`${child.to}/`))) return child.key;
        }
    }
    // 论坛的帖子详情页不在导航里, 但要高亮到论坛
    if (path.startsWith('/community/forum')) return 'forum';
    if (path.startsWith('/u/')) return 'profile';
    return undefined;
}

/** 高亮项所属的分组(用于自动展开) */
export function groupOfNavKey(key: string | undefined): string | undefined {
    if (!key) return undefined;
    for (const item of NAV) {
        if (item.children?.some(c => c.key === key)) return item.key;
    }
    return undefined;
}
