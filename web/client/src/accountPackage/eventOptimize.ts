/**
 * 活动模式的收益搜索（自由live / 挑战live 两套口径）。
 *
 * ⚠ 这份算法在 bot 侧有一份逐字相同的拷贝（bot/src/deck/eventOptimize.ts）—— **保持同逻辑**：
 * 两边任何一边改了算法，另一边要同步（对照见 bot/scripts/verify-deck-port.ts）。2026-10-11 的
 * 四处配队准度修复（四表各自搜索 / 成员池按加成档前沿 / `refineArrangement` / 规范摆法落座）
 * 两边都已对齐。
 *
 * 口径：
 * - 收益 = 该评级报酬 ×(1 + 加成) × 局/时。pt 吃 eventPt 加成、道具吃 shopPt 加成；
 *   **同评级下加成高者胜**，不同评级×加成直接比乘积，不按综合力排序。
 * - 自由live：parameter（综合力/属性）加成**不参与**综合力；有 pt 与道具加成。
 *   曲池 = 混池（按「乐团 × 属性」分组、每组效率前 5 首的并集）；两组榜：全池 5 首 + 活动加成乐队 1 首。
 * - 挑战live：parameter 参与综合力；报酬表用挑战演出报酬；曲池 = 活动挑战曲（不掺混池）。
 * - **方案1（暴力枚举）**：候选 = 用户勾选难度（未指定时 HD/EX）的全部谱面，**不对谱面池做任何剪枝**
 *   （不混池、不按曲长截断），每张谱面对候选编队求一遍最佳编队与产出。挑战live 在网页端固定用它。
 * - 方案0 = 全曲（所选难度内、不混池）；方案2 = 混池 + 均值基准取序；方案3 = 曲长前 50；
 *   方案5 = 队伍反采（web 专用）。**所有模式的谱面难度都由 `OptimizeInput.difficulties` 统一过滤**。
 *
 * **四张表 = 四次独立搜索**（同一候选池、四个目标基准，各自取各自的最大值）：
 *   - 最高点数：逐曲取 点/时 最大（同评级且点加成也相同 → 取交换所加成更高者）；
 *   - 最高道具量：逐曲取 道具/时 最大（同评级且交换所加成也相同 → 取点加成更高者）；
 *   - 相加最大：逐曲取 点/点Max + 道具/道具Max 最大（基准按各 scope 归一化，跨 scope 不可比）；
 *   - 最高可达评级：逐曲取可达评级最高、同评级取加成（点+交换所）最高 —— 评级优先，不按收益排。
 * 草稿层**不做任何跨维度剪枝**：原先按 (点/时, 道具/时) 两轴剔支配点，虽对三张收益表是精确的，
 * 却会把「顶评级 + 零加成、被低一档 + 高加成在收益上压制」的编队也剪掉 —— 评级表于是看不到该曲
 * 真正的天花板（已实测：报酬表相邻档几乎持平即可复现）。「被支配的点在任何表上都赢不了」只在
 * **编队**层成立（tightenCandidates 的四轴支配，见下），草稿层不成立。
 *
 * 搜索三步（「奖励模型」思路）：
 *   ① 枚举卡库的编队（沿用网页同规模的剪枝 + 穷举），每套算基准综合力与加成；
 *   ② 按 (综合力, power×技能基准, eventPt, shopPt) 四轴 Pareto 剔除被支配的**编队** ——
 *      这四轴对四张表都单调，被支配的队在任何歌、任何表上都不可能赢，所以这一步是**精确**剪枝；
 *   ③ 只对留下的编队 × 候选歌曲，用预计算的「评级门槛阶梯」二分出能拿的最高评级与报酬，
 *      四种草稿（评级档 × 编队）全部留在该曲候选集里，由各表按自己的准则挑。
 *
 * 评级档位：每首歌只算「卡库天花板」往下 RANK_BAND 档（默认两档）——低一档的队凭更高加成
 * 可能反超，所以两档**混在同一个候选集**里，各表按自身准则统一挑，绝不按评级分档单算。
 *
 * 2026-10-11（第二波，**仅网页端**）：新增三个可选输入 —— 判定比率（乘在 rate 上、只影响期望得分与
 * 评级门槛）、消耗档（火/CP 倍率，乘在 `floorPerPlay` 的**计数内**）、挑战榜「效率/单局」双口径
 * （`RewardBasis`：`'play'` 时三张表都按单局值排序与取行，曲长不参与）。网页端自此与
 * `bot/src/deck/eventOptimize.ts` **有意分叉**（bot 保持默认口径：AP、×1、效率），默认路径下
 * 两边结果逐字节一致（这也是 `bot/scripts/deck-fixture.json` 一直有效的原因）。
 */

import {
    OVERHEAD_MS,
    RANK_LABELS,
    LIVE_DEGRADED_NOTE,
    arrangeBest,
    dedupeSupports,
    floorPerPlay,
    judgementFactor,
    normalizeBoost,
    SKILL_BASELINE_FLAT,
    baselineForScheme,
    deckPower,
    deckSkillBaseline,
    eventBonus,
    hasDuplicateCharacter,
    liveSkillBaseline,
    liveSkillsAvailable,
    liveSkillValue,
    memberPower,
    playsPerHour,
    skillBaselineNote,
    skillMean,
    supportRates,
} from './deck';
import type { ChartEfficiency, DeckPrecision, DeckScheme, OwnedMember, OwnedSupport } from './deck';
import { difficultyLongLabel, difficultyShortLabel, normalizeDifficulties } from './labels';
import {
    ChartLiveScorer,
    leaderRatesExtended,
    memberProfile,
    resolveSlotSkill,
    type ResolvedSlotSkill,
} from './liveScore';
import type { MasterBundle } from './types';
import type {
    DeckSuggestion,
    EventBoard,
    EventBoardScope,
    EventMetric,
    EventPick,
    EventTable,
    OptimizeEvent,
    OptimizeInput,
    OptimizeResult,
    OrderScoreBreakdown,
} from './optimize';

const DECK_SIZE = 5;
/** 成员候选池（C(18,5)=8568，与网页同规模） */
const MEMBER_POOL = 18;
/** 纯综合力保底进池的张数：保证天花板不被价值剪枝压低 */
const MEMBER_POWER_GUARD = 5;
/** 留影小池里「按单卡价值取前几张」那一支（另加各加成轴/支援率轴的头部，见 buildSupportCombos） */
const SUPPORT_POOL = 12;
/** 对每个成员组合试几组留影（从四轴 Pareto 前沿上均匀抽稀，不含纯支援率兜底那组） */
const SUPPORT_COMBOS = 8;
/** 评级天花板往下再保留几档（用户口径：最高的两档混在一起算） */
const RANK_BAND = 2;
/** 每个 (乐团 × 属性) 组取效率前几首进混池 */
const SONG_PER_GROUP = 5;
/** 方案1（暴力枚举）只收的难度：2 = HARD、3 = EXPERT（0 = EZ、1 = NM 不参与） */
const ENUM_DIFFICULTIES = [2, 3];
/** 四轴 Pareto 之外额外兜底保留的编队数（全量档逐歌综合力会变，给精修留余地） */
const EXTRA_POWER_TOPS = 200;
const EXTRA_BONUS_TOPS = 100;
/** 挑战候选集：先按「自由综合力 ×(1+参数加成)」粗筛，再算含加成的真实综合力 */
const CHALLENGE_SEED_TOPS = 1200;
/** 全量档逐歌精修：每首歌最多重算多少套编队（取该歌候选 + 基准综合力前几） */
const REFINE_DECKS = 60;
/** 全量档逐歌精修：每张表取前几名进精修集合（只取最终那一行的话，第 2 名精修后反超就没机会算准） */
const REFINE_TOPS = 16;
/** 全池榜出几首 */
const FREE_ALL_TOP = 5;

/** 报酬表里的一行（按评级索引；itemsSum 是道具合计，排序与归一化都用它） */
interface Reward {
    points: number;
    items: Array<{ name: string; count: number }>;
    itemsSum: number;
}

/** 一套枚举出来的编队（只存判定要用的数，DeckPower 明细到出榜时再补算） */
interface DeckRow {
    members: OwnedMember[];
    supports: OwnedSupport[];
    /** 自由live 基准综合力（不含 parameter 加成） */
    powerFree: number;
    /** 挑战live 基准综合力（含 parameter 加成）；没算的为 null */
    powerChallenge: number | null;
    eventPt: number;
    shopPt: number;
    /** 参数加成合计（粗筛挑战候选用） */
    paramRate: number;
    /** 技能基准均值（**评分模型用，永远取各卡实际 live 技能** —— 与所选方案无关） */
    skillMean: number;
}

/** 阶梯表的一级：某难度下拿到某评级的门槛分（绝对分数）与展示字段 */
interface LadderLevel {
    threshold: number;
    rankNumber: number;
    difficulty: number;
    displayLevel: number;
    playMs: number;
    playsPerHour: number;
    /** 曲子本身的时长（不含结算开销），出图展示用 */
    musicMs: number;
}

/** 一首候选歌的阶梯（levels 按门槛升序） */
interface SongLadder {
    musicId: number;
    bandId: number;
    musicType: number;
    bestMusicTagIDs: number[];
    /** 效率（分/综合力/分钟，取最好难度；按**排名基准**算）—— 混池按它分组取前几 */
    efficiency: number;
    /** 各难度的谱面系数：rate(skills) = base + 技能均值 × sumW */
    charts: Array<{ difficulty: number; base: number; sumW: number; slots: number }>;
    levels: LadderLevel[];
}

/**
 * 某技能基准均值下这首歌**按难度**的分/综合力（下标 = difficulty）。
 *
 * ⚠ 别写成 `charts.map(...)`：那只在「数组顺序恰好是 EZ/NM/HD/EX」时下标才碰巧等于难度。
 * 方案1 只收 HD/EX，数组被压成两个元素，`rates[2] / rates[3]` 全取空 → 整首歌判不出评级、
 * 一张榜都出不来（踩过）；输入顺序换了也一样错。这里按 `c.difficulty` 落位，
 * 缺的难度留空 —— 调用方读它时都写了 `?? 0`。
 */
function ladderRates(ladder: SongLadder, meanSkill: number, factor = 1): number[] {
    const rates: number[] = [];
    // 判定比率折算的分数系数乘在这里（单点收口）：ladderRanks 的评级判定、deckDrafts 的
    // minPower = ceil(threshold / rate) 与出榜的 expectedScore（power × rate）全部自动跟随。
    for (const c of ladder.charts) rates[c.difficulty] = (c.base + meanSkill * c.sumW) * factor;
    return rates;
}

/** 某编队在这首歌上各难度的最高评级（difficulty → rankNumber；没到 D 的不进表） */
function ladderRanks(ladder: SongLadder, power: number, rates: number[]): Map<number, number> {
    const best = new Map<number, number>();
    for (const level of ladder.levels) {
        const rate = rates[level.difficulty] ?? 0;
        if (rate > 0 && power * rate >= level.threshold) {
            const cur = best.get(level.difficulty) ?? 0;
            if (level.rankNumber > cur) best.set(level.difficulty, level.rankNumber);
        }
    }
    return best;
}

/** 扫描出来的一个候选点（同一编队、同一首歌、某一档评级） */
interface PickDraft {
    deck: DeckRow;
    musicId: number;
    difficulty: number;
    displayLevel: number;
    playMs: number;
    playsPerHour: number;
    rankNumber: number;
    /** 该编队在这首歌上的综合力（全量档是逐歌精修后的值） */
    power: number;
    /** 该谱面的 分/综合力（出榜时算期望得分用） */
    rate: number;
    /** 同一首歌里，这套编队同样能拿到该评级的其它难度（合并展示用，从难到易） */
    difficultyVariants: number[];
    /** 拿到该评级**最少**需要多少综合力（同评级里各难度取最小 —— 也就是「门槛」） */
    requiredPower: number;
    /** 曲子本身的时长（不含结算开销） */
    musicMs: number;
    /** 单局收益：**已乘该编队加成并下取整**（点数整笔、道具逐种类；直接用，别再乘一遍） */
    pointsPerPlay: number;
    itemsPerPlay: number;
    pointsPerHour: number;
    itemsPerHour: number;
    /** 单局掉落（与单局收益同口径：逐种类下取整后的数量） */
    drops: Array<{ name: string; count: number }>;
}

/** 榜单草稿：deck 还是 DeckRow，物化时才换成带明细的 DeckSuggestion */
interface BoardDraft {
    scope: EventBoardScope;
    title: string;
    ptMax: number;
    itemsMax: number;
    basis: RewardBasis;
    tables: Array<{ metric: EventMetric; picks: Array<{ musicId: number; draft: PickDraft }> }>;
}

/**
 * 收益口径：
 * - `'hour'`（默认）= 收益/时（现状：取整后的单局 × 局/时，曲长参与）；
 * - `'play'` = 收益/次（单局，曲长不参与）—— 挑战榜的用户可选项，三张表都按单局值排序与取行。
 */
type RewardBasis = 'hour' | 'play';

/** 该基准下的两个收益轴（hour = 点/时·道具/时；play = 点/次·道具/次） */
const axisOf = (draft: PickDraft, basis: RewardBasis): { pt: number; items: number } =>
    basis === 'play' ? { pt: draft.pointsPerPlay, items: draft.itemsPerPlay } : { pt: draft.pointsPerHour, items: draft.itemsPerHour };

// ---------------------------------------------------------------- 小工具

function* combinationIndices(n: number, k: number): Generator<number[]> {
    if (k > n) return;
    const idx = Array.from({ length: k }, (_, i) => i);
    for (;;) {
        yield idx.slice();
        let i = k - 1;
        while (i >= 0 && idx[i] === n - k + i) i--;
        if (i < 0) return;
        idx[i]++;
        for (let j = i + 1; j < k; j++) idx[j] = idx[j - 1] + 1;
    }
}

function fmt(value: number): string {
    return Math.round(value).toLocaleString('en-US');
}

function deckKey(row: DeckRow): string {
    return `${row.members.map(m => m.cardId).join('-')}/${row.supports.map(s => s.cardId).join('-')}`;
}

/** 报酬表 → 按评级索引；itemsSum = 该评级道具合计 */
function toRewardMap(rows: Array<{ scoreRank: number; points: number; items: Array<{ name: string; count: number }> }>): Map<number, Reward> {
    const map = new Map<number, Reward>();
    for (const row of rows) {
        const items = row.items.map(i => ({ name: i.name, count: i.count }));
        map.set(row.scoreRank, { points: row.points, items, itemsSum: items.reduce((s, i) => s + i.count, 0) });
    }
    return map;
}

// ---------------------------------------------------------------- 谱面阶梯与候选歌曲

/**
 * 把谱面折成「每首歌一张阶梯」：每档评级一行，只记**门槛分**与谱面系数 ——
 * 「最低综合力」不再预先烘焙（技能基准逐队不同），由扫描时按各队自己的基准现算：
 *   rate = base + 技能均值 × ΣW，minPower = ceil(threshold / rate)。
 *
 * `referenceMean` 是「排名基准」的技能均值（方案4 = 手填常数、方案2 = 权力加权中位数、其余 = live/+50%），
 * **只用于初步排序**（混池分组取前几的 efficiency）；评级判定一律走各队实际 live 基准。
 */
function buildLadder(
    bundle: MasterBundle,
    charts: ChartEfficiency[],
    referenceMean: number,
    /** 只收这些难度的谱面（不传 = 四难度全收）。方案1（暴力枚举）只收 HD/EX */
    onlyDifficulties?: number[]
): SongLadder[] {
    const songMeta = new Map(
        bundle.songs.map(s => [s[0], { bandId: s[3] ?? 0, musicType: s[7] ?? 0, tags: (s[8] ?? []) as number[] }])
    );
    const bySong = new Map<number, ChartEfficiency[]>();
    for (const chart of charts) {
        const list = bySong.get(chart.musicId);
        if (list) list.push(chart);
        else bySong.set(chart.musicId, [chart]);
    }

    const ladders: SongLadder[] = [];
    for (const [musicId, list] of bySong) {
        const meta = songMeta.get(musicId) ?? { bandId: 0, musicType: 0, tags: [] };
        const levels: LadderLevel[] = [];
        const chartsOf: SongLadder['charts'] = [];
        let efficiency = 0;
        for (const chart of list) {
            // 按难度收谱面：被滤掉的难度连 chartsOf 都不进（ladderRates 拿不到它的 rate，评级判定自然不涉及）
            if (onlyDifficulties && !onlyDifficulties.includes(chart.difficulty)) continue;
            const slots = chart.weightsFree.length;
            const sumW = chart.weightsFree.reduce((a, b) => a + b, 0);
            chartsOf.push({ difficulty: chart.difficulty, base: chart.baseFree, sumW, slots });
            const rate = chart.baseFree + referenceMean * sumW;
            if (!(rate > 0)) continue;
            const minutes = (chart.bgmMs + OVERHEAD_MS) / 60000;
            // efficiency **不乘**判定系数：它只用于混池取序（各曲同乘一个系数，序不变）
            if (minutes > 0) efficiency = Math.max(efficiency, rate / minutes);
            for (const [rankNumber, threshold] of chart.ranks) {
                if (!(threshold > 0)) continue;
                levels.push({
                    threshold,
                    rankNumber,
                    difficulty: chart.difficulty,
                    displayLevel: chart.displayLevel,
                    playMs: chart.bgmMs + OVERHEAD_MS,
                    playsPerHour: playsPerHour(chart),
                    musicMs: chart.bgmMs,
                });
            }
        }
        if (!levels.length) continue;
        // 评级升序；同评级更高难度排后面（并列取更高难度时先见到更难的那档）
        levels.sort((a, b) => a.rankNumber - b.rankNumber || b.difficulty - a.difficulty);
        ladders.push({ musicId, bandId: meta.bandId, musicType: meta.musicType, bestMusicTagIDs: meta.tags, efficiency, charts: chartsOf, levels });
    }
    return ladders;
}

/**
 * 混池：按 (乐团 × 属性) 分组，每组按效率取前 SONG_PER_GROUP 首。
 * 榜单最多只要 5 首，没必要把全曲库都算一遍。
 */
function pickSongPool(ladders: SongLadder[]): number[] {
    const groups = new Map<string, SongLadder[]>();
    for (const ladder of ladders) {
        const key = `${ladder.bandId}|${ladder.musicType}`;
        const list = groups.get(key);
        if (list) list.push(ladder);
        else groups.set(key, [ladder]);
    }
    const pool = new Set<number>();
    for (const list of groups.values()) {
        list.sort((a, b) => b.efficiency - a.efficiency || a.musicId - b.musicId);
        for (const ladder of list.slice(0, SONG_PER_GROUP)) pool.add(ladder.musicId);
    }
    return [...pool];
}

// ---------------------------------------------------------------- 候选编队

/**
 * 成员池：纯综合力前几名保底 + **每个加成档取档内 (力, 力×技能) 前沿** + 空位按单卡价值补满。
 *
 * ⚠ 老口径是「力前 5 保底 + 按单卡价值（力×(1+加成和)）排序补满」—— 价值是个标量，会把
 * 「低力高加成」的卡整张挤出池外：实测卡 19（力 29729、点+50%/参数+50%）输给力 61194 的零加成卡，
 * 反采用它凑出 +200% 点加成、暴力枚举被封顶在 +192%（账号上 88 首曲子全由此落后）。这正是
 * 记忆里点名过的成员池盲区。档内被支配的卡（力与力×技能都不占优）在任何歌、任何表上都赢不了，
 * 可以放心丢；**档与档之间必须都留**（加成不同，谁也支配不了谁）。池子仍受 MEMBER_POOL 上限约束，
 * 前沿超限时按力均匀抽稀（两端保住）；补满用的价值排序只填剩余空位。
 */
function buildMemberPool(bundle: MasterBundle, eventId: number, members: OwnedMember[]): OwnedMember[] {
    const powerOf = (m: OwnedMember): number => memberPower(bundle, m)?.total ?? 0;
    const skillOf = (m: OwnedMember): number => liveSkillBaseline(bundle, m);
    const valueOf = (m: OwnedMember): number => {
        const b = eventBonus(bundle, eventId, [m], []).total;
        return powerOf(m) * (1 + (b.parameter + b.eventPt + b.shopPt) / 10000);
    };
    const byPower = [...members].sort((a, b) => powerOf(b) - powerOf(a) || a.cardId - b.cardId);
    const pool: OwnedMember[] = [];
    const seen = new Set<number>();
    const push = (m: OwnedMember): void => {
        if (pool.length < MEMBER_POOL && !seen.has(m.cardId)) {
            seen.add(m.cardId);
            pool.push(m);
        }
    };

    // ① 力前几保底：天花板不被剪低
    for (const m of byPower.slice(0, MEMBER_POWER_GUARD)) push(m);

    // ② 每个加成档取档内 (力, 力×技能) 前沿 —— **档内被支配的卡在任何歌、任何表上都赢不了，
    //    档与档之间则必须都留**（档不同 = 加成不同，谁也支配不了谁），所以按档取前沿、不按标量排名。
    const tiers = new Map<string, OwnedMember[]>();
    for (const m of members) {
        const b = eventBonus(bundle, eventId, [m], []).total;
        const key = `${b.eventPt}|${b.shopPt}|${b.parameter}`;
        const list = tiers.get(key);
        if (list) list.push(m);
        else tiers.set(key, [m]);
    }
    const front: OwnedMember[] = [];
    for (const list of tiers.values()) {
        const sorted = [...list].sort(
            (a, b) => powerOf(b) - powerOf(a) || powerOf(b) * skillOf(b) - powerOf(a) * skillOf(a) || a.cardId - b.cardId
        );
        let bestPowerSkill = -Infinity;
        for (const m of sorted) {
            const powerSkill = powerOf(m) * skillOf(m);
            if (powerSkill > bestPowerSkill) {
                bestPowerSkill = powerSkill;
                front.push(m);
            }
        }
    }
    // 前沿装不下就按力均匀抽稀（两端保住），别整段丢；装得下就全留
    const room = MEMBER_POOL - pool.length;
    if (front.length <= room) {
        for (const m of front) push(m);
    } else {
        front.sort((a, b) => powerOf(b) - powerOf(a) || a.cardId - b.cardId);
        const picked = new Set<number>();
        for (let i = 0; i < room; i++) {
            const idx = room === 1 ? 0 : Math.round((i * (front.length - 1)) / (room - 1));
            if (!picked.has(idx)) {
                picked.add(idx);
                push(front[idx]);
            }
        }
        for (const m of front) push(m); // 抽稀出现重复时补满
    }

    // ③ 还有空位就按单卡价值补（覆盖「零加成但力高」这类没进前沿的角落）
    for (const m of [...members].sort((a, b) => valueOf(b) - valueOf(a) || a.cardId - b.cardId)) push(m);
    return pool;
}

/**
 * 留影候选组合。
 *
 * ⚠ 老写法是「按单卡价值排序后取**字典序前 8 组**」—— 那 8 组的前四位永远是同一批卡（只有末位在换），
 * 于是「把点/交换所加成高的留影换进来」的整类组合根本没进过候选：实测同一套成员卡下，
 * 队伍反采给的 `52-51-19-58-12`（交换所 +110%）就落在这批盲区里，暴力枚举那边只能拿到 +82% 的组合。
 * 漏的不是一首歌，是「支援率 ↔ 加成」整整一段前沿（本账号上 12 组）。
 *
 * 现在按**四轴 Pareto** 选：支援率合计 / 点加成 / 交换所加成 / 参数加成 —— 这四样都与成员卡无关
 * （加成是加在报酬与参数上的，支援率只是乘上各成员的 calculation_base），所以可以在小池上放心枚举
 * 全部 5 元组、留前沿再抽稀。**组数与老口径一样（≤ SUPPORT_COMBOS + 纯支援率那组）**，扫描成本不变。
 */
function buildSupportCombos(
    bundle: MasterBundle,
    eventId: number,
    supports: OwnedSupport[],
    value: (s: OwnedSupport) => number,
    /**
     * 额外轴（**挑战·最大出分专用**）：该留影卡最多能给技能窗口延长多少 ms。
     * 不传 = 不参与取样与前沿（其余模式的输出逐字节不变）。
     */
    extra?: (s: OwnedSupport) => number
): OwnedSupport[][] {
    if (supports.length < DECK_SIZE) return [[]];
    type Stat = { card: OwnedSupport; rate: number; pt: number; shop: number; param: number; extra: number };
    const all: Stat[] = supports.map(card => {
        const rates = supportRates(bundle, card);
        const bonus = eventBonus(bundle, eventId, [], [card]).total;
        return {
            card,
            rate: rates[0] + rates[1] + rates[2],
            pt: bonus.eventPt,
            shop: bonus.shopPt,
            param: bonus.parameter,
            extra: extra?.(card) ?? 0,
        };
    });
    /**
     * 小池 = 各轴头部的并集（价值 / 支援率 / 三项加成）。
     *
     * ⚠ 头部**必须带上与截断值并列的卡**：老写法 `slice(0, 4)` 会在并列处整批丢卡 —— 实测交换轴
     * 前 4 名是 60/50/45/40%，第 5 名起五张卡并列 32%（16/17/18/20/61），其中 **61（率 3900）**
     * 才是「率 ↔ 交换」前沿上真正有用的那张，却被并列截断挤出了池子 —— 挑战榜的 227% 组合
     * 因此整条漏掉（参考站 vs 本站的那次差异）。并列补齐后这类损失不再发生；`tieCap` 防病态数据
     * （某些轴上大半个卡库并列同值）把池子撑爆。
     */
    const head = (key: 'value' | 'rate' | 'pt' | 'shop' | 'param' | 'extra', n: number): Stat[] => {
        const at = (s: Stat): number => (key === 'value' ? value(s.card) : s[key]);
        const sorted = [...all].sort((a, b) => at(b) - at(a));
        if (sorted.length <= n) return sorted;
        const cut = at(sorted[n - 1]);
        return sorted.filter((s, i) => i < n || (at(s) === cut && i < n + 12));
    };
    const pool = [
        ...new Map(
            [
                ...head('value', SUPPORT_POOL),
                ...head('rate', 6),
                ...head('pt', 6),
                ...head('shop', 6),
                ...head('param', 6),
                ...(extra ? head('extra', 6) : []),
            ].map(x => [x.card.cardId, x])
        ).values(),
    ];

    const sets: SupportSetStat[] = [];
    for (const combo of combinationIndices(pool.length, DECK_SIZE)) {
        const picked = combo.map(i => pool[i]);
        sets.push({
            cards: picked.map(p => p.card),
            rate: picked.reduce((n, c) => n + c.rate, 0),
            pt: picked.reduce((n, c) => n + c.pt, 0),
            shop: picked.reduce((n, c) => n + c.shop, 0),
            param: picked.reduce((n, c) => n + c.param, 0),
            extra: picked.reduce((n, c) => n + c.extra, 0),
        });
    }
    const combos = paretoSupportSets(sets, SUPPORT_COMBOS, !!extra);
    // 纯支援率最高的那组兜底（前沿里通常已有；没有就补，且避免与已选重复）
    const byRate = [...supports].sort(
        (a, b) => supportRates(bundle, b).reduce((x, y) => x + y, 0) - supportRates(bundle, a).reduce((x, y) => x + y, 0)
    );
    const pureTop = byRate.slice(0, DECK_SIZE);
    const pureKey = pureTop.map(s => s.cardId).sort((a, b) => a - b).join('-');
    if (!combos.some(c => c.map(s => s.cardId).sort((a, b) => a - b).join('-') === pureKey)) combos.push(pureTop);
    return combos;
}

/** 一组 5 张留影的各轴统计（各轴都与成员卡无关，所以能拿它做精确的支配剪枝） */
interface SupportSetStat {
    cards: OwnedSupport[];
    rate: number;
    pt: number;
    shop: number;
    param: number;
    /** 额外轴（最大出分：最大可给技能窗口延长 ms；其余模式恒 0、不参与前沿） */
    extra: number;
}

/**
 * 四轴 Pareto + 前沿上**均匀抽稀**（两端都要保住：最高支援率 / 最高加成）。
 * 被支配的组合在任何歌、任何表上都赢不了（四个轴对收益/综合力都单调）—— 精确剪枝。
 * 池内枚举出的 5 元组在池规模上直接过一遍，够用。
 */
function paretoSupportSets(sets: SupportSetStat[], limit: number, withExtra = false): OwnedSupport[][] {
    const dominates = (f: SupportSetStat, e: SupportSetStat): boolean =>
        f.rate >= e.rate && f.pt >= e.pt && f.shop >= e.shop && f.param >= e.param && (!withExtra || f.extra >= e.extra);
    sets.sort((a, b) => b.rate - a.rate || b.pt - a.pt || b.shop - a.shop);
    const front: SupportSetStat[] = [];
    for (const set of sets) {
        if (front.some(f => dominates(f, set))) continue;
        for (let i = front.length - 1; i >= 0; i--) if (dominates(set, front[i])) front.splice(i, 1);
        front.push(set);
    }
    front.sort((a, b) => b.rate - a.rate || b.pt + b.shop - (a.pt + a.shop) || b.extra - a.extra);
    const picked: SupportSetStat[] = [];
    const m = Math.min(limit, front.length);
    for (let i = 0; i < m; i++) {
        const idx = m === 1 ? 0 : Math.round((i * (front.length - 1)) / (m - 1));
        if (!picked.includes(front[idx])) picked.push(front[idx]);
    }
    return picked.map(s => s.cards);
}

/**
 * 留影小池的「单卡价值」（`buildSupportCombos` 的取样轴之一）：支援率合计 ×(1 + 该卡活动加成和)。
 *
 * 活动收益模式与「挑战·最大出分」共用。**收成一个函数是必须的**：两处各写一份的话，
 * `_diag-reverse-vs-enum.ts` / `_check-metric-dimensions.ts` 靠字符串锚点克隆本文件，
 * 其中 `const supportCombos = buildSupportCombos(bundle, event.eventId, supports, supportValue);`
 * 这一行必须**全文唯一** —— 克隆脚本一旦撞车就整条自检跑不起来。
 */
function supportCardValue(bundle: MasterBundle, eventId: number, s: OwnedSupport): number {
    const rates = supportRates(bundle, s);
    const own = rates[0] + rates[1] + rates[2];
    const b = eventBonus(bundle, eventId, [], [s]);
    return own * (1 + (b.total.parameter + b.total.eventPt + b.total.shopPt) / 10000);
}

/**
 * 技能基准的「权力加权中位数」（方案2 的排名基准）：按卡力权重累计到一半处那档。
 * 结果天然偏向高综合力的卡（低力卡拉不动累计权重），与搜索的偏好一致。
 */
function weightedMedianBaseline(bundle: MasterBundle, memberPool: OwnedMember[]): number {
    const items = memberPool
        .map(m => ({ w: memberPower(bundle, m)?.total ?? 0, v: liveSkillBaseline(bundle, m) }))
        .filter(x => x.w > 0)
        .sort((a, b) => a.v - b.v || a.w - b.w);
    if (!items.length) return SKILL_BASELINE_FLAT;
    const total = items.reduce((sum, x) => sum + x.w, 0);
    let acc = 0;
    for (const item of items) {
        acc += item.w;
        if (acc >= total / 2) return item.v;
    }
    return items[items.length - 1].v;
}

/**
 * ① 枚举：每套编队的「基准综合力 + 加成」。
 *
 * 自由live 的基准综合力**不传 bonus**（parameter 不加进综合力）；挑战那份到需要时再算。
 * 排列优化（`full` 档下队长技能跟着 3 号位那张卡走，卡序又决定「成员 i ↔ 留影 i」的配对）
 * 不在这里做 —— 7 万多套每套试几十次太贵，挪到候选集上（见 `refineArrangement`）。
 * 但这里先按**规范摆法**（成员力降序 ↔ 留影支援率降序）落座再算基准综合力 —— 全是同一摆法，
 * 后面的四轴支配剪枝才是可比的（踩过：池序乱摆时两套相同卡组的幂值互不可比，剪枝会把
 * 「加成更高、但摆法没占到便宜」的队剪掉）。
 */
function enumerateDecks(
    bundle: MasterBundle,
    eventId: number,
    input: OptimizeInput,
    memberPool: OwnedMember[],
    supportCombos: OwnedSupport[][],
    characterRanks: Map<number, number>,
    bandItemLevels: Map<number, number>,
    precision: DeckPrecision
): DeckRow[] {
    const rows: DeckRow[] = [];
    // 池内卡力 / 支援率预计算：每套组合只排序、不重复查表
    const poolPower = new Map(memberPool.map(m => [m.cardId, memberPower(bundle, m)?.total ?? 0]));
    const rateOf = new Map<number, number>();
    for (const combo of supportCombos) {
        for (const s of combo) {
            if (!rateOf.has(s.cardId)) rateOf.set(s.cardId, supportRates(bundle, s).reduce((a, b) => a + b, 0));
        }
    }
    for (const combo of combinationIndices(memberPool.length, DECK_SIZE)) {
        const picked = combo.map(i => memberPool[i]);
        // 同一角色只能上一张角色卡（参考站组卡器的 legality "duplicate-character"）
        if (hasDuplicateCharacter(bundle, picked)) continue;
        // 技能基准只跟成员卡有关（留影不参与评分模型），每套成员组合算一次。
        // ⚠ 这里**永远用各卡实际 live 技能**：评级与收益是最终口径（用户 2026-10-10 拍板），
        // 方案自己的基准（方案4 的手填值、非全量档的 +50%）只允许影响**初步排序**（referenceMean → 混池取序）。
        const skills = deckSkillBaseline(bundle, picked, 'live');
        const meanSkill = skillMean(skills, skills.length);
        const members = [...picked].sort(
            (a, b) => (poolPower.get(b.cardId) ?? 0) - (poolPower.get(a.cardId) ?? 0) || a.cardId - b.cardId
        );
        for (const snapSet of supportCombos) {
            const supports = [...snapSet].sort(
                (a, b) => (rateOf.get(b.cardId) ?? 0) - (rateOf.get(a.cardId) ?? 0) || a.cardId - b.cardId
            );
            const powerFree = deckPower(bundle, {
                members,
                supports,
                characterRanks,
                bandItemLevels,
                precision,
                tgwCardRank: input.tgwCardRank,
            }).total;
            const bonus = eventBonus(bundle, eventId, members, supports);
            rows.push({
                members,
                supports,
                powerFree,
                powerChallenge: null,
                eventPt: bonus.total.eventPt,
                shopPt: bonus.total.shopPt,
                paramRate: bonus.total.parameter,
                skillMean: meanSkill,
            });
        }
    }
    return rows;
}

/**
 * `full` 档的**排列优化**（成员↔留影配对 + 队长）：队长技能只由 3 号位那张卡决定，而卡序又决定
 * 「成员 i ↔ 留影 i」的配对（支援率、类型链接都吃这对配对）—— 同一组「成员集 + 留影集」换个摆法，
 * 综合力能差 6% 上下，而这个差别会直接改评级（实测：同一套队按旧写法排出来只能到评级 3，
 * 换个摆法就到评级 4；反采（按力降序摆）碰巧配得更好时，枚举的同一套队反而输给反采 ——
 * 用户 2026-10-11 报的「反采 > 暴力枚举」）。
 *
 * 探索逻辑在 `deck.ts` 的 `arrangeBest`（普通模式也用同一套；那边还会带留影池做替换搜索）。
 * 这里只对候选集做（几百套 × 几十次评估），不做全枚举。挑战榜要连 parameter 加成一起算，
 * 所以 perMember/perSupport 也得跟着新卡序重算。
 */
function refineArrangement(
    bundle: MasterBundle,
    eventId: number,
    input: OptimizeInput,
    rows: DeckRow[],
    characterRanks: Map<number, number>,
    bandItemLevels: Map<number, number>,
    precision: DeckPrecision,
    challenge: boolean
): DeckRow[] {
    if (precision !== 'full') return rows;
    return rows.map(row => {
        const powerOf = (members: OwnedMember[], supports: OwnedSupport[]): number => {
            const bonus = challenge ? eventBonus(bundle, eventId, members, supports) : undefined;
            return deckPower(bundle, {
                members,
                supports,
                characterRanks,
                bandItemLevels,
                precision,
                tgwCardRank: input.tgwCardRank,
                ...(bonus ? { bonus: { perMember: bonus.perMember, perSupport: bonus.perSupport } } : {}),
            }).total;
        };
        const arranged = arrangeBest(bundle, row.members, row.supports, powerOf);
        return challenge
            ? { ...row, members: arranged.members, supports: arranged.supports, powerChallenge: arranged.power }
            : { ...row, members: arranged.members, supports: arranged.supports, powerFree: arranged.power };
    });
}

/**
 * ② 四维 Pareto：按 (power, power×技能均值, eventPt, shopPt) 剔掉被支配的编队。
 *
 * 得分 = power·base + (power·技能均值)·ΣW，两个 power 轴对收益都单调（base、ΣW ≥ 0），
 * 两个加成是线性乘子 ⇒ 被支配的队在任何歌、任何表上都不可能赢 —— 仍是**精确**剪枝。
 * 方案4 的技能均值是常数（统一 60%），boost 轴与 power 轴同步，退化成原三维支配。
 * 再额外保留几个单项前几（全量档逐歌综合力会变，给精修留余地）。
 */
function tightenCandidates(rows: DeckRow[], powerOf: (r: DeckRow) => number, sigOf: (r: DeckRow) => string): DeckRow[] {
    // 先按 (power, boost, eventPt, shopPt [, 全量档的逐歌加成签名]) 去重：这几万套里大量组合的判定数完全一样，
    // 后面每一套都要跟前沿逐个比，去重能把 Pareto 那一趟的成本压下一个数量级。
    const unique = new Map<string, { row: DeckRow; power: number; boost: number }>();
    for (const row of rows) {
        const power = powerOf(row);
        const boost = power * row.skillMean;
        const key = `${power}|${boost}|${row.eventPt}|${row.shopPt}|${sigOf(row)}`;
        if (!unique.has(key)) unique.set(key, { row, power, boost });
    }
    type Entry = { row: DeckRow; power: number; boost: number };
    const dominates = (f: Entry, e: Entry): boolean =>
        f.power >= e.power && f.boost >= e.boost && f.row.eventPt >= e.row.eventPt && f.row.shopPt >= e.row.shopPt;
    const entries = [...unique.values()];
    entries.sort((a, b) => b.power - a.power || b.boost - a.boost || b.row.eventPt - a.row.eventPt || b.row.shopPt - a.row.shopPt);
    const front: Entry[] = [];
    for (const entry of entries) {
        let dominated = false;
        for (const f of front) {
            if (dominates(f, entry)) {
                dominated = true;
                break;
            }
        }
        if (dominated) continue;
        for (let i = front.length - 1; i >= 0; i--) {
            if (dominates(entry, front[i])) front.splice(i, 1);
        }
        front.push(entry);
    }
    const keep = new Map<string, DeckRow>();
    const add = (row: DeckRow): void => {
        const key = deckKey(row);
        if (!keep.has(key)) keep.set(key, row);
    };
    for (const entry of front) add(entry.row);
    for (const entry of entries.slice(0, EXTRA_POWER_TOPS)) add(entry.row);
    for (const row of [...rows].sort((a, b) => b.eventPt - a.eventPt).slice(0, EXTRA_BONUS_TOPS)) add(row);
    for (const row of [...rows].sort((a, b) => b.shopPt - a.shopPt).slice(0, EXTRA_BONUS_TOPS)) add(row);
    return [...keep.values()];
}

/**
 * 挑战候选集：挑战的综合力含 parameter 加成，得把 bonus 传进 deckPower 才算得出。
 * 三维 Pareto 是在「自由综合力」上做的，不一定覆盖「加参数后」的前沿，所以再按
 * 「自由综合力 ×(1+参数加成)」与「参数加成」各补一批，一并送去算真实综合力。
 */
function challengeSeed(rows: DeckRow[], freeCandidates: DeckRow[]): DeckRow[] {
    const keep = new Map<string, DeckRow>();
    const add = (row: DeckRow): void => {
        const key = deckKey(row);
        if (!keep.has(key)) keep.set(key, row);
    };
    for (const row of freeCandidates) add(row);
    const byBoost = [...rows].sort(
        (a, b) =>
            b.powerFree * (1 + b.paramRate / 10000) - a.powerFree * (1 + a.paramRate / 10000) || b.powerFree - a.powerFree
    );
    for (const row of byBoost.slice(0, CHALLENGE_SEED_TOPS)) add(row);
    const byParam = [...rows].sort((a, b) => b.paramRate - a.paramRate || b.powerFree - a.powerFree);
    for (const row of byParam.slice(0, EXTRA_BONUS_TOPS)) add(row);
    return [...keep.values()];
}

/** 给挑战候选集补算含 parameter 加成的综合力 */
function withChallengePower(
    bundle: MasterBundle,
    eventId: number,
    input: OptimizeInput,
    rows: DeckRow[],
    characterRanks: Map<number, number>,
    bandItemLevels: Map<number, number>,
    precision: DeckPrecision
): DeckRow[] {
    return rows.map(row => {
        const bonus = eventBonus(bundle, eventId, row.members, row.supports);
        const power = deckPower(bundle, {
            members: row.members,
            supports: row.supports,
            characterRanks,
            bandItemLevels,
            precision,
            tgwCardRank: input.tgwCardRank,
            bonus: { perMember: bonus.perMember, perSupport: bonus.perSupport },
        }).total;
        return { ...row, powerChallenge: power };
    });
}

// ---------------------------------------------------------------- ③ 扫描

/** 方案3（曲长前 50）取几首（BGM 最短优先） */
const SHORT_SONG_TOP = 50;

/**
 * 一套编队在某一首歌上的草稿（band 内每档评级一条）—— `sweep` 与出榜后的留影替换爬山共用。
 *
 * `rankByDifficulty` = 该编队在这首歌各难度拿到的最高评级（ladderRanks 的结果）、
 * `bandMin` = 该曲 band 的下界（天花板往下 RANK_BAND 档）。口径与 sweep 逐字一致：
 * 每档评级的「所需综合力」取其各难度最小（并列取更高难度），单局收益下取整（点整笔、道具逐种类）。
 *
 * `consume` = 消耗档倍率（火 / CP，≥1 的整数）：乘在 `floorPerPlay` 的**计数内** ——
 * `floor(count × 倍率, rate)`。注意它**不等于**「先取整再乘」：报酬 ×2 且 +50% 加成、1 个道具时，
 * 乘进去是 floor(2×1.5)=3、分开算是 floor(1.5)×2=2（**有意**如此，别「优化」回去）。
 */
function deckDrafts(
    row: DeckRow,
    ladder: SongLadder,
    rewards: Map<number, Reward>,
    power: number,
    rates: number[],
    rankByDifficulty: Map<number, number>,
    bandMin: number,
    consume: number
): PickDraft[] {
    const list: PickDraft[] = [];
    // 每个可出场评级的「所需综合力」= 同评级各难度里最小（并列取更高难度）
    const bestByRank = new Map<number, { minPower: number; level: LadderLevel }>();
    for (const level of ladder.levels) {
        if (level.rankNumber < bandMin) continue;
        if ((rankByDifficulty.get(level.difficulty) ?? 0) < level.rankNumber) continue;
        const rate = rates[level.difficulty] ?? 0;
        if (!(rate > 0)) continue;
        const minPower = Math.ceil(level.threshold / rate);
        const cur = bestByRank.get(level.rankNumber);
        if (!cur || minPower < cur.minPower || (minPower === cur.minPower && level.difficulty > cur.level.difficulty)) {
            bestByRank.set(level.rankNumber, { minPower, level });
        }
    }
    // 从高评级往低扫：同一档报酬在多个难度都够时留下的已是更高难度（上面已按并列规则取好）
    for (const rankNumber of [...bestByRank.keys()].sort((a, b) => b - a)) {
        const reward = rewards.get(rankNumber);
        if (!reward) continue;
        const entry = bestByRank.get(rankNumber) as { minPower: number; level: LadderLevel };
        const variants = [...rankByDifficulty.entries()]
            .filter(([, rank]) => rank === rankNumber)
            .map(([difficulty]) => difficulty)
            .sort((a, b) => b - a);
        // 单局收益**下取整**（游戏按整数发放）：点数整笔取整、道具每个种类各自取整后合计；
        // 消耗倍率乘在取整**之内**（floor(count × 倍率, rate)，见函数头）；时薪 = 取整后的单局 × 局/时
        const pointsPerPlay = floorPerPlay(reward.points * consume, row.eventPt);
        const drops = reward.items.map(i => ({ name: i.name, count: floorPerPlay(i.count * consume, row.shopPt) }));
        const itemsPerPlay = drops.reduce((n, i) => n + i.count, 0);
        const pointsPerHour = pointsPerPlay * entry.level.playsPerHour;
        const itemsPerHour = itemsPerPlay * entry.level.playsPerHour;
        // 全部草稿都留在该曲候选集里（不做跨维度剪枝）—— 谁上榜由各表自己的准则决定
        list.push({
            deck: row,
            musicId: ladder.musicId,
            difficulty: entry.level.difficulty,
            displayLevel: entry.level.displayLevel,
            playMs: entry.level.playMs,
            playsPerHour: entry.level.playsPerHour,
            rankNumber,
            power,
            rate: rates[entry.level.difficulty] ?? 0,
            difficultyVariants: variants,
            requiredPower: entry.minPower,
            musicMs: entry.level.musicMs,
            pointsPerPlay,
            itemsPerPlay,
            pointsPerHour,
            itemsPerHour,
            drops,
        });
    }
    return list;
}


/**
 * 只对候选编队 × 候选歌曲算收益：每首歌先定「卡库天花板」（**逐队按各自的实际技能基准**判定），
 * 再只算天花板往下 RANK_BAND 档。两档混在同一个候选集里（低的评级凭更高加成照样能排前面）。
 *
 * ⚠ 这里**不把草稿放进任何 Pareto 剪枝**：被剪掉的支配点对三张收益表确实赢不了，但评级表只比
 * 「评级 → 加成」，一个「低一档 + 高加成」的点可以在收益上支配「顶评级 + 零加成」的点，把它剪掉
 * 就等于藏起了该曲真正的天花板。四张表各自在这份完整候选集上按自己的目标维度取最大（见 buildBoardDraft）。
 *
 * `skillsOf` 给出每套编队的技能基准**均值**（**一律 = 该队各槽的实际 live 技能**，与方案无关）；
 * 评级判定与「所需综合力」都按各队自己的基准现算（minPower = ceil(threshold / rate)）。
 * `factor` = 判定比率折算的分数系数（乘在 rate 上）；`consume` = 该 scope 的消耗倍率（火/CP）。
 * `exactPower` 给了就按「编队 + 歌」取全量档逐歌精修后的综合力（键 = `${deckKey}|${musicId}`）。
 */
function sweep(
    candidates: DeckRow[],
    ladders: SongLadder[],
    rewards: Map<number, Reward>,
    powerOf: (r: DeckRow) => number,
    skillsOf: (r: DeckRow) => number,
    factor: number,
    consume: number,
    exactPower?: Map<string, number>
): Map<number, PickDraft[]> {
    const out = new Map<number, PickDraft[]>();
    if (!candidates.length || !rewards.size) return out;

    for (const ladder of ladders) {
        // 天花板：卡库在这首歌能到的最高评级；再往下只保留 RANK_BAND 档
        let ceiling = 0;
        const ranksOf = new Map<DeckRow, Map<number, number>>();
        for (const row of candidates) {
            const power = exactPower?.get(`${deckKey(row)}|${ladder.musicId}`) ?? powerOf(row);
            const ranks = ladderRanks(ladder, power, ladderRates(ladder, skillsOf(row), factor));
            ranksOf.set(row, ranks);
            for (const rank of ranks.values()) if (rank > ceiling) ceiling = rank;
        }
        const bandMin = ceiling - (RANK_BAND - 1);
        if (bandMin < 2) continue;

        const list: PickDraft[] = [];
        for (const row of candidates) {
            const power = exactPower?.get(`${deckKey(row)}|${ladder.musicId}`) ?? powerOf(row);
            const rates = ladderRates(ladder, skillsOf(row), factor);
            const rankByDifficulty = ranksOf.get(row);
            if (!rankByDifficulty || !rankByDifficulty.size) continue;
            for (const draft of deckDrafts(row, ladder, rewards, power, rates, rankByDifficulty, bandMin, consume)) list.push(draft);
        }
        if (list.length) out.set(ladder.musicId, list);
    }
    return out;
}

// ---------------------------------------------------------------- 出榜

function metricValue(
    draft: PickDraft,
    metric: EventMetric,
    ptMax: number,
    itemsMax: number,
    basis: RewardBasis = 'hour'
): number {
    const axis = axisOf(draft, basis);
    if (metric === 'pt') return axis.pt;
    if (metric === 'items') return axis.items;
    // 「最高可达评级」表的排序值就是评级本身 —— 它不按收益排（口径详见 bestRankOf）
    if (metric === 'rank') return draft.rankNumber;
    return (ptMax > 0 ? axis.pt / ptMax : 0) + (itemsMax > 0 ? axis.items / itemsMax : 0);
}

/**
 * 同一首歌里某张表的行（**该表自己的目标维度**上的最大者）：
 *
 * 次序：本表指标降 → **同一评级且本表的「目标加成」也相同 → 取另一加成更高者**（用户 2026-10-11 口径：
 * 点数表的目标加成 = 点加成、道具表 = 交换所加成；相加表的目标是两者之和、没有「另一加成」，跳过这一步）
 * → 点/时降 → 道具/时降 → 难度高优先（难度收口同 sweep：完全并列时显示更难的那档）。
 *
 * 注意「同一评级」是这条并列规则的前提：不同评级的两个点（如 顶评级零加成 vs 低一档高加成）
 * 即使本表指标打平，也只按后面的固定次序收口 —— 收益口径是「不同评级直接比乘积」，不强行拉平评级。
 */
function bestOf(
    list: PickDraft[],
    metric: EventMetric,
    ptMax: number,
    itemsMax: number,
    basis: RewardBasis = 'hour'
): PickDraft | null {
    /** 该表的目标加成 / 另一加成（相加表两者都要用、没有主次，返回 null 表示不做这条收口） */
    const target = metric === 'pt' ? 'eventPt' : metric === 'items' ? 'shopPt' : null;
    const bonus = (draft: PickDraft): { target: number; other: number } => {
        const pt = draft.deck.eventPt;
        const shop = draft.deck.shopPt;
        return target === 'eventPt' ? { target: pt, other: shop } : { target: shop, other: pt };
    };
    let best: PickDraft | null = null;
    let bestValue = -Infinity;
    for (const draft of list) {
        const value = metricValue(draft, metric, ptMax, itemsMax, basis);
        let better = !best || value > bestValue + 1e-9;
        if (!better && best && Math.abs(value - bestValue) <= 1e-9) {
            const a = bonus(draft);
            const b = bonus(best);
            const axis = axisOf(draft, basis);
            const bestAxis = axisOf(best, basis);
            if (target !== null && draft.rankNumber === best.rankNumber && a.target === b.target && a.other !== b.other) {
                better = a.other > b.other; // 同一评级、目标加成相同 → 另一加成高者
            } else if (axis.pt !== bestAxis.pt) {
                better = axis.pt > bestAxis.pt;
            } else if (axis.items !== bestAxis.items) {
                better = axis.items > bestAxis.items;
            } else {
                better = draft.difficulty > best.difficulty;
            }
        }
        if (better) {
            best = draft;
            bestValue = value;
        }
    }
    return best;
}

/**
 * 「最高可达评级」那张表挑谁：**先比评级**（该曲可达的最高档），**同评级才比加成**
 * （活动点 + 交换所之和，单位 bp —— 用户口径）；还平的话按收益、道具收口，保证确定性。
 *
 * 这里是在该曲的**完整候选草稿**上挑的（sweep 不再做收益轴剪枝）—— 顶评级 + 零加成的编队
 * 哪怕被「低一档 + 高加成」的编队在收益上支配，也必须出现在这张表里。
 *
 * 注意判的是**可达**的评级：同一套队在这首歌有多个难度够到同一档时，draft 里已经是更难的那档
 * （见 sweep 的并列规则），这里不必再挑难度。
 *
 * 收益收口按该榜的口径（`basis`）：效率 → 点/时·道具/时；单局 → 点/次·道具/次。
 */
function bestRankOf(list: PickDraft[], basis: RewardBasis = 'hour'): PickDraft | null {
    const bonusOf = (draft: PickDraft): number => draft.deck.eventPt + draft.deck.shopPt;
    let best: PickDraft | null = null;
    let bestBonus = 0;
    let bestAxis = { pt: 0, items: 0 };
    for (const draft of list) {
        const bonus = bonusOf(draft);
        const axis = axisOf(draft, basis);
        const better =
            !best ||
            draft.rankNumber > best.rankNumber ||
            (draft.rankNumber === best.rankNumber &&
                (bonus > bestBonus ||
                    (bonus === bestBonus && (axis.pt > bestAxis.pt || (axis.pt === bestAxis.pt && axis.items > bestAxis.items)))));
        if (better) {
            best = draft;
            bestBonus = bonus;
            bestAxis = axis;
        }
    }
    return best;
}

/**
 * 某张表的「这行更好吗」判据 —— 与 bestOf / bestRankOf 同一套收口（出榜后的留影替换爬山用它）：
 * 点数/道具：指标降 → 同一评级且目标加成相同 → 另一加成高者 → 点/时 → 道具/时 → 难度高优先；
 * 相加：归一化相加降 → 点/时 → 道具/时 → 难度高优先；评级：评级降 → 加成（点+交换）降 → 收益收口。
 */
function betterForTable(
    cand: PickDraft,
    cur: PickDraft,
    metric: EventMetric,
    ptMax: number,
    itemsMax: number,
    basis: RewardBasis = 'hour'
): boolean {
    const candAxis = axisOf(cand, basis);
    const curAxis = axisOf(cur, basis);
    if (metric === 'rank') {
        if (cand.rankNumber !== cur.rankNumber) return cand.rankNumber > cur.rankNumber;
        const candBonus = cand.deck.eventPt + cand.deck.shopPt;
        const curBonus = cur.deck.eventPt + cur.deck.shopPt;
        if (candBonus !== curBonus) return candBonus > curBonus;
        if (candAxis.pt !== curAxis.pt) return candAxis.pt > curAxis.pt;
        return candAxis.items > curAxis.items;
    }
    const candValue = metricValue(cand, metric, ptMax, itemsMax, basis);
    const curValue = metricValue(cur, metric, ptMax, itemsMax, basis);
    if (Math.abs(candValue - curValue) > 1e-9) return candValue > curValue;
    const target = metric === 'pt' ? 'eventPt' : metric === 'items' ? 'shopPt' : null;
    if (target !== null && cand.rankNumber === cur.rankNumber) {
        const other = target === 'eventPt' ? 'shopPt' : 'eventPt';
        if (cand.deck[target] === cur.deck[target] && cand.deck[other] !== cur.deck[other]) return cand.deck[other] > cur.deck[other];
    }
    if (candAxis.pt !== curAxis.pt) return candAxis.pt > curAxis.pt;
    if (candAxis.items !== curAxis.items) return candAxis.items > curAxis.items;
    return cand.difficulty > cur.difficulty;
}

/**
 * 出榜后的「按表准则」留影替换爬山（用户 2026-10-11 拍板的 A 项）。
 *
 * 枚举层的留影候选是「小池 + 四轴 Pareto 前沿抽稀 ≤ SUPPORT_COMBOS 组」—— 池外/抽稀之外的组合会让
 * 某些表差 0.5~2%：实测挑战 items 行，参考站给的 227% 组合（留影 61）因并列截断被挤出池子而整条
 * 漏掉（我们只有 225% 的 58）。这里对**每张表已经选出来的行**做本地修补：
 *   · 候选 = **全卡库**（去重后，不再受小池/抽稀限制）；
 *   · 逐槽单卡替换，判据 = 该表自己的口径（betterForTable），迭代到不再提升（≤4 轮）；
 *   · 只重算「这一首歌 × 这套成员」的评级与收益（全量档带上逐歌综合力）—— 几万次轻量评估的量级。
 * 不动枚举 / 剪枝 / 小池，也不动四张表的准则。
 */
function polishPicks(
    ctx: {
        bundle: MasterBundle;
        eventId: number;
        input: OptimizeInput;
        characterRanks: Map<number, number>;
        bandItemLevels: Map<number, number>;
        precision: DeckPrecision;
        /** 判定比率折算的分数系数（乘在 rate 上） */
        factor: number;
        /** 该 scope 的消耗倍率（火/CP），乘在 floorPerPlay 的计数内 */
        consume: number;
    },
    ladderById: Map<number, SongLadder>,
    rewards: Map<number, Reward>,
    /** 该曲 band 的下界（天花板往下 RANK_BAND 档；从该曲候选草稿的评级里取 min） */
    bandById: Map<number, number>,
    challenge: boolean,
    metric: EventMetric,
    ptMax: number,
    itemsMax: number,
    /** 该榜的收益口径（效率/单局）—— 判据与排序都按它取轴 */
    basis: RewardBasis,
    picks: Array<{ musicId: number; draft: PickDraft }>,
    library: OwnedSupport[],
    /** 同套队在各表之间重复评估的缓存（键 = 曲|范围|成员卡序|留影卡序 —— 卡序参与配对，必须带上） */
    draftCache: Map<string, PickDraft[]>
): Array<{ musicId: number; draft: PickDraft }> {
    return picks.map(pick => {
        const ladder = ladderById.get(pick.musicId);
        const bandMin = bandById.get(pick.musicId);
        if (!ladder || bandMin === undefined) return pick;
        const members = pick.draft.deck.members;
        const meanSkill = pick.draft.deck.skillMean;
        const evaluate = (supports: OwnedSupport[]): PickDraft | null => {
            const cacheKey = `${pick.musicId}|${challenge ? 'c' : 'f'}|${members.map(m => m.cardId).join('-')}|${supports.map(s => s.cardId).join('-')}`;
            const cached = draftCache.get(cacheKey);
            if (cached) return cached.length ? pickBest(cached) : null;
            const bonus = eventBonus(ctx.bundle, ctx.eventId, members, supports);
            const power = deckPower(ctx.bundle, {
                members,
                supports,
                characterRanks: ctx.characterRanks,
                bandItemLevels: ctx.bandItemLevels,
                precision: ctx.precision,
                tgwCardRank: ctx.input.tgwCardRank,
                ...(ctx.precision === 'full' ? { song: { musicType: ladder.musicType, bestMusicTagIDs: ladder.bestMusicTagIDs } } : {}),
                ...(challenge ? { bonus: { perMember: bonus.perMember, perSupport: bonus.perSupport } } : {}),
            }).total;
            const rates = ladderRates(ladder, meanSkill, ctx.factor);
            const rankByDifficulty = ladderRanks(ladder, power, rates);
            if (!rankByDifficulty.size) return null;
            // powerFree / powerChallenge 只当「挑战标记」用（明细在物化时重算），这里保留原值
            const row: DeckRow = {
                ...pick.draft.deck,
                supports,
                eventPt: bonus.total.eventPt,
                shopPt: bonus.total.shopPt,
                paramRate: bonus.total.parameter,
            };
            const drafts = deckDrafts(row, ladder, rewards, power, rates, rankByDifficulty, bandMin, ctx.consume);
            draftCache.set(cacheKey, drafts);
            return drafts.length ? pickBest(drafts) : null;
        };
        /** 从一套草稿里按该表准则挑最好的一条 */
        function pickBest(drafts: PickDraft[]): PickDraft {
            let best = drafts[0];
            for (const draft of drafts) if (betterForTable(draft, best, metric, ptMax, itemsMax, basis)) best = draft;
            return best;
        }
        let current = pick.draft;
        let supports = [...current.deck.supports];
        for (let round = 0; round < 4; round++) {
            let improved = false;
            for (let i = 0; i < supports.length; i++) {
                for (const card of library) {
                    if (supports.some(s => s.cardId === card.cardId)) continue;
                    const trial = [...supports];
                    trial[i] = card;
                    const draft = evaluate(trial);
                    if (draft && betterForTable(draft, current, metric, ptMax, itemsMax, basis)) {
                        current = draft;
                        supports = trial;
                        improved = true;
                    }
                }
            }
            if (!improved) break;
        }
        return { musicId: pick.musicId, draft: current };
    });
}

/**
 * 出榜：一个 scope 的表（返草稿，物化时再补编队明细）。
 *
 * **每张表都是一次独立搜索**：在同 scope 的完整候选草稿上按自己的目标维度取逐曲最大
 * （点数 → bestOf('pt') / 道具 → bestOf('items') / 相加 → bestOf('sum') / 评级 → bestRankOf），
 * 行再按各自的口径排序。绝不出现「一张表的结果被另一张表的准则左右」。
 *
 * 自由live 出**四张**：点数 / 道具 / 相加（都按收益排）+ **最高可达评级**（评级优先，不按收益）；
 * 挑战榜只出前三种 —— 挑战曲池窄、评级本来就顶格，这张表没什么信息量。
 */
function buildBoardDraft(
    scope: EventBoardScope,
    title: string,
    lists: Map<number, PickDraft[]>,
    songIds: number[],
    /** 可选：这里出现过的曲目不上榜（当前两榜各自取最优，传 null） */
    avoid: BoardDraft | null,
    topN: number,
    /** 该榜的收益口径（自由/乐队榜恒 'hour'；挑战榜可 'play'） */
    basis: RewardBasis = 'hour'
): BoardDraft {
    const allowed = new Set(songIds);
    const scoped = [...lists.entries()].filter(([musicId]) => allowed.has(musicId));

    // 归一化基准取该 scope 内所有 (编队,歌曲) 对在该口径下的最大值 —— 不是只取入榜行的，
    // 免得「选谁取决于基准」；单局口径下这两个就是**单局**最大值（/次，不是 /时）
    let ptMax = 0;
    let itemsMax = 0;
    for (const [, list] of scoped) {
        for (const draft of list) {
            const axis = axisOf(draft, basis);
            ptMax = Math.max(ptMax, axis.pt);
            itemsMax = Math.max(itemsMax, axis.items);
        }
    }

    const used = new Set<number>();
    if (avoid) for (const table of avoid.tables) for (const pick of table.picks) used.add(pick.musicId);

    const metrics: EventMetric[] =
        scope === 'challenge' ? ['pt', 'items', 'sum'] : ['pt', 'items', 'sum', 'rank'];
    const tables = metrics.map(metric => {
        const bests: Array<{ musicId: number; draft: PickDraft; value: number }> = [];
        for (const [musicId, list] of scoped) {
            if (used.has(musicId)) continue;
            const draft = metric === 'rank' ? bestRankOf(list, basis) : bestOf(list, metric, ptMax, itemsMax, basis);
            if (draft) bests.push({ musicId, draft, value: metricValue(draft, metric, ptMax, itemsMax, basis) });
        }
        bests.sort(
            (a, b) =>
                b.value - a.value ||
                // 「最高可达评级」同级比**时长**（短优先，与普通模式的效率曲同口径）；
                // 三张收益表继续按该口径下的 点 → 道具 固定次序比
                (metric === 'rank'
                    ? a.draft.playMs - b.draft.playMs
                    : axisOf(b.draft, basis).pt - axisOf(a.draft, basis).pt ||
                      axisOf(b.draft, basis).items - axisOf(a.draft, basis).items) ||
                a.musicId - b.musicId
        );
        return { metric, picks: bests.slice(0, topN).map(x => ({ musicId: x.musicId, draft: x.draft })) };
    });

    return { scope, title, ptMax, itemsMax, basis, tables };
}

/** 榜单里出现过的曲目（给活动乐队榜去重用） */
function draftSongs(board: BoardDraft): Set<number> {
    const set = new Set<number>();
    for (const table of board.tables) for (const pick of table.picks) set.add(pick.musicId);
    return set;
}

/**
 * 全量档逐歌精修：typeBonus / 偏好曲跟着歌走，基准综合力选出来的榜在前几名可能换评级。
 * 只对入榜候选（及其所在歌的候选编队）重算「含歌综合力」，预算几十首歌 × 几十套编队。
 */
function refineSongs(
    bundle: MasterBundle,
    eventId: number,
    input: OptimizeInput,
    candidates: DeckRow[],
    lists: Map<number, PickDraft[]>,
    songs: Set<number>,
    ladderById: Map<number, SongLadder>,
    powerOf: (r: DeckRow) => number,
    skillsOf: (r: DeckRow) => number,
    /** 判定比率折算的分数系数（天花板判定与 sweep 同一套） */
    factor: number,
    characterRanks: Map<number, number>,
    bandItemLevels: Map<number, number>,
    /** 挑战模式要带上 parameter 加成 */
    challenge: boolean,
    out: Map<string, number>
): void {
    const byPower = [...candidates].sort((a, b) => powerOf(b) - powerOf(a));
    for (const musicId of songs) {
        const ladder = ladderById.get(musicId);
        if (!ladder) continue;
        // 精修集合：该曲候选（Pareto 集）+ 基准综合力前若干 + **基准评级离天花板不超过 RANK_BAND 档的队**。
        // 最后这条不能省：逐歌精修后综合力会涨几个百分点，可能刚好把某队顶上一档
        //（实测过：基准 398,056 → 该曲 414,649，C 档升 B 档），只按基准综合力取前几名会把它漏掉。
        // 天花板逐队按各自的实际技能基准判定（方案0~3 各队基准不同）。
        let ceiling = 0;
        const bestRank = new Map<DeckRow, number>();
        for (const row of candidates) {
            let rank = 0;
            for (const r of ladderRanks(ladder, powerOf(row), ladderRates(ladder, skillsOf(row), factor)).values()) {
                if (r > rank) rank = r;
            }
            bestRank.set(row, rank);
            if (rank > ceiling) ceiling = rank;
        }
        const nearMin = ceiling - RANK_BAND;
        const picked = new Map<string, DeckRow>();
        for (const draft of lists.get(musicId) ?? []) picked.set(deckKey(draft.deck), draft.deck);
        for (const row of byPower.slice(0, REFINE_DECKS)) picked.set(deckKey(row), row);
        for (const row of candidates) {
            const rank = bestRank.get(row) ?? 0;
            if (rank >= nearMin && rank > 0) picked.set(deckKey(row), row);
        }
        for (const row of picked.values()) {
            const bonus = challenge ? eventBonus(bundle, eventId, row.members, row.supports) : undefined;
            const power = deckPower(bundle, {
                members: row.members,
                supports: row.supports,
                characterRanks,
                bandItemLevels,
                precision: 'full',
                tgwCardRank: input.tgwCardRank,
                song: { musicType: ladder.musicType, bestMusicTagIDs: ladder.bestMusicTagIDs },
                ...(bonus ? { bonus: { perMember: bonus.perMember, perSupport: bonus.perSupport } } : {}),
            }).total;
            out.set(`${deckKey(row)}|${musicId}`, power);
        }
    }
}

// ---------------------------------------------------------------- 对外入口

export function optimizeEvent(input: OptimizeInput, event: OptimizeEvent): OptimizeResult {
    const { bundle, charts } = input;
    const precision: DeckPrecision = input.precision ?? 'precise';
    const scheme: DeckScheme = input.scheme ?? 4;
    const baseline = baselineForScheme(scheme, precision, input.skillBaselinePercent);
    const notes: string[] = [];
    /** 用户勾选的搜索难度（0=EZ … 3=EX）；undefined = 未指定，按各方案旧口径 */
    const requestedDifficulties = input.difficulties?.length ? normalizeDifficulties(input.difficulties) : undefined;
    const shortDiffText = (diffs: number[]): string => diffs.map(difficultyShortLabel).join('/');

    const members = input.cards.members.map(m => ({ cardId: m[0], level: m[1], training: m[2], awakening: m[3], liveSkillLevel: m[4] }));
    const supports = input.cards.supports.map(s => ({ cardId: s[0], level: s[1], limitBreak: s[2] }));
    const characterRanks = new Map(input.cards.characters.map(c => [c[0], c[1]]));
    const bandItemLevels = new Map(input.items.bandItems.map(b => [b[0], b[1]]));

    if (members.length < DECK_SIZE) {
        return { mode: 'event', decks: [], songs: [], combos: [], boards: [], notes: ['成员卡不足 5 张，组不了队。'] };
    }

    // 判定比率折算的分数系数（默认 AP ⇒ 恰为 1.0，与旧版逐字节一致）。
    // 系数 0（PERFECT/GREAT/GOOD 全 0 = 全是 MISS）时期望得分恒为 0 —— 一首歌都评不出级，直接早退。
    const factor = judgementFactor(input.judgement);
    if (!(factor > 0)) {
        return {
            mode: 'event',
            decks: [],
            songs: [],
            combos: [],
            boards: [],
            notes: ['判定比率全是 MISS（期望得分系数为 0），期望得分恒为 0，算不出评级。'],
        };
    }
    // 消耗档倍率（缺省 ×1，归一到整数）：自由live 用火档、挑战live 用 CP 档，各自乘在同 scope 的
    // 单局收益取整内（见 deckDrafts）。**别的任何地方都不得再乘一遍**。
    const freeConsume = normalizeBoost(input.liveMusicBoost);
    const challengeConsume = normalizeBoost(input.challengeMusicBoost);
    // 挑战榜的收益口径：'play' = 单局（收益/次），其余一律效率（收益/时）。自由/乐队榜恒为效率。
    const challengeBasis: RewardBasis = input.challengeBasis === 'play' ? 'play' : 'hour';

    notes.push('这是**启发式推荐**：先从卡库按单卡价值筛出候选、再在小候选池上穷举组合，不保证全局最优解。');
    notes.push(skillBaselineNote(scheme, input.skillBaselinePercent));
    if (baseline === 'live' && !liveSkillsAvailable(bundle)) notes.push(LIVE_DEGRADED_NOTE);
    if (requestedDifficulties) notes.push(`参与搜索的谱面难度：${shortDiffText(requestedDifficulties)}。`);

    const freeRewards = toRewardMap(event.liveRewards);
    const challengeRewards = toRewardMap(event.challengeRewards ?? []);
    const bonusBandIds = new Set(event.bonusBandIds ?? []);

    // ---- 卡库剪枝（以用户卡库为界） ----
    const supportValue = (s: OwnedSupport): number => supportCardValue(bundle, event.eventId, s);
    const memberPool = buildMemberPool(bundle, event.eventId, members);
    const supportCombos = buildSupportCombos(bundle, event.eventId, supports, supportValue);

    // ---- 排名基准（选池/效率用） ----
    // 基准是常数时它本身就是最准的排名基准（各队基准一致，评级判定精确）；
    // 基准逐卡（方案0~3 的全量档）时取成员池的**权力加权中位数** —— 只影响「哪些歌进混池」，
    // 评级与所需综合力一律走各队实际基准。
    const referenceMean = Array.isArray(baseline)
        ? baseline.reduce((a, b) => a + b, 0) / baseline.length
        : typeof baseline === 'number'
          ? baseline
          : weightedMedianBaseline(bundle, memberPool);

    // ---- 谱面阶梯与候选歌曲（自由=混池；挑战=仅活动曲） ----
    // 用户勾了搜索难度就只收这些难度；没勾时保持各方案旧口径（方案1 = HD/EX）。
    // 难度收窄发生在建阶梯时，下面的池判断就不必再管难度。
    const ladderDifficulties = requestedDifficulties ?? (scheme === 1 ? ENUM_DIFFICULTIES : undefined);
    const ladderDiffText = ladderDifficulties ? shortDiffText(ladderDifficulties) : '全部难度';
    const ladders = buildLadder(bundle, charts, referenceMean, ladderDifficulties);
    const ladderById = new Map(ladders.map(l => [l.musicId, l]));
    // 池子口径（唯一按方案分叉的地方）：方案0 = 全曲（所选难度内、不做混池）；方案1 = 全曲但只收所选难度；
    // 方案3 = BGM 最短的 SHORT_SONG_TOP 首；其余 = 混池（乐团 × 属性各取效率前几）
    const poolIds =
        scheme === 0 || scheme === 1
            ? ladders.map(l => l.musicId)
            : scheme === 3
              ? [...ladders]
                    .sort((a, b) => (a.levels[0]?.musicMs ?? 0) - (b.levels[0]?.musicMs ?? 0) || a.musicId - b.musicId)
                    .slice(0, SHORT_SONG_TOP)
                    .map(l => l.musicId)
              : pickSongPool(ladders);
    const bandIds = poolIds.filter(id => bonusBandIds.has(ladderById.get(id)?.bandId ?? 0));
    const challengeIds = (event.challengeMusicIds ?? []).filter(id => ladderById.has(id));
    const missingChallenge = (event.challengeMusicIds ?? []).filter(id => !ladderById.has(id));

    const poolLabel =
        scheme === 1
            ? `全曲（仅 ${ladderDiffText} 谱面，不做池剪枝）`
            : scheme === 0
              ? '全曲（不做混池）'
              : scheme === 3
                ? `曲长前 ${SHORT_SONG_TOP}`
                : '混池';
    notes.push(
        `参与枚举：成员卡 ${memberPool.length}/${members.length} 张、留影组合 ${supportCombos.length} 组；` +
            `候选歌曲：${poolLabel} ${poolIds.length} 首` +
            `${scheme === 0 || scheme === 1 || scheme === 3 ? '' : `（乐团×属性各取效率前 ${SONG_PER_GROUP}）`}、` +
            `活动乐队 ${bandIds.length} 首、挑战曲 ${challengeIds.length} 首。`
    );
    if (scheme === 1) {
        // 未指定难度时保持旧文案（web/bot 夹具逐字节比对的口径）；指定了才按所选难度描述
        notes.push(
            (requestedDifficulties
                ? `方案1（暴力枚举）：候选 = 全部 ${ladderDiffText} 谱面，对谱面池**不做任何剪枝** ——`
                : '方案1（暴力枚举）：候选 = 全部 HD/EX 谱面（EZ/NM 不参与），对谱面池**不做任何剪枝** ——') +
                '不做混池、不按曲长截断，每张谱面都对候选编队求一遍最佳编队与产出。'
        );
    }

    // ---- ① 枚举 ----
    const rows = enumerateDecks(bundle, event.eventId, input, memberPool, supportCombos, characterRanks, bandItemLevels, precision);
    // 全量档下同一组 (power, 加成) 可能对应「逐歌综合力」不同的队（类型加成/偏好曲跟着歌走），
    // 所以去重键在全量档要带上成员的 属性+标签 签名，免得把对某首歌更合适的队合掉。
    const cardMeta = new Map(bundle.mcards.map(c => [c[0], { type: c[6], tags: c[13] }]));
    const sigOf =
        precision === 'full'
            ? (row: DeckRow): string =>
                  row.members.map(m => `${cardMeta.get(m.cardId)?.type ?? 0}:${(cardMeta.get(m.cardId)?.tags ?? []).join('.')}`).join(',')
            : (): string => '';
    // ---- ② 队长试位（full 档，只对候选集）+ 三维 Pareto 剪枝（精确） ----
    const freeCandidates = tightenCandidates(
        refineArrangement(bundle, event.eventId, input, tightenCandidates(rows, r => r.powerFree, sigOf), characterRanks, bandItemLevels, precision, false),
        r => r.powerFree,
        sigOf
    );
    const challengeCandidates =
        challengeRewards.size && challengeIds.length
            ? tightenCandidates(
                  refineArrangement(
                      bundle,
                      event.eventId,
                      input,
                      tightenCandidates(
                          withChallengePower(
                              bundle,
                              event.eventId,
                              input,
                              challengeSeed(rows, freeCandidates),
                              characterRanks,
                              bandItemLevels,
                              precision
                          ),
                          r => r.powerChallenge ?? 0,
                          sigOf
                      ),
                      characterRanks,
                      bandItemLevels,
                      precision,
                      true
                  ),
                  r => r.powerChallenge ?? 0,
                  sigOf
              )
            : [];
    notes.push(`枚举编队 ${rows.length} 套 → 全池候选 ${freeCandidates.length} 套、挑战候选 ${challengeCandidates.length} 套（支配剪枝后）。`);

    // ---- ③ 扫描 ----
    const freeLadders = poolIds.map(id => ladderById.get(id) as SongLadder);
    const challengeLadders = challengeIds.map(id => ladderById.get(id) as SongLadder);
    const listById = (ids: number[], lists: Map<number, PickDraft[]>): Map<number, PickDraft[]> =>
        new Map(ids.filter(id => lists.has(id)).map(id => [id, lists.get(id) as PickDraft[]]));

    const challengePowerOf = (r: DeckRow): number => r.powerChallenge ?? 0;
    /** 每套编队的技能基准均值（评级判定 / 所需综合力用）——方案4 是常数，方案0~3 逐卡 */
    const skillsOf = (r: DeckRow): number => r.skillMean;
    let freeLists: Map<number, PickDraft[]>;
    let challengeLists = new Map<number, PickDraft[]>();

    // 挑队/评级口径**所有以歌为基准的方案都共用这一套**（用户 2026-10-10：其余方案产出的队伍必须完全一致、
    // 只有收录的歌曲可以不同）——方案之间只差「池子」：方案0 全曲、方案1 全 HD/EX、方案3 曲长前 50、其余混池。
    // 扫描产出的每曲候选集**不做跨维度剪枝**，四张表（点/道具/相加/评级）各自在它上面按自身准则挑（见 buildBoardDraft）。
    freeLists = sweep(freeCandidates, freeLadders, freeRewards, r => r.powerFree, skillsOf, factor, freeConsume);
    challengeLists = sweep(
        challengeCandidates,
        challengeLadders,
        challengeRewards,
        challengePowerOf,
        skillsOf,
        factor,
        challengeConsume
    );

    // ---- 全量档：对入榜候选逐歌精修后再扫一遍（方案4 不走精修） ----
    if (precision === 'full' && scheme !== 5) {
        // 精修集合按「每个表多取几名」来定 —— 只取最终那一行的话，第 2 名在精修后反超就没机会被算准。
        const provisionalFreeAll = buildBoardDraft('free-all', '', listById(poolIds, freeLists), poolIds, null, FREE_ALL_TOP);
        const provisionalBand = bandIds.length
            ? buildBoardDraft('free-band', '', listById(bandIds, freeLists), bandIds, provisionalFreeAll, REFINE_TOPS)
            : null;
        const provisionalChallenge = challengeIds.length
            ? buildBoardDraft('challenge', '', challengeLists, challengeIds, null, challengeIds.length, challengeBasis)
            : null;
        const refineFree = new Set<number>(
            [...draftSongs(provisionalFreeAll), ...(provisionalBand ? draftSongs(provisionalBand) : [])]
        );
        const refineChallenge = provisionalChallenge ? draftSongs(provisionalChallenge) : new Set<number>();
        const exactFree = new Map<string, number>();
        const exactChallenge = new Map<string, number>();
        if (refineFree.size) {
            refineSongs(bundle, event.eventId, input, freeCandidates, freeLists, refineFree, ladderById, r => r.powerFree, skillsOf, factor, characterRanks, bandItemLevels, false, exactFree);
        }
        if (refineChallenge.size) {
            refineSongs(bundle, event.eventId, input, challengeCandidates, challengeLists, refineChallenge, ladderById, challengePowerOf, skillsOf, factor, characterRanks, bandItemLevels, true, exactChallenge);
        }
        if (exactFree.size) freeLists = sweep(freeCandidates, freeLadders, freeRewards, r => r.powerFree, skillsOf, factor, freeConsume, exactFree);
        if (exactChallenge.size) {
            // 精修过的歌重建 Pareto；没精修的歌沿用上一遍的结果
            const rescanned = sweep(challengeCandidates, challengeLadders, challengeRewards, challengePowerOf, skillsOf, factor, challengeConsume, exactChallenge);
            for (const [musicId, list] of rescanned) challengeLists.set(musicId, list);
        }
    }

    // ---- 出榜 ----
    const freeScoped = listById(poolIds, freeLists);
    const boardsDrafts: BoardDraft[] = [];
    const freeAll = buildBoardDraft(
        'free-all',
        scheme === 3 ? `自由live · 曲长前 ${SHORT_SONG_TOP}（方案3）` : '自由live · 全曲池',
        freeScoped,
        poolIds,
        null,
        FREE_ALL_TOP
    );
    boardsDrafts.push(freeAll);
    const bandLists = freeLists;
    if (bandIds.length && bandLists.size) {
        // 两榜**各自取最优**、允许重复（用户口径）：乐队榜不排除混池已上榜的曲目
        boardsDrafts.push(
            buildBoardDraft(
                'free-band',
                scheme === 3 ? `自由live · 活动加成乐队 · 曲长前 ${SHORT_SONG_TOP}（方案3）` : '自由live · 活动加成乐队',
                listById(bandIds, bandLists),
                bandIds,
                null,
                1
            )
        );
    } else {
        notes.push('本次活动没有加成乐队曲目（或曲目不在效率数据里），「活动乐队」那组榜不出。');
    }
    if (challengeIds.length && challengeLists.size) {
        boardsDrafts.push(
            buildBoardDraft(
                'challenge',
                challengeBasis === 'play' ? '挑战live · 活动挑战曲 · 单局收益' : '挑战live · 活动挑战曲',
                challengeLists,
                challengeIds,
                null,
                1,
                challengeBasis
            )
        );
    } else {
        notes.push('本次活动没有可用的挑战曲（挑战曲未进效率数据，或活动没有挑战演出），挑战live 榜不出。');
    }
    if (missingChallenge.length) {
        notes.push(
            `活动挑战曲 ${missingChallenge.join(', ')} 暂无谱面模拟数据（缺技能权重与评级门槛），本次不出行；等 music-data 更新后可纳入。`
        );
    }

    // ---- 出榜后的「按表准则」留影替换爬山（A 项，见 polishPicks）----
    // 对每张表已经选出来的行做单卡替换修补（候选 = 全卡库）；相加表的归一化基准要用修补后的行重算，
    // 所以顺序是「三张收益/评级表先修 → 更新 ptMax/itemsMax → 相加表再修 → 再更新一次基准」。
    if (freeRewards.size || challengeRewards.size) {
        const library = dedupeSupports(supports);
        const bandById = new Map<number, number>();
        for (const lists of [freeLists, challengeLists]) {
            for (const [musicId, list] of lists) {
                if (!list.length) continue;
                let min = Infinity;
                for (const d of list) if (d.rankNumber < min) min = d.rankNumber;
                bandById.set(musicId, Math.min(bandById.get(musicId) ?? Infinity, min));
            }
        }
        const draftCache = new Map<string, PickDraft[]>();
        for (const board of boardsDrafts) {
            const challenge = board.scope === 'challenge';
            const rewards = challenge ? challengeRewards : freeRewards;
            if (!rewards.size) continue;
            // 消耗档按 scope 取（自由榜用火、挑战榜用 CP）；判定系数两边相同
            const ctx = {
                bundle,
                eventId: event.eventId,
                input,
                characterRanks,
                bandItemLevels,
                precision,
                factor,
                consume: challenge ? challengeConsume : freeConsume,
            };
            for (const table of board.tables) {
                if (table.metric === 'sum') continue;
                table.picks = polishPicks(ctx, ladderById, rewards, bandById, challenge, table.metric, board.ptMax, board.itemsMax, board.basis, table.picks, library, draftCache);
            }
            // 归一化基准按该榜的口径重算（单局榜取的是单局最大值）
            for (const table of board.tables) {
                for (const pick of table.picks) {
                    const axis = axisOf(pick.draft, board.basis);
                    board.ptMax = Math.max(board.ptMax, axis.pt);
                    board.itemsMax = Math.max(board.itemsMax, axis.items);
                }
            }
            const sumTable = board.tables.find(t => t.metric === 'sum');
            if (sumTable) {
                sumTable.picks = polishPicks(ctx, ladderById, rewards, bandById, challenge, 'sum', board.ptMax, board.itemsMax, board.basis, sumTable.picks, library, draftCache);
                for (const pick of sumTable.picks) {
                    const axis = axisOf(pick.draft, board.basis);
                    board.ptMax = Math.max(board.ptMax, axis.pt);
                    board.itemsMax = Math.max(board.itemsMax, axis.items);
                }
            }
        }
    }

    // ---- 物化：每行自带一套编队（同一「编队+歌」只算一次 deckPower，明细给界面摊开） ----
    const deckCache = new Map<string, DeckSuggestion>();
    const materialize = (draft: PickDraft): DeckSuggestion => {
        // 同一套卡（卡序也相同）可能同时出现在自由与挑战两套候选里，而两边的综合力口径不同
        // （挑战含 parameter 加成）—— 缓存键必须带模式，不然挑战行会拿到自由那份明细。
        const challenge = draft.deck.powerChallenge !== null;
        const key = `${challenge ? 'c' : 'f'}|${deckKey(draft.deck)}|${draft.musicId}`;
        const cached = deckCache.get(key);
        if (cached) return cached;
        const ladder = ladderById.get(draft.musicId);
        const bonus = challenge ? eventBonus(bundle, event.eventId, draft.deck.members, draft.deck.supports) : undefined;
        const deckInput = {
            members: draft.deck.members,
            supports: draft.deck.supports,
            characterRanks,
            bandItemLevels,
            precision,
            tgwCardRank: input.tgwCardRank,
            ...(precision === 'full' && ladder
                ? { song: { musicType: ladder.musicType, bestMusicTagIDs: ladder.bestMusicTagIDs } }
                : {}),
            ...(bonus ? { bonus: { perMember: bonus.perMember, perSupport: bonus.perSupport } } : {}),
        };
        const suggestion: DeckSuggestion = {
            members: draft.deck.members,
            supports: draft.deck.supports,
            power: deckPower(bundle, deckInput),
            bonus: { eventPt: draft.deck.eventPt, shopPt: draft.deck.shopPt },
            score: draft.power,
        };
        deckCache.set(key, suggestion);
        return suggestion;
    };

    const decks: DeckSuggestion[] = [];
    const seenDeck = new Set<DeckSuggestion>();
    const boards: EventBoard[] = boardsDrafts.map(draft => {
        const tables: EventTable[] = draft.tables.map(table => ({
            metric: table.metric,
            rows: table.picks.map(pick => {
                const suggestion = materialize(pick.draft);
                if (!seenDeck.has(suggestion)) {
                    seenDeck.add(suggestion);
                    decks.push(suggestion);
                }
                return toEventPick(pick.draft, suggestion, draft.ptMax, draft.itemsMax, draft.basis);
            }),
        }));
        return {
            scope: draft.scope,
            title: draft.title,
            ptMax: draft.ptMax,
            itemsMax: draft.itemsMax,
            // 只在单局口径时写这个键：缺省 = 效率口径，默认输出与旧版逐字节一致
            ...(draft.basis === 'play' ? { basis: draft.basis } : {}),
            tables,
        };
    });

    if (challengeBasis === 'play' && boardsDrafts.some(b => b.basis === 'play')) {
        notes.push(
            '挑战榜按「单局（收益/次）」口径给出：三张表都按单局值排序与取行，**曲长不参与**；' +
                '相加分的两个基准也是单局（/次）最大值。切回「效率」即为默认的收益/时口径。'
        );
    }
    // 三条基准并成一条 —— 出图上注解太多，反而把表挤没了
    if (boards.length) {
        notes.push(
            '相加分基准（跨组不可比）：' +
                boards.map(b => `${b.title} 点数 ${fmt(b.ptMax)} / 道具 ${fmt(b.itemsMax)}`).join('；') +
                '。'
        );
    }
    notes.push(`评级只取每首歌天花板往下 ${RANK_BAND} 档，两档混算，低一档凭更高加成可以反超。`);
    if (boards.length) {
        notes.push(
            '四张表各自在完整候选集上按自己的目标维度取优（点数/道具/相加按各自收益、评级按评级优先）：' +
                '同一首歌在不同表里可能出现不同的编队，这是预期内的 —— 每行只代表它所在那张表的目标。'
        );
    }
    if (boards.some(b => b.tables.some(t => t.metric === 'rank'))) {
        notes.push(
            '自由live 两组榜各多一张「最高可达评级」表：每曲取该曲可达的最高评级、编队取同评级里加成' +
                '（活动点+交换所）最高的那套；行按评级优先、同级时长最短排，**不按收益排**。挑战榜不出这张表。'
        );
    }

    return { mode: 'event', decks, songs: [], combos: [], boards, notes };
}

function toEventPick(
    draft: PickDraft,
    deck: DeckSuggestion,
    ptMax: number,
    itemsMax: number,
    basis: RewardBasis
): EventPick {
    return {
        deck,
        musicId: draft.musicId,
        difficulty: draft.difficulty,
        difficultyLabel: difficultyLongLabel(draft.difficulty),
        difficultyVariants: draft.difficultyVariants,
        requiredPower: draft.requiredPower,
        musicMs: draft.musicMs,
        displayLevel: draft.displayLevel,
        rankNumber: draft.rankNumber,
        rankLabel: RANK_LABELS[draft.rankNumber] ?? '?',
        // 期望得分与 sweep 里判评级用的是同一套算法（expectedScore 的公式），逐位一致
        score: Math.floor(draft.power * draft.rate),
        power: draft.power,
        playMs: draft.playMs,
        playsPerHour: draft.playsPerHour,
        pointsPerPlay: draft.pointsPerPlay,
        itemsPerPlay: draft.itemsPerPlay,
        pointsPerHour: draft.pointsPerHour,
        itemsPerHour: draft.itemsPerHour,
        sumScore: metricValue(draft, 'sum', ptMax, itemsMax, basis),
        drops: draft.drops.map(i => ({ name: i.name, perPlay: i.count })),
    };
}

// ---------------------------------------------------------------- 挑战live「最大出分」

/**
 * 「最大出分」的默认难度：**四难度全算**（2026-10-13 用户口径：EZ/NM/HD/EX 每张谱面分开求最优队）。
 * 网页组卡器传了 `difficulties` 时以用户勾选为准。
 * 顺序 = 表格里的展示顺序（EX → EZ，最难的排最前）。
 */
const MAX_SCORE_DIFFICULTIES = [3, 2, 1, 0];

/** 全排列（字典序，n! 种；恒等排列排第一）—— 「技能触发顺序」对照用（5! = 120） */
function permutationIndices(n: number): number[][] {
    const out: number[][] = [];
    const current: number[] = [];
    const used = new Array<boolean>(n).fill(false);
    const walk = (): void => {
        if (current.length === n) {
            out.push([...current]);
            return;
        }
        for (let i = 0; i < n; i++) {
            if (used[i]) continue;
            used[i] = true;
            current.push(i);
            walk();
            current.pop();
            used[i] = false;
        }
    };
    walk();
    return out;
}

/**
 * 「最大出分」的成员池：力前几保底 + **按技能档取档内 (力, 力×技能值) 前沿** + 空位按力补满。
 *
 * 结构照 `buildMemberPool`，但轴换成这个模式的：它不吃加成（奖励倍率与本模式无关），
 * 出分只看「综合力 × 逐键模拟里该槽技能窗口覆盖的权重」—— 所以「档」= **技能形态**
 * （liveSkillId：技能不同 = 窗口/取值/条件都不同，谁也支配不了谁，档间全留），
 * 档内被支配的卡（力与力×技能值都不占优）在任何歌上都赢不了。
 */
function buildMaxScoreMemberPool(
    bundle: MasterBundle,
    members: OwnedMember[],
    kindOf: (m: OwnedMember) => number
): OwnedMember[] {
    const powerOf = (m: OwnedMember): number => memberPower(bundle, m)?.total ?? 0;
    const skillOf = (m: OwnedMember): number => liveSkillBaseline(bundle, m);
    const byPower = [...members].sort((a, b) => powerOf(b) - powerOf(a) || a.cardId - b.cardId);
    const pool: OwnedMember[] = [];
    const seen = new Set<number>();
    const push = (m: OwnedMember): void => {
        if (pool.length < MEMBER_POOL && !seen.has(m.cardId)) {
            seen.add(m.cardId);
            pool.push(m);
        }
    };

    // ① 力前几保底：天花板不被剪低
    for (const m of byPower.slice(0, MEMBER_POWER_GUARD)) push(m);

    // ② 按技能档分组取档内 (力, 力×技能值) 前沿
    const tiers = new Map<number, OwnedMember[]>();
    for (const m of members) {
        const key = kindOf(m);
        const list = tiers.get(key);
        if (list) list.push(m);
        else tiers.set(key, [m]);
    }
    const front: OwnedMember[] = [];
    for (const list of tiers.values()) {
        const sorted = [...list].sort(
            (a, b) => powerOf(b) - powerOf(a) || powerOf(b) * skillOf(b) - powerOf(a) * skillOf(a) || a.cardId - b.cardId
        );
        let bestPowerSkill = -Infinity;
        for (const m of sorted) {
            const powerSkill = powerOf(m) * skillOf(m);
            if (powerSkill > bestPowerSkill) {
                bestPowerSkill = powerSkill;
                front.push(m);
            }
        }
    }
    const room = MEMBER_POOL - pool.length;
    if (front.length <= room) {
        for (const m of front) push(m);
    } else {
        front.sort((a, b) => powerOf(b) - powerOf(a) || a.cardId - b.cardId);
        const picked = new Set<number>();
        for (let i = 0; i < room; i++) {
            const idx = room === 1 ? 0 : Math.round((i * (front.length - 1)) / (room - 1));
            if (!picked.has(idx)) {
                picked.add(idx);
                push(front[idx]);
            }
        }
        for (const m of front) push(m);
    }

    // ③ 还有空位就按力补满
    for (const m of byPower) push(m);
    return pool;
}

/**
 * 挑战live「最大出分」：逐挑战曲，求**出分最大**的队伍并**逐键模拟**出分（用户 2026-10-13 需求，仅网页端）。
 *
 * 口径（用户逐条确认）：
 *   - **强制全量模型** + 扩展项：回忆点数（可选输入）进 common；队长技能走参考实现口径
 *     （条件组 / 累计型 1500x / 扩展目标选择器）—— 见 deck.ts 的 `memories` 与 `leaderRatesFn`；
 *   - **逐键模拟**：拿官方谱面逐音符算分（`liveScore.ts` / `ChartLiveScorer`），技能按谱面给出的
 *     发动时刻逐槽开窗、窗口长含留影支援技能的延长 —— 出分与上游全真模拟逐位对齐（见 _check-max-score）；
 *   - 挑战 live 是**单人** live：不计激奏、不计 JUST/luck、不计 fever；角色卡激奏技能与留影激奏支援
 *     不参与；判定固定 100% PERFECT、满血（判定比率不可调，忽略 `input.judgement`）；
 *   - **卡序联合优化**：卡序同时决定技能槽位、队长与留影配对 —— 用 `arrangeBest(…, scoreOf)`
 *     以**模拟出分**为目标一起爬山，不做「先按综合力定序再算分」；
 *   - 难度由用户勾选（缺省四难度全算）；不乘消耗倍率（本模式不看奖励）。
 *
 * 搜索沿用同文件的构件（成员池前沿 → 枚举 → 支配剪枝 → 逐曲对候选做卡序优化）：
 * 剪枝用的轴是「力 / 力×技能均值 / 加成」，支配要求各轴都不劣所以安全；技能形态（liveSkillId）
 * 会进**去重键**，不会被合并掉；留影组合的前沿多了「最大可给延长」一轴（本模式才启用）。
 */
export function optimizeChallengeMaxScore(input: OptimizeInput, event: OptimizeEvent): OptimizeResult {
    const { bundle, charts } = input;
    // 用户口径：本模式**强制全量模型**（界面也隐藏精度选择器）
    const precision: DeckPrecision = 'full';
    const notes: string[] = [];
    const empty = (msg: string): OptimizeResult => ({ mode: 'event', decks: [], songs: [], combos: [], boards: [], notes: [msg] });

    const members = input.cards.members.map(m => ({ cardId: m[0], level: m[1], training: m[2], awakening: m[3], liveSkillLevel: m[4] }));
    // 留影去重（「支援卡不重复」的兜底）：组合是从池里按位置枚举的，池子里若有同一张卡两行，
    // 同一张留影就可能被选中两次 —— 那是不合法的编队（见 deck.ts 的 dedupeSupports）
    const supports = dedupeSupports(input.cards.supports.map(s => ({ cardId: s[0], level: s[1], limitBreak: s[2] })));
    const characterRanks = new Map(input.cards.characters.map(c => [c[0], c[1]]));
    const bandItemLevels = new Map(input.items.bandItems.map(b => [b[0], b[1]]));

    if (members.length < DECK_SIZE) return empty('成员卡不足 5 张，组不了队。');
    const kit = input.liveScoreKit;
    if (!kit?.rules || !kit.charts) {
        return empty('逐键计分数据没加载成功（「挑战·最大出分」要用它）—— 稍后再试；其它模式不受影响。');
    }
    const rules = kit.rules;

    // 回忆点数（可选输入；缺省全 0）—— 直加点数，进综合力的 common 再吃各百分比放大
    const memories = input.memories
        ? {
              characters: new Map(Object.entries(input.memories.characters ?? {}).map(([k, v]) => [Number(k), Number(v) || 0])),
              music: new Map(Object.entries(input.memories.music ?? {}).map(([k, v]) => [Number(k), Number(v) || 0])),
          }
        : undefined;
    const hasMemories = !!memories && [...memories.characters.values(), ...memories.music.values()].some(v => v > 0);

    // ---- 算分目标：挑战曲 × **用户勾选的难度**（未指定时 = 四难度全算）逐张独立求最优队 ----
    // ⚠ 变量名/写法**故意与 optimizeEvent 那处不同**（`ladderBySong = new Map(ladders.map(…))` 是
    // 克隆自检的锚点，必须全文唯一）
    const targetDifficulties = input.difficulties?.length
        ? normalizeDifficulties(input.difficulties, 'desc')
        : MAX_SCORE_DIFFICULTIES;
    const targetDiffText = targetDifficulties.map(difficultyShortLabel).join(' / ');
    const ladders = buildLadder(bundle, charts, 0, targetDifficulties);
    const ladderBySong = new Map(ladders.map(l => [l.musicId, l]));

    /**
     * 新曲还没进 music-data 时（试炼曲经常是活动新曲），**仍然可以逐键模拟**：
     * 逐键套件里有官方谱面与定数，缺的只是「分/综合力」与评级门槛。
     * 这里补一张**仅用于展示**的阶梯（评级门槛 = ∞、评级 = 0），出分与最优队照常算，
     * 只是行上的评级显示「—」。music-data 更新后自动走正常阶梯。
     */
    const syntheticSongs: number[] = [];
    for (const id of event.challengeMusicIds ?? []) {
        if (ladderBySong.has(id)) continue;
        const diffs = targetDifficulties.filter(d => kit.charts[`${id}|${d}`]);
        if (!diffs.length) continue;
        const meta = bundle.songs.find(s => Number(s[0]) === id);
        const levels: LadderLevel[] = diffs.map(difficulty => {
            const chart = kit.charts[`${id}|${difficulty}`];
            const lastNote = chart.notes.length ? chart.notes[chart.notes.length - 1][0] : 0;
            const musicMs = Math.max(0, lastNote);
            const playMs = musicMs + OVERHEAD_MS;
            return {
                threshold: Number.POSITIVE_INFINITY,
                rankNumber: 0,
                difficulty,
                displayLevel: Number(meta?.[5]?.[difficulty] ?? meta?.[4]?.[difficulty] ?? 0),
                playMs,
                playsPerHour: playMs > 0 ? 3.6e6 / playMs : 0,
                musicMs,
            };
        });
        ladderBySong.set(id, {
            musicId: id,
            bandId: Number(meta?.[3] ?? 0),
            musicType: Number(meta?.[7] ?? 0),
            bestMusicTagIDs: (meta?.[8] ?? []) as number[],
            efficiency: 0,
            charts: [],
            levels,
        });
        syntheticSongs.push(id);
    }
    interface ScoreTarget {
        musicId: number;
        difficulty: number;
        /** 展示用的一档（该难度里评级最高的那档） */
        level: LadderLevel;
        scorer: ChartLiveScorer;
    }
    const targets: ScoreTarget[] = [];
    const missingChart: string[] = [];
    const missingModel: string[] = [];
    for (const id of event.challengeMusicIds ?? []) {
        const ladder = ladderBySong.get(id);
        if (!ladder) {
            missingChart.push(String(id));
            continue;
        }
        for (const difficulty of targetDifficulties) {
            const tag = `${id}/${difficultyLongLabel(difficulty)}`;
            const levels = ladder.levels.filter(l => l.difficulty === difficulty);
            if (!levels.length) {
                missingChart.push(tag);
                continue;
            }
            const chartData = kit.charts[`${id}|${difficulty}`];
            if (!chartData) {
                missingModel.push(tag);
                continue;
            }
            targets.push({
                musicId: id,
                difficulty,
                level: levels.reduce((best, l) => (l.rankNumber > best.rankNumber ? l : best), levels[0]),
                scorer: new ChartLiveScorer(rules, chartData),
            });
        }
    }
    if (!targets.length) {
        return empty('这次活动的挑战曲都没有可用的逐键谱面（或评级门槛），「最大出分」算不出来。');
    }

    // 未指定难度时保持旧文案（默认输出的逐字节兼容）
    const targetSentence = input.difficulties?.length
        ? `${targetDiffText} 各张谱面分开算，各自给出该谱面的最优编队。`
        : 'EZ / NM / HD / EX 四张谱面分开算，各自给出该谱面的最优编队。';
    const kindLabel = event.eventType === 2 ? '试炼live' : '挑战live';
    notes.push(
        `${kindLabel}「最大出分」：**逐（歌 × 难度）**各求一次**出分最大**的队伍（不是收益最大）—— ` +
            targetSentence +
            '出分 = **逐键模拟**（按官方谱面逐音符算分、技能窗口逐槽叠加、含留影支援的技能时长延长）；' +
            '本站口径 = **激奏 off / 100% PERFECT / 满血 / 不计 JUST 与 luck**、**强制全量模型**、' +
            '卡序（技能槽位·队长·留影配对）按出分联合优化。'
    );
    notes.push(
        '**仅供参考**：本模拟与上游 music-data 的全真模拟已逐位对齐（352 张谱面里 350 张零差异）；' +
            '但**未计激奏与 JUST 判定** —— 游戏内实际分数只会更高（评级也可能更高）。'
    );
    notes.push(
        '谱面的 5 个**技能触发点是固定的**；「哪个成员的技能打在第几个触发点」= **技能触发顺序**，共 5! = 120 种。' +
            '**队长与编队固定**（队长 = 3 号位那张卡，属于编队本身 —— 换技能顺序不动队长、也不动成员↔留影配对），' +
            '所以综合力对 120 种顺序是同一个数；行上的出分 = 其中**最大**的那套（默认最优顺序，' +
            '展开「技能触发顺序出分」可见各顺序对照与最优顺序，按分数归并）。'
    );
    if (missingChart.length) {
        notes.push(`这些「曲/难度」没有可用的谱面数据（缺谱面模拟/评级门槛），本次不出行：${missingChart.join('、')}`);
    }
    if (missingModel.length) {
        notes.push(`这些「曲/难度」的逐键谱面数据这次没取到（上游谱面源不可用？），本次不出行，稍后再试：${missingModel.join('、')}`);
    }
    if (syntheticSongs.length) {
        notes.push(
            `曲 ${syntheticSongs.join('、')} 还没进 music-data（缺分/综合力与评级门槛）：本次仍按逐键谱面求出分最大的队伍，` +
                '但行上的评级显示「—」；music-data 更新后会自动补齐。'
        );
    }
    notes.push(
        hasMemories
            ? '回忆点数已计入综合力（角色回忆 + 歌曲回忆，直加点数）。'
            : '回忆点数按 0 计（可在「回忆点数」里按角色 / 按曲填，计入综合力）。'
    );

    // ---- 技能解析（成员卡 live 技能 + 绑定的留影卡支援技能；结果按组合缓存）----
    const cardById = new Map(bundle.mcards.map(c => [Number(c[0]), c]));
    const snapById = new Map(bundle.scards.map(c => [Number(c[0]), c]));
    const bandOfCharacter = new Map(bundle.chars.map(c => [c[0], c[2]]));
    const profileOf = (cardId: number) => {
        const card = cardById.get(cardId);
        if (!card) return null;
        return memberProfile(rules, card, bandOfCharacter.get(card[4]) ?? -1);
    };
    /** 槽位解析缓存：key = 成员卡:技能等级:留影卡:突破 —— 排列变化时同一组合直接复用 */
    const slotCache = new Map<string, ResolvedSlotSkill>();
    const unsupportedSeen = new Map<string, number>();
    const resolveSlot = (m: OwnedMember, s: OwnedSupport | undefined): ResolvedSlotSkill => {
        const key = `${m.cardId}:${m.liveSkillLevel ?? 1}:${s?.cardId ?? 0}:${s?.limitBreak ?? 0}`;
        const hit = slotCache.get(key);
        if (hit) return hit;
        const card = cardById.get(m.cardId);
        const profile = profileOf(m.cardId);
        let resolved: ResolvedSlotSkill;
        if (!card || !profile) {
            resolved = { effects: [], extensionMs: 0, unsupported: [] };
        } else {
            const snapCard = s ? snapById.get(s.cardId) : undefined;
            // 留影支援技能等级来自突破档（bundle.supportRank[突破组][突破] = [上限, 技能1, 技能2, …]）
            const levels = s && snapCard ? bundle.supportRank[String(snapCard[6])]?.[s.limitBreak] : undefined;
            const snapSkillLevels: [number, number] | null = levels ? [levels[1] ?? 1, levels[2] ?? 1] : null;
            resolved = resolveSlotSkill(rules, profile, card[15], m.liveSkillLevel ?? 1, snapCard ?? null, snapSkillLevels);
        }
        for (const issue of resolved.unsupported) unsupportedSeen.set(issue, (unsupportedSeen.get(issue) ?? 0) + 1);
        slotCache.set(key, resolved);
        return resolved;
    };

    /** 留影卡「最多能给技能窗口延长多少 ms」（支援技能 15000 在该突破档技能等级下的最大值） */
    const supportExtensionOf = (s: OwnedSupport): number => {
        const ids = rules.supportSkillIds[String(s.cardId)];
        const card = snapById.get(s.cardId);
        if (!ids || !card) return 0;
        const levels = bundle.supportRank[String(card[6])]?.[s.limitBreak];
        let max = 0;
        ids.forEach((skillId, slot) => {
            if (!skillId) return;
            const level = levels?.[slot + 1] ?? 1;
            for (const row of rules.supportSkills[String(skillId)] ?? []) {
                if (row.level === level && row.type === 15000) max = Math.max(max, row.value);
            }
        });
        return max;
    };

    // ---- 搜索：成员池前沿 → 枚举 → 支配剪枝 → 逐曲对候选做「以出分为目标」的卡序优化 ----
    // ⚠ 这里**故意不写成** `const supportValue = …; const supportCombos = buildSupportCombos(…, supportValue);`
    // ——那几个字符串是克隆自检（_diag-reverse-vs-enum / _check-metric-dimensions）的锚点，必须全文唯一
    const skillShapeOf = (m: OwnedMember): number => Number(cardById.get(m.cardId)?.[15] ?? -1);
    const memberPool = buildMaxScoreMemberPool(bundle, members, skillShapeOf);
    // 留影组合的前沿给本模式补一轴「最大可给技能窗口延长 ms」——延长型的留影不能被组合筛选剪掉
    const supportCombos = buildSupportCombos(
        bundle,
        event.eventId,
        supports,
        s => supportCardValue(bundle, event.eventId, s),
        supportExtensionOf
    );
    const rows = enumerateDecks(bundle, event.eventId, input, memberPool, supportCombos, characterRanks, bandItemLevels, precision);
    // 去重键带上技能形态构成：同力同均值的两套队可能因技能不同（窗口/条件/延长）而分数不同，不能合并
    const sigOf = (row: DeckRow): string =>
        row.members
            .map(m => skillShapeOf(m))
            .sort((a, b) => a - b)
            .join('.');
    const freeCandidates = tightenCandidates(rows, r => r.powerFree, sigOf);
    const challengeRows = withChallengePower(
        bundle,
        event.eventId,
        input,
        challengeSeed(rows, freeCandidates),
        characterRanks,
        bandItemLevels,
        precision
    );
    const candidates = tightenCandidates(challengeRows, r => r.powerChallenge ?? 0, sigOf);
    notes.push(
        `参与枚举：成员卡 ${memberPool.length}/${members.length} 张、留影组合 ${supportCombos.length} 组；` +
            `候选编队 ${rows.length} 套 → ${candidates.length} 套（支配剪枝后）；算分目标 ${targets.length} 张（挑战曲 × 难度）。` +
            '「同一套队同一张谱面」按出分最大的卡序（技能槽位·队长·留影配对）联合优化。'
    );

    // 每张成员卡的「自然摆法」排序值（技能基准，原始 bp 口径）—— 只是爬山起点，值不变
    const skillValue = new Map<number, number>();
    for (const row of candidates) {
        for (const m of row.members) {
            if (!skillValue.has(m.cardId)) skillValue.set(m.cardId, liveSkillValue(bundle, m));
        }
    }

    interface ScorePick {
        musicId: number;
        difficulty: number;
        /** 逐键模拟出分（整数；= 最优技能触发顺序下的最大出分） */
        score: number;
        power: number;
        /** 该谱面的 分/综合力（出分 ÷ 综合力，展示与「所需综合力」外推用） */
        rate: number;
        members: OwnedMember[];
        supports: OwnedSupport[];
        /** 该队在不同技能触发顺序下的出分对照（供用户对比校验） */
        orderScores: OrderScoreBreakdown;
    }

    // 综合力只跟（曲子 × 摆法）走、与难度无关 —— 四难度共用一份缓存，别在每张谱面上重复算一遍
    const powerCache = new Map<string, number>();
    const picks: ScorePick[] = [];
    // 一首歌的「曲子上下文」（typeBonus/偏好曲/队长条件都看它）只建一次，四难度共用
    const songContexts = new Map<number, { musicId: number; musicType: number; bestMusicTagIDs: number[] }>();
    const contextOfSong = (musicId: number) => {
        let ctx = songContexts.get(musicId);
        if (!ctx) {
            const ladder = ladderBySong.get(musicId) as SongLadder;
            ctx = { musicId, musicType: ladder.musicType, bestMusicTagIDs: ladder.bestMusicTagIDs };
            songContexts.set(musicId, ctx);
        }
        return ctx;
    };
    const powerOf = (musicId: number, ms: OwnedMember[], ss: OwnedSupport[]): number => {
        const key = `${musicId}|${ms.map(m => m.cardId).join('-')}|${ss.map(s => s.cardId).join('-')}`;
        const hit = powerCache.get(key);
        if (hit !== undefined) return hit;
        const song = contextOfSong(musicId);
        const bonus = eventBonus(bundle, event.eventId, ms, ss);
        const total = deckPower(bundle, {
            members: ms,
            supports: ss,
            characterRanks,
            bandItemLevels,
            precision,
            tgwCardRank: input.tgwCardRank,
            song,
            memories,
            /** 扩展口径的队长技能（条件组 / 累计型 / 扩展目标选择器）—— 只有本模式走这一支 */
            leaderRatesFn: (leaderCard, leaderSkillLevel, cards) =>
                leaderRatesExtended(rules, leaderCard, leaderSkillLevel, cards, song),
            bonus: { perMember: bonus.perMember, perSupport: bonus.perSupport },
        }).total;
        powerCache.set(key, total);
        return total;
    };

    // 逐（歌 × 难度）：同一候选池上做「以该谱面出分为目标」的卡序爬山，取该张的最优队
    for (const target of targets) {
        /** 逐键模拟：分 = Σ_音符 floor(base×技能窗口因子)（判定固定 100% PERFECT） */
        const scoreOf = (ms: OwnedMember[], ss: OwnedSupport[]): number =>
            target.scorer.score(
                powerOf(target.musicId, ms, ss),
                ms.map((m, i) => resolveSlot(m, ss[i]))
            );

        let best: { members: OwnedMember[]; supports: OwnedSupport[]; score: number } | null = null;
        for (const row of candidates) {
            // 自然摆法按技能值降序起步（本模式最大化的是出分），再逐位爬山联合优化
            const arranged = arrangeBest(bundle, row.members, row.supports, scoreOf, undefined, m => skillValue.get(m.cardId) ?? 0);
            if (!best || arranged.power > best.score) {
                best = { members: arranged.members, supports: arranged.supports, score: arranged.power };
            }
        }
        if (!best) continue;

        // 谱面的技能触发点固定；「哪个成员的技能打在第 k 个触发点」= 技能触发顺序，5! = 120 种。
        // ⚠ **队长与编队是固定的**（用户口径 2026-10-13）：队长 = 3 号位那张卡属于**编队本身**，
        //    换技能顺序**不动队长**、也不动成员↔留影配对 —— 所以综合力只按这套编队算一次，
        //    120 种顺序共用它（与参考实现一致：power/leader 在顺序枚举之外算一次）。
        // 这里把 120 种顺序**全枚举**：行上的出分 = 其中**最大**的那套（默认最优顺序），
        // 各顺序的分按分数归并后随行输出，供用户对比校验。
        const perms = permutationIndices(best.members.length);
        const deckMembers = best.members;
        const deckSupports = best.supports;
        const power = powerOf(target.musicId, deckMembers, deckSupports);
        const permScore = (perm: number[]): number =>
            target.scorer.score(
                power,
                perm.map(i => resolveSlot(deckMembers[i], deckSupports[i]))
            );
        const byScore = new Map<number, { order: number[]; count: number }>();
        let sum = 0;
        for (const perm of perms) {
            const value = permScore(perm);
            sum += value;
            const hit = byScore.get(value);
            if (hit) hit.count += 1;
            else byScore.set(value, { order: perm.map(idx => idx + 1), count: 1 });
        }
        const orderGroups = [...byScore.entries()]
            .map(([value, hit]) => ({ order: hit.order, score: value, count: hit.count }))
            .sort((a, b) => b.score - a.score || a.order.join('').localeCompare(b.order.join('')));
        const orderScores: OrderScoreBreakdown = {
            orders: orderGroups,
            best: orderGroups[0]?.score ?? 0,
            worst: orderGroups[orderGroups.length - 1]?.score ?? 0,
            mean: perms.length ? sum / perms.length : 0,
        };

        picks.push({
            musicId: target.musicId,
            difficulty: target.difficulty,
            score: orderScores.best,
            power,
            rate: power > 0 ? orderScores.best / power : 0,
            members: best.members,
            supports: best.supports,
            orderScores,
        });
    }

    // ---- 出榜：一行为一张谱面（曲 × 难度、最佳队、模拟出分、顺带评级）----
    const decks: DeckSuggestion[] = [];
    const deckCache = new Map<string, DeckSuggestion>();
    const materialize = (pick: ScorePick): DeckSuggestion => {
        // 缓存键带曲子：全量模型的类型加成/偏好曲与回忆/队长条件都跟歌走，同一套队不同歌综合力不同
        const key = `${pick.musicId}|${pick.members.map(m => m.cardId).join('-')}/${pick.supports.map(s => s.cardId).join('-')}`;
        const hit = deckCache.get(key);
        if (hit) return hit;
        const bonus = eventBonus(bundle, event.eventId, pick.members, pick.supports);
        const ladder = ladderBySong.get(pick.musicId) as SongLadder;
        const song = { musicId: pick.musicId, musicType: ladder.musicType, bestMusicTagIDs: ladder.bestMusicTagIDs };
        const suggestion: DeckSuggestion = {
            members: pick.members,
            supports: pick.supports,
            power: deckPower(bundle, {
                members: pick.members,
                supports: pick.supports,
                characterRanks,
                bandItemLevels,
                precision,
                tgwCardRank: input.tgwCardRank,
                song,
                memories,
                leaderRatesFn: (leaderCard, leaderSkillLevel, cards) =>
                    leaderRatesExtended(rules, leaderCard, leaderSkillLevel, cards, song),
                bonus: { perMember: bonus.perMember, perSupport: bonus.perSupport },
            }),
            bonus: { eventPt: bonus.total.eventPt, shopPt: bonus.total.shopPt },
            score: pick.power,
        };
        deckCache.set(key, suggestion);
        decks.push(suggestion);
        return suggestion;
    };

    // 一行为一张谱面（曲 × 难度）；**行按曲分组**（界面/出图按组出「歌名」小标题），
    // 组内按难度从难到易（EX → HD → NM → EZ），组间按该曲的最高出分降序
    const rowsSorted: ScorePick[] = [...picks];
    const bestScoreOfSong = new Map<number, number>();
    for (const pick of rowsSorted) bestScoreOfSong.set(pick.musicId, Math.max(bestScoreOfSong.get(pick.musicId) ?? 0, pick.score));
    rowsSorted.sort(
        (a, b) =>
            (bestScoreOfSong.get(b.musicId) ?? 0) - (bestScoreOfSong.get(a.musicId) ?? 0) ||
            a.musicId - b.musicId ||
            b.difficulty - a.difficulty
    );

    const tableRows: EventPick[] = rowsSorted.map(pick => {
        const ladder = ladderBySong.get(pick.musicId) as SongLadder;
        const levels = ladder.levels.filter(l => l.difficulty === pick.difficulty);
        // 评级：该谱面各档门槛里分数够得着的最高的那档（只为展示；本模式求的是分数不是评级）
        let level = levels[0];
        for (const l of levels) if (pick.score >= l.threshold && l.rankNumber > (level?.rankNumber ?? 0)) level = l;
        const reached = level && pick.score >= level.threshold ? level : undefined;
        return {
            deck: materialize(pick),
            musicId: pick.musicId,
            difficulty: pick.difficulty,
            difficultyLabel: difficultyLongLabel(pick.difficulty),
            difficultyVariants: [pick.difficulty],
            requiredPower: reached ? Math.ceil(reached.threshold / Math.max(pick.rate, 1e-9)) : 0,
            musicMs: level?.musicMs ?? 0,
            displayLevel: level?.displayLevel ?? 0,
            rankNumber: reached?.rankNumber ?? 0,
            rankLabel: reached ? (RANK_LABELS[reached.rankNumber] ?? '?') : '—',
            // 本模式的「期望得分」就是模拟出分本身
            score: Math.floor(pick.score),
            power: pick.power,
            playMs: level?.playMs ?? 0,
            playsPerHour: level?.playsPerHour ?? 0,
            // 收益字段与奖励无关，本模式一律 0（这些字段只在收益表里有意义）
            pointsPerPlay: 0,
            itemsPerPlay: 0,
            pointsPerHour: 0,
            itemsPerHour: 0,
            sumScore: 0,
            drops: [],
            // 该队在各技能触发顺序下的出分对照（展示的这套摆法 = 最优顺序）
            orderScores: pick.orderScores,
        };
    });

    const board: EventBoard = {
        scope: 'challenge',
        // 试炼活动没有挑战曲：标题点明是试炼曲（算法与挑战曲完全相同）
        title: event.eventType === 2 ? '试炼曲 · 最大出分' : '最大出分',
        ptMax: 0,
        itemsMax: 0,
        tables: [{ metric: 'score', rows: tableRows }],
    };
    {
        const bestRow = tableRows[0];
        if (bestRow) {
            notes.push(
                `最高出分行：曲 ${bestRow.musicId}（${bestRow.difficultyLabel} ${bestRow.displayLevel}）` +
                    `逐键模拟 ${bestRow.score.toLocaleString()} 分（综合力 ${Math.round(bestRow.power).toLocaleString()}）。`
            );
        }
    }
    // 解析不出来的技能效果如实点名（不静默高估）
    if (unsupportedSeen.size) {
        const list = [...unsupportedSeen.keys()].slice(0, 8).join('、');
        notes.push(
            `有 ${unsupportedSeen.size} 类技能效果在数据里没有对应规则，本次**按不计入处理**（出分可能偏低）：${list}` +
                (unsupportedSeen.size > 8 ? ' …' : '')
        );
    }
    notes.push(
        '这是**启发式推荐**：候选编队来自成员池前沿 + 支配剪枝，不保证全局最优；每张谱面（曲 × 难度）的' +
            '最佳队各自独立（互不重复使用卡的限制不在这里）。'
    );
    return { mode: 'event', decks, songs: [], combos: [], boards: [board], notes };
}
