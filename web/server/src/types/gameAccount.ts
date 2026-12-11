import type { Server } from '../constants';

/**
 * 账号包导入的数据契约。
 *
 * 客户端在浏览器里解包并换算完, 只把**结果**传上来; 服务端不碰原始账号包,
 * 也不知道主数据长什么样 —— 它只做校验、存储与按可见性下发。
 *
 * 明细一律用紧凑定长数组(不是对象), 一份账号几百到几千条记录,
 * 用对象会把体积翻好几倍, 而这份数据只会被整体读出、不会按字段查询。
 */

export const GAME_ACCOUNT_CATEGORIES = ['cards', 'items', 'songs'] as const;
export type GameAccountCategory = (typeof GAME_ACCOUNT_CATEGORIES)[number];

export function isGameAccountCategory(v: unknown): v is GameAccountCategory {
    return typeof v === 'string' && (GAME_ACCOUNT_CATEGORIES as readonly string[]).includes(v);
}

/** 客户端上报的玩家信息 */
export interface AnalyzedPlayer {
    name: string;
    /** int64 帐号, **字符串**; 包里面没有时为 null */
    uid: string | null;
    /** 账号包来源渠道(master 的 pkg), 如 com.bushiroad.sirius */
    packageId: string;
    /** 归一化到本站的服务器枚举 */
    server: Server;
    /** 换算时用的主数据版本 */
    masterVersion: string;
    /** T.G.W CARD 等级（全量模型的加成用）。存档里通常没有，缺省按 1 级（无加成） */
    tgwCardRank?: number;
    /** 有付费会员记录但读不到等级 —— 界面上要提示按 1 级处理 */
    tgwUncertain?: boolean;
}

/** 成员卡 [masterId, 等级, 特训次数, 觉醒次数, Live技能等级, 演出技能等级] */
export type MemberCardEntry = [number, number, number, number, number, number];
/** 留影卡 [masterId, 等级, 限界突破次数] */
export type SupportCardEntry = [number, number, number];
/** 角色 [masterId, 等级(rank)] */
export type CharacterEntry = [number, number];

export interface GameAccountCards {
    members: MemberCardEntry[];
    supports: SupportCardEntry[];
    characters: CharacterEntry[];
}

export interface GameAccountItems {
    /** [道具 masterId, 数量] */
    items: Array<[number, number]>;
    /** [乐队道具 masterId, 等级]，**每个道具都有一条**，未解锁为 0 */
    bandItems: Array<[number, number]>;
}

/** 单难度成绩 [最高分, 通关状态原始值(0未通关/10完成/20FC/30AP)] */
export type SongDifficultyResult = [number, number];
/** [musicId, 全曲最高分, 四难度成绩(固定长度 4，顺序 EASY/NORMAL/HARD/EXPERT)] */
export type SongResultEntry = [number, number, SongDifficultyResult[]];

/** B25 的一条 [musicId, 难度id, 计入值, 谱面等级, 该难度最高分] */
export type B25TopEntry = [number, number, number, number, number];

/**
 * 客户端上报的 B25: **只报它算得出来的部分**。
 *
 * 「选了哪 25 首」需要谱面等级, 而等级在主数据里 —— 服务端没有主数据也不该为此去依赖上游,
 * 所以这 25 条由客户端挑好传上来。但 `counted` / `level` 都在条目里,
 * 于是 count / ratingAvg / levelAvg 这些**聚合值仍由服务端从 top 重算**, 客户端报了也不信。
 */
export interface B25Upload {
    top: B25TopEntry[];
    /** 游戏自己的 HIGH SCORE RATING 合计(来自 hr[] 求和) */
    totalRating: number;
}

/** 服务端重算后的完整 B25(这是存进 stats、下发给前端的形状) */
export interface B25Entry {
    top: B25TopEntry[];
    count: number;
    ratingAvg: number | null;
    levelAvg: number | null;
    fcCount: number;
    apCount: number;
    /** 有游玩记录的歌数(只增不减) */
    totalSongs: number;
    totalRating: number;
}

export interface GameAccountSongs {
    results: SongResultEntry[];
    b25: B25Upload;
}

/** 列表页渲染用的汇总(不含明细)。服务端会用它重算, 不直接信客户端上报的值。 */
export interface GameAccountStats {
    cards: { members: number; supports: number; characters: number; ssr: number; sr: number; r: number };
    items: { kinds: number; total: number };
    songs: { total: number; fc: number; ap: number; b25: B25Entry };
}

/** 客户端上传的完整结果 */
export interface GameAccountUpload {
    player: AnalyzedPlayer;
    cards: GameAccountCards;
    items: GameAccountItems;
    songs: GameAccountSongs;
}

/** 公开下发的记录摘要 */
export interface GameAccountSummary {
    id: number;
    label: string;
    playerName: string;
    gameUid: string | null;
    /** 玩家公开 ID(游戏里查档用); 未填为 undefined */
    playerId?: string;
    server: Server;
    packageId: string;
    masterVersion: string | null;
    updatedAt: number;
    /** T.G.W CARD 等级（1~21）。存档里读不到，由用户自己填；默认 1 = 无加成 */
    tgwCardRank: number;
    /** 哪些类别是公开的 */
    visible: Record<GameAccountCategory, boolean>;
    /** **只含公开类别**的汇总 —— 隐藏的类别连计数都不下发 */
    stats: Partial<GameAccountStats>;
}
