import type {
    LiveChartData,
    LiveConditionRow,
    LiveScoreRules,
    LiveSkillEffectRow,
    LiveTargetRow,
} from './liveScoreTypes';
import type { MemberCardTuple, SupportCardTuple } from './types';

/**
 * 挑战live / 试炼live「最大出分」的**逐键出分模拟**（单人 live · 全 PERFECT · 满血）。
 *
 * 口径（用户 2026-10-13 拍板，仅此模式）：
 *  - 挑战 live 是单人 live：**不计激奏、不计 JUST/luck、不计 fever**（fever 只在激奏模式）。
 *    角色卡的激奏技能、留影卡的激奏支援同样不参与（用户点名）。
 *  - 判定固定 100% PERFECT（judgePercent[2] = 100）、生命恒为 lifeBase（满血，不吃掉血惩罚）。
 *  - 技能按谱面给出的 5 个发动时刻（chart `skill[]`）逐槽开窗：窗口长 =
 *    `ceil(f(seconds·1000) + extensionMs)`，`extensionMs` 来自留影卡的支援技能（15000）。
 *    「角色卡与支援卡同角色延长更多」由支援技能的条件组自动区分（条件即「装配的成员是某角色/某乐团」）。
 *  - 2000（普通加分）进通用通道，2004（判定专属加分）进 PERFECT 通道 —— 全 P 下两者都吃满。
 *  - 无法评估的条件（数据里没有对应规则）→ **跳过该效果**并登记说明，不静默高估。
 *
 * 数值公式逐条镜像参考实现（haneoka `engine/live.ts::scoreOrdersAP` + `engine/full/score.ts::noteScoreCore`
 * + `engine/skills.ts`；f32 与每一步取整位置都按原样，别"简化"）：
 *
 *   分 = Σ_音符 floor(f( f(base_i × factor_i) / convertedCount ))      （luck = assist = 1）
 *   base_i = f( f(perfect × f(noteFrac_i × t)) × apCombo_i )
 *   t = f( f(adjustment × power) × levelFactor )，levelFactor = f(f((playLevel−5)·f(0.005))+1)
 *   factor_i = 1 + Σ(生效中的 2000) + Σ(生效中的 2004)
 */

const f = Math.fround;

/** 效果值的「毫百分点」增量（2000 的取整方式）：floor(f(f(value/10000) × 100000)) */
export function scoreDelta(value: number): number {
    return Math.floor(f(f(f(value) / f(10000)) * f(100000)));
}

/** 判定专属加分（2004）的增量：f32 乘法后四舍五入（ties to even） */
export function judgementDelta(value: number): number {
    const scaled = f(f(f(value) / f(10000)) * 100000);
    const lower = Math.floor(scaled);
    const fraction = scaled - lower;
    return fraction < 0.5 ? lower : fraction > 0.5 ? lower + 1 : lower % 2 === 0 ? lower : lower + 1;
}

/** 效果窗口长：ceil(f(f(seconds × 1000) + extensionMs)) */
export function windowMs(seconds: number, extensionMs: number): number {
    return Math.ceil(f(f(f(seconds) * f(1000)) + extensionMs));
}

/** LIFE 条件闸门：满血下 `lifeBase >= value` 即成立（positive=false 即「LIFE 低于 value」）；never = 静态不成立 */
export type LifeGate = { kind: 'always' } | { kind: 'life-at-least'; value: number; positive: boolean } | { kind: 'never' };

export interface LiveEffect {
    type: 2000 | 2004;
    /** 毫百分点（100000 = ×1） */
    delta: number;
    seconds: number;
    gate: LifeGate;
    /** 2004 专有：效果打在哪些判定上（5 = Perfect，6 = Just…） */
    judgements: number[];
}

export interface ResolvedSlotSkill {
    effects: LiveEffect[];
    /** 支援技能（15000）累计的窗口延长，ms（f32 累加） */
    extensionMs: number;
    /** 数据里没有对应规则、按「不计入」处理的效果说明（调用方要如实提示） */
    unsupported: string[];
}

/** 目标匹配要用的成员档案（含技能类别 / 激奏任务 —— 扩展目标选择器要它们） */
export interface MemberProfile {
    characterId: number;
    bandId: number;
    cardType: number;
    bestTags: number[];
    liveSkillCategories: number[];
    gekisouSkillCategories: number[];
    gekisouMissionType: number;
}

/** 从卡与规则表拼出成员档案（乐团 id 由调用方给 —— deck.ts 那边本来就有 chars 表） */
export function memberProfile(rules: LiveScoreRules, card: MemberCardTuple, bandId: number): MemberProfile {
    const liveSkillId = card[15];
    const gekisouSkillId = rules.gekisouSkillIds[String(card[0])] ?? 0;
    return {
        characterId: card[4],
        bandId,
        cardType: card[6],
        bestTags: card[13],
        liveSkillCategories: rules.liveSkillCategories[String(liveSkillId)] ?? [],
        gekisouSkillCategories: rules.gekisouSkillCategories[String(gekisouSkillId)] ?? [],
        gekisouMissionType: rules.gekisouMissionTypes[String(gekisouSkillId)] ?? 0,
    };
}

/** 目标是否命中成员（对应参考实现 `isTargetMember`：命中**任意一个**非零选择器即可） */
export function targetMatchesMember(target: LiveTargetRow, member: MemberProfile): boolean {
    if (target.bandId > 0 && target.bandId === member.bandId) return true;
    if (target.cardType !== 0 && target.cardType === member.cardType) return true;
    if (target.characterId > 0 && target.characterId === member.characterId) return true;
    if (target.tagId > 0 && member.bestTags.includes(target.tagId)) return true;
    if (target.liveSkillCategories.length && target.liveSkillCategories.some(id => member.liveSkillCategories.includes(id)))
        return true;
    if (target.gekisouSkillCategories.length && target.gekisouSkillCategories.some(id => member.gekisouSkillCategories.includes(id)))
        return true;
    return target.gekisouMissionType !== 0 && target.gekisouMissionType === member.gekisouMissionType;
}

function matchesTargets(rules: LiveScoreRules, member: MemberProfile, targetIds: number[]): boolean {
    for (const id of targetIds) {
        const target = rules.targets[String(id)];
        if (target && targetMatchesMember(target, member)) return true;
    }
    return false;
}

/** 条件的单行求值：true / false / 'life'（动态闸门，本模式里满血判定）/ null（规则不支持） */
function conditionValue(rules: LiveScoreRules, row: LiveConditionRow, member: MemberProfile): boolean | 'life' | null {
    let match: boolean | 'life' | null;
    switch (row.type) {
        case 5000:
            match = matchesTargets(rules, member, row.targetIds);
            break;
        case 4010:
        case 5020:
            // 同成员的演出技能触发：留影技能跟着它的成员一起发动
            return row.positive ? true : null;
        case 2001:
            return 'life';
        default:
            match = null;
    }
    return match === null ? null : row.positive ? match : !match;
}

/**
 * 条件组求值：OR(AND(…))；任一条无法评估 → null（调用方按「不计入」处理）。
 *
 * ⚠ 逐字对齐参考实现（`engine/skills.ts::groupHolds`）：life 取**整个评估过程中最后见到的**
 * 那个 LIFE 条件（包括不成立集合里的），不要"顺手改成只取成立集合的"——那会改变闸门语义。
 */
function groupHolds(
    rules: LiveScoreRules,
    group: number,
    member: MemberProfile
): { holds: boolean; life: LiveConditionRow | null } | null {
    if (group <= 0) return { holds: true, life: null };
    const sets = rules.conditionSets[String(group)];
    if (!sets?.length) return null;
    let any = false;
    let life: LiveConditionRow | null = null;
    for (const set of sets) {
        let all = true;
        for (const id of set) {
            const row = rules.conditions[String(id)];
            const value = row ? conditionValue(rules, row, member) : null;
            if (value === null) return null;
            if (value === 'life') life = row as LiveConditionRow;
            else if (!value) all = false;
        }
        if (all) any = true;
    }
    return { holds: any, life };
}

/** 2004 的效果目标 → 判定号（3..6；非判定目标忽略） */
function judgementsOf(rules: LiveScoreRules, targetIds: number[]): number[] {
    return targetIds
        .map(id => rules.targets[String(id)]?.judgement ?? -1)
        .filter(value => value >= 3 && value <= 6);
}

const atLevel = (rows: LiveSkillEffectRow[] | undefined, level: number): LiveSkillEffectRow[] =>
    (rows ?? []).filter(row => row.level === level);

/**
 * 解析一个槽位的技能：成员卡自己的 live 技能 + 其留影卡支援技能的窗口延长与条件。
 *
 * 只读 `supportSkillIds`（普通支援技能），**不读**激奏支援（口径：激奏支援不计算）。
 */
export function resolveSlotSkill(
    rules: LiveScoreRules,
    member: MemberProfile,
    memberLiveSkillId: number,
    liveSkillLevel: number,
    snapCard: SupportCardTuple | null,
    snapSkillLevels: [number, number] | null
): ResolvedSlotSkill {
    const unsupported: string[] = [];
    const effects: LiveEffect[] = [];

    for (const row of atLevel(rules.liveSkills[String(memberLiveSkillId)], liveSkillLevel)) {
        if (row.type !== 2000 && row.type !== 2004) {
            unsupported.push(`live:${memberLiveSkillId}:${row.type}`);
            continue;
        }
        const condition = groupHolds(rules, row.conditionGroup, member);
        if (!condition) {
            unsupported.push(`live-condition:${row.conditionGroup}`);
            continue;
        }
        const gate: LifeGate = !condition.holds
            ? { kind: 'never' }
            : condition.life
              ? { kind: 'life-at-least', value: condition.life.values[0] ?? 0, positive: condition.life.positive }
              : { kind: 'always' };
        if (gate.kind === 'never') continue;
        effects.push({
            type: row.type === 2004 ? 2004 : 2000,
            delta: row.type === 2000 ? scoreDelta(row.value) : judgementDelta(row.value),
            seconds: f(row.seconds),
            gate,
            judgements: row.type === 2004 ? judgementsOf(rules, row.targetIds) : [],
        });
    }

    let extensionMs = f(0);
    if (snapCard && snapSkillLevels) {
        const ids = rules.supportSkillIds[String(snapCard[0])];
        if (ids) {
            ids.forEach((skillId, slot) => {
                if (!skillId) return;
                for (const row of atLevel(rules.supportSkills[String(skillId)], snapSkillLevels[slot] ?? 1)) {
                    const enabled = groupHolds(rules, row.conditionGroup, member);
                    const trigger = groupHolds(rules, row.triggerGroup, member);
                    if (!enabled || !trigger) {
                        unsupported.push(`support-condition:${skillId}`);
                        continue;
                    }
                    if (!enabled.holds) continue;
                    if (row.type === 15000) extensionMs = f(extensionMs + f(row.value));
                    // 3001 回复 / 12006 判定转换 / 3003：满血全 P 下对分数无影响，忽略
                    else if (row.type !== 3001 && row.type !== 12006 && row.type !== 3003) unsupported.push(`support:${skillId}:${row.type}`);
                }
            });
        }
    }
    return { effects, extensionMs, unsupported };
}

// ---------------------------------------------------------------- 扩展队长技能（挑战·最大出分专用）

type Vec3 = [number, number, number];

/** 累计型效果（type 1500~1503）：值 = 基础值 × 符合条件的人数（参考实现 isCumulative） */
const isCumulative = (type: number): boolean => (type & ~3) === 1500;

/** 累积加成：1000/1500 三维、1001/1501 技艺、1002/1502 表现、1003/1503 演出；`|0` 截断照抄 */
function accumulate(type: number, value: number, acc: Vec3): void {
    switch (type) {
        case 1000:
        case 1500:
            acc[0] = (acc[0] + value) | 0;
            acc[1] = (acc[1] + value) | 0;
            acc[2] = (acc[2] + value) | 0;
            break;
        case 1001:
        case 1501:
            acc[1] = (acc[1] + value) | 0;
            break;
        case 1002:
        case 1502:
            acc[2] = (acc[2] + value) | 0;
            break;
        case 1003:
        case 1503:
            acc[0] = (acc[0] + value) | 0;
            break;
    }
}

/**
 * 队长技能的条件组（参考实现 conditionHolds）：把组内所有集合摊平后**逐条 AND**，
 * 只认 3000（队里有任一成员命中）/ 3001（每个成员都命中）/ 4012（歌曲类型匹配）三种；
 * 无目标、type 0 与**其余没见过的类型**都按「成立」跳过 —— 与参考实现一字不差
 * （队长条件在数据里只用 3000/3001/4012；技能侧的条件走 `groupHolds`）。
 */
function leaderConditionHolds(
    rules: LiveScoreRules,
    group: number,
    members: MemberProfile[],
    song: { musicType: number } | null
): boolean {
    if (group <= 0) return true;
    for (const set of rules.conditionSets[String(group)] ?? []) {
        for (const id of set) {
            const condition = rules.conditions[String(id)];
            if (!condition || condition.type === 0 || !condition.targetIds.length) continue;
            const any = (member: MemberProfile): boolean => matchesTargets(rules, member, condition.targetIds);
            let holds = true;
            if (condition.type === 3000) holds = members.some(any);
            else if (condition.type === 3001) holds = members.every(any);
            else if (condition.type === 4012)
                holds =
                    !!song &&
                    condition.targetIds.some(target => {
                        const row = rules.targets[String(target)];
                        return !!row && row.liveMusicType !== 0 && row.liveMusicType === song.musicType;
                    });
            if (!holds) return false;
        }
    }
    return true;
}

/** 累计型条件的计数（参考实现 cumulativeCount：类型 3000~3005，cap < 1 表示不封顶） */
function cumulativeCount(rules: LiveScoreRules, id: number, members: MemberProfile[], leader: number): number {
    const row = id > 0 ? rules.cumulative[String(id)] : undefined;
    if (!row) return 1;
    const hit = (member: MemberProfile): boolean => matchesTargets(rules, member, row.targetIds);
    let count: number;
    switch (row.type) {
        case 3000:
            count = members.filter(hit).length;
            break;
        case 3001:
            count = members.filter((member, index) => index !== leader && hit(member)).length;
            break;
        case 3002:
            count = members.filter(member => member.bandId === members[leader]?.bandId).length;
            break;
        case 3003:
            count = members.filter(member => member.bandId !== members[leader]?.bandId).length;
            break;
        case 3004:
            count = new Set(members.map(member => member.bandId)).size;
            break;
        case 3005:
            count = new Set(members.map(member => member.cardType)).size;
            break;
        default:
            return 1;
    }
    return row.cap < 1 ? count : Math.min(count, row.cap);
}

/**
 * **扩展口径的队长技能求值**（挑战·最大出分专用，deck.ts 通过 `leaderRatesFn` 注入）。
 *
 * 与现行 `leaderRates` 的差别（对照参考实现 engine/power.ts 的 leaderPercents）：
 *  - 评估效果行的条件组（3000/3001/4012），不成立的效果整条跳过；
 *  - 累计型效果（1500x）按符合条件的人数放大（`Math.imul`）；
 *  - 目标匹配补上技能类别 / 激奏任务选择器（现行实现只认乐团/角色/卡型/标签）。
 *
 * 队长位由调用方摆在数组里（队长技能只由**队长那张卡**决定，但效果可以打在多个成员上）。
 */
export function leaderRatesExtended(
    rules: LiveScoreRules,
    leaderCard: MemberCardTuple,
    leaderSkillLevel: number,
    cards: Array<{ card: MemberCardTuple; bandId: number }>,
    song: { musicType: number } | null
): Vec3[] {
    const out: Vec3[] = cards.map(() => [0, 0, 0]);
    const members = cards.map(entry => memberProfile(rules, entry.card, entry.bandId));
    const leaderIndex = Math.max(0, cards.findIndex(entry => entry.card === leaderCard));
    const rows = (rules.leaderSkills[String(leaderCard[14])] ?? []).filter(row => row.level === leaderSkillLevel);
    for (const row of rows) {
        if (!leaderConditionHolds(rules, row.conditionGroup, members, song)) continue;
        const value = isCumulative(row.type)
            ? Math.imul(row.value, cumulativeCount(rules, row.cumulativeId, members, leaderIndex))
            : row.value;
        members.forEach((member, index) => {
            // 没有目标 = 打全队
            if (!row.targetIds.length || matchesTargets(rules, member, row.targetIds)) accumulate(row.type, value, out[index]);
        });
    }
    return out;
}

// ---------------------------------------------------------------- 谱面编译与打分

/** 谱面级预计算：judged 音符的时间/权重/combo 因子/有效音符数/等级系数（一次算好，反复用） */
export class ChartLiveScorer {
    private readonly times: Int32Array;
    private readonly noteFrac: Float32Array;
    private readonly apCombo: Float32Array;
    private readonly skillTimes: number[];
    private readonly convertedCount: number;
    private readonly levelFactor: number;
    /** 每次 score() 重算的逐音符基数（scratch，避免分配） */
    private readonly base: Float32Array;

    readonly noteCount: number;
    readonly convertedNoteCount: number;

    constructor(
        private readonly rules: LiveScoreRules,
        chart: LiveChartData
    ) {
        const count = chart.notes.length;
        this.noteCount = count;
        this.times = new Int32Array(count);
        this.noteFrac = new Float32Array(count);
        let percentSum = 0;
        for (let i = 0; i < count; i++) {
            const [timeMs, op] = chart.notes[i];
            this.times[i] = timeMs;
            const percent = rules.notePercent[String(op)] ?? 0;
            percentSum = (percentSum + percent) | 0;
            this.noteFrac[i] = f(percent / 100);
        }
        // 有效音符数（参考实现 chart.ts）：max(1, ceil(f(Σpercent / 100)))
        this.convertedCount = Math.max(1, Math.ceil(f(percentSum / 100)));
        this.convertedNoteCount = this.convertedCount;
        this.levelFactor = f(f((chart.playLevel - 5) * f(0.005)) + 1);

        // combo 因子：同刻音符共享 combo；音符读「严格早于它」的音符数
        const table = rules.combo;
        this.apCombo = new Float32Array(count);
        let before = 0;
        for (let i = 0; i < count; i++) {
            if (i && this.times[i] !== this.times[i - 1]) before = i;
            let value = 0;
            for (const [required, cumulative] of table) {
                if (required > before) break;
                value = cumulative;
            }
            this.apCombo[i] = f(Math.min(value, 1) + 1);
        }

        this.skillTimes = chart.skillTimesMs.slice();
        this.base = new Float32Array(count);
    }

    /** 第一个时间 ≥ time 的音符下标（与参考实现的 `lower` 同语义：同刻指令先生效） */
    private lower(time: number): number {
        let low = 0;
        let high = this.noteCount;
        while (low < high) {
            const middle = (low + high) >>> 1;
            if (this.times[middle] < time) low = middle + 1;
            else high = middle;
        }
        return low;
    }

    /**
     * 一支队伍在**本谱面**上的模拟出分（单排列 = 数组顺序即技能发动顺序）。
     *
     * `slots[i]` = 第 i 个技能槽位的解析结果（成员卡序 i ↔ 谱面第 i 个技能发动时刻）。
     */
    score(power: number, slots: Array<ResolvedSlotSkill | null>): number {
        const count = this.noteCount;
        const base = this.base;
        const t = f(f(this.rules.adjustment * power) * this.levelFactor);
        const perfect = f((this.rules.judgePercent['2'] ?? 0) / 100);
        for (let i = 0; i < count; i++) base[i] = f(f(perfect * f(this.noteFrac[i] * t)) * this.apCombo[i]);

        // 指令表：每个效果在窗口开始/结束处 ±delta（2026-10-13：只做单人 AP 路径，无激奏段）
        interface Command {
            time: number;
            owner: number;
            channel: number;
            delta: number;
        }
        const commands: Command[] = [];
        const events = Math.min(this.skillTimes.length, 5);
        for (let event = 0; event < events; event++) {
            const slot = slots[event];
            if (!slot) continue;
            const start = this.skillTimes[event];
            for (const effect of slot.effects) {
                if (effect.gate.kind === 'life-at-least' && (this.rules.lifeBase >= effect.gate.value) !== effect.gate.positive) continue;
                const end = start + windowMs(effect.seconds, slot.extensionMs);
                // 2000 → 通用通道（0）；2004 → 判定专属通道（5 = Perfect / 6 = Just…）
                const channels = effect.type === 2000 ? [0] : effect.judgements;
                for (const channel of channels) {
                    commands.push({ time: start, owner: event, channel, delta: effect.delta });
                    commands.push({ time: end, owner: event, channel, delta: -effect.delta });
                }
            }
        }
        commands.sort((a, b) => a.time - b.time || a.owner - b.owner);

        const sumRange = (from: number, to: number, factor: number): number => {
            let total = 0;
            for (let i = from; i < to; i++) total += Math.floor(f(f(base[i] * factor) / this.convertedCount));
            return total;
        };

        let general = f(1);
        let perfectUp = f(0);
        let index = 0;
        let score = 0;
        for (const command of commands) {
            const end = this.lower(command.time);
            if (end > index) {
                score += sumRange(index, end, f(general + perfectUp));
                index = end;
            }
            const diff = f(command.delta / 100000);
            if (command.channel === 0) general = f(general + diff);
            else if (command.channel === 5) perfectUp = f(perfectUp + diff);
        }
        if (index < count) score += sumRange(index, count, f(general + perfectUp));
        return score;
    }
}
