import {
    OVERHEAD_MS,
    RANK_LABELS,
    arrangeLeader,
    deckPower,
    deckSkillBaseline,
    LIVE_DEGRADED_NOTE,
    eventBonus,
    hasDuplicateCharacter,
    memberCharacterId,
    judgementFactor,
    liveSkillBaseline,
    liveSkillsAvailable,
    memberPower,
    normalizeBoost,
    skillBaselineNote,
    skillMean,
    supportRates,
    floorPerPlay,
} from './deck';
import type { ChartEfficiency, DeckPrecision, OwnedMember, OwnedSupport } from './deck';
import { difficultyLongLabel } from './labels';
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
} from './optimize';

/**
 * 方案5：**以队伍为基准的反采搜索**（网页组卡器专用；bot 固定方案4 不跑这套）。
 *
 * 与方案0~4（以歌曲为基准、枚举队伍再逐曲判定）相反，这里从队伍出发：
 *  ① 筛卡库：留「高综合力卡 ∪ 带活动加成的卡」；
 *  ② 从最高综合力队起步，用**实际技能基准**算它的最高可达评级；
 *  ③ 逐步替换加成卡：每个加成档取 **2 个代表**（力最大 / 力×技能基准最大），换进本侧最弱的槽；
 *  ④ 链上每套队都逐曲记录产出（逐谱面，不只记每队最拿手的那首）；
 *  ⑤ 停：没有可换的档，或某一步收益不再提升（收益停更）；
 *  ⑥ 出榜：**每张表各自在评估过的候选池里按自己的目标维度取最优**（用户 2026-10-11 口径，
 *     与方案0~4 的 eventOptimize 同一原则）——点数 / 道具 / 相加 / **最高可达评级**（自由live 两组榜）。
 *
 * ⚠ 相加表不再「在点最优/道具最优两条里挑」：那会把同一首歌的第三条候选（点、道具都不极端但
 * 相加更高）漏掉（已实测）；评级表过去直接缺席。现在链上每个 (编队, 曲, 难度) 候选都留在
 * `candidates` 池里，四张表各自在它上面按自身准则取最大 —— 同一首歌在不同表里可能配不同编队。
 *
 * 三个范围：自由·全曲池 / 自由·活动加成乐队（全池链里筛出加成乐队曲目）/
 * 挑战live（挑战曲 × 挑战演出报酬 × **含 parameter 加成**的综合力，另跑一条链）。
 *
 * 已知取舍（界面上如实标注）：
 * - 单链贪心：每一步只走「最优的一步」，两槽联动的组合可能被漏（换单槽掉评级、换两槽才回本的场景）；
 *   链的步进指标只认点数/时，四张表共享这一条链的**评估空间** —— 各表只在评估过的候选里取最优；
 * - 每档只有 2 个代表：档内第三名（同加成、综合力更低但技能更强）不查；
 * - 排列：只做「队长试位」（把每张卡轮着摆到 3 号位，见 arrangeLeader）；**不做**完整的
 *   成员↔留影配对齐山 —— 同一套卡它的综合力可能略低于枚举方案；
 * - 每套队按**基准综合力**扫曲（不逐歌精修类型加成/偏好曲，full 档会少几个百分点）——快是它的卖点。
 *
 * 2026-10-11（第二波，**仅网页端**）：接受判定比率（乘在 rate 上）与消耗档（火/CP，乘在
 * `floorPerPlay` 的计数内）两个输入；**不做**挑战榜的「单局」口径（传了会出一条 note 说明按效率口径给出）。
 * 与 bot 的有意分叉同 eventOptimize.ts：默认取值下结果逐字节不变。
 */

const DECK_SIZE = 5;
/** 每套队记录前几首 */
const STEP_TOPS = 5;
/** 最终每张表出几首（free-all） */
const BOARD_TOPS = 10;
/** 综合力保底进池的张数（无加成但力高的卡） */
const POWER_GUARD = 5;
/**
 * 每个加成档「每个准则」取几张代表（准则 = 力 / 力×技能基准 / 力×参数加成）。
 * 3 个准则 × 每准则 2 张 = **每档 6 队**；再要加人只动这一个常量（成本线性，单套 ~0.2ms）。
 */
const REPS_PER_TIER = 2;

/** 链上的一套编队（轻量：只要评分与产出要用的量） */
export interface ChainDeck {
    members: OwnedMember[];
    supports: OwnedSupport[];
    /** 自由口径基准综合力（不含 parameter 加成、不含逐歌项） */
    basePower: number;
    /** 挑战口径综合力（含活动 parameter 加成） */
    challengePower: number;
    /** 技能基准均值 */
    meanSkill: number;
    eventPt: number;
    shopPt: number;
}

/** 档位代表：一个加成档（签名相同）里挑出来的两张卡之一 */
interface TierRep {
    side: 'member' | 'support';
    kind: 'power' | 'powerSkill' | 'powerParam';
    cardId: number;
    /** 该侧的单卡「力」（成员=卡力、留影=支援率之和） */
    power: number;
    /** 排序值：力 × 技能基准（留影没有 live 技能，恒等于力） */
    value: number;
}

/** 链上评估过的一条候选行（某编队 × 某曲 × 某难度）—— 各表在候选池里挑它要的那条 */
export interface BestAt {
    musicId: number;
    difficulty: number;
    displayLevel: number;
    rankNumber: number;
    threshold: number;
    rate: number;
    power: number;
    playMs: number;
    playsPerHour: number;
    musicMs: number;
    pointsPerPlay: number;
    itemsPerPlay: number;
    pointsPerHour: number;
    itemsPerHour: number;
    /** 该评级的掉落（展示用） */
    drops: Array<{ name: string; count: number }>;
    /** 该指标下的比较值（仅点数/道具两张表的逐曲记录用；候选池不读它） */
    value: number;
}

/** 候选池里的一条：行 + 它所属的编队（相加表按行取值、评级表还要编队的加成） */
interface ChainCandidate {
    at: BestAt;
    deck: ChainDeck;
}

/** 逐曲记录里的一维最优（value = 该维度的比较值，如 点/时 或 道具/时） */
interface ChainBest extends ChainCandidate {
    value: number;
}

/** 一首歌的轻量阶梯（方案5 自用；与 eventOptimize 的 buildLadder 同口径但只留必要字段） */
export interface SongInfo {
    musicId: number;
    bandId: number;
    musicType: number;
    bestMusicTagIDs: number[];
    charts: Array<{ difficulty: number; base: number; sumW: number; bgmMs: number; displayLevel: number; ranks: Array<[number, number]> }>;
}

export interface Reward {
    points: number;
    itemsSum: number;
    items: Array<{ name: string; count: number }>;
}

/** 一个范围（自由全池 / 自由乐队 / 挑战）的评估参数 */
interface ScopeInput {
    songs: SongInfo[];
    rewards: Map<number, Reward>;
    /** 该范围的综合力口径 */
    powerOf: (deck: ChainDeck) => number;
    /** 判定比率折算的分数系数（乘在 rate 上） */
    factor: number;
    /** 该范围的消耗倍率（自由 = 火 / 挑战 = CP），乘在 floorPerPlay 的计数内 */
    consume: number;
}

interface ScopeResult {
    /** 点数/道具两张表：链上逐曲的维度最优（点/时、道具/时各自单独记） */
    best: Map<'pt' | 'items', Map<number, ChainBest>>;
    /** 全部评估候选（逐曲）—— 相加表与评级表各自在它上面按自身准则取最大 */
    candidates: Map<number, ChainCandidate[]>;
    evaluations: number;
    steps: number;
    stopped: string;
}

export function toRewardMap(rows: Array<{ scoreRank: number; points: number; items: Array<{ name: string; count: number }> }>): Map<number, Reward> {
    const map = new Map<number, Reward>();
    for (const row of rows) {
        const items = row.items.map(i => ({ name: i.name, count: i.count }));
        map.set(row.scoreRank, { points: row.points, itemsSum: items.reduce((s, i) => s + i.count, 0), items });
    }
    return map;
}

/** 谱面 → 歌曲信息（与 eventOptimize 的 buildLadder 同源，只保留门槛表） */
export function buildSongInfos(bundle: MasterBundle, charts: ChartEfficiency[]): SongInfo[] {
    const meta = new Map(bundle.songs.map(s => [s[0], { bandId: s[3] ?? 0, musicType: s[7] ?? 0, tags: (s[8] ?? []) as number[] }]));
    const bySong = new Map<number, ChartEfficiency[]>();
    for (const chart of charts) {
        const list = bySong.get(chart.musicId);
        if (list) list.push(chart);
        else bySong.set(chart.musicId, [chart]);
    }
    const out: SongInfo[] = [];
    for (const [musicId, list] of bySong) {
        const m = meta.get(musicId) ?? { bandId: 0, musicType: 0, tags: [] };
        const chartInfos: SongInfo['charts'] = [];
        for (const chart of list) {
            chartInfos.push({
                difficulty: chart.difficulty,
                base: chart.baseFree,
                sumW: chart.weightsFree.reduce((a, b) => a + b, 0),
                bgmMs: chart.bgmMs,
                displayLevel: chart.displayLevel,
                ranks: chart.ranks.filter(([, t]) => t > 0) as Array<[number, number]>,
            });
        }
        out.push({ musicId, bandId: m.bandId, musicType: m.musicType, bestMusicTagIDs: m.tags, charts: chartInfos });
    }
    return out;
}

export function optimizeDeckFirst(input: OptimizeInput, event: OptimizeEvent): OptimizeResult {
    const { bundle, charts } = input;
    const precision: DeckPrecision = input.precision ?? 'precise';
    const notes: string[] = [];
    const empty = (msg: string): OptimizeResult => ({ mode: 'event', decks: [], songs: [], combos: [], boards: [], notes: [msg] });

    const members = input.cards.members.map(m => ({ cardId: m[0], level: m[1], training: m[2], awakening: m[3], liveSkillLevel: m[4] }));
    const supports = input.cards.supports.map(s => ({ cardId: s[0], level: s[1], limitBreak: s[2] }));
    const characterRanks = new Map(input.cards.characters.map(c => [c[0], c[1]]));
    const bandItemLevels = new Map(input.items.bandItems.map(b => [b[0], b[1]]));
    if (members.length < DECK_SIZE) return empty('成员卡不足 5 张，组不了队。');

    // 判定比率折算的分数系数（默认 AP ⇒ 恰为 1.0，与旧版逐字节一致）；系数 0 = 全是 MISS，早退
    const factor = judgementFactor(input.judgement);
    if (!(factor > 0)) return empty('判定比率全是 MISS（期望得分系数为 0），期望得分恒为 0，算不出评级。');
    // 消耗档倍率（缺省 ×1）：自由链用火、挑战链用 CP，各自乘在本链单局收益的取整内
    const freeConsume = normalizeBoost(input.liveMusicBoost);
    const challengeConsume = normalizeBoost(input.challengeMusicBoost);
    if (input.challengeBasis === 'play') {
        notes.push('方案5（队伍反采）不支持挑战榜的「单局」收益口径，本结果仍按「效率（收益/时）」给出。');
    }

    const freeRewards = toRewardMap(event.liveRewards);
    const challengeRewards = toRewardMap(event.challengeRewards ?? []);
    if (!freeRewards.size) return empty('活动报酬表为空，方案5 算不出产出。');
    const allSongs = buildSongInfos(bundle, charts);
    if (!allSongs.length) return empty('没有可用的谱面效率数据。');

    // ---- ① 筛卡库：带加成 ∪ 综合力前几 ----
    const memberBonus = (m: OwnedMember): { eventPt: number; shopPt: number; parameter: number } => {
        const b = eventBonus(bundle, event.eventId, [m], []).total;
        return { eventPt: b.eventPt, shopPt: b.shopPt, parameter: b.parameter };
    };
    const supportBonus = (s: OwnedSupport): { eventPt: number; shopPt: number; parameter: number } => {
        const b = eventBonus(bundle, event.eventId, [], [s]).total;
        return { eventPt: b.eventPt, shopPt: b.shopPt, parameter: b.parameter };
    };
    const memberPowerOf = (m: OwnedMember): number => memberPower(bundle, m)?.total ?? 0;
    const supportPowerOf = (s: OwnedSupport): number => {
        const rates = supportRates(bundle, s);
        return rates[0] + rates[1] + rates[2];
    };
    const keepMembers = members
        .filter(m => {
            const b = memberBonus(m);
            return b.eventPt > 0 || b.shopPt > 0 || b.parameter > 0;
        })
        .concat([...members].sort((a, b) => memberPowerOf(b) - memberPowerOf(a)).slice(0, POWER_GUARD))
        .filter((m, i, arr) => arr.findIndex(x => x.cardId === m.cardId) === i);
    const keepSupports = supports
        .filter(s => {
            const b = supportBonus(s);
            return b.eventPt > 0 || b.shopPt > 0 || b.parameter > 0;
        })
        .concat([...supports].sort((a, b) => supportPowerOf(b) - supportPowerOf(a)).slice(0, POWER_GUARD))
        .filter((s, i, arr) => arr.findIndex(x => x.cardId === s.cardId) === i);
    if (keepMembers.length < DECK_SIZE || keepSupports.length < DECK_SIZE) {
        return empty('卡库里凑不出 5 名成员 + 5 张留影（加成卡 + 综合力保底池不足）。');
    }
    // 同一角色只能上一张角色卡（参考站组卡器的 legality）：卡库里至少要有 5 个不同角色
    if (new Set(keepMembers.map(m => memberCharacterId(bundle, m))).size < DECK_SIZE) {
        return empty('卡库里凑不出 5 个不同角色的成员卡（同一角色只能上一张角色卡）。');
    }

    // ---- 档位代表：每档 2 张（力最大 / 力×技能基准最大） ----
    const reps: TierRep[] = [];
    const pushReps = <T>(
        side: 'member' | 'support',
        cards: T[],
        idOf: (c: T) => number,
        powerOf: (c: T) => number,
        bonusOf: (c: T) => { eventPt: number; shopPt: number; parameter: number },
        skillOf: (c: T) => number
    ): void => {
        const groups = new Map<string, T[]>();
        for (const c of cards) {
            const b = bonusOf(c);
            if (b.eventPt <= 0 && b.shopPt <= 0 && b.parameter <= 0) continue; // 无加成的不算档
            const key = `${b.eventPt}|${b.shopPt}|${b.parameter}`;
            const list = groups.get(key);
            if (list) list.push(c);
            else groups.set(key, [c]);
        }
        const criteria: Array<{ kind: TierRep['kind']; score: (c: T) => number }> = [
            { kind: 'power', score: c => powerOf(c) },
            { kind: 'powerSkill', score: c => powerOf(c) * skillOf(c) },
            { kind: 'powerParam', score: c => powerOf(c) * (1 + bonusOf(c).parameter / 10000) },
        ];
        const seen = new Set<string>();
        for (const list of groups.values()) {
            for (const criterion of criteria) {
                const ranked = [...list].sort((a, b) => criterion.score(b) - criterion.score(a) || idOf(a) - idOf(b));
                for (const card of ranked.slice(0, REPS_PER_TIER)) {
                    const key = `${criterion.kind}:${idOf(card)}`;
                    if (seen.has(key)) continue;
                    seen.add(key);
                    reps.push({ side, kind: criterion.kind, cardId: idOf(card), power: powerOf(card), value: criterion.score(card) });
                }
            }
        }
    };
    pushReps('member', keepMembers, m => m.cardId, memberPowerOf, memberBonus, m => liveSkillBaseline(bundle, m));
    pushReps('support', keepSupports, s => s.cardId, supportPowerOf, supportBonus, () => 1);
    if (!reps.length) return empty('选出来的卡库里没有带活动加成的卡，方案5 无从替换。');

    const repByCard = new Map(reps.map(r => [`${r.side}:${r.cardId}`, r]));

    // ---- 建队（成员按卡力、留影按支援率；自由/挑战两套综合力各算一次） ----
    const buildDeck = (memberList: OwnedMember[], supportList: OwnedSupport[]): ChainDeck => {
        const ordered = [...memberList].sort((a, b) => memberPowerOf(b) - memberPowerOf(a) || a.cardId - b.cardId);
        const totalBonus = { eventPt: 0, shopPt: 0, parameter: 0 };
        for (const m of ordered) {
            const b = memberBonus(m);
            totalBonus.eventPt += b.eventPt;
            totalBonus.shopPt += b.shopPt;
            totalBonus.parameter += b.parameter;
        }
        for (const s of supportList) {
            const b = supportBonus(s);
            totalBonus.eventPt += b.eventPt;
            totalBonus.shopPt += b.shopPt;
            totalBonus.parameter += b.parameter;
        }
        /**
         * 综合力（按**给定摆法**现算）。加成是「逐卡 + 按位」的，换摆法就得重算 bonus ——
         * 不能把旧序那份拿来复用（perMember[i] 是按位置的）。
         */
        const powerOf = (ms: OwnedMember[], ss: OwnedSupport[], withBonus: boolean): number => {
            const bonus = withBonus ? eventBonus(bundle, event.eventId, ms, ss) : undefined;
            return deckPower(bundle, {
                members: ms,
                supports: ss,
                characterRanks,
                bandItemLevels,
                precision,
                tgwCardRank: input.tgwCardRank,
                ...(bonus ? { bonus: { perMember: bonus.perMember, perSupport: bonus.perSupport } } : {}),
            }).total;
        };
        // **队长试位**：队长位（3 号位）是编队约束、队长技能只由那一格出，所以「谁站中间」至少得试一遍。
        // 方案5 卖的是快 —— 这里只做这一档轻量试位（不做完整的成员↔留影配对齐山，那是枚举方案的活）；
        // full 档才算队长技能，precise 档摆了也不影响结果、跳过省时间。目标取**自由口径**（无加成）
        // 的综合力：参数加成是逐卡的，两套口径下的最优摆法几乎一致。
        let members = ordered;
        let supports = supportList;
        if (precision === 'full') {
            const placed = arrangeLeader(members, supports, (ms, ss) => powerOf(ms, ss, false));
            if (placed) {
                members = placed.members;
                supports = placed.supports;
            }
        }
        // 评级/收益口径：永远按该队的实际 live 技能（与方案无关）——方案自己的基准只用于初步排序
        const skills = deckSkillBaseline(bundle, members, 'live');
        return {
            members,
            supports,
            basePower: powerOf(members, supports, false),
            challengePower: powerOf(members, supports, true),
            meanSkill: skillMean(skills, skills.length),
            eventPt: totalBonus.eventPt,
            shopPt: totalBonus.shopPt,
        };
    };

    // ---- ②~⑥ 一条链：起步队 → 逐档替换 → 收益停更 ----
    const runChain = (scope: ScopeInput): ScopeResult => {
        const best = new Map<'pt' | 'items', Map<number, ChainBest>>([
            ['pt', new Map()],
            ['items', new Map()],
        ]);
        /** 全部评估候选：链上每个 (编队, 曲, 难度) 都进这个池子，相加/评级两张表各自在它上面取最大 */
        const candidates = new Map<number, ChainCandidate[]>();
        let evaluations = 0;
        let stopped = '';

        /**
         * 跨编队的「同一个维度上谁更好」：
         * 本维度值降 → **同一评级且本表的目标加成也相同 → 取另一加成更高者**（用户 2026-10-11 口径：
         * 点数表的目标加成 = 点加成、道具表 = 交换所加成）→ 另一收益降 → 难度高优先。
         * 与 eventOptimize 的 bestOf 是同一套次序（那边在完整枚举的候选上、这边在链的评估记录上）。
         */
        const betterAcross = (metric: 'pt' | 'items', cand: ChainBest, cur: ChainBest): boolean => {
            if (cand.value > cur.value + 1e-9) return true;
            if (cand.value < cur.value - 1e-9) return false;
            const target: 'eventPt' | 'shopPt' = metric === 'pt' ? 'eventPt' : 'shopPt';
            const other: 'eventPt' | 'shopPt' = metric === 'pt' ? 'shopPt' : 'eventPt';
            if (
                cand.at.rankNumber === cur.at.rankNumber &&
                cand.deck[target] === cur.deck[target] &&
                cand.deck[other] !== cur.deck[other]
            ) {
                return cand.deck[other] > cur.deck[other];
            }
            const candOther = metric === 'pt' ? cand.at.itemsPerHour : cand.at.pointsPerHour;
            const curOther = metric === 'pt' ? cur.at.itemsPerHour : cur.at.pointsPerHour;
            if (candOther !== curOther) return candOther > curOther;
            return cand.at.difficulty > cur.at.difficulty;
        };

        const evaluate = (deck: ChainDeck): number => {
            evaluations++;
            const perSongPt: number[] = [];
            const power = scope.powerOf(deck);
            for (const song of scope.songs) {
                let ptAt: ChainBest | null = null;
                let itemsAt: ChainBest | null = null;
                for (const chart of song.charts) {
                    // 判定比率折算的分数系数乘在这里：评级门槛、出分（以及由评级决定的收益）都跟着它走
                    const rate = (chart.base + deck.meanSkill * chart.sumW) * scope.factor;
                    if (!(rate > 0)) continue;
                    const score = power * rate;
                    let rank = 0;
                    for (const [r, threshold] of chart.ranks) if (score >= threshold && r > rank) rank = r;
                    const reward = rank ? scope.rewards.get(rank) : undefined;
                    if (!reward) continue;
                    const pph = chart.bgmMs > 0 ? 3.6e6 / (chart.bgmMs + OVERHEAD_MS) : 0;
                    // 单局收益下取整（点数整笔、道具逐种类），时薪再乘局/时 —— 与 sweep 同口径；
                    // 消耗倍率乘在取整**之内**（floor(count × 倍率, rate)）
                    const pointsPerPlay = floorPerPlay(reward.points * scope.consume, deck.eventPt);
                    const drops = reward.items.map(i => ({ name: i.name, count: floorPerPlay(i.count * scope.consume, deck.shopPt) }));
                    const itemsPerPlay = drops.reduce((n, i) => n + i.count, 0);
                    const ptValue = pointsPerPlay * pph;
                    const itemValue = itemsPerPlay * pph;
                    const at = (value: number): BestAt => ({
                        musicId: song.musicId,
                        difficulty: chart.difficulty,
                        displayLevel: chart.displayLevel,
                        rankNumber: rank,
                        threshold: chart.ranks.find(([r]) => r === rank)?.[1] ?? 0,
                        rate,
                        power,
                        playMs: chart.bgmMs + OVERHEAD_MS,
                        playsPerHour: pph,
                        musicMs: chart.bgmMs,
                        pointsPerPlay,
                        itemsPerPlay,
                        pointsPerHour: ptValue,
                        itemsPerHour: itemValue,
                        drops,
                        value,
                    });
                    // 逐谱面全留进候选池（同一 (编队,曲) 的不同难度各自是一条候选）
                    const row = at(ptValue);
                    const list = candidates.get(song.musicId) ?? [];
                    list.push({ at: row, deck });
                    candidates.set(song.musicId, list);
                    const candPt: ChainBest = { at: row, deck, value: ptValue };
                    const candItems: ChainBest = { at: row, deck, value: itemValue };
                    if (!ptAt || betterAcross('pt', candPt, ptAt)) ptAt = candPt;
                    if (!itemsAt || betterAcross('items', candItems, itemsAt)) itemsAt = candItems;
                }
                if (ptAt) {
                    perSongPt.push(ptAt.value);
                    const cur = best.get('pt') as Map<number, ChainBest>;
                    const prev = cur.get(song.musicId);
                    if (!prev || betterAcross('pt', ptAt, prev)) cur.set(song.musicId, ptAt);
                }
                if (itemsAt) {
                    const cur = best.get('items') as Map<number, ChainBest>;
                    const prev = cur.get(song.musicId);
                    if (!prev || betterAcross('items', itemsAt, prev)) cur.set(song.musicId, itemsAt);
                }
            }
            // 步进指标：该队前 5 首（按点/时）之和 —— 收益停更用它判断
            return perSongPt.sort((a, b) => b - a).slice(0, STEP_TOPS).reduce((s, x) => s + x, 0);
        };

        // 起步队：力最高的 5 张，同角色跳过（同一角色只能上一张角色卡）
        const startMembers: OwnedMember[] = [];
        for (const m of [...keepMembers].sort((a, b) => memberPowerOf(b) - memberPowerOf(a) || a.cardId - b.cardId)) {
            if (startMembers.length >= DECK_SIZE) break;
            if (hasDuplicateCharacter(bundle, [...startMembers, m])) continue;
            startMembers.push(m);
        }
        let current = buildDeck(startMembers, [...keepSupports].sort((a, b) => supportPowerOf(b) - supportPowerOf(a)).slice(0, DECK_SIZE));
        let currentScore = evaluate(current);
        const placed = new Set<string>();
        /**
         * 「已换上」按**卡**记账（不是按代表条目）：同一张卡可能同时被多个准则选为代表
         * （力 / 力×技能基准 / 力×参数加成），`reps` 里就有多条同卡条目 —— 老写法按
         * `side:cardId:kind` 记，同卡换个 kind 又被算成「还没换」，再换进来一次，
         * 造出「同一张留影卡上两次」的**非法队**：加成重复计入、产出虚高。
         * 实测：链上 31% 的候选含重复卡、17 行上了榜 —— 这就是反采数值能超过暴力枚举的原因。
         */
        const placedKeyOf = (r: TierRep): string => `${r.side}:${r.cardId}`;
        let steps = 0;
        for (;;) {
            for (const m of current.members) {
                const rep = repByCard.get(`member:${m.cardId}`);
                if (rep) placed.add(placedKeyOf(rep));
            }
            for (const s of current.supports) {
                const rep = repByCard.get(`support:${s.cardId}`);
                if (rep) placed.add(placedKeyOf(rep));
            }
            const remaining = reps.filter(r => !placed.has(placedKeyOf(r)));
            if (!remaining.length) {
                stopped = '已到最大加成（所有档位代表都换上了）';
                break;
            }
            // 每档 2 个代表各试一套：换进本侧「最弱」的槽（无加成优先，其次力最低）
            let bestSwap: { deck: ChainDeck; score: number } | null = null;
            for (const rep of remaining) {
                const list = rep.side === 'member' ? current.members : current.supports;
                // 兜底：已经在这套队里的卡不许再上一张（同一张卡占两个槽 = 非法队，加成会算两遍）
                if (list.some(c => c.cardId === rep.cardId)) continue;
                const hasBonus = (card: OwnedMember | OwnedSupport): boolean => {
                    const b = rep.side === 'member' ? memberBonus(card as OwnedMember) : supportBonus(card as OwnedSupport);
                    return b.eventPt > 0 || b.shopPt > 0 || b.parameter > 0;
                };
                const candidates = list.filter(c => !hasBonus(c));
                const pool = candidates.length ? candidates : [...list];
                const weakest = pool.sort((a, b) => {
                    const pa = rep.side === 'member' ? memberPowerOf(a as OwnedMember) : supportPowerOf(a as OwnedSupport);
                    const pb = rep.side === 'member' ? memberPowerOf(b as OwnedMember) : supportPowerOf(b as OwnedSupport);
                    return pa - pb;
                })[0];
                if (!weakest) continue;
                // 同角色校验：换进来的成员卡不能和其余槽位的角色重复
                const repCard = rep.side === 'member' ? keepMembers.find(x => x.cardId === rep.cardId) : undefined;
                if (repCard) {
                    const others = current.members.filter(m => m.cardId !== weakest.cardId);
                    if (hasDuplicateCharacter(bundle, [...others, repCard])) continue;
                }
                const nextDeck = rep.side === 'member'
                    ? (() => {
                          const nextMembers = current.members.map(m => (m.cardId === weakest.cardId ? (keepMembers.find(x => x.cardId === rep.cardId) as OwnedMember) : m));
                          return buildDeck(nextMembers, current.supports);
                      })()
                    : (() => {
                          const nextSupports = current.supports.map(s => (s.cardId === weakest.cardId ? (keepSupports.find(x => x.cardId === rep.cardId) as OwnedSupport) : s));
                          return buildDeck(current.members, nextSupports);
                      })();
                const score = evaluate(nextDeck);
                if (!bestSwap || score > bestSwap.score) bestSwap = { deck: nextDeck, score };
            }
            if (!bestSwap || bestSwap.score <= currentScore + 1e-9) {
                stopped = `收益停更（当前 ${Math.round(currentScore)} 点/时，最后一步无提升）`;
                break;
            }
            current = bestSwap.deck;
            currentScore = bestSwap.score;
            steps++;
            if (steps > 24) break; // 保底（10 槽 + 容错）
        }

        // 相加表与评级表不在这里出：它们的「目标维度」要按各 scope 自己的归一化基准/口径算，
        // 到 buildScopeBoard 里直接在**全部评估候选**（candidates）上各自取最大。
        return { best, candidates, evaluations, steps, stopped };
    };

    // ---- ⑦ 出榜：三个范围（自由全池 / 自由加成乐队 / 挑战），各自出各自的表 ----
    const deckCache = new Map<string, DeckSuggestion>();
    const materialize = (deck: ChainDeck, scope: EventBoardScope): DeckSuggestion => {
        const key = `${scope === 'challenge' ? 'c' : 'f'}|${deck.members.map(m => m.cardId).join('-')}/${deck.supports.map(s => s.cardId).join('-')}`;
        const hit = deckCache.get(key);
        if (hit) return hit;
        const bonus = eventBonus(bundle, event.eventId, deck.members, deck.supports);
        const suggestion: DeckSuggestion = {
            members: deck.members,
            supports: deck.supports,
            power: deckPower(bundle, {
                members: deck.members,
                supports: deck.supports,
                characterRanks,
                bandItemLevels,
                precision,
                tgwCardRank: input.tgwCardRank,
                ...(scope === 'challenge' ? { bonus: { perMember: bonus.perMember, perSupport: bonus.perSupport } } : {}),
            }),
            bonus: { eventPt: deck.eventPt, shopPt: deck.shopPt },
            score: scope === 'challenge' ? deck.challengePower : deck.basePower,
        };
        deckCache.set(key, suggestion);
        return suggestion;
    };
    const buildScopeBoard = (scope: EventBoardScope, title: string, outcome: ScopeResult, allow: Set<number> | null): EventBoard => {
        const inScope = (musicId: number): boolean => !allow || allow.has(musicId);
        const entries = (metric: 'pt' | 'items'): Array<[number, ChainBest]> =>
            [...(outcome.best.get(metric) as Map<number, ChainBest>).entries()].filter(([musicId]) => inScope(musicId));
        /** 该 scope 的全部评估候选（逐曲）—— 相加表与评级表自己的搜索空间 */
        const allCandidates: Array<[number, ChainCandidate[]]> = [...outcome.candidates.entries()].filter(([musicId]) => inScope(musicId));
        // 归一化基准取该 scope 自己的极值（与其它方案的「组内归一化」一致）
        let ptMax = 0;
        let itemsMax = 0;
        for (const [, entry] of entries('pt')) ptMax = Math.max(ptMax, entry.at.pointsPerHour);
        for (const [, entry] of entries('items')) itemsMax = Math.max(itemsMax, entry.at.itemsPerHour);
        const toPick = (entry: { at: BestAt; deck: ChainDeck }): EventPick => {
            const at = entry.at;
            const sumScore = (ptMax > 0 ? at.pointsPerHour / ptMax : 0) + (itemsMax > 0 ? at.itemsPerHour / itemsMax : 0);
            return {
                deck: materialize(entry.deck, scope),
                musicId: at.musicId,
                difficulty: at.difficulty,
                difficultyLabel: difficultyLongLabel(at.difficulty),
                difficultyVariants: [at.difficulty],
                requiredPower: Math.ceil(at.threshold / Math.max(at.rate, 1e-9)),
                musicMs: at.musicMs,
                displayLevel: at.displayLevel,
                rankNumber: at.rankNumber,
                rankLabel: RANK_LABELS[at.rankNumber] ?? '?',
                score: Math.floor(at.power * at.rate),
                power: at.power,
                playMs: at.playMs,
                playsPerHour: at.playsPerHour,
                pointsPerPlay: at.pointsPerPlay,
                itemsPerPlay: at.itemsPerPlay,
                pointsPerHour: at.pointsPerHour,
                itemsPerHour: at.itemsPerHour,
                sumScore,
                drops: at.drops.map(i => ({ name: i.name, perPlay: i.count })),
            };
        };
        const metricValue = (pick: EventPick, metric: EventMetric): number =>
            metric === 'pt' ? pick.pointsPerHour : metric === 'items' ? pick.itemsPerHour : pick.sumScore;
        const topN = scope === 'free-all' ? BOARD_TOPS : 1;
        const tables: EventTable[] = (['pt', 'items'] as const).map(metric => {
            const rows = entries(metric)
                .map(([, entry]) => toPick(entry))
                .sort((a, b) => metricValue(b, metric) - metricValue(a, metric) || a.musicId - b.musicId)
                .slice(0, topN);
            return { metric, rows };
        });

        // 相加表：**自己的一次搜索** —— 逐曲取 点/ptMax + 道具/道具Max 最大
        //（并列：点/时 → 道具/时 → 难度高优先，和 eventOptimize 的收口一致）。
        // 旧写法在「点最优 / 道具最优」两条里挑，会漏掉第三条更优的候选（点、道具都不极端但相加更高）。
        {
            const sumScoreOf = (at: BestAt): number =>
                (ptMax > 0 ? at.pointsPerHour / ptMax : 0) + (itemsMax > 0 ? at.itemsPerHour / itemsMax : 0);
            const best: Array<{ musicId: number; entry: ChainCandidate; value: number }> = [];
            for (const [musicId, list] of allCandidates) {
                let top: ChainCandidate | null = null;
                let topValue = -Infinity;
                for (const cand of list) {
                    const value = sumScoreOf(cand.at);
                    const better =
                        !top ||
                        value > topValue + 1e-9 ||
                        (Math.abs(value - topValue) <= 1e-9 &&
                            (cand.at.pointsPerHour !== top.at.pointsPerHour
                                ? cand.at.pointsPerHour > top.at.pointsPerHour
                                : cand.at.itemsPerHour !== top.at.itemsPerHour
                                  ? cand.at.itemsPerHour > top.at.itemsPerHour
                                  : cand.at.difficulty > top.at.difficulty));
                    if (better) {
                        top = cand;
                        topValue = value;
                    }
                }
                if (top) best.push({ musicId, entry: top, value: topValue });
            }
            best.sort(
                (a, b) =>
                    b.value - a.value ||
                    b.entry.at.pointsPerHour - a.entry.at.pointsPerHour ||
                    b.entry.at.itemsPerHour - a.entry.at.itemsPerHour ||
                    a.musicId - b.musicId
            );
            tables.push({ metric: 'sum', rows: best.slice(0, topN).map(x => toPick(x.entry)) });
        }

        // 最高可达评级表：**自己的一次搜索**（只给自由live 两组榜，挑战榜不出）——
        // 每曲取可达评级最高、同评级取加成（活动点+交换所）最高；行按评级优先、同级时长最短。
        // 口径与 eventOptimize 的 bestRankOf 同一套。旧实现完全没有这张表。
        if (scope !== 'challenge') {
            const bonusOf = (cand: ChainCandidate): number => cand.deck.eventPt + cand.deck.shopPt;
            const best: Array<{ musicId: number; entry: ChainCandidate }> = [];
            for (const [musicId, list] of allCandidates) {
                let top: ChainCandidate | null = null;
                for (const cand of list) {
                    const better =
                        !top ||
                        cand.at.rankNumber > top.at.rankNumber ||
                        (cand.at.rankNumber === top.at.rankNumber &&
                            (bonusOf(cand) > bonusOf(top) ||
                                (bonusOf(cand) === bonusOf(top) &&
                                    (cand.at.pointsPerHour > top.at.pointsPerHour ||
                                        (cand.at.pointsPerHour === top.at.pointsPerHour && cand.at.itemsPerHour > top.at.itemsPerHour)))));
                    if (better) top = cand;
                }
                if (top) best.push({ musicId, entry: top });
            }
            best.sort(
                (a, b) =>
                    b.entry.at.rankNumber - a.entry.at.rankNumber ||
                    a.entry.at.playMs - b.entry.at.playMs ||
                    a.musicId - b.musicId
            );
            tables.push({ metric: 'rank', rows: best.slice(0, topN).map(x => toPick(x.entry)) });
        }
        return { scope, title, ptMax, itemsMax, tables };
    };

    // 自由：一条链出两张榜（全曲池 + 加成乐队子集）
    const freeOutcome = runChain({ songs: allSongs, rewards: freeRewards, powerOf: d => d.basePower, factor, consume: freeConsume });
    const bandIds = new Set(event.bonusBandIds ?? []);
    const bandSongs = bandIds.size ? allSongs.filter(s => bandIds.has(s.bandId)) : [];
    const boards: EventBoard[] = [buildScopeBoard('free-all', '自由live · 全曲池', freeOutcome, null)];
    if (bandSongs.length) {
        boards.push(buildScopeBoard('free-band', '自由live · 活动加成乐队', freeOutcome, new Set(bandSongs.map(s => s.musicId))));
    } else {
        notes.push('本次活动没有加成乐队曲目（或曲目不在效率数据里），「活动乐队」那组榜不出。');
    }

    // 挑战：挑战曲 × 挑战报酬 × 含 parameter 加成的综合力，另跑一条链
    const challengeIds = (event.challengeMusicIds ?? []).filter(id => allSongs.some(s => s.musicId === id));
    const missingChallenge = (event.challengeMusicIds ?? []).filter(id => !allSongs.some(s => s.musicId === id));
    if (challengeIds.length && challengeRewards.size) {
        const challengeOutcome = runChain({
            songs: allSongs.filter(s => challengeIds.includes(s.musicId)),
            rewards: challengeRewards,
            powerOf: d => d.challengePower,
            factor,
            consume: challengeConsume,
        });
        boards.push(buildScopeBoard('challenge', '挑战live · 活动挑战曲', challengeOutcome, new Set(challengeIds)));
        notes.push(
            `方案5 评估：自由链 ${freeOutcome.evaluations} 套 / 挑战链 ${challengeOutcome.evaluations} 套；` +
                `自由链 ${freeOutcome.steps} 步（${freeOutcome.stopped}）、挑战链 ${challengeOutcome.steps} 步（${challengeOutcome.stopped}）。`
        );
    } else {
        notes.push('本次活动没有可用的挑战曲（挑战曲未进效率数据，或活动没有挑战演出），挑战live 榜不出。');
    }
    if (missingChallenge.length) {
        notes.push(`活动挑战曲 ${missingChallenge.join(', ')} 暂无谱面模拟数据（缺技能权重与评级门槛），本次不出行；等 music-data 更新后可纳入。`);
    }

    notes.push(`这是**启发式推荐**（方案5 单链贪心）：不保证全局最优；每档按三种准则各取前 ${REPS_PER_TIER} 张代表（力 / 力×技能基准 / 力×参数加成，即每档最多 ${REPS_PER_TIER * 3} 队）；每套队按基准综合力扫曲（不逐歌精修）。`);
    if (boards.length) {
        notes.push(
            '四张表各自在**评估过的候选池**里按自己的目标维度取优（点数/道具按各自的收益、相加按归一化相加、评级按评级优先）：' +
                '同一首歌在不同表里可能配不同的编队，这是预期内的 —— 每行只代表它所在那张表的目标。' +
                '候选池只含点数驱动的单链走过的编队（方案5 的既定取舍），别的目标维度看不到链外可能更好的队。'
        );
    }
    if (boards.some(b => b.tables.some(t => t.metric === 'rank'))) {
        notes.push(
            '自由live 两组榜各多一张「最高可达评级」表：每曲取该曲可达的最高评级、编队取同评级里加成' +
                '（活动点+交换所）最高的那套；行按评级优先、同级时长最短排，**不按收益排**。挑战榜不出这张表。'
        );
    }
    notes.push(skillBaselineNote(5));
    if (!liveSkillsAvailable(bundle)) notes.push(LIVE_DEGRADED_NOTE);
    const decks: DeckSuggestion[] = [];
    for (const table of boards.flatMap(b => b.tables)) for (const row of table.rows) if (!decks.includes(row.deck)) decks.push(row.deck);
    return { mode: 'event', decks, songs: [], combos: [], boards, notes };
}
