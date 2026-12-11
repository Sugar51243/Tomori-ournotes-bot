import {
    OVERHEAD_MS,
    RANK_LABELS,
    arrangeBest,
    deckPower,
    dedupeSupports,
    LIVE_DEGRADED_NOTE,
    NORMAL_RATING_BASELINE_NOTE,
    deckSkillBaseline,
    expectedScoreBaseline,
    hasDuplicateCharacter,
    judgementFactor,
    liveSkillsAvailable,
    memberPower,
    playsPerHour,
    scoreRank,
    supportRates,
    type ChartEfficiency,
    type DeckPower,
    type DeckPrecision,
    type DeckScheme,
    type JudgementRates,
    type OwnedMember,
    type OwnedSupport,
} from './deck';
export type { DeckScheme } from './deck';
import { difficultyLongLabel, difficultyShortLabel, normalizeDifficulties } from './labels';
import { optimizeChallengeMaxScore, optimizeEvent } from './eventOptimize';
import { optimizeDeckFirst } from './deckFirst';
import type { LiveScoreKitPayload } from '@/api/gameAccount';
import type { GameAccountCardsData, GameAccountItemsData } from '@/types/api';
import type { MasterBundle } from './types';

/**
 * 组卡器的搜索（**普通模式**：最高综合力 + 效率曲）。
 *
 * 普通模式的评级口径：**评级与出分一律按该队各槽的实际 live 技能基准**（各卡在该卡技能等级下的
 * 无条件得分比率，见 deck.ts 的 `NORMAL_RATING_BASELINE_NOTE`）—— 普通模式没有「基准取序」，
 * 不受 `scheme` / `skillBaselinePercent` / 精度档影响；那两个字段只在活动模式里起作用。
 *
 * 活动模式（自由live / 挑战live 的收益最大化）在 `./eventOptimize`，本文件只负责分发过去。
 *
 * ⚠️ **这是启发式的，不保证全局最优。** 参考站用 CP-SAT 求解器（跑在 Pyodide 里）求精确最优；
 * 这里靠「按单卡价值剪枝 + 在小候选池上穷举」，原因是组合数太吓人：
 * 卡库 500 张时 C(500,5) ≈ 2.6e11，浏览器里根本跑不完。剪枝到 18 张后 C(18,5) = 8568，
 * 再乘上若干组留影卡，几万次评估，一两秒内能出结果。
 *
 * 界面上必须如实写「启发式推荐」，不能写成「最优解」。
 *
 * 2026-10-11（第二波，**仅网页端**）：新增判定比率 / 消耗档 / 挑战「效率·单局」双口径三个可选输入
 * （见 OptimizeInput）—— 网页端自此与 bot 组卡**有意分叉**（bot 不接受这些输入、保持默认口径）。
 * 所有新字段缺省时结果与旧版**逐字节一致**（判定系数恰为 1.0、倍率归一到 1）。
 */

const DECK_SIZE = 5;
/** 成员候选池大小：C(18,5) = 8568 */
const MEMBER_POOL = 18;
/** 留影候选池大小 */
const SUPPORT_POOL = 12;
/** 预选出的留影组合数（对每个成员组合都试这几组） */
const SUPPORT_COMBOS = 8;

export interface DeckSuggestion {
    members: OwnedMember[];
    supports: OwnedSupport[];
    power: DeckPower;
    /** 活动点数/交换所点数加成，单位 10000 = 100% */
    bonus: { eventPt: number; shopPt: number } | null;
    /** 排序用的目标值（普通 = 综合力；活动 = 综合力 ×(1+点数加成)） */
    score: number;
}

export interface SongPick {
    musicId: number;
    difficulty: number;
    difficultyLabel: string;
    displayLevel: number;
    score: number;
    rankNumber: number;
    rankLabel: string;
    /** 每局耗时（含固定结算开销） */
    playMs: number;
    playsPerHour: number;
    pointsPerPlay: number;
    pointsPerHour: number;
    itemsPerHour: number;
    drops: Array<{ name: string; perPlay: number }>;
}

export interface OptimizeEvent {
    eventId: number;
    /** 自由live 的演出报酬表（各评级 → 点数 + 道具） */
    liveRewards: Array<{ scoreRank: number; points: number; items: Array<{ name: string; count: number }> }>;
    /** 挑战live 的演出报酬表（MasterChallengeLiveEvent*）；缺省 = 不出挑战榜 */
    challengeRewards?: Array<{ scoreRank: number; points: number; items: Array<{ name: string; count: number }> }>;
    /** 活动加成涉及的乐队（自由live「活动加成乐队」那组榜用它筛曲）；缺省 = 不出该组 */
    bonusBandIds?: number[];
    /** 活动挑战曲池（MasterChallengeMusic）；缺省 = 不出挑战榜 */
    challengeMusicIds?: number[];
    /** 活动种类：1=挑战live、2=试炼live；只影响文案（试炼活动的「最大出分」用试炼曲池） */
    eventType?: number;
    /** 试炼曲池（MasterTryMusic）；试炼活动没有挑战曲 */
    trialMusicIds?: number[];
}

/**
 * 收益表的指标：最高点数 / 最高道具量 / 两者相加最大 / **最高可达评级** / **最大出分**。
 *
 * 前三个按收益排；`rank` 是**评级优先**的一张表（自由live 才有，挑战榜不出）：
 * 每曲取可达的最高评级、同评级里加成（点+交换所）最高的编队，行按评级优先、同级时长最短排。
 * `score` 只出现在「挑战live · 最大出分」这个模式里（见 eventOptimize 的 optimizeChallengeMaxScore）：
 * 每行 = 一首挑战曲的出分最大的队伍，`score` 字段就是模拟出分本身，按分数降序。
 */
export type EventMetric = 'pt' | 'items' | 'sum' | 'rank' | 'score';
/** 一组榜的范围：自由live 全曲池 / 自由live 活动加成乐队 / 挑战live 活动挑战曲 */
export type EventBoardScope = 'free-all' | 'free-band' | 'challenge';

/** 一条推荐：一首歌（取它的一个难度）+ **这套推荐自己的编队** */
export interface EventPick {
    deck: DeckSuggestion;
    musicId: number;
    difficulty: number;
    difficultyLabel: string;
    /** 同一首歌里同样能拿到该评级的其它难度（合并展示用，从难到易，含自己） */
    difficultyVariants: number[];
    /** 拿到该评级**最少**需要多少综合力（同评级各难度取最小） */
    requiredPower: number;
    /** 曲子本身的时长（不含结算开销），出图展示用 */
    musicMs: number;
    displayLevel: number;
    rankNumber: number;
    rankLabel: string;
    /** 该编队在这首歌上的期望得分 */
    score: number;
    /** 该编队在这首歌上的综合力（全量档是逐歌算的） */
    power: number;
    playMs: number;
    playsPerHour: number;
    /** 单局收益：**已乘该编队加成并按游戏口径下取整**（点数整笔、道具逐种类；直接用，别再乘一遍） */
    pointsPerPlay: number;
    itemsPerPlay: number;
    /** 实际收益：取整后的单局 × 局/时 */
    pointsPerHour: number;
    itemsPerHour: number;
    /** pt/ptMax + 道具/道具Max（ptMax/itemsMax 看所在榜） */
    sumScore: number;
    drops: Array<{ name: string; perPlay: number }>;
    /** 只有「挑战·最大出分」有：该队在不同技能触发顺序下的出分对照（见 OrderScoreBreakdown） */
    orderScores?: OrderScoreBreakdown;
}

export interface EventTable {
    metric: EventMetric;
    rows: EventPick[];
}

/**
 * 一组榜：一个范围 × 三张收益表（点数 / 道具 / 相加）＋ 该范围的归一化基准。
 * **自由live 的两组榜多一张「最高可达评级」表**（metric `'rank'`，评级优先、不按收益排）；
 * 挑战榜只有三张。
 */
export interface EventBoard {
    scope: EventBoardScope;
    title: string;
    /** 相加分的两个基准（该范围内所有 (编队,歌曲) 对的最大值）；跨组不可比 */
    ptMax: number;
    itemsMax: number;
    /**
     * 收益口径：`'hour'`（收益/时，默认，**不写这个键**）/ `'play'`（收益/次，挑战榜按用户选择）。
     * 只有挑战榜在「单局」口径下才会带上它 —— 缺省即「效率」口径，好让默认输出与旧版逐字节一致。
     */
    basis?: 'hour' | 'play';
    tables: EventTable[];
}

export interface OptimizeInput {
    bundle: MasterBundle;
    cards: GameAccountCardsData;
    items: GameAccountItemsData;
    charts: ChartEfficiency[];
    /**
     * 参与搜索的谱面难度（0=EZ / 1=NM / 2=HD / 3=EX）。
     * **缺省 = 不限制**（保持旧口径与 bot 行为）；网页界面显式传入（默认 HD+EX）。
     * 所有模式共用：普通模式的效率曲、自由/挑战live 的收益榜、最大出分都只看这些难度。
     */
    difficulties?: number[];
    /** 传了就是活动模式 */
    event?: OptimizeEvent;
    /** 精度档位：precise（默认）= 卡力+角色等级+留影+道具；full = 再加队长技能/类型链接/类型加成/偏好曲/T.G.W */
    precision?: DeckPrecision;
    /** T.G.W CARD 等级（导入记录里带的），全量模型才用 */
    tgwCardRank?: number;
    /**
     * 搜索方案（**按精准度编号：0 最准**）：
     * 0 全曲+实际基准 / 1 暴力枚举（所选难度的全部谱面、零池剪枝）/ 2 均值基准取序（卡库练度识别）/
     * 3 曲长前 50+两档加成队 / 4 基准取序（可自定义，bot 固定用）/ 5 队伍反采（先编队伍反推歌曲）。
     * 缺省 4（= bot 的口径，各槽默认 +60%；网页 UI 的默认方案是 1，由界面显式传入）。
     * **只影响活动模式**：普通模式的评级一律按各队实际 live 技能基准算，见文件头。
     */
    scheme?: DeckScheme;
    /**
     * **活动模式的方案4 专用**：五槽技能基准手填值（% 数组，60 = +60%；与参考站「五项手填值」
     * 同款口径）。缺省 [60,60,60,60,60]。其余方案忽略它（按各卡 live 技能/50%）；
     * 普通模式也忽略它（评级走实际基准）。
     */
    skillBaselinePercent?: number[];
    /**
     * 判定比率（%）：PERFECT/GREAT/GOOD/MISS。**只影响期望得分与评级门槛**（乘在谱面 rate 上，
     * 系数见 deck.ts 的 `judgementFactor`）。缺省 = AP（100/0/0/0）= 现口径（系数恰为 1）。
     */
    judgement?: JudgementRates;
    /** 自由live 消耗倍率（0/1/2/3/4/5/10 火 → 1/5/10/15/20/25/50）；缺省 1 */
    liveMusicBoost?: number;
    /** 挑战live 消耗倍率（200/400/800/1600 CP → 1/2/4/8）；缺省 1 */
    challengeMusicBoost?: number;
    /** 挑战榜收益口径：'hour'（默认，收益/时）/ 'play'（收益/次；三张表都按单局值排） */
    challengeBasis?: 'hour' | 'play';
    /**
     * 「挑战live · 最大出分」模式（**取代**活动收益那套口径）：逐挑战曲求**出分最大**的队伍、**逐键模拟**出分。
     * 需要 `liveScoreKit`（逐键计分套件）—— 缺了就只出一条说明、不出榜。
     * 本模式强制全量模型、判定固定 100% PERFECT，忽略 `precision` 与 `judgement`。
     */
    challengeMaxScore?: boolean;
    /** 逐键计分套件（`/live-score-kit`）；只有「最大出分」用得上 */
    liveScoreKit?: LiveScoreKitPayload;
    /** 「最大出分」的回忆点数（可选输入）：角色 id → 点数、曲 id → 点数；缺省全 0 */
    memories?: { characters: Record<number, number>; music: Record<number, number> };
}

/**
 * 「挑战·最大出分」专用：同一支队伍在不同**技能触发顺序**下的出分对照。
 *
 * 谱面的 5 个技能触发点是固定的，但「哪个成员（连同其绑定的留影卡）放哪个触发点」由**编队顺序**
 * 决定 —— 5! = 120 种顺序各算一遍、按分数归并后随行下发（供用户对比校验）。
 * `order` 是相对**展示顺序**的排列（1 起数）：`[1,2,3,4,5]` 就是结果里的这套摆法 = `best`（最优顺序）。
 * 每组 `count` = 拿到该分数的顺序数。
 */
export interface OrderScoreGroup {
    order: number[];
    score: number;
    count: number;
}

export interface OrderScoreBreakdown {
    /** 按分数降序归并后的各组（组内取字典序第一个排列为代表） */
    orders: OrderScoreGroup[];
    /** 最优顺序的出分（= 行上展示的那个分） */
    best: number;
    /** 最差顺序的出分 */
    worst: number;
    /** 120 种顺序的平均出分 */
    mean: number;
}

/**
 * 一首歌（可能含多个难度）的推荐项。
 *
 * 同一首歌的四个难度在排序里常常是挨着的（同曲同评级同时长、BGM 时长也一样），
 * 每行都重复一遍曲名没有信息量，所以**排序连续的同曲项合并成一条**，
 * 难度并排展示、按 EXPERT → HARD → NORMAL → EASY 排。
 * 注意只在**连续**时合并：中间插进了别的歌就还是分开列，免得把名次顺序讲乱。
 */
export interface SongGroup {
    musicId: number;
    /** 组内各难度，已按 EXPERT → HARD → NORMAL → EASY 排好 */
    picks: SongPick[];
    /** 排序上最优的那条（也就是这个组为什么排在这），列表主行用它 */
    lead: SongPick;
}

export interface OptimizeResult {
    mode: 'normal' | 'event';
    decks: DeckSuggestion[];
    /** 普通模式：评级优先、同级时长最短优先（活动模式一律为空，改看 boards） */
    songs: SongGroup[];
    /** 普通模式恒为空；活动模式也恒为空（旧的「队伍×歌曲」列表已被 boards 取代） */
    combos: Array<{ deck: DeckSuggestion; group: SongGroup }>;
    /**
     * 仅活动模式：分范围的多表收益（自由live 全曲池 / 自由live 活动乐队 / 挑战live）。
     * **普通模式不设这个键**，好让普通模式的输出与旧版逐字节一致。
     */
    boards?: EventBoard[];
    /** 该说的话（启发式说明、技能估算说明、数据不足等）如实带到界面上 */
    notes: string[];
}

// ---------------------------------------------------------------- 组合枚举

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

// ---------------------------------------------------------------- 主流程

/** 规范化搜索难度：undefined = 不限制（旧口径）；空数组 = 没有可选难度 */
function allowedDifficulties(value: number[] | undefined): number[] | undefined {
    return value === undefined ? undefined : normalizeDifficulties(value);
}

export function optimize(input: OptimizeInput): OptimizeResult {
    // 难度过滤是**所有模式共用**的：先把谱面表裁到用户勾选的难度，再分发/计算。
    // 缺省（bot / 旧调用）不裁，保持原口径。
    const allowed = allowedDifficulties(input.difficulties);
    if (allowed && !allowed.length) {
        const notes = ['至少选择一个参与搜索的谱面难度（EZ / NM / HD / EX）。'];
        return input.event
            ? { mode: 'event', decks: [], songs: [], combos: [], boards: [], notes }
            : { mode: 'normal', decks: [], songs: [], combos: [], notes };
    }
    const effective: OptimizeInput = allowed ? { ...input, charts: input.charts.filter(c => allowed.includes(c.difficulty)) } : input;

    // 活动模式走专门的收益搜索（自由live / 挑战live 两套口径，见 eventOptimize.ts）；
    // 「挑战·最大出分」是以出分为目标的另一套搜索；方案5 是以队伍为基准的反采搜索
    if (effective.event) {
        if (effective.challengeMaxScore) return optimizeChallengeMaxScore(effective, effective.event);
        if ((effective.scheme ?? 4) === 5) return optimizeDeckFirst(effective, effective.event);
        return optimizeEvent(effective, effective.event);
    }

    const { bundle, charts } = effective;
    const mode = 'normal' as const;
    const precision: DeckPrecision = input.precision ?? 'precise';
    // 普通模式不看 `scheme` / `skillBaselinePercent`：这里没有「基准取序」那回事，
    // 评级一律按各队实际 live 技能基准算（见下方 pickSongs 调用与 NORMAL_RATING_BASELINE_NOTE）。
    const notes: string[] = [];

    const members = input.cards.members.map(m => ({ cardId: m[0], level: m[1], training: m[2], awakening: m[3], liveSkillLevel: m[4] }));
    // 留影卡去重（「支援卡不重复」的兜底：池子直接取自账号列表，上游真出现重复行也不能出非法队）
    const supports = dedupeSupports(input.cards.supports.map(s => ({ cardId: s[0], level: s[1], limitBreak: s[2] })));
    const characterRanks = new Map(input.cards.characters.map(c => [c[0], c[1]]));
    const bandItemLevels = new Map(input.items.bandItems.map(b => [b[0], b[1]]));

    if (members.length < DECK_SIZE) {
        return { mode, decks: [], songs: [], combos: [], notes: ['成员卡不足 5 张，组不了队。'] };
    }

    // 判定比率折算成分数系数（默认 AP ⇒ 恰为 1.0，与旧版逐字节一致）。
    // 系数 0（PERFECT/GREAT/GOOD 全 0 = 全是 MISS）时期望得分恒为 0 —— 一首歌都评不出级，直接早退。
    const factor = judgementFactor(input.judgement);
    if (!(factor > 0)) {
        return { mode, decks: [], songs: [], combos: [], notes: ['判定比率全是 MISS（期望得分系数为 0），期望得分恒为 0，算不出评级。'] };
    }

    notes.push(
        '这是**启发式推荐**：先从卡库里按单卡价值筛出候选，再在小候选池上穷举组合，不保证是全局最优解。'
    );
    notes.push(NORMAL_RATING_BASELINE_NOTE + '队伍之间的比较是公平的，但绝对分数会与游戏有出入。');
    if (!liveSkillsAvailable(bundle)) notes.push(LIVE_DEGRADED_NOTE);
    if (allowed) notes.push(`参与搜索的谱面难度：${allowed.map(difficultyShortLabel).join(' / ')}。`);

    // ---- 剪枝：普通模式没有活动加成，单卡价值就是它自己的卡力 / 支援率 ----
    const memberValue = (m: OwnedMember): number => memberPower(bundle, m)?.total ?? 0;
    const supportValue = (s: OwnedSupport): number => {
        const rates = supportRates(bundle, s);
        return rates[0] + rates[1] + rates[2];
    };

    const rankedMembers = [...members].sort((a, b) => memberValue(b) - memberValue(a));
    const memberPool = rankedMembers.slice(0, MEMBER_POOL);
    if (members.length > MEMBER_POOL) {
        notes.push(`成员卡共 ${members.length} 张，按单卡价值筛出前 ${MEMBER_POOL} 张参与组合枚举。`);
    }

    // ---- 留影候选组合：也先按单卡价值剪枝，再取前若干组 ----
    let supportCombos: OwnedSupport[][];
    /** 留影小池 —— 枚举只试其中几组组合，全量档的排列优化还会拿它做「留影替换」的候选 */
    let supportPool: OwnedSupport[] = [];
    /** 留影全池扫描挑出来的队（全量档无条件排列） */
    let scannedDecks: DeckSuggestion[] = [];
    if (supports.length >= DECK_SIZE) {
        const rankedSupports = [...supports].sort((a, b) => supportValue(b) - supportValue(a));
        supportPool = rankedSupports.slice(0, SUPPORT_POOL);
        supportCombos = [];
        for (const combo of combinationIndices(supportPool.length, DECK_SIZE)) {
            supportCombos.push(combo.map(i => supportPool[i]));
            if (supportCombos.length >= SUPPORT_COMBOS) break;
        }
        if (supports.length > SUPPORT_POOL) {
            notes.push(
                `留影卡共 ${supports.length} 张，筛出前 ${SUPPORT_POOL} 张、取其中前 ${supportCombos.length} 组参与比较；` +
                    `排名靠前的成员组合另做一次全池留影扫描。`
            );
        }
        // 再补一组「支援率最高」的：上面的排序混了活动加成，纯卡力最优的那组可能被挤掉
        const byRate = [...supports].sort(
            (a, b) => supportRates(bundle, b).reduce((x, y) => x + y, 0) - supportRates(bundle, a).reduce((x, y) => x + y, 0)
        );
        const pureTop = byRate.slice(0, DECK_SIZE);
        if (pureTop.length === DECK_SIZE) supportCombos.push(pureTop);
    } else {
        notes.push('留影卡不足 5 张，留影卡的支援率按 0 计。');
        supportCombos = [[]];
    }

    // ---- 枚举 ----
    const decks: DeckSuggestion[] = [];
    for (const combo of combinationIndices(memberPool.length, DECK_SIZE)) {
        const picked = combo.map(i => memberPool[i]);
        // 同一角色只能上一张角色卡（参考站组卡器的 legality）
        if (hasDuplicateCharacter(bundle, picked)) continue;
        let best: DeckSuggestion | null = null;

        for (const snapSet of supportCombos) {
            // 枚举时先不带歌曲 —— 全量模型里类型加成/偏好曲跟着歌走，
            // 这里要的是「与歌无关的基准综合力」，挑歌时再逐首加上去。
            const power = deckPower(bundle, {
                members: picked,
                supports: snapSet,
                characterRanks,
                bandItemLevels,
                precision,
                tgwCardRank: input.tgwCardRank,
            });
            if (!best || power.total > best.score) {
                best = { members: picked, supports: snapSet, power, bonus: null, score: power.total };
            }
        }
        if (best) decks.push(best);
    }

    decks.sort((a, b) => b.score - a.score);

    // ---- 留影组合盲区：上面每个成员组合只试了 9 组（「前四位固定、只换末位」+ 纯支援率那组），
    // 对**排名靠前的成员组合**再把留影小池的组合全扫一遍（C(12,5)=792 组），每组留前几名进排列优化。
    // 实测：不扫的话普通模式会丢 ~1.7% 综合力，连冠军都会被这一层采样换掉。
    // 留影与「打哪首歌」无关（精度档也无关），所以两种精度都做；成本 40×792 次评估，约 0.5 秒。
    if (supportPool.length >= DECK_SIZE) {
        /** 前几名成员组合做全池留影扫描、每个组合留几组 */
        const SCAN_MEMBER_SETS = 40;
        const SCAN_KEEP = 4;
        const bestOfSet = new Map<string, DeckSuggestion>();
        for (const deck of decks) {
            const key = deck.members.map(m => m.cardId).join('-');
            const cur = bestOfSet.get(key);
            if (!cur || deck.score > cur.score) bestOfSet.set(key, deck);
        }
        const topSets = [...bestOfSet.values()].sort((a, b) => b.score - a.score).slice(0, SCAN_MEMBER_SETS);
        const seenKeys = new Set(decks.map(d => `${d.members.map(m => m.cardId).join('-')}/${d.supports.map(s => s.cardId).join('-')}`));
        /** 扫描挑出来的队：全量档里**无条件**进排列优化（自然摆法的分低估了它们的排列红利） */
        scannedDecks = [];
        for (const setDeck of topSets) {
            // 扫描按**自然摆法**比（成员力降序 ↔ 留影支援率降序）：排列的红利各组合不一样，
            // 拿池序乱摆的分数挑前几名会把「摆好了才赢」的组合筛掉（实测踩过）。
            const members = [...setDeck.members].sort(
                (a, b) => (memberPower(bundle, b)?.total ?? 0) - (memberPower(bundle, a)?.total ?? 0) || a.cardId - b.cardId
            );
            const rateOf = (s: OwnedSupport): number => supportRates(bundle, s).reduce((x, y) => x + y, 0);
            const scanned: Array<{ supports: OwnedSupport[]; power: DeckPower; score: number }> = [];
            for (const combo of combinationIndices(supportPool.length, DECK_SIZE)) {
                const snapSet = combo
                    .map(i => supportPool[i])
                    .sort((a, b) => rateOf(b) - rateOf(a) || a.cardId - b.cardId);
                const power = deckPower(bundle, {
                    members,
                    supports: snapSet,
                    characterRanks,
                    bandItemLevels,
                    precision,
                    tgwCardRank: input.tgwCardRank,
                });
                scanned.push({ supports: snapSet, power, score: power.total });
            }
            scanned.sort((a, b) => b.score - a.score);
            for (const pick of scanned.slice(0, SCAN_KEEP)) {
                const key = `${members.map(m => m.cardId).join('-')}/${pick.supports.map(s => s.cardId).join('-')}`;
                if (seenKeys.has(key)) continue;
                seenKeys.add(key);
                const deck: DeckSuggestion = { members, supports: pick.supports, power: pick.power, bonus: null, score: pick.score };
                decks.push(deck);
                scannedDecks.push(deck);
            }
        }
        decks.sort((a, b) => b.score - a.score);
    }

    // ---- 全量档：排列优化（成员↔留影配对 + 队长；见 deck.ts 的 arrangeBest） ----
    // ⚠ 老写法只试「把某张卡挪到队首」的 5 种轮换、留影顺序完全不动 —— 同一套队换个摆法综合力能差
    // 6% 上下（支援率/类型链接吃同位置配对），**排名本身都会被这个差搅乱**：实测未排列榜第一的队
    // 排列后只有 812,809，而未排列榜第 22 名的队排列后到 866,186（+6.6%）才是真冠军。
    // 窗口自适应：排列红利不超过窗口系数（先给 3%、随观察到的最大红利上调），只排列「有可能超过
    // 当前最优」的队；每轮把新进入窗口的队补上，直到没有新队为止。
    if (precision === 'full') {
        const evaluate = (members: OwnedMember[], supports2: OwnedSupport[]): number =>
            deckPower(bundle, {
                members,
                supports: supports2,
                characterRanks,
                bandItemLevels,
                precision,
                tgwCardRank: input.tgwCardRank,
            }).total;

        const sorted = [...decks].sort((a, b) => b.score - a.score);
        const done = new Set<DeckSuggestion>();
        let bestScore = sorted[0]?.score ?? 0;
        // 排列红利观察值起步给 10%：窗口只用来挡「明显没戏」的队，挡错了会把冠军漏掉（实测踩过：
        // 扫描队的自然摆法分低估了它的排列红利，`1.03` 的窗口直接把它筛出去了）
        let maxGain = 1.1;
        for (let round = 0; round < 4; round++) {
            const window = round === 0
                ? [...scannedDecks, ...sorted.filter(d => d.score * maxGain > bestScore)]
                : sorted.filter(d => !done.has(d) && d.score * maxGain > bestScore);
            if (!window.length) break;
            for (const deck of window) {
                done.add(deck);
                const arranged = arrangeBest(bundle, deck.members, deck.supports, evaluate, supportPool);
                if (arranged.power / deck.score > maxGain) maxGain = arranged.power / deck.score;
                if (arranged.power > deck.score) {
                    deck.members = arranged.members;
                    deck.supports = arranged.supports;
                    deck.score = arranged.power;
                    // 明细（出图/界面摊开）要的是 deckPower 的结构，重算一次拿它
                    deck.power = deckPower(bundle, {
                        members: arranged.members,
                        supports: arranged.supports,
                        characterRanks,
                        bandItemLevels,
                        precision,
                        tgwCardRank: input.tgwCardRank,
                    });
                }
                if (arranged.power > bestScore) bestScore = arranged.power;
            }
        }
        decks.sort((a, b) => b.score - a.score);
    }

    const topDecks = decks.slice(0, 1);

    // ---- 挑歌用的「按歌算综合力」 ----
    // 全量模型下同一套队伍打不同的歌综合力不同（类型加成 / 偏好曲），所以这里逐首重算；
    // precise 档与歌无关，直接返回基准值，一次表都不用再查。
    const songMeta = new Map(
        bundle.songs.map(s => [s[0], { musicType: s[7] ?? 0, tags: (s[8] ?? []) as number[] }])
    );
    const powerForSong = (deck: DeckSuggestion, chart: ChartEfficiency): number => {
        if (precision !== 'full') return deck.power.total;
        const meta = songMeta.get(chart.musicId);
        if (!meta) return deck.power.total;
        return deckPower(bundle, {
            members: deck.members,
            supports: deck.supports,
            characterRanks,
            bandItemLevels,
            precision,
            tgwCardRank: input.tgwCardRank,
            song: { musicType: meta.musicType, bestMusicTagIDs: meta.tags },
        }).total;
    };

    // ---- 歌曲 ----
    const songs = topDecks[0]
        ? pickSongs(
              topDecks[0],
              charts,
              // 评级与出分按**该队各槽的实际 live 技能基准**，与搜索方案/精度无关
              //（普通模式没有「取序」；方案里的手填/常数基准只在活动模式的搜索里起作用）。
              // 旧版 bundle（v3，无 live 技能数据）时 deckSkillBaseline 会回退统一 +60%，并出说明。
              deckSkillBaseline(bundle, topDecks[0].members, 'live'),
              10,
              // 判定比率只影响期望得分与评级门槛（系数缺省恰为 1.0）
              factor,
              precision === 'full' ? powerForSong : undefined
          )
        : [];

    return { mode, decks: topDecks, songs, combos: [], notes };
}

/** 难度从高到低：EXPERT → HARD → NORMAL → EASY */
function sortPicksByDifficulty(group: SongGroup): void {
    group.picks.sort((a, b) => b.difficulty - a.difficulty);
}

// ---------------------------------------------------------------- 挑歌

function pickSongs(
    deck: DeckSuggestion,
    charts: ChartEfficiency[],
    /** 该队的技能基准（逐槽倍率；普通模式 = 该队各槽的实际 live 技能，旧版 bundle 回退统一 +60%） */
    skills: number[],
    limit: number,
    /** 判定比率折算的分数系数（缺省 1 = AP）；只影响期望得分与评级门槛 */
    factor: number,
    /** 全量模型下按歌算综合力；不给就用队伍的基准综合力 */
    powerForSong?: (deck: DeckSuggestion, chart: ChartEfficiency) => number
): SongGroup[] {
    const picks: SongPick[] = [];

    for (const chart of charts) {
        const power = powerForSong ? powerForSong(deck, chart) : deck.power.total;
        const score = expectedScoreBaseline(power, chart, skills, factor);
        const rank = scoreRank(chart, score);
        // 连最低评级都够不着 → 这首对本队没有参考价值
        if (!rank) continue;

        picks.push({
            musicId: chart.musicId,
            difficulty: chart.difficulty,
            difficultyLabel: difficultyLongLabel(chart.difficulty),
            displayLevel: chart.displayLevel,
            score,
            rankNumber: rank[0],
            rankLabel: RANK_LABELS[rank[0]] ?? '?',
            playMs: chart.bgmMs + OVERHEAD_MS,
            playsPerHour: playsPerHour(chart),
            // 收益字段只有活动模式才填（活动模式走 eventOptimize.ts 的 boards），这里留零
            pointsPerPlay: 0,
            pointsPerHour: 0,
            itemsPerHour: 0,
            drops: [],
        });
    }

    // 普通模式按用户给的规则：**先看能打到什么评级（高的在前），同评级内时长越短越前**
    picks.sort((a, b) => b.rankNumber - a.rankNumber || a.playMs - b.playMs);

    // 把**排序上连续**的同曲难度合成一条。只在连续时合并：
    // 中间插进了别的歌就分开列，否则会把名次顺序讲乱（第 3 名和第 7 名不能并成一项）。
    const groups: SongGroup[] = [];
    for (const pick of picks) {
        const last = groups[groups.length - 1];
        if (last && last.musicId === pick.musicId) {
            last.picks.push(pick);
            continue;
        }
        groups.push({ musicId: pick.musicId, picks: [pick], lead: pick });
    }
    for (const g of groups) sortPicksByDifficulty(g);

    // 限的是**首数**（合并后的一条算一首），正好对上「推荐 10 首」
    return groups.slice(0, limit);
}
