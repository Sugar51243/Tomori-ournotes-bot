import type { MasterBundle, RateTriple, SupportCardTuple, MemberCardTuple } from './types';

/**
 * 组卡器的核心算术：卡力、队伍综合力、活动加成、期望得分。
 *
 * ⚠️ 这里的每一步都是**照抄参考站 on.tabsac.com 的实现**（`research/card_power.py` /
 * `research/deck_power.py`，其来源是 bdon 的 `cards/growth.ts` 与 Rust 侧模型），
 * 包括几个看起来多余的 float32 往返 —— 那不是笔误，是游戏客户端真的这么算的
 * （JS 的 number 是 float64，每个 float32 舍入点都得显式 `Math.fround` 还原）。
 * 改这里之前请先回去看那份实现，别凭直觉「化简」。
 *
 * 内部单位统一用 **bp = 点数 × 10000**：这样所有百分比运算都能在整数域里做完再落回点数，
 * 与参考实现一致。对外暴露的点数一律是 `bp / 10000` 取整。
 *
 * 2026-10-11（第二波，**仅网页端**）：新增判定比率（`judgementFactor`）与消耗档
 * （`LIVE_MUSIC_BOOST` / `CHALLENGE_MUSIC_BOOST` / `normalizeBoost`）—— 网页端自此与
 * `bot/src/deck/deck.ts` **有意分叉**（bot 保持默认口径：AP、×1，不做这两项输入）。
 * 默认取值下两边结果逐字节一致，`bot/scripts/deck-fixture.json` 也保持旧口径不动。
 */

const UNIT = 10000;
const I32_MIN = -2147483648;
const I32_MAX = 2147483647;

/**
 * **队长所在的槽位（0 基）：3 号位 = 阵型中央那格。**
 *
 * 游戏里队长的展示位就是阵型中间那格，**队长技能由这张卡决定**（效果可能打全队或按目标）——
 * 所以「谁是队长」= 「谁被摆在 3 号位」。这一个常量统管三处：`deckPower` 的默认队长、
 * `arrangeBest` 的「队长试位」、以及界面/出图的「队长」金框（bot 与 web 同源）。
 *
 * 2026-10-11 修正：此前按「队首（下标 0）」算队长，与游戏不符（用户指出、参考站也是把队长
 * 摆在中间那张）。**只动了队长落在哪一格，槽位映射没变**：数组下标 i 依旧 = 第 i+1 个技能槽位
 * = 阵型第 i+1 位（左→右），也就是技能发动顺序 —— 判定比率/消耗档/最大出分的逐槽权重
 *（`weights[档][槽]`）都吃这个顺序，别顺手重排数组。
 */
export const LEADER_SLOT_INDEX = 2;

type Vec3 = RateTriple;

/**
 * 零向量。**冻结**：它会被当成「查不到就给个零」的默认值返回出去，
 * 一旦有谁往里面写，就会静默污染所有别的调用点（这个坑踩过一次）。
 * 冻上之后误写会直接抛错，而不是把数字悄悄算歪。
 */
const ZERO: Vec3 = Object.freeze([0, 0, 0]) as Vec3;

/** float32 舍入（对应参考实现的 _float32） */
const f32 = (v: number): number => Math.fround(v);

/** 向零截断的整数除法（对应 _trunc_div；注意不是 Python 的 //） */
function truncDiv(value: number, divisor: number): number {
    return value >= 0 ? Math.trunc(value / divisor) : -Math.trunc(-value / divisor);
}

/** 钳到 int32（对应 _floor_i32） */
function floorI32(value: number): number {
    if (Number.isNaN(value)) return 0;
    if (!Number.isFinite(value)) return I32_MIN;
    return Math.min(I32_MAX, Math.max(I32_MIN, Math.floor(value)));
}

/** bp → 落回 10000 的整数倍（对应 _to_floor_bp） */
function toFloorBp(value: number): number {
    return floorI32(f32(f32(value) / UNIT)) * UNIT;
}

function addVec(...vectors: Vec3[]): Vec3 {
    return [0, 1, 2].map(i => vectors.reduce((sum, v) => sum + v[i], 0)) as Vec3;
}

/**
 * 把一组 rate 应用到 bp 上（对应 _mul_floor）。
 * 先按整数截断做乘法，再落回 10000 的整数倍 —— 两步之间都有 float32 往返。
 */
function mulFloor(powerBp: Vec3, rates: Vec3): Vec3 {
    return [0, 1, 2].map(i => toFloorBp(truncDiv(powerBp[i] * rates[i], UNIT))) as Vec3;
}

/** 点数 → bp */
function toBp(points: Vec3): Vec3 {
    return [points[0] * UNIT, points[1] * UNIT, points[2] * UNIT];
}

/** bp → 点数（对应 _values(..., points=True)） */
function toPoints(vector: Vec3): Vec3 {
    return [floorI32(vector[0] / UNIT), floorI32(vector[1] / UNIT), floorI32(vector[2] / UNIT)];
}

const sum3 = (v: Vec3): number => v[0] + v[1] + v[2];

// ---------------------------------------------------------------- 卡力

/** 等级项的缩放：floor(fround(fround(rate × max) / 10000)) */
function scaleProductThenRatio(maximum: number, rate: number): number {
    return Math.floor(f32(f32(rate * maximum) / UNIT));
}

/** 特训项的缩放：floor(fround(fround(rate / 10000) × max)) —— **操作顺序与另两项相反** */
function scaleRatioThenProduct(maximum: number, rate: number): number {
    return Math.floor(f32(f32(rate / UNIT) * f32(maximum)));
}

/** 从导入记录里的一张成员卡还原出算卡力需要的字段 */
export interface OwnedMember {
    cardId: number;
    level: number;
    /** 特训次数 0..4 */
    training: number;
    /** 觉醒次数 0..4 */
    awakening: number;
    /**
     * live 技能等级 1..5（账号包成员卡的第 5 项）。全量档的技能基准按「该卡 live 技能在
     * 该等级的**无条件**得分比率」取值；缺省（旧数据/夹具）按 1 级算。
     */
    liveSkillLevel?: number;
}

export interface OwnedSupport {
    cardId: number;
    level: number;
    /** 限界突破次数 0..4 */
    limitBreak: number;
}

export interface MemberPowerDetail {
    /** 三项各自的三段明细，便于在界面上摊开说明 */
    terms: { level: Vec3; training: Vec3; awakening: Vec3 };
    parameters: Vec3;
    total: number;
}

const mcardById = (bundle: MasterBundle, id: number): MemberCardTuple | undefined =>
    bundle.mcards.find(c => c[0] === id);
const scardById = (bundle: MasterBundle, id: number): SupportCardTuple | undefined =>
    bundle.scards.find(c => c[0] === id);

/**
 * 取某组某下标的 rate。
 *
 * 下标越界时**钳到表尾**，不是返回零：数据快照比游戏旧时（新开了一级、或某张表的
 * 组少了几档），返回零会把这张卡的整项加成静默抹掉，算出来的综合力偏低还看不出错。
 * 取最接近的一档是更保守的近似。整组都缺才回零向量。
 */
function rateAt(table: Record<string, RateTriple[]>, group: number, index: number): Vec3 {
    const list = table[String(group)];
    if (!list || !list.length) return ZERO;
    return list[Math.min(Math.max(index, 0), list.length - 1)];
}

/** 成员卡自身的卡力（不含任何队伍加成） */
export function memberPower(bundle: MasterBundle, owned: OwnedMember): MemberPowerDetail | null {
    const card = mcardById(bundle, owned.cardId);
    if (!card) return null;
    const [, , , , , , , levelGroup, awakeGroup, rankGroup, pMax, tMax, vMax] = card;
    const maxes: Vec3 = [pMax, tMax, vMax];

    const levelRate = rateAt(bundle.memberLevelRates, levelGroup, Math.max(0, owned.level - 1));
    const awakeRate = rateAt(bundle.memberAwakeRates, awakeGroup, owned.training);
    const rankRate = rateAt(bundle.memberRankRates, rankGroup, owned.awakening);

    // ⚠️ 每项必须是**各自的**数组。写成 `{level: ZERO, training: ZERO, …}` 会让三个键
    // 指向同一个数组：循环里互相覆写，既算错又会被改写掉模块级的 ZERO，
    // 把 ZERO 的其它用处一起带坏。踩过一次。
    const terms: MemberPowerDetail['terms'] = { level: [0, 0, 0], training: [0, 0, 0], awakening: [0, 0, 0] };
    const parameters: Vec3 = [0, 0, 0];
    for (let i = 0; i < 3; i++) {
        terms.level[i] = scaleProductThenRatio(maxes[i], levelRate[i]);
        terms.training[i] = scaleRatioThenProduct(maxes[i], awakeRate[i]);
        terms.awakening[i] = scaleProductThenRatio(maxes[i], rankRate[i]);
        parameters[i] = terms.level[i] + terms.training[i] + terms.awakening[i];
    }
    return { terms, parameters, total: sum3(parameters) };
}

/** 留影卡的支援率（单位 10000 = 100%） */
export function supportRates(bundle: MasterBundle, owned: OwnedSupport): Vec3 {
    const card = scardById(bundle, owned.cardId);
    if (!card) return ZERO;
    const [, , , , , levelGroup, , pMax, tMax, vMax] = card;
    const maxes: Vec3 = [pMax, tMax, vMax];
    const levelRate = rateAt(bundle.supportLevelRates, levelGroup, Math.max(0, owned.level - 1));
    return [0, 1, 2].map(i => scaleProductThenRatio(maxes[i], levelRate[i])) as Vec3;
}

/** 等级上限（特训次数决定），导入时可以用来校验/提示 */
export function memberLevelCap(bundle: MasterBundle, cardId: number, training: number): number {
    const card = mcardById(bundle, cardId);
    if (!card) return 0;
    return bundle.memberLevelCap[String(card[5])]?.[training] ?? 0;
}

// ---------------------------------------------------------------- 乐队道具

// ---------------------------------------------------------------- 全量模型的几个加成

/**
 * 技能效果类型 → 作用在哪些轴上。
 * 1000 = 三维同加；1001/1002/1003 分别只加 technique / visual / performance。
 */
function effectAxes(effectType: number): number[] {
    if (effectType === 1000) return [0, 1, 2];
    if (effectType === 1001) return [1];
    if (effectType === 1002) return [2];
    if (effectType === 1003) return [0];
    return [];
}

function effectVec(effectType: number, value: number): Vec3 {
    const axes = effectAxes(effectType);
    return [axes.includes(0) ? value : 0, axes.includes(1) ? value : 0, axes.includes(2) ? value : 0];
}

/** 技能目标是否命中某张卡（对应参考实现的 `_target_matches`：命中**任意**一个选择器即可） */
function targetMatches(target: [number, number, number, number], card: MemberCardTuple, characterBandId: number): boolean {
    const [bandId, characterId, cardType, tagId] = target;
    return (
        (bandId > 0 && bandId === characterBandId) ||
        (characterId > 0 && characterId === card[4]) ||
        (cardType !== 0 && cardType === card[6]) ||
        (tagId > 0 && card[13].includes(tagId))
    );
}

/**
 * 每个位置能吃到多少队长技能加成。
 *
 * 队长技能只由**队长**那张卡决定，但效果可以打在满足条件的多张卡上
 * （目标为空 = 打全队）。所以返回的是 per-位置 的向量。
 */
export function leaderRates(
    bundle: MasterBundle,
    leader: MemberCardTuple,
    leaderSkillLevel: number,
    cards: Array<{ card: MemberCardTuple; bandId: number }>
): Vec3[] {
    const skillId = leader[14];
    if (!skillId) return cards.map(() => [0, 0, 0]);

    const rows = bundle.leaderSkillEffects.filter(r => r[0] === skillId && r[1] === leaderSkillLevel);
    const rates: Vec3[] = cards.map(() => [0, 0, 0]);
    for (const row of rows) {
        const vec = effectVec(row[2], row[3]);
        const targetIds = row.slice(4);
        const targets = targetIds
            .map(id => bundle.skillTargets[String(id)])
            .filter((t): t is [number, number, number, number] => !!t);
        for (let i = 0; i < cards.length; i++) {
            // 没有目标 = 打全队
            if (targets.length && !targets.some(t => targetMatches(t, cards[i].card, cards[i].bandId))) continue;
            rates[i] = addVec(rates[i], vec);
        }
    }
    return rates;
}

/** T.G.W CARD 的加成率（1 级无加成；上游对 1 级就不发这一档） */
function tgwRate(bundle: MasterBundle, vipRank: number): number {
    let rate = 0;
    for (const [rank, value] of bundle.tgwRates) if (vipRank >= rank) rate = value;
    return rate;
}

/**
 * 每张卡能吃到多少乐队道具加成。
 *
 * 规则（对应参考实现的 `_band_rates`）：只挑「效果目标能匹配到本队任意一张卡」的道具，
 * 且只算**已解锁（等级 ≥ 1）**的；每命中一个非零选择器就叠一份效果值。
 */
export function bandItemRates(
    bundle: MasterBundle,
    /** bandItemId → 等级（0 = 未解锁） */
    ownedLevels: Map<number, number>,
    cards: Array<{ card: MemberCardTuple; characterId: number; bandId: number }>
): Vec3[] {
    const rates: Vec3[] = cards.map(() => [0, 0, 0]);

    for (const [itemId, level] of ownedLevels) {
        if (level < 1) continue;
        const rows = bundle.bandItemEffects[String(itemId)];
        if (!rows) continue;
        // 同一道具同一等级只有一行，但保险起见按等级过滤
        const row = rows.find(r => r[0] === level);
        if (!row) continue;

        const value = row[1];
        const targetIds = row.slice(2);
        for (let i = 0; i < cards.length; i++) {
            const { card, characterId, bandId } = cards[i];
            let matches = 0;
            for (const tid of targetIds) {
                const target = bundle.skillTargets[String(tid)];
                if (!target) continue;
                const [tBand, tChar, tType] = target;
                // 参考实现：每个非零选择器各算一次命中，三者可叠加
                if (tBand > 0 && tBand === bandId) matches += 1;
                if (tChar > 0 && tChar === characterId) matches += 1;
                if (tType !== 0 && tType === card[6]) matches += 1;
            }
            if (matches > 0) rates[i] = addVec(rates[i], [value * matches, value * matches, value * matches]);
        }
    }
    return rates;
}

// ---------------------------------------------------------------- 活动加成

export interface EventBonus {
    /** 单位 10000 = 100% */
    eventPt: number;
    shopPt: number;
    /** 参数加成（作用在卡力上） */
    parameter: number;
}

const BONUS_EVENT_PT = 0;
const BONUS_SHOP_PT = 1;
const BONUS_PARAMETER = 2;

/** 一行活动条件的匹配（对应 `_matches_member` / `_matches_snap`） */
function matchMember(row: number[], card: MemberCardTuple, characterBandId: number): boolean {
    if (row[1] !== 2) return false;
    const [, , characterId, bandId, cardType, tagId, memberCardId] = row;
    if (characterId !== 0 && characterId !== card[4]) return false;
    if (bandId !== 0 && bandId !== characterBandId) return false;
    if (cardType !== 0 && cardType !== card[6]) return false;
    if (memberCardId !== 0 && memberCardId !== card[0]) return false;
    if (tagId !== 0 && !card[13].includes(tagId)) return false;
    return true;
}

function matchSupport(row: number[], card: SupportCardTuple, characterBands: Set<number>): boolean {
    if (row[1] !== 3) return false;
    const [, , characterId, bandId, cardType, tagId, , supportCardId] = row;
    // 参考实现：留影卡的条件不带 tagId
    if (tagId !== 0) return false;
    const characterIds = card[10];
    if (characterId !== 0 && !characterIds.includes(characterId)) return false;
    if (bandId !== 0 && !characterBands.has(bandId)) return false;
    if (cardType !== 0 && cardType !== card[4]) return false;
    if (supportCardId !== 0 && supportCardId !== card[0]) return false;
    return true;
}

/**
 * 队伍能吃到多少活动加成。
 *
 * 逐卡求值而不是整队求和：成员卡与留影卡的加成是分别算的，最后再相加。
 * 值直接相加、**不做四舍五入**（参考实现明确强调过）。
 */
export function eventBonus(
    bundle: MasterBundle,
    eventId: number,
    members: OwnedMember[],
    supports: OwnedSupport[]
): { total: EventBonus; perMember: EventBonus[]; perSupport: EventBonus[] } {
    const rows = bundle.eventEffects.filter(r => r[0] === eventId);
    const characterBand = new Map(bundle.chars.map(c => [c[0], c[2]]));

    const zero = (): EventBonus => ({ eventPt: 0, shopPt: 0, parameter: 0 });
    const perMember: EventBonus[] = members.map(() => zero());
    const perSupport: EventBonus[] = supports.map(() => zero());

    const add = (into: EventBonus, row: number[], rankIndex: number): void => {
        // 觉醒次数 +1 = 上游的 rank（1..5）
        const value = row[9 + rankIndex] ?? 0;
        const type = row[8];
        if (type === BONUS_EVENT_PT) into.eventPt += value;
        else if (type === BONUS_SHOP_PT) into.shopPt += value;
        else if (type === BONUS_PARAMETER) into.parameter += value;
    };

    for (let i = 0; i < members.length; i++) {
        const card = mcardById(bundle, members[i].cardId);
        if (!card) continue;
        const bandId = characterBand.get(card[4]) ?? -1;
        const rankIndex = Math.min(4, Math.max(0, members[i].awakening));
        for (const row of rows) if (matchMember(row, card, bandId)) add(perMember[i], row, rankIndex);
    }

    for (let i = 0; i < supports.length; i++) {
        const card = scardById(bundle, supports[i].cardId);
        if (!card) continue;
        const bands = new Set(card[10].map(cid => characterBand.get(cid) ?? -1));
        const rankIndex = Math.min(4, Math.max(0, supports[i].limitBreak));
        for (const row of rows) if (matchSupport(row, card, bands)) add(perSupport[i], row, rankIndex);
    }

    const total = zero();
    for (const b of [...perMember, ...perSupport]) {
        total.eventPt += b.eventPt;
        total.shopPt += b.shopPt;
        total.parameter += b.parameter;
    }
    return { total, perMember, perSupport };
}

// ---------------------------------------------------------------- 队伍综合力

/**
 * 计算精度。
 *
 * - `precise`：卡力 + 角色等级 + 留影 + 乐队道具（不依赖歌曲，任何歌都是同一个数）
 * - `full`：再加上队长技能、类型链接、T.G.W，以及**依赖歌曲**的类型加成与偏好曲
 *
 * 注意 `full` 下两个组件是跟着歌走的：类型加成看「卡的 cardType == 歌的 musicType」，
 * 偏好曲看「卡的 bestMusicTagIDs ∩ 歌的 bestMusicTagIDs」。所以全量模型的综合力
 * 对同一套队伍、不同的歌是不一样的 —— 这也是参考站那边 `calculate_deck_power` 必须传 song_id 的原因。
 */
export type DeckPrecision = 'precise' | 'full';

export interface DeckInput {
    members: OwnedMember[];
    supports: OwnedSupport[];
    /** 角色等级（来自导入记录） */
    characterRanks: Map<number, number>;
    /** bandItemId → 等级 */
    bandItemLevels: Map<number, number>;
    /** 活动加成；不传 = 普通模式 */
    bonus?: { perMember: EventBonus[]; perSupport: EventBonus[] };
    /** 精度档位，默认 precise */
    precision?: DeckPrecision;
    /** 队长（成员卡 id）；不给就用 **3 号位**那张（见 LEADER_SLOT_INDEX） */
    leaderMemberId?: number;
    /** T.G.W CARD 等级（来自导入记录）。全量模型才用 */
    tgwCardRank?: number;
    /**
     * 正在打的歌。**全量模型必填**（类型加成与偏好曲要它），
     * precise 档传了也不影响结果。
     */
    song?: { musicId?: number; musicType: number; bestMusicTagIDs: number[] };
    /**
     * **挑战·最大出分专用**：回忆点数（直加点数，加进 common 后再吃各百分比放大）。
     * 角色回忆按角色 id、歌曲回忆按 `song.musicId`；不传 = 全 0（其它模式永不传）。
     */
    memories?: { characters: Map<number, number>; music: Map<number, number> };
    /**
     * **挑战·最大出分专用**：替换队长技能求值（参考实现口径：条件组 + 累计型 + 扩展目标选择器）。
     * 给定队长卡、队长技能等级与整队卡（含乐团），返回逐位置的加成率。不传 = 现行 `leaderRates`。
     */
    leaderRatesFn?: (
        leaderCard: MemberCardTuple,
        leaderSkillLevel: number,
        cards: Array<{ card: MemberCardTuple; bandId: number }>
    ) => Vec3[];
}

export interface DeckPower {
    /** 队伍总综合力（点数） */
    total: number;
    /** 每张卡的明细，便于界面摊开 */
    slots: Array<{
        member: MemberPowerDetail;
        own: number;
        characterRank: number;
        support: number;
        bandItem: number;
        total: number;
        /** 该位吃到的支援率/道具率，单位 10000 */
        rates: { support: Vec3; bandItem: Vec3 };
    }>;
    components: Record<string, number>;
}

/**
 * 一套队伍的综合力。
 *
 * 每个位置的算式（对应参考实现 deck_power.py 的组合段）：
 *   base              = 卡自身卡力 ×(1 + 该卡的活动参数加成)
 *   character_flat    = 角色等级加成 + 角色总等级加成（平坦加到三项上）
 *   calculation_base  = base + character_flat
 *   支援/道具项        = calculation_base × 各自的 rate
 *   位置合计           = base + character_flat + 支援 + 道具 +（全量模式的其余项）
 *
 * 精确档 = 卡力 + 角色等级 + 留影卡 + 乐队道具；
 * 全量档再逐位加上队长技能 / 类型链接 / 类型加成 / 偏好曲 / T.G.W（都在本函数内计算）。
 */
export function deckPower(bundle: MasterBundle, input: DeckInput): DeckPower {
    const characterBand = new Map(bundle.chars.map(c => [c[0], c[2]]));

    // 角色总等级加成：取 totalRank ≤ 实际值里最大的一档
    const totalRank = [...input.characterRanks.values()].reduce((a, b) => a + b, 0);
    let totalRankBonus = 0;
    for (const [need, bonus] of bundle.charTotalRank) if (totalRank >= need) totalRankBonus = bonus;

    const cardInfos = input.members.map(m => {
        const card = mcardById(bundle, m.cardId);
        const characterId = card?.[4] ?? -1;
        return { card: card as MemberCardTuple, characterId, bandId: characterBand.get(characterId) ?? -1 };
    });
    const validCards = cardInfos.filter(i => i.card);
    const bandRates = bandItemRates(
        bundle,
        input.bandItemLevels,
        validCards.map(i => ({ card: i.card, characterId: i.characterId, bandId: i.bandId }))
    );

    const full = input.precision === 'full';
    // 队长技能由**3 号位**（阵型中央）那张卡决定，效果可能打在全队上 —— 先整队算一遍
    //（`leaderMemberId` 只是显式覆盖的口子，正常调用都不传；人数不足 3 时退回最后一张）
    const leaderMember =
        input.members.find(m => m.cardId === input.leaderMemberId) ??
        input.members[Math.min(LEADER_SLOT_INDEX, input.members.length - 1)];
    const leaderCard = leaderMember ? mcardById(bundle, leaderMember.cardId) : undefined;
    const leaderSkillLevel = leaderCard
        ? (bundle.memberRankExtras[String(leaderCard[9])]?.[leaderMember.awakening]?.[0] ?? 1)
        : 1;
    const leaderRatePerSlot =
        full && leaderCard
            ? (input.leaderRatesFn ?? ((card: MemberCardTuple, level: number, cards: Array<{ card: MemberCardTuple; bandId: number }>) =>
                  leaderRates(bundle, card, level, cards)))(leaderCard, leaderSkillLevel, cardInfos.filter(i => i.card))
            : input.members.map(() => ZERO);
    const tgw = full ? tgwRate(bundle, input.tgwCardRank ?? 1) : 0;

    const components: Record<string, number> = {
        members: 0,
        characterRank: 0,
        memories: 0,
        snaps: 0,
        bandItems: 0,
        leaderSkill: 0,
        typeLink: 0,
        typeBonus: 0,
        favoredMusic: 0,
        tgwCard: 0,
    };
    const slots: DeckPower['slots'] = [];

    for (let i = 0; i < input.members.length; i++) {
        const info = cardInfos[i];
        const memberDetail = memberPower(bundle, input.members[i]);
        if (!info.card || !memberDetail) continue;

        const ownBp = toBp(memberDetail.parameters);
        // 活动参数加成：只作用在卡自身卡力上
        const memberEventRate = input.bonus?.perMember[i]?.parameter ?? 0;
        const base = addVec(ownBp, mulFloor(ownBp, [memberEventRate, memberEventRate, memberEventRate]));

        // 角色等级是平坦加成：等级加成 + 总等级加成（+ 最大分专用：角色回忆 + 歌曲回忆），三项各加一次
        const rank = input.characterRanks.get(info.characterId) ?? 1;
        const charBonus = bundle.charRank.bonus[Math.max(0, rank - 1)] ?? 0;
        const rankFlat = (charBonus + totalRankBonus) * UNIT;
        const memoryPoints =
            (input.memories?.characters.get(info.characterId) ?? 0) +
            (input.song?.musicId !== undefined ? (input.memories?.music.get(input.song.musicId) ?? 0) : 0);
        const memoryFlat = memoryPoints * UNIT;
        const flat = rankFlat + memoryFlat;
        const characterFlat: Vec3 = [flat, flat, flat];
        const calculationBase = addVec(base, characterFlat);

        // 支援率 + 该留影卡自己的活动参数加成
        const snapshot = input.supports[i];
        const baseSupportRate = snapshot ? supportRates(bundle, snapshot) : ZERO;
        const snapEventRate = input.bonus?.perSupport[i]?.parameter ?? 0;
        const supportRate: Vec3 = [
            baseSupportRate[0] + snapEventRate,
            baseSupportRate[1] + snapEventRate,
            baseSupportRate[2] + snapEventRate,
        ];
        const bandRate = bandRates[i] ?? ZERO;

        const snapVec = mulFloor(calculationBase, supportRate);
        const bandVec = mulFloor(calculationBase, bandRate);

        // ---- 全量模型独有的几项 ----
        // 队长技能
        const leaderVec = full ? mulFloor(calculationBase, leaderRatePerSlot[i] ?? ZERO) : ZERO;
        // 类型链接：卡的 cardType 与留影卡的 cardType 相同才生效
        const snapshotCard = snapshot ? scardById(bundle, snapshot.cardId) : undefined;
        // 留影卡的元组是 [id, assetID, 名idx, rarity, cardType, 等级组, 突破组, …]，
        // supportRank 按**突破组**（下标 6）索引 —— 别写成等级组。
        const linkRate =
            full && snapshotCard && snapshotCard[4] === info.card[6]
                ? bundle.rateBases.linkBase +
                  (bundle.supportRank[String(snapshotCard[6])]?.[snapshot?.limitBreak ?? 0]?.[5] ?? 0)
                : 0;
        const linkVec = full ? mulFloor(calculationBase, [linkRate, linkRate, linkRate]) : ZERO;
        // 类型加成：卡的 cardType 与歌的 musicType 相同（任一方为 99 也算通配）
        const musicType = input.song?.musicType ?? 0;
        const typeRate =
            full && input.song && (info.card[6] === 99 || musicType === 99 || info.card[6] === musicType)
                ? bundle.rateBases.typeBase +
                  (bundle.memberRankExtras[String(info.card[9])]?.[input.members[i].awakening]?.[1] ?? 0)
                : 0;
        const typeVec = full ? mulFloor(calculationBase, [typeRate, typeRate, typeRate]) : ZERO;
        // 偏好曲：卡的 bestMusicTagIDs 与歌的标签有交集
        const songTags = input.song?.bestMusicTagIDs ?? [];
        const tagRate =
            full && input.song && songTags.length && info.card[13].some(t => songTags.includes(t))
                ? bundle.rateBases.tagBase +
                  (bundle.memberRankExtras[String(info.card[9])]?.[input.members[i].awakening]?.[2] ?? 0)
                : 0;
        const tagVec = full ? mulFloor(calculationBase, [tagRate, tagRate, tagRate]) : ZERO;
        const tgwVec = full ? mulFloor(calculationBase, [tgw, tgw, tgw]) : ZERO;

        const slotBp = addVec(base, characterFlat, snapVec, bandVec, leaderVec, linkVec, typeVec, tagVec, tgwVec);

        const slot = {
            member: memberDetail,
            own: sum3(memberDetail.parameters),
            characterRank: Math.floor((flat / UNIT) * 3),
            support: Math.floor(sum3(snapVec) / UNIT),
            bandItem: Math.floor(sum3(bandVec) / UNIT),
            total: sum3(toPoints(slotBp)),
            rates: { support: supportRate, bandItem: bandRate },
        };
        slots.push(slot);

        components.members += sum3(toPoints(base));
        components.characterRank += Math.floor((rankFlat / UNIT) * 3);
        components.memories += Math.floor((memoryFlat / UNIT) * 3);
        components.snaps += slot.support;
        components.bandItems += slot.bandItem;
        components.leaderSkill += Math.floor(sum3(leaderVec) / UNIT);
        components.typeLink += Math.floor(sum3(linkVec) / UNIT);
        components.typeBonus += Math.floor(sum3(typeVec) / UNIT);
        components.favoredMusic += Math.floor(sum3(tagVec) / UNIT);
        components.tgwCard += Math.floor(sum3(tgwVec) / UNIT);
    }

    const total = slots.reduce((sum, s) => sum + s.total, 0);
    return { total, slots, components };
}

// ---------------------------------------------------------------- 得分与活动点

/** 一个谱面的效率数据（来自 /chart-efficiency） */
export interface ChartEfficiency {
    musicId: number;
    difficulty: number;
    bgmMs: number;
    notes: number;
    displayLevel: number;
    baseFree: number;
    weightsFree: number[];
    baseBattle: number;
    weightsBattle: number[];
    /** [评级数字, 分数线]，评级 2..7 = D..SS */
    ranks: Array<[number, number]>;
}

export const RANK_LABELS: Record<number, string> = { 2: 'D', 3: 'C', 4: 'B', 5: 'A', 6: 'S', 7: 'SS' };

/** 把 /chart-efficiency 的紧凑行摊成对象（行布局见 API 的类型定义） */
export function toChartEfficiency(row: readonly unknown[]): ChartEfficiency {
    return {
        musicId: row[0] as number,
        difficulty: row[1] as number,
        bgmMs: row[2] as number,
        notes: row[3] as number,
        displayLevel: row[4] as number,
        baseFree: row[6] as number,
        weightsFree: (row[7] ?? []) as number[],
        baseBattle: row[8] as number,
        weightsBattle: (row[9] ?? []) as number[],
        ranks: (row[10] ?? []) as Array<[number, number]>,
    };
}

/** 固定开销：每局除了歌曲本身还有约 30 秒的进出场时间 */
export const OVERHEAD_MS = 30000;

/**
 * 每张卡的演出技能加成。
 *
 * ⚠️ 这里用的是**游戏基础值 +100%**（对应 bot 侧 music-data 的 `DEFAULT_SKILLS`），
 * 不是各卡实际的技能倍率 —— 那需要再拉 MasterLiveSkill / MasterLiveSkillEffect 两张表。
 * 所有队伍都按同一个技能值估算，所以**队伍之间的比较是公平的**，
 * 但绝对分数会与实际有偏差。界面上要如实标注这一点。
 */
export const ASSUMED_SKILL_MULTIPLIER = 1;

/**
 * 技能基准（组卡搜索用）。
 *
 * 期望得分 = 综合力 × (base + 各槽基准的**均值** × ΣW) —— 技能槽的发动顺序未知，
 * 取均值即全排列的期望（与站点「所需综合力（期望）」同口径）。
 *
 * - 数字：所有技能槽统一按该倍率（倍率不是百分比，1 = +100%）；
 * - `'live'`：逐槽取**该槽成员卡的 live 技能**在**该卡技能等级**下的「无条件得分比率」
 *   （4★ L5 +130% 记 1.3；查 bundle.liveSkillRatios，缺数据回退 1.0）。
 *
 * 各方案的取值见下方 `baselineForScheme` —— 注意它现在**只影响初步排序**（选池/取序）：
 * 评级与收益一律按各队实际 live 技能算（用户 2026-10-10 拍板），普通模式同理
 * （见 `NORMAL_RATING_BASELINE_NOTE`）。
 */
export type SkillBaseline = number | number[] | 'live';

/** 统一技能基准：每槽 +60%（方案4 手填值的缺省档；旧版 bundle 的 'live' 回退档） */
export const SKILL_BASELINE_FLAT = 0.6;
/** 非全量档的技能基准：每槽 +50% */
export const SKILL_BASELINE_PRECISE = 0.5;

/** 该卡 live 技能的无条件得分档（**原始 bp**，10000 = 100%；缺数据回退 10000 = +100%） */
export function liveSkillValue(bundle: MasterBundle, member: OwnedMember): number {
    const card = mcardById(bundle, member.cardId);
    const skillId = card ? Number(card[15] ?? 0) : 0;
    if (!skillId) return 10000;
    const ratios = bundle.liveSkillRatios?.[String(skillId)];
    if (!ratios || !ratios.length) return 10000;
    const level = Math.min(ratios.length, Math.max(1, Math.round(member.liveSkillLevel ?? 1)));
    const value = Number(ratios[level - 1]);
    return Number.isFinite(value) && value > 0 ? value : 10000;
}

/**
 * 该卡 live 技能的无条件得分比率（倍率；卡/技能/等级缺数据时回退 1.0 = +100%）。
 *
 * ⚠ 只是 `liveSkillValue / 10000` 的便利写法：要**原始 bp 整数**的地方（如「最大出分」的自然摆法排序值）
 * 请直接用 `liveSkillValue` —— 经「比率 × 10000」往返会引入浮点尾差，几百万分的量级上会差出几分。
 */
export function liveSkillBaseline(bundle: MasterBundle, member: OwnedMember): number {
    const value = liveSkillValue(bundle, member);
    return value / 10000;
}

/** 旧版 bundle（v3，无 live 技能数据）时 'live' 基准的说明（界面/notes 用） */
export const LIVE_DEGRADED_NOTE =
    '主数据是**旧版**（v3，无 live 技能数据）：技能基准回退为各槽统一 +60%；网页平台更新后自动恢复。';

/**
 * 普通模式的评级口径说明（notes / 出图用）。
 *
 * **普通模式没有「基准取序」这回事**：编队由综合力选出、全曲参与，评级与出分一律按该队各槽的
 * **实际** live 技能基准算，与搜索方案、精度档无关；方案里的手填 / 常数基准只在活动模式的搜索里
 * 起作用（见 `baselineForScheme`）。
 */
export const NORMAL_RATING_BASELINE_NOTE =
    '技能基准：评级与出分按该队各槽实际 live 技能（各卡在该卡技能等级下的无条件得分比率）计算，普通模式下与搜索方案无关。';

/** bundle 里有没有 live 技能数据（v4 起才有；v3 旧版没有 ⇒ 'live' 基准要回退） */
export function liveSkillsAvailable(bundle: MasterBundle): boolean {
    return !!bundle.liveSkillRatios && Object.keys(bundle.liveSkillRatios).length > 0;
}

/** 成员卡的持有角色 id（认不出卡时用 -cardId 兜底，避免把未知卡误判成同角色） */
export function memberCharacterId(bundle: MasterBundle, member: OwnedMember): number {
    const card = mcardById(bundle, member.cardId);
    return card ? card[4] : -member.cardId;
}

/**
 * 同一角色只能上一张角色卡（参考站组卡器的合法性检查 "duplicate-character: 此角色已在第 n 槽"）。
 * 组合枚举要过滤掉重复角色的队伍; 逐档替换（方案5）也要用它做合法性校验。
 */
export function hasDuplicateCharacter(bundle: MasterBundle, members: OwnedMember[]): boolean {
    const seen = new Set<number>();
    for (const member of members) {
        const id = memberCharacterId(bundle, member);
        if (seen.has(id)) return true;
        seen.add(id);
    }
    return false;
}

/** 一支队伍各技能槽的基准值（倍率数组，槽序与 members 一致） */
export function deckSkillBaseline(bundle: MasterBundle, members: OwnedMember[], baseline: SkillBaseline): number[] {
    if (typeof baseline === 'number') return members.map(() => baseline);
    if (Array.isArray(baseline)) {
        // 手填的逐槽值（方案4 的五项输入）；短的向后取最后一项/默认值
        const fallback = baseline[baseline.length - 1] ?? SKILL_BASELINE_FLAT;
        return members.map((_, i) => baseline[i] ?? fallback);
    }
    // 旧版 bundle（v3，无 live 技能数据）：回退统一 +60% 的保守基准，出说明见 skillBaselineNote
    if (!liveSkillsAvailable(bundle)) return members.map(() => SKILL_BASELINE_FLAT);
    return members.map(m => liveSkillBaseline(bundle, m));
}

/** 技能基准的均值（前 slots 个槽；发动顺序未知 → 期望口径 = 均值 × ΣW） */
export function skillMean(skills: number[], slots: number): number {
    const n = Math.min(slots, skills.length);
    if (n <= 0) return 0;
    let sum = 0;
    for (let i = 0; i < n; i++) sum += skills[i] ?? 0;
    return sum / n;
}

/** 分/综合力（技能基准口径）：base + 基准均值 × ΣW */
export function baselineRate(chart: ChartEfficiency, skills: number[]): number {
    return chart.baseFree + skillMean(skills, chart.weightsFree.length) * chart.weightsFree.reduce((a, b) => a + b, 0);
}

/**
 * 期望得分（技能基准口径，取整与 expectedScore 一致）。
 *
 * `factor` = 判定比率折算的分数系数（见 judgementFactor）；缺省 1 = 全 PERFECT（AP），
 * 与不传时逐字节一致（`x * 1 === x`，浮点上也是精确的）。
 */
export function expectedScoreBaseline(power: number, chart: ChartEfficiency, skills: number[], factor = 1): number {
    return Math.floor(power * baselineRate(chart, skills) * factor);
}

/** 组卡搜索方案（网页组卡器可选；bot 固定方案4 —— **只作用于活动模式**，普通模式不读它） */
export type DeckScheme = 0 | 1 | 2 | 3 | 4 | 5;

/**
 * 方案 → 技能基准（**只用于初步排序**（选池/取序）；评级与收益永远是各卡 live 技能）：
 * - 方案4（基准取序·可自定义）：各槽手填值，缺省统一 +60%（不区分精度）；
 * - 其余方案（方案1 = 暴力枚举）：全量档 = 各卡 live 技能、非全量档 = 每槽 +50%。
 */
export function baselineForScheme(scheme: DeckScheme, precision: DeckPrecision, skillPercent?: number[]): SkillBaseline {
    if (scheme === 4) {
        // 方案4（基准取序·可自定义）的技能基准允许手填（参考站同款「五项手填值」）：默认五槽全 +60%
        if (skillPercent && skillPercent.length) {
            return skillPercent.map(v => (Number.isFinite(v) ? Math.min(1000, Math.max(0, v)) / 100 : SKILL_BASELINE_FLAT));
        }
        return SKILL_BASELINE_FLAT;
    }
    return precision === 'full' ? 'live' : SKILL_BASELINE_PRECISE;
}

/**
 * 技能基准的说明文案（notes / 出图用）。
 *
 * 口径（用户 2026-10-10 拍板）：**评级与收益永远按该队各槽的实际 live 技能算**（该卡技能等级下的
 * 无条件得分比率），与所选方案、精度档无关；方案自己的基准（方案4 手填值、非全量档 +50%、
 * 方案2 的权力加权中位数）**只用于初步排序**（选池/取序），所以各方案的「最佳队伍」应当一致。
 */
export function skillBaselineNote(scheme: DeckScheme, skillPercent?: number[]): string {
    if (scheme === 4) {
        const values = skillPercent?.length ? skillPercent.map(v => Math.round(v)) : [60, 60, 60, 60, 60];
        const text = values.every(v => v === values[0]) ? `各槽统一 +${values[0]}%` : `各槽手填 ${values.join('/')}%`;
        return `技能基准：评级与收益按各队各槽的实际 live 技能算；方案4 的${text}只用于初步排序（选池/取序）。`;
    }
    return '技能基准：评级与收益按各队各槽的实际 live 技能算（该卡技能等级下的无条件得分比率）；各方案的基准口径只用于初步排序。';
}


/** 期望得分 = 综合力 × (base + Σ 技能倍率 × 权重) */
export function expectedScore(power: number, chart: ChartEfficiency, skills: number[] = []): number {
    const weights = chart.weightsFree;
    const base = chart.baseFree;
    let rate = base;
    for (let i = 0; i < weights.length; i++) rate += (skills[i] ?? ASSUMED_SKILL_MULTIPLIER) * weights[i];
    return Math.floor(power * rate);
}

/** 得分落在哪个评级上（返回评级数字与分数线；一个都没到返回 null） */
export function scoreRank(chart: ChartEfficiency, score: number): [number, number] | null {
    let best: [number, number] | null = null;
    for (const entry of chart.ranks) {
        if (score >= entry[1] && (!best || entry[0] > best[0])) best = entry;
    }
    return best;
}

/**
 * 单局收益的**下取整**（游戏按整数发放，不足 1 的部分抹掉 —— 用户 2026-10-11 口径）。
 *
 * 用整数分子算（`count × (10000 + rate) / 10000`）再取整：两张都是整数，除法结果在双精度里
 * 是正确舍入的，商为整数时不会被浮点误差带到下一档下面去（写成 `count * (1 + rate / 10000)` 才有这个风险）。
 */
export function floorPerPlay(count: number, rate: number): number {
    return Math.floor((count * (10000 + rate)) / 10000);
}

// ---------------------------------------------------------------- 判定比率与消耗档

/**
 * 判定权重（来源：主数据 `MasterLiveJudgementParameter` —— PERFECT 100% / GREAT 80% /
 * GOOD 50% / MISS 0%）。
 */
export const JUDGEMENT_WEIGHTS = { perfect: 1, great: 0.8, good: 0.5, miss: 0 };

/** 默认判定 = AP（全 PERFECT）—— 与「全 P、无 luck、激奏 off」的分数模型同一口径 */
export const AP_JUDGEMENT = { perfect: 100, great: 0, good: 0, miss: 0 };

/** 自由live 消耗档（火）→ 收益倍率（来源 `MasterLiveMusicBoostBonus`：火 1..10 → 5..50，0 火 = ×1） */
export const LIVE_MUSIC_BOOST: Record<number, number> = { 0: 1, 1: 5, 2: 10, 3: 15, 4: 20, 5: 25, 10: 50 };

/** 挑战live 消耗档（CP）→ 收益倍率（来源 `MasterChallengeMusicBoostBonus`：200/400/800/1600 → 1/2/4/8） */
export const CHALLENGE_MUSIC_BOOST: Record<number, number> = { 200: 1, 400: 2, 800: 4, 1600: 8 };

/** 四项判定的百分比（各自 0..100，和应为 100） */
export interface JudgementRates {
    perfect: number;
    great: number;
    good: number;
    miss: number;
}

/**
 * 判定比率 → 期望得分的**分数系数**（乘在各谱面的 rate 上，只影响期望得分与评级门槛）。
 *
 * 本站的分数模型本来就等于「全 PERFECT」（music-data 用 Gekisou-**off** 种子），所以
 * 默认 AP（100/0/0/0）时系数**恰为 1.0** —— 不传判定与传 AP 的结果逐字节一致。
 *
 * ⚠ 必须**先相加再除 100**（`(p + 0.8g + 0.5o) / 100`），不能拆成 `p/100 + 0.8*g/100 + …`：
 * 后者在默认档上会因浮点误差偏离 1.0，把「默认 = 现口径」这条保证悄悄破掉。
 * 缺省（没传 / 四个字段一个都没给）按 AP 处理，返回 1。
 */
export function judgementFactor(rates?: JudgementRates): number {
    if (!rates) return 1;
    const clamp = (v: number | undefined): number | null =>
        typeof v === 'number' && Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : null;
    const p = clamp(rates.perfect);
    const g = clamp(rates.great);
    const o = clamp(rates.good);
    const m = clamp(rates.miss);
    if (p === null && g === null && o === null && m === null) return 1;
    return ((p ?? 0) + JUDGEMENT_WEIGHTS.great * (g ?? 0) + JUDGEMENT_WEIGHTS.good * (o ?? 0)) / 100;
}

/**
 * 消耗倍率归一：只接受正的有限数、取整（`floorPerPlay` 的分子 `count × 倍率` 要求整数）。
 * 缺省 / 非法（NaN、≤0）= ×1（不消耗）。
 */
export function normalizeBoost(v?: number): number {
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 1;
}

/** 每小时能打多少局 */
export function playsPerHour(chart: ChartEfficiency): number {
    if (!(chart.bgmMs > 0)) return 0;
    return 3600000 / (chart.bgmMs + OVERHEAD_MS);
}

/**
 * 留影卡去重：同一张卡（cardId）只能有一份 —— 编队约束「支援卡不重复」的**兜底**。
 *
 * 正常账号包里每张留影只出现一次（实测两本包都无重复），各算法的组合枚举又是从池里取不同位置、
 * 天然不会重复；但**池子若直接取自账号列表**，一旦上游数据出现同一张卡两行（版本合并、
 * 同一张卡不同突破档等），组合就可能把同一张卡选中两次 —— 那是不合法的编队。
 * 有重复时保留「等级 + 突破」更高的那一份（更好的那张）。
 */
export function dedupeSupports(supports: OwnedSupport[]): OwnedSupport[] {
    const best = new Map<number, OwnedSupport>();
    for (const s of supports) {
        const cur = best.get(s.cardId);
        if (!cur || s.level > cur.level || (s.level === cur.level && s.limitBreak > cur.limitBreak)) best.set(s.cardId, s);
    }
    return [...best.values()];
}

/**
 * 「队长试位」：把每张成员卡依次摆到**队长位（3 号位）**、其余保持相对顺序，返回其中最好的一种
 * （都不如原摆法就返回 null）。
 *
 * 队长位是**编队约束**（见 LEADER_SLOT_INDEX）：队长技能只由那一格出，所以「谁站中间」是真决策。
 * `arrangeBest` 拿它当「天然摆法」的一支；方案5（队伍反采）没有完整的排列优化，用它做一次轻量试位 ——
 * 所有会产出编队的路径都得过这一关，别各自写一份。
 */
export function arrangeLeader(
    members: OwnedMember[],
    supports: OwnedSupport[],
    powerOf: (members: OwnedMember[], supports: OwnedSupport[]) => number
): { members: OwnedMember[]; supports: OwnedSupport[]; power: number } | null {
    const base = powerOf(members, supports);
    let best: { members: OwnedMember[]; supports: OwnedSupport[]; power: number } | null = null;
    // ⚠ 迭代的是**原摆法的快照**，但每次试探都以「当前最好」为底（取胜后就地更新）——
    // 这是原先内联在 arrangeBest 里那份写法的语义，逐字保留：改了它，夹具里的期望值就对不上了。
    let current = members;
    for (const m of [...members]) {
        const rest = current.filter(x => x !== m);
        const trial = [...rest.slice(0, LEADER_SLOT_INDEX), m, ...rest.slice(LEADER_SLOT_INDEX)];
        const power = powerOf(trial, supports);
        if (power > (best?.power ?? base)) {
            best = { members: trial, supports, power };
            current = trial;
        }
    }
    return best;
}

/**
 * **排列优化**（成员↔留影配对 + 队长）：同一组「成员集 + 留影集」换个摆法，综合力能差好几个百分点 ——
 * 队长技能只由**3 号位**（队长位，见 LEADER_SLOT_INDEX）那张卡决定、支援率与类型链接都吃
 * 「成员 i ↔ 留影 i」的同位置配对，所以**怎么摆本身就是决策的一部分**（实测同一套队：随手摆只能到
 * 某个评级，摆好了高一档）。
 *
 * 探索方式（每一次试探就是一次 `powerOf` 调用，成本可控）：
 *   ① 天然摆法：成员力降序（反采用的就是这一种）/ 力降序 × 留影支援率降序 / 5 种队长试位
 *      （`arrangeLeader`：把每张卡依次摆到 3 号位）；
 *   ② 逐位爬山：成员两两交换、留影两两交换，取有提升的一步（≤3 轮）；
 *   ③ 给了 `supportPool` 再补**留影替换**：每个槽位试换池里还没上场的卡（≤4 轮）——
 *      调用方若只在池里取了几组固定组合（普通模式就是），这一步能把「组合采样」漏掉的好搭配找回来。
 */
export function arrangeBest(
    bundle: MasterBundle,
    members: OwnedMember[],
    supports: OwnedSupport[],
    powerOf: (members: OwnedMember[], supports: OwnedSupport[]) => number,
    supportPool?: OwnedSupport[],
    /**
     * 「自然摆法」里成员那一条的排序值（缺省 = 卡力）。挑战live「最大出分」按**技能值**降序摆更贴目标
     * （它最大化的是出分而不是综合力）—— 只是探索起点，后面照样逐位爬山。
     */
    naturalValueOf?: (m: OwnedMember) => number
): { members: OwnedMember[]; supports: OwnedSupport[]; power: number } {
    let bestMembers = [...members];
    let bestSupports = [...supports];
    let best = powerOf(bestMembers, bestSupports);
    const tryOrder = (ms: OwnedMember[], ss: OwnedSupport[]): void => {
        const power = powerOf(ms, ss);
        if (power > best) {
            best = power;
            bestMembers = ms;
            bestSupports = ss;
        }
    };
    const rateOf = (s: OwnedSupport): number => supportRates(bundle, s).reduce((x, y) => x + y, 0);
    const powerOfMember = (m: OwnedMember): number => memberPower(bundle, m)?.total ?? 0;
    const orderValueOf = naturalValueOf ?? powerOfMember;

    const byMemberPower = [...bestMembers].sort((a, b) => orderValueOf(b) - orderValueOf(a) || a.cardId - b.cardId);
    tryOrder(byMemberPower, bestSupports);
    tryOrder(byMemberPower, [...bestSupports].sort((a, b) => rateOf(b) - rateOf(a) || a.cardId - b.cardId));
    // 5 种「队长试位」：把每张卡依次摆到 **3 号位**（队长位），其余保持相对顺序（与其余产队路径共用同一份实现）
    const placed = arrangeLeader(bestMembers, bestSupports, powerOf);
    if (placed) tryOrder(placed.members, placed.supports);

    for (let round = 0; round < 3; round++) {
        let improved = false;
        for (let i = 0; i < bestMembers.length; i++) {
            for (let j = i + 1; j < bestMembers.length; j++) {
                const swapped = [...bestMembers];
                [swapped[i], swapped[j]] = [swapped[j], swapped[i]];
                const power = powerOf(swapped, bestSupports);
                if (power > best + 1e-9) {
                    best = power;
                    bestMembers = swapped;
                    improved = true;
                }
            }
        }
        for (let i = 0; i < bestSupports.length; i++) {
            for (let j = i + 1; j < bestSupports.length; j++) {
                const swapped = [...bestSupports];
                [swapped[i], swapped[j]] = [swapped[j], swapped[i]];
                const power = powerOf(bestMembers, swapped);
                if (power > best + 1e-9) {
                    best = power;
                    bestSupports = swapped;
                    improved = true;
                }
            }
        }
        if (!improved) break;
    }

    if (supportPool?.length) {
        for (let round = 0; round < 4; round++) {
            let improved = false;
            for (let i = 0; i < bestSupports.length; i++) {
                for (const card of supportPool) {
                    if (bestSupports.some(s => s.cardId === card.cardId)) continue;
                    const swapped = [...bestSupports];
                    swapped[i] = card;
                    const power = powerOf(bestMembers, swapped);
                    if (power > best + 1e-9) {
                        best = power;
                        bestSupports = swapped;
                        improved = true;
                    }
                }
            }
            if (!improved) break;
        }
    }

    return { members: bestMembers, supports: bestSupports, power: best };
}
