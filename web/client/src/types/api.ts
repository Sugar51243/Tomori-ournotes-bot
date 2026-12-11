/** 与后端响应一一对应的类型。改后端时记得同步这里。 */

export type Role = 'user' | 'admin_low' | 'admin_high';
export type ServerKey = 'tw' | 'jp' | 'kr' | 'en';

export const ROLE_LABELS: Record<Role, string> = {
    user: '注册用户',
    admin_low: '管理员',
    admin_high: '超级管理员',
};

export const ROLE_RANK: Record<Role, number> = { user: 1, admin_low: 2, admin_high: 3 };

export const SERVER_LABELS: Record<ServerKey, string> = {
    tw: '港澳台服',
    jp: '日服',
    kr: '韩服',
    en: '国际服',
};

export const SERVER_LIST: ServerKey[] = ['tw', 'jp', 'kr', 'en'];

export interface UserProfile {
    playerId?: string;
    server?: ServerKey;
    bio?: string;
    /** 账号包导入时自动填的游戏帐号(int64, 最多 20 位, 所以是字符串) */
    gameUid?: string;
    /** 导入来源渠道, 如 com.bushiroad.sirius */
    gamePackage?: string;
}

/** ===== 账号包导入 ===== */

export type GameAccountCategory = 'cards' | 'items' | 'songs';

export const GAME_ACCOUNT_CATEGORY_LABELS: Record<GameAccountCategory, string> = {
    cards: '卡库',
    items: '道具',
    songs: '歌曲完成状态',
};

export const GAME_ACCOUNT_CATEGORIES: GameAccountCategory[] = ['cards', 'items', 'songs'];

/** B25 的一条 [musicId, 难度id, 计入值, 谱面等级, 最高分] */
export type B25TopEntry = [number, number, number, number, number];

export interface B25Summary {
    top: B25TopEntry[];
    count: number;
    ratingAvg: number | null;
    levelAvg: number | null;
    fcCount: number;
    apCount: number;
    totalSongs: number;
    totalRating: number;
}

export interface GameAccountStats {
    cards: { members: number; supports: number; characters: number; ssr: number; sr: number; r: number };
    items: { kinds: number; total: number };
    songs: { total: number; fc: number; ap: number; b25: B25Summary };
}

/** 本次导入某一类数据的变动数 */
export interface ImportChangeDelta {
    added: number;
    removed: number;
    changed: number;
}

/** 本次导入的变动摘要（新建记录 = 全部新增） */
export interface ImportChanges {
    members: ImportChangeDelta;
    supports: ImportChangeDelta;
    characters: ImportChangeDelta;
    items: ImportChangeDelta;
    bandItems: ImportChangeDelta;
    songs: ImportChangeDelta;
    b25: ImportChangeDelta;
    total: number;
}

export interface GameAccountSummary {
    id: number;
    label: string;
    playerName: string;
    gameUid: string | null;
    /** 玩家公开 ID（游戏里查档用；bot 绑定也对它）。未填为 undefined */
    playerId?: string;
    server: ServerKey;
    packageId: string;
    masterVersion: string | null;
    updatedAt: number;
    /** T.G.W CARD 等级（1~21）。存档里读不到，由用户自己填；1 = 无加成 */
    tgwCardRank: number;
    visible: Record<GameAccountCategory, boolean>;
    /** 只含公开类别 —— 隐藏的类别连计数都不会出现 */
    stats: Partial<GameAccountStats>;
}

/** 卡片明细 [masterId, 等级, 特训次数, 觉醒次数, Live技能, 演出技能] */
export type MemberCardEntry = [number, number, number, number, number, number];
/** 留影卡 [masterId, 等级, 限界突破] */
export type SupportCardEntry = [number, number, number];
/** 角色 [masterId, 等级] */
export type CharacterEntry = [number, number];

export interface GameAccountCardsData {
    members: MemberCardEntry[];
    supports: SupportCardEntry[];
    characters: CharacterEntry[];
}

export interface GameAccountItemsData {
    items: Array<[number, number]>;
    bandItems: Array<[number, number]>;
}

/** 单难度 [最高分, 通关状态原始值] */
export type SongDifficultyResult = [number, number];
export type SongResultEntry = [number, number, SongDifficultyResult[]];

export interface GameAccountSongsData {
    results: SongResultEntry[];
    b25: { top: B25TopEntry[]; totalRating: number };
}

export interface PublicUser {
    id: number;
    username: string;
    nickname: string;
    avatarUrl?: string;
    role: Role;
    profile?: UserProfile;
    createdAt?: number;
    postCount?: number;
    commentCount?: number;
    status?: 'active' | 'banned';
    banReason?: string;
    lastLoginAt?: number;
    /** 公开主页展示的导入记录摘要 */
    gameAccounts?: GameAccountSummary[];
}

export interface Paged<T> {
    items: T[];
    total: number;
    page: number;
    pageSize: number;
}

export interface Board {
    id: number;
    slug: string;
    name: string;
    description: string;
    locked: boolean;
    postCount: number;
    lastActivityAt?: number;
}

export interface PostAuthor {
    id: number;
    nickname: string;
    avatarUrl?: string;
    role: Role;
}

export interface Post {
    id: number;
    boardId: number;
    boardSlug: string;
    boardName: string;
    author: PostAuthor;
    title: string;
    excerpt: string;
    pinned: boolean;
    locked: boolean;
    viewCount: number;
    likeCount: number;
    commentCount: number;
    liked: boolean;
    createdAt?: number;
    lastActivityAt?: number;
}

export interface PostDetail extends Post {
    content: string;
}

export interface Comment {
    id: number;
    postId: number;
    parentId?: number;
    author: PostAuthor;
    content: string;
    likeCount: number;
    liked: boolean;
    createdAt?: number;
}

/**
 * 用户通知（论坛里被艾特 / 被回复）。
 * ⚠ 与 `Notice`（站内公告，全站可见）是两套东西，命名刻意分开。
 */
export interface Notification {
    id: number;
    kind: 'mention' | 'reply';
    read: boolean;
    postId: number;
    /** 0 = 这条通知对应的是帖子本身 */
    commentId: number;
    postTitle: string;
    /** 帖子被删了：别再给个点进去 404 的链接，文案也要换 */
    postDeleted: boolean;
    /** 评论被删了：帖子还在的话就跳到帖子本身，别往那条评论上跳 */
    commentDeleted: boolean;
    actor: PostAuthor;
    createdAt?: number;
}

export interface Notice {
    id: number;
    title: string;
    content?: string;
    authorId?: number;
    published: boolean;
    pinned: boolean;
    publishedAt?: number;
    createdAt?: number;
    updatedAt?: number;
}

export interface GameAnnouncement {
    id: string;
    category: string;
    title: string;
    startAt?: number;
    endAt?: number;
    lastUpdatedAt?: number;
    bannerUrl?: string;
    pickupBannerUrl?: string;
}

export interface GameAnnouncementDetail extends GameAnnouncement {
    body?: string;
}

export interface Friend {
    userId: string;
    userName: string;
    avatarUrl?: string;
    playerId: string;
    server: ServerKey;
    updatedAt?: number;
    origin: 'web' | 'qq';
    account?: { id: number; nickname: string; avatarUrl?: string };
}

export interface StationRoom {
    number: number;
    rawMessage: string;
    source: string;
    userId: string;
    userName: string;
    time: number;
    avatarUrl?: string;
    origin: 'web' | 'qq';
}

export interface CutoffEventSummary {
    eventId: number;
    firstBucket: number;
    lastBucket: number;
    lastRecordedAt?: number;
    lastUpstreamAt?: number;
    musicCount: number;
    tiers: number[];
    pointCount: number;
}

export interface CutoffSeries {
    musicId: number;
    tier: number;
    points: Array<{ at: number; score: number; origin?: string }>;
}

export interface CutoffSeriesResponse {
    server: ServerKey;
    eventId: number;
    series: CutoffSeries[];
    titles: Record<string, string>;
    tiers: number[];
    lastRecordedAt?: number;
    lastUpstreamAt?: number;
    stale: boolean;
    staleAgeMs: number;
    outlierCount: number;
    /** 这批采样实际供数的上游(去重; bot 逐条记录, 老数据为空数组) */
    origins?: string[];
}

export type ChatResultItem =
    | { type: 'text'; text: string }
    | { type: 'image'; attachment: string; mime: string };

export interface ChatQueryMeta {
    fn: string;
    server: ServerKey;
    resolvedFrom?: 'auto';
    options?: Record<string, unknown>;
}

export interface ChatMessage {
    id: number;
    role: 'user' | 'bot';
    kind: 'text' | 'result' | 'error';
    text?: string;
    query?: ChatQueryMeta;
    items?: ChatResultItem[];
    createdAt: number;
}

/** 查询台功能的可选参数。类型与选项都由服务端下发, 前端不自己维护一份 */
export interface ChatOptionChoice {
    value: string;
    label: string;
}

export interface ChatOption {
    key: string;
    label: string;
    type: 'select' | 'number' | 'text' | 'bool';
    choices?: ChatOptionChoice[];
    placeholder?: string;
    hint?: string;
}

export interface ChatFunction {
    key: string;
    label: string;
    kind: 'image' | 'json' | 'auto';
    group: string;
    desc: string;
    options: ChatOption[];
}

export interface ChatFunctionsResponse {
    /** 分组 key → 中文名 */
    groups: Record<string, string>;
    items: ChatFunction[];
}

export interface ChatRoom {
    id: number;
    kind: 'private' | 'public';
    title: string;
    createdAt: number;
}

export interface HealthStatus {
    ok: boolean;
    upTimeS: number;
    defaultServer: ServerKey;
    services: Record<'dbApi' | 'mysql' | 'mongo' | 'bot', { ok: boolean; database?: string; baseUrl?: string; error?: string }>;
    config: {
        allowRegister: boolean;
        inviteRequired: boolean;
        cookieSecure: boolean;
        /**
         * 对外 https 自动引导的现状: enabled=功能开着, available=结论(undefined=还没探到),
         * local=本进程自己的 https 监听(在听就以此为准; usable=false 表示证书过期/没生效, 不会引导过去)
         */
        httpsProbe: {
            enabled: boolean;
            publicUrl?: string;
            available?: boolean;
            failures: number;
            local: { enabled: boolean; port?: number; cert: string; usable: boolean; validTo?: string };
            /** 自定义重引导落点（WEB_REDIRECT_HTTPS / WEB_REDIRECT_HTTP），没配就没有 */
            redirect: { https?: string; http?: string };
        };
    };
}

export interface AuthState {
    user: PublicUser | null;
    allowRegister: boolean;
    inviteRequired: boolean;
}
