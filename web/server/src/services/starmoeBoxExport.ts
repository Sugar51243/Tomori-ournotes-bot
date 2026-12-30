import { AppError } from '../http/errors';
import type { Server } from '../constants';
import type { MasterBundle } from '../upstream/masterBundle';
import type { GameAccountCards, GameAccountItems, GameAccountSongs } from '../types/gameAccount';

/**
 * 把一条账号包记录导出成 StarMoe Box 的本地备份 JSON（`_starmoeBox` v1 + `_player`）。
 *
 * 格式来自 StarMoe-box 的 `SaveExport.kt`：
 *   { "_starmoeBox": { "version": 1, "server": "intl"|"jp", "modifiedAt": <ms> }, "_player": {...} }
 * 文件名 `starmoe-{intl|jp}-{profileId}.json`。这不是可写回游戏的加密存档，只是 `_player` 的明文备份；
 * StarMoe Box 重新「选择文件」导入、或本站在「存档文件」里再导入时都会认它。
 *
 * 注意两处换算：
 *  - 本站存的是**等级**，而游戏存档存的是累计经验 `_exp` —— 用主数据的等级阈值表反推
 *    （取该等级的最低经验阈值，重新算回来仍是同一等级；主数据里缺级导致阈值重复时只能尽量接近）；
 *  - 本站的养成次数是 0 起数（特训 / 觉醒 / 限界突破 0~4），游戏存档是 1 起数（1~5），导出时 +1。
 *
 * 网站不保存 `_memory`（回忆）与逐条 `_topHighScoreRatings`，导出里分别省略 / 用总 rating 一条代替：
 * 卡库与养成（Box 读取的核心数据）完整，歌曲成绩也按 `_liveMusicResults` 还原。
 */

/** StarMoe / starmoe-api 识别的存档服务器枚举：国际服统一 intl，日服 jp */
export type StarMoeSaveServer = 'jp' | 'intl';

export interface BuildStarMoeBoxInput {
    server: Server;
    /** 游戏账号 ID（存档顶层的 `_profileId`；旧记录里是 `_accountid`） */
    uid: string | null | undefined;
    playerName: string;
    cards: GameAccountCards | null;
    items: GameAccountItems | null;
    songs: GameAccountSongs | null;
    /** 记录更新时间（Unix ms），写进 `_starmoeBox.modifiedAt` */
    updatedAt?: number;
    bundle: MasterBundle;
}

export interface StarMoeBoxExport {
    fileName: string;
    saveServer: StarMoeSaveServer;
    text: string;
}

const INT64_MAX = 9223372036854775807n;
const PROFILE_PLACEHOLDER = '__STARMOE_PROFILE_ID__';

function int(v: unknown, fallback = 0): number {
    const n = Number(v);
    return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function clamp(v: number, lo: number, hi: number): number {
    return Math.min(hi, Math.max(lo, v));
}

/** 存档服务器：港澳台 / 国际 / 韩服共用国际服客户端（intl），日服独立（jp） */
export function starMoeSaveServerOf(server: Server): StarMoeSaveServer {
    return server === 'jp' ? 'jp' : 'intl';
}

/**
 * 把累计 exp 阈值数组 + 等级反推成 exp。
 * `levelFromExp` 的定义是「阈值 ≤ exp 的个数（下限 1）」；取目标等级那一档的阈值即可得到同一等级。
 * 主数据缺级时 packLevels 会让相邻等级阈值相同（按 levelFromExp 本来就跳级），这时只能尽量接近。
 */
export function expForLevel(thresholds: number[] | undefined, level: number): number {
    if (!thresholds || !thresholds.length) return 0;
    const target = clamp(Math.trunc(level), 1, thresholds.length);
    return thresholds[target - 1] ?? 0;
}

/** 卡 id → 等级组（主数据里的下标 7 = 成员卡等级组 / 下标 5 = 留影卡等级组） */
function cardLevelGroups(bundle: MasterBundle): { members: Map<number, string>; supports: Map<number, string> } {
    const members = new Map<number, string>();
    for (const row of bundle.mcards as unknown[][]) {
        if (!Array.isArray(row)) continue;
        const id = int(row[0], -1);
        if (id > 0) members.set(id, String(int(row[7], -1)));
    }
    const supports = new Map<number, string>();
    for (const row of bundle.scards as unknown[][]) {
        if (!Array.isArray(row)) continue;
        const id = int(row[0], -1);
        if (id > 0) supports.set(id, String(int(row[5], -1)));
    }
    return { members, supports };
}

/** 第一条为准地按 id 去重（与 haneoka 导出同一口径；正常记录本来就唯一） */
function uniqueById<T>(rows: T[], idOf: (row: T) => number): T[] {
    const seen = new Set<number>();
    return rows.filter(row => {
        const id = idOf(row);
        if (!Number.isFinite(id) || id <= 0) return false;
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
    });
}

export function buildStarMoeBoxExport(input: BuildStarMoeBoxInput): StarMoeBoxExport {
    const uid = (input.uid ?? '').trim();
    if (!/^[1-9]\d{0,18}$/.test(uid) || BigInt(uid) > INT64_MAX) {
        throw AppError.validation(
            '这条记录没有可用的游戏账号 UID，无法导出 StarMoe Box 备份；只有账号包导入的记录才能导出。'
        );
    }
    const saveServer = starMoeSaveServerOf(input.server);
    const bundle = input.bundle;
    const cards = input.cards;
    const items = input.items;
    const songs = input.songs;
    const groups = cardLevelGroups(bundle);

    const memberCards = uniqueById(cards?.members ?? [], r => r[0]).map(
        ([masterId, level, training, awakening, liveSkillLevel, gekisoSkillLevel]) => ({
            _masterId: masterId,
            // 主数据里查不到的卡（选错服导入的）没有等级组：给 0 经验（1 级），不让导出失败
            _exp: expForLevel(bundle.memberCardLevels[groups.members.get(masterId) ?? ''], level),
            _awakeCount: clamp(int(training), 0, 4) + 1,
            _rank: clamp(int(awakening), 0, 4) + 1,
            _liveSkillLevel: clamp(int(liveSkillLevel, 1), 1, 5),
            _performanceSkillLevel: clamp(int(gekisoSkillLevel, 1), 1, 5),
        })
    );

    const supportCards = uniqueById(cards?.supports ?? [], r => r[0]).map(([masterId, level, limitBreak]) => ({
        _masterId: masterId,
        _exp: expForLevel(bundle.supportCardLevels[groups.supports.get(masterId) ?? ''], level),
        _rank: clamp(int(limitBreak), 0, 4) + 1,
    }));

    const characters = uniqueById(cards?.characters ?? [], r => r[0]).map(([masterId, rank]) => ({
        _masterId: masterId,
        _exp: expForLevel(bundle.charRank?.exp, rank),
    }));

    // 乐队道具：游戏存档只列已解锁/升过级的；0 级在游戏语义里等于未解锁，不输出
    const bandItems = uniqueById(items?.bandItems ?? [], r => r[0])
        .filter(([, level]) => int(level) > 0)
        .map(([masterId, level]) => ({ _masterId: masterId, _level: int(level) }));

    const ownedItems = uniqueById(items?.items ?? [], r => r[0]).map(([masterId, amount]) => ({
        _masterItemId: masterId,
        _amount: Math.max(0, int(amount)),
    }));

    const DIFF_SUFFIX = ['Easy', 'Normal', 'Hard', 'Expert'] as const;
    const liveMusicResults = (songs?.results ?? [])
        .filter(row => Array.isArray(row) && row.length >= 3 && int(row[0]) > 0)
        .map(row => {
            const [musicId, highScore, per] = row;
            const out: Record<string, number> = {
                _mLiveMusicId: int(musicId),
                _highScore: Math.max(0, int(highScore)),
            };
            for (let d = 0; d < DIFF_SUFFIX.length; d++) {
                const cell = Array.isArray(per) && Array.isArray(per[d]) ? per[d] : [0, 0];
                out[`_highScoreOn${DIFF_SUFFIX[d]}`] = Math.max(0, int(cell[0]));
                out[`_${DIFF_SUFFIX[d].toLowerCase()}ClearedStatus`] = Math.max(0, int(cell[1]));
            }
            return out;
        });

    const totalRating = Math.max(0, int(songs?.b25?.totalRating));
    const topHighScoreRatings = totalRating > 0 ? [{ _highScoreRating: totalRating }] : [];

    const player = {
        _profileId: PROFILE_PLACEHOLDER,
        _name: input.playerName ?? '',
        _memberCards: memberCards,
        _supportCards: supportCards,
        _characters: characters,
        _bandItems: bandItems,
        _items: ownedItems,
        _liveMusicResults: liveMusicResults,
        _topHighScoreRatings: topHighScoreRatings,
    };

    // `_profileId` 是 int64，可能超过 JS 的安全整数：用占位字符串序列化后手动替换成未加引号的数字，
    // 与游戏写出的原始格式一致（也避免 JSON.parse/stringify 丢精度）。
    const playerJson = JSON.stringify(player).replace(`"${PROFILE_PLACEHOLDER}"`, uid);
    const modifiedAt =
        typeof input.updatedAt === 'number' && Number.isSafeInteger(input.updatedAt) && input.updatedAt >= 0
            ? input.updatedAt
            : Date.now();
    const text = `{"_starmoeBox":{"version":1,"server":"${saveServer}","modifiedAt":${modifiedAt}},"_player":${playerJson}}`;

    return {
        fileName: `starmoe-${saveServer}-${uid}.json`,
        saveServer,
        text,
    };
}
