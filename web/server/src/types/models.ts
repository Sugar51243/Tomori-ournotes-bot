/**
 * 域模型。凡是与 bot 共用的形状(FriendDoc / StationDoc / 榜线序列)都在这里
 * **逐字对照 bot 的 src/features/types/ 定义**, 因为两边读写的是同一批数据 ——
 * 字段名或单位不一致会静默写出对方看不懂的记录。
 */
import type { Server, CutoffTier, Role } from '../constants';

/** ===== MongoDB: 与 bot 的 src/features/types/Friend.ts 一致 ===== */
export interface FriendDoc {
    /** 网页用户形如 `web:<账号ID>`; bot 侧是 QQ 号(纯数字), 两者不冲突 */
    userId: string;
    userName: string;
    avatarUrl?: string;
    playerId: string;
    server: Server;
    createdAt: Date;
    updatedAt: Date;
}

/** ===== MongoDB: 与 bot 的 src/features/types/Station.ts 一致 ===== */
export interface StationDoc {
    number: number;
    rawMessage: string;
    source: string;
    userId: string;
    userName: string;
    /** 客户端上报的原始时间值(不归一, 保持接口契约) */
    time: number;
    /** 归一到毫秒, 仅排序/出图用 */
    timeMs: number;
    avatarUrl?: string;
    createdAt: Date;
    /** TTL 索引字段 = 接收时刻 + STATION_TTL_S */
    expireAt: Date;
}

/** 对外的房间结构(与 bot 的 RoomView 一致, 不含内部字段) */
export interface RoomView {
    number: number;
    rawMessage: string;
    source: string;
    userId: string;
    userName: string;
    time: number;
    avatarUrl?: string;
}

/** ===== MySQL: 平台自己的表 ===== */
export interface UserRow {
    id: number;
    username: string;
    nickname: string;
    password_hash: string;
    avatar_url: string | null;
    role: Role;
    status: 'active' | 'banned';
    ban_reason: string | null;
    token_version: number;
    profile: string | UserProfile | null;
    created_at: string | Date;
    updated_at: string | Date;
    last_login_at: string | Date | null;
}

/** Profile 页里的游戏资料; 存 web_users.profile 的 JSON 列 */
export interface UserProfile {
    playerId?: string;
    server?: Server;
    bio?: string;
    /**
     * 从账号包导入时自动填的游戏帐号。**与 playerId 是两回事**：
     * playerId 是用户手填的交友用 ID(限 15 位数字)，而游戏帐号是 int64(最多 20 位)，
     * 塞进 playerId 会被截断，所以单独存。解绑 = 清掉这两个字段。
     */
    gameUid?: string;
    /** 账号包的来源渠道(master 里的 pkg)，如 com.bushiroad.sirius；仅作展示与排查用 */
    gamePackage?: string;
}

/** 对外的账号形状(绝不带 password_hash) */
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
    /** 该用户导入的游戏帐号摘要(公开页展示用)。只在 GET /api/profile/:id 里带上 */
    gameAccounts?: import('./gameAccount').GameAccountSummary[];
}

/** web_game_accounts 的一行 */
export interface GameAccountRow {
    id: number;
    user_id: number;
    game_uid: string | null;
    server: string;
    package_id: string;
    player_name: string;
    label: string;
    /** 玩家公开 ID(游戏里查档用); 可空 —— 存档读不到, 由用户按账号填 */
    player_id: string | null;
    show_cards: number;
    show_items: number;
    show_songs: number;
    tgw_card_rank: number;
    master_version: string | null;
    schema_ver: number;
    stats: string | Record<string, unknown>;
    cards_data?: string | Record<string, unknown> | null;
    items_data?: string | Record<string, unknown> | null;
    songs_data?: string | Record<string, unknown> | null;
    created_at: string | Date;
    updated_at: string | Date;
    deleted_at: string | Date | null;
}

export interface BoardRow {
    id: number;
    slug: string;
    name: string;
    description: string;
    sort_order: number;
    is_locked: 0 | 1;
    /** 隐藏板块: 不出现在列表里, 也不能发新帖(自制谱就是这样占位的) */
    is_hidden: 0 | 1;
}

export interface PostRow {
    id: number;
    board_id: number;
    author_id: number;
    title: string;
    content: string;
    status: number;
    is_pinned: 0 | 1;
    is_locked: 0 | 1;
    view_count: number;
    like_count: number;
    comment_count: number;
    last_activity_at: string | Date;
    created_at: string | Date;
    updated_at: string | Date;
}

export interface CommentRow {
    id: number;
    post_id: number;
    parent_id: number | null;
    author_id: number;
    content: string;
    status: number;
    like_count: number;
    created_at: string | Date;
    updated_at: string | Date;
}

export interface NoticeRow {
    id: number;
    title: string;
    content: string;
    author_id: number | null;
    status: number;
    is_pinned: 0 | 1;
    published_at: string | Date | null;
    created_at: string | Date;
    updated_at: string | Date;
}

/** 自制谱行。chart_data 存游戏原格式(`nnnotes.live-score/1`)的原文, 原样进原样出 */
export interface ChartRow {
    id: number;
    author_id: number;
    music_id: number;
    difficulty: string;
    title: string;
    song_title: string;
    song_artist: string;
    /** 作者自己填的难度等级数字(像官谱的 Lv.25); NULL = 没填 */
    display_level: number | null;
    description: string | null;
    chart_data: string;
    note_count: number;
    /** official = 基于官方曲目; standalone = 作者自带音源(music_id 只当场景模板) */
    origin: 'official' | 'standalone';
    audio_kind: 'upstream' | 'upload';
    audio_file: string | null;
    audio_duration_ms: number | null;
    audio_sample_rate: number | null;
    /** 作者上传的封面(内容寻址文件名); NULL = 用场景模板那首歌的官方封面 */
    cover_file: string | null;
    status: 'draft' | 'published';
    post_id: number | null;
    deleted_at: string | Date | null;
    created_at: string | Date;
    updated_at: string | Date;
}

/** ===== 榜线: 形状对齐 bot 的 src/features/types/Cutoff.ts ===== */
export interface CutoffSeries {
    musicId: number;
    tier: CutoffTier;
    /** origin = 该采样点实际供数的上游(bot 的 origin 列; 老数据没有) */
    points: Array<{ at: number; score: number; origin?: string }>;
}

export interface CutoffMeta {
    lastRecordedAt?: number;
    lastUpstreamAt?: number;
    /** 采样过旧(超过 config.cutoffStaleMs)时置位 —— bot 降级到 SQLite 时会这样 */
    stale: boolean;
    source: 'mysql';
}

/** ===== 公告: 上游 api.bdon.moe 的形状(与 bot 的 Announcement 类型对应) ===== */
export interface Announcement {
    id: string;
    category: string;
    title: string;
    startAt?: number;
    endAt?: number;
    lastUpdatedAt?: number;
    bannerUrl?: string;
    pickupBannerUrl?: string;
    body?: string;
}
