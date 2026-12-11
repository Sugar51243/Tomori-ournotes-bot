import { AppError } from '../http/errors';
import { normalizeServer, type Server } from '../constants';
import { stripControlChars } from '../utils/text';
import type {
    B25TopEntry,
    B25Upload,
    GameAccountCards,
    GameAccountItems,
    GameAccountSongs,
    GameAccountStats,
    GameAccountUpload,
    SongDifficultyResult,
    SongResultEntry,
} from '../types/gameAccount';

/**
 * 账号包导入结果的校验与汇总。
 *
 * 客户端算完的东西一律**当不可信输入**处理:
 *  - 逐字段重建对象, 绝不 spread 客户端传进来的对象(否则多出来的键会一路进库);
 *  - 每个数字都过 `int()`(有限性 + 截断 + 钳位), 每个字符串都截断长度;
 *  - 数组长度先看 `length` 再遍历, 免得一个十万条的数组把进程卡死;
 *  - **汇总一律重算** —— 客户端上报的 stats 直接丢弃。
 *
 * 汇总里唯一不重算的是 B25「选了哪 25 首」: 那需要谱面等级, 而等级在主数据里,
 * 不是上传内容。所以 `b25.top` 按形状校验后原样保留, 但它的**聚合数字**
 * (count / ratingAvg / levelAvg / fc / ap) 仍然由这里从 top 重新算出来。
 */

const DIFFICULTY_COUNT = 4;

/** 各数组的长度上限。游戏本身很小(一份全卡账号也就几百条), 这些是防滥用的兜底。 */
const MAX_MEMBERS = 5000;
const MAX_SUPPORTS = 5000;
const MAX_CHARACTERS = 200;
const MAX_ITEMS = 5000;
const MAX_BAND_ITEMS = 1000;
const MAX_SONGS = 5000;
const MAX_TOP = 25;

/** 游戏帐号是 int64, 最多 20 位; 字符串存, **绝不**过 Number() */
const UID_RE = /^\d{1,20}$/;

/** 数组里的一个数字: 必须有限, 截断取整, 钳到 [min, max] */
function int(v: unknown, min: number, max: number): number {
    const n = Number(v);
    if (!Number.isFinite(n)) return min;
    return Math.min(max, Math.max(min, Math.trunc(n)));
}

/** 定长数字元组 */
function tuple(v: unknown, size: number, min: number, max: number): number[] | null {
    if (!Array.isArray(v) || v.length < size) return null;
    const out: number[] = [];
    for (let i = 0; i < size; i++) out.push(int(v[i], min, max));
    return out;
}

export function parsePlayer(body: Record<string, unknown>): GameAccountUpload['player'] {
    const raw = (body.player ?? {}) as Record<string, unknown>;
    const server: Server | undefined = normalizeServer(raw.server);
    if (!server) throw AppError.validation('缺少有效的服务器');

    const uidRaw = typeof raw.uid === 'string' ? raw.uid.trim() : '';
    const uid = uidRaw && UID_RE.test(uidRaw) ? uidRaw : null;

    const packageId = typeof raw.packageId === 'string' ? stripControlChars(raw.packageId.trim()).slice(0, 64) : '';
    const masterVersion = typeof raw.masterVersion === 'string' ? raw.masterVersion.trim().slice(0, 64) : '';

    // T.G.W CARD 等级：存档里读不到，由手动/截图/haneoka 来源随创建请求带来。
    // 不传 = 留给数据库默认值 1（重导存档时也不会覆盖用户后来手填的值）。
    let tgwCardRank: number | undefined;
    if (raw.tgwCardRank !== undefined) {
        const rank = Number(raw.tgwCardRank);
        if (!Number.isInteger(rank) || rank < 1 || rank > 21) {
            throw AppError.validation('T.G.W CARD 等级必须是 1~21 的整数');
        }
        tgwCardRank = rank;
    }

    return {
        name: typeof raw.name === 'string' ? stripControlChars(raw.name.trim()).slice(0, 64) : '',
        uid,
        packageId,
        server,
        masterVersion,
        ...(tgwCardRank !== undefined ? { tgwCardRank } : {}),
    };
}

function parseCards(body: Record<string, unknown>): GameAccountCards {
    const raw = (body.cards ?? {}) as Record<string, unknown>;

    const members: GameAccountCards['members'] = [];
    const rawMembers = Array.isArray(raw.members) ? raw.members.slice(0, MAX_MEMBERS) : [];
    for (const row of rawMembers) {
        // [masterId, 等级, 特训, 觉醒, Live技能, 演出技能]
        const t = tuple(row, 6, 0, 100000);
        if (t) members.push(t as GameAccountCards['members'][number]);
    }

    const supports: GameAccountCards['supports'] = [];
    const rawSupports = Array.isArray(raw.supports) ? raw.supports.slice(0, MAX_SUPPORTS) : [];
    for (const row of rawSupports) {
        const t = tuple(row, 3, 0, 100000);
        if (t) supports.push(t as GameAccountCards['supports'][number]);
    }

    const characters: GameAccountCards['characters'] = [];
    const rawChars = Array.isArray(raw.characters) ? raw.characters.slice(0, MAX_CHARACTERS) : [];
    for (const row of rawChars) {
        const t = tuple(row, 2, 0, 100000);
        if (t) characters.push(t as GameAccountCards['characters'][number]);
    }

    return { members, supports, characters };
}

function parseItems(body: Record<string, unknown>): GameAccountItems {
    const raw = (body.items ?? {}) as Record<string, unknown>;

    const items: GameAccountItems['items'] = [];
    const rawItems = Array.isArray(raw.items) ? raw.items.slice(0, MAX_ITEMS) : [];
    for (const row of rawItems) {
        const t = tuple(row, 2, 0, Number.MAX_SAFE_INTEGER);
        if (t) items.push(t as GameAccountItems['items'][number]);
    }

    const bandItems: GameAccountItems['bandItems'] = [];
    const rawBand = Array.isArray(raw.bandItems) ? raw.bandItems.slice(0, MAX_BAND_ITEMS) : [];
    for (const row of rawBand) {
        const t = tuple(row, 2, 0, 100000);
        if (t) bandItems.push(t as GameAccountItems['bandItems'][number]);
    }

    return { items, bandItems };
}

function parseB25(raw: unknown): B25Upload {
    const box = (raw ?? {}) as Record<string, unknown>;
    const top: B25TopEntry[] = [];
    const rows = Array.isArray(box.top) ? box.top.slice(0, MAX_TOP) : [];
    for (const row of rows) {
        // [musicId, 难度id, 计入值, 谱面等级, 该难度最高分]
        if (!Array.isArray(row) || row.length < 5) continue;
        const musicId = int(row[0], 0, Number.MAX_SAFE_INTEGER);
        const difficulty = int(row[1], 0, DIFFICULTY_COUNT - 1);
        const counted = Number(row[2]);
        const level = Number(row[3]);
        const score = int(row[4], 0, Number.MAX_SAFE_INTEGER);
        // 等级是 0~100 的展示值(可能带小数), 计入值 = 等级 或 等级-1
        if (!Number.isFinite(counted) || !Number.isFinite(level)) continue;
        if (level < 0 || level > 100 || counted < 0 || counted > 100) continue;
        top.push([musicId, difficulty, Number(counted.toFixed(2)), Number(level.toFixed(2)), score]);
    }
    return { top, totalRating: int(box.totalRating, 0, 100_000_000) };
}

function parseSongs(body: Record<string, unknown>): GameAccountSongs {
    const raw = (body.songs ?? {}) as Record<string, unknown>;
    const results: SongResultEntry[] = [];
    const rows = Array.isArray(raw.results) ? raw.results.slice(0, MAX_SONGS) : [];
    for (const row of rows) {
        if (!Array.isArray(row) || row.length < 3) continue;
        const musicId = int(row[0], 0, Number.MAX_SAFE_INTEGER);
        const highScore = int(row[1], 0, Number.MAX_SAFE_INTEGER);
        const rawPer = Array.isArray(row[2]) ? row[2] : [];
        if (rawPer.length < DIFFICULTY_COUNT) continue;
        const per: SongDifficultyResult[] = [];
        for (let d = 0; d < DIFFICULTY_COUNT; d++) {
            const cell = rawPer[d];
            if (!Array.isArray(cell) || cell.length < 2) {
                per.push([0, 0]);
                continue;
            }
            per.push([int(cell[0], 0, Number.MAX_SAFE_INTEGER), int(cell[1], 0, 1000)]);
        }
        results.push([musicId, highScore, per]);
    }
    return { results, b25: parseB25(raw.b25) };
}

/** 校验并重建整份上传(客户端上报的 stats 直接丢弃) */
export function parseUpload(body: Record<string, unknown>): GameAccountUpload {
    if (!body || typeof body !== 'object') throw AppError.validation('请求体格式不正确');
    return {
        player: parsePlayer(body),
        cards: parseCards(body),
        items: parseItems(body),
        songs: parseSongs(body),
    };
}

/**
 * 通关状态刻度 —— 这几个数字**参考站自己标注为「推断值」**(从 IL2CPP 元数据的
 * 筛选器枚举反推的), 没有官方文档背书。所以:
 *  - 明细里始终保留**原始值**, 界面上原样显示, 方便用户核对;
 *  - 判定只用在这里的聚合上, 刻度如果不对, 只改这两个常量。
 */
const STATUS_FC = 20;
const STATUS_AP = 30;

/**
 * 由明细**重算**汇总。客户端报什么都不信。
 *
 * B25 的聚合数字从 `b25.top` 重算: top 里每首带「计入值」和「谱面等级」,
 * 所以均值可以完全由它推出, 不需要主数据。
 */
export function computeStats(upload: GameAccountUpload): GameAccountStats {
    const { cards, items, songs } = upload;

    const mean = (xs: number[]): number | null =>
        xs.length ? Number((xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(2)) : null;

    // 歌曲聚合: 有记录 = 全曲最高分或任一难度分数 > 0
    let totalSongs = 0;
    let songFc = 0;
    let songAp = 0;
    for (const [, highScore, per] of songs.results) {
        const hasAny = highScore > 0 || per.some(([score]) => score > 0);
        if (!hasAny) continue;
        totalSongs += 1;
        if (per.some(([, status]) => status >= STATUS_FC)) songFc += 1;
        // 参考站的刻度: 30 = ALL PERFECT(该刻度标注为未验证, 界面会同时显示原始值)
        if (per.some(([, status]) => status >= STATUS_AP)) songAp += 1;
    }

    // B25 的聚合从 top 重算。能进 top 的都是 FC 及以上, 所以 fcCount = 条数;
    // AP 的判定用「计入值 == 等级」—— 计入值只有 AP 记原值、FC 记原值-1 两种来源。
    const top = songs.b25.top;
    const apCount = top.filter(([, , counted, level]) => counted >= level).length;

    return {
        cards: {
            members: cards.members.length,
            supports: cards.supports.length,
            characters: cards.characters.length,
            // 稀有度分布要查主数据(卡片 → rarity), 服务端不为了展示去依赖上游;
            // 前端手里已经有 bundle, 需要分布时自己按成员卡 id 算。
            ssr: 0,
            sr: 0,
            r: 0,
        },
        items: {
            kinds: items.items.length,
            total: items.items.reduce((sum, [, amount]) => sum + amount, 0),
        },
        songs: {
            total: totalSongs,
            fc: songFc,
            ap: songAp,
            b25: {
                top,
                count: top.length,
                ratingAvg: mean(top.map(e => e[2])),
                levelAvg: mean(top.map(e => e[3])),
                fcCount: top.length,
                apCount,
                totalSongs,
                totalRating: songs.b25.totalRating,
            },
        },
    };
}
