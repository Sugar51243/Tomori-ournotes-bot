/**
 * 挑战live / 试炼live「最大出分」—— 逐键模拟求出分最大的编队。
 *
 * ⚠ 移植自 web/client/src/accountPackage/eventOptimize.ts 的 `optimizeChallengeMaxScore`
 * （网页组卡器）—— **保持同逻辑**：两边任何一边改了算法，另一边要同步。
 *
 * 口径（用户 2026-10-13 拍板，与网页端一致）：
 *   - **强制全量模型** + 扩展项：回忆点数（可选输入）进 common；队长技能走参考实现口径
 *     （条件组 / 累计型 1500x / 扩展目标选择器）—— 见 deck.ts 的 `memories` 与 `leaderRatesFn`；
 *   - **逐键模拟**：拿官方谱面逐音符算分（liveScore.ts / ChartLiveScorer），技能按谱面给出的
 *     发动时刻逐槽开窗、窗口长含留影支援技能的延长；
 *   - 单人 live：不计激奏、不计 JUST/luck、不计 fever；判定固定 100% PERFECT、满血；
 *   - **卡序联合优化**：卡序同时决定技能槽位、队长与留影配对 —— 以**模拟出分**为目标爬山；
 *   - 难度缺省四难度全算，逐（曲 × 难度）各求一次最优队。
 *
 * 试炼活动没有挑战曲，但试炼曲与挑战曲在组卡上是同一件事：都给一组**固定曲池**，
 * 目标是出分最大。调用方把试炼曲 id 传进来即可；本文件不关心活动种类。
 */

import {
    OVERHEAD_MS,
    RANK_LABELS,
    arrangeBest,
    deckPower,
    dedupeSupports,
    eventBonus,
    liveSkillValue,
    memberPower,
    supportRates,
    type ChartEfficiency,
    type DeckPrecision,
    type OwnedMember,
    type OwnedSupport,
} from './deck';
import {
    buildLadder,
    buildSupportCombos,
    challengeSeed,
    enumerateDecks,
    tightenCandidates,
    withChallengePower,
    type DeckRow,
    type LadderLevel,
} from './eventOptimize';
import {
    ChartLiveScorer,
    leaderRatesExtended,
    memberProfile,
    resolveSlotSkill,
    type ResolvedSlotSkill,
} from './liveScore';
import type { LiveScoreRules } from './liveScoreTypes';
import type { MasterBundle } from './types';
import type {
    DeckSuggestion,
    EventBoard,
    EventPick,
    OptimizeEvent,
    OptimizeInput,
    OptimizeResult,
    OrderScoreBreakdown,
} from './optimize';

const DECK_SIZE = 5;
/** 与 eventOptimize 相同的成员池规模 */
const MEMBER_POOL = 18;
const MEMBER_POWER_GUARD = 5;

/** 「最大出分」的默认难度：四难度全算（EX → EZ 展示） */
const MAX_SCORE_DIFFICULTIES = [3, 2, 1, 0];

const DIFFICULTY_SHORT = ['EZ', 'NM', 'HD', 'EX'] as const;
const DIFFICULTY_LONG = ['EASY', 'NORMAL', 'HARD', 'EXPERT'] as const;
const difficultyShortLabel = (d: number): string => DIFFICULTY_SHORT[d] ?? String(d);
const difficultyLongLabel = (d: number): string => DIFFICULTY_LONG[d] ?? '?';

/** 规范化搜索难度：去重、只留 0..3，按给定顺序排 */
function normalizeDifficulties(ids: readonly number[], order: 'asc' | 'desc' = 'asc'): number[] {
    const valid = [...new Set(ids.filter(d => Number.isInteger(d) && d >= 0 && d <= 3))];
    valid.sort((a, b) => (order === 'desc' ? b - a : a - b));
    return valid;
}

/** 全排列（字典序，5! = 120）—— 技能触发顺序对照用 */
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
 * 留影小池的「单卡价值」：支援率合计 ×(1 + 该卡活动加成和)。
 * 与 eventOptimize 的取样轴同口径（那边是内联的，这里复用同一公式）。
 */
function supportCardValue(bundle: MasterBundle, eventId: number, s: OwnedSupport): number {
    const rates = supportRates(bundle, s);
    const own = rates[0] + rates[1] + rates[2];
    const b = eventBonus(bundle, eventId, [], [s]).total;
    return own * (1 + (b.parameter + b.eventPt + b.shopPt) / 10000);
}

/**
 * 「最大出分」的成员池：力前几保底 + **按技能形态取档内 (力, 力×技能值) 前沿** + 空位按力补满。
 *
 * 出分只看「综合力 × 逐键模拟里该槽技能窗口覆盖的权重」—— 所以「档」= **技能形态**
 * （liveSkillId：技能不同 = 窗口/取值/条件都不同，谁也支配不了谁），档内被支配的卡在任何歌上赢不了。
 */
function buildMaxScoreMemberPool(
    bundle: MasterBundle,
    members: OwnedMember[],
    kindOf: (m: OwnedMember) => number
): OwnedMember[] {
    const powerOf = (m: OwnedMember): number => memberPower(bundle, m)?.total ?? 0;
    const skillOf = (m: OwnedMember): number => liveSkillValue(bundle, m) / 10000;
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

    // ② 按技能形态分组取档内 (力, 力×技能值) 前沿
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
 * 逐键模拟求「出分最大」的编队（试炼曲 / 挑战曲同一套算法）。
 *
 * @param musicIds 固定曲池（试炼曲或挑战曲）；逐曲 × 难度各求一次
 * @param kindLabel 展示用语（'挑战live' / '试炼live'）
 */
export function optimizeMaxScore(
    input: OptimizeInput,
    event: OptimizeEvent,
    musicIds: number[],
    kindLabel = '挑战live'
): OptimizeResult {
    const { bundle, charts } = input;
    const precision: DeckPrecision = 'full';
    const notes: string[] = [];
    const empty = (msg: string): OptimizeResult => ({ mode: 'event', decks: [], songs: [], combos: [], boards: [], notes: [msg] });

    const members = input.cards.members.map(m => ({ cardId: m[0], level: m[1], training: m[2], awakening: m[3], liveSkillLevel: m[4] }));
    const supports = dedupeSupports(input.cards.supports.map(s => ({ cardId: s[0], level: s[1], limitBreak: s[2] })));
    const characterRanks = new Map(input.cards.characters.map(c => [c[0], c[1]]));
    const bandItemLevels = new Map(input.items.bandItems.map(b => [b[0], b[1]]));

    if (members.length < DECK_SIZE) return empty('成员卡不足 5 张，组不了队。');
    const kit = input.liveScoreKit;
    if (!kit?.rules || !kit.charts) {
        return empty('逐键计分数据没加载成功（「最大出分」要用它）—— 稍后再试；其它模式不受影响。');
    }
    const rules: LiveScoreRules = kit.rules;

    // 回忆点数（可选输入；缺省全 0）—— 直加点数，进综合力的 common 再吃各百分比放大
    const memories = input.memories
        ? {
              characters: new Map(Object.entries(input.memories.characters ?? {}).map(([k, v]) => [Number(k), Number(v) || 0])),
              music: new Map(Object.entries(input.memories.music ?? {}).map(([k, v]) => [Number(k), Number(v) || 0])),
          }
        : undefined;
    const hasMemories = !!memories && [...memories.characters.values(), ...memories.music.values()].some(v => v > 0);

    // ---- 算分目标：曲池 × **用户勾选的难度**（未指定 = 四难度全算）逐张独立求最优队 ----
    const targetDifficulties = input.difficulties?.length
        ? normalizeDifficulties(input.difficulties, 'desc')
        : MAX_SCORE_DIFFICULTIES;
    const targetDiffText = targetDifficulties.map(difficultyShortLabel).join(' / ');
    const ladders = buildLadder(bundle, charts, 0, targetDifficulties);
    const ladderBySong = new Map(ladders.map(l => [l.musicId, l]));
    const wantedIds = [...new Set(musicIds.filter(id => Number.isFinite(id) && id > 0))];

    /**
     * 新曲还没进 music-data 时（试炼曲经常是活动新曲），**仍然可以逐键模拟**：
     * 逐键套件里有官方谱面与定数，缺的只是「分/综合力」与评级门槛。
     * 这里补一张**仅用于展示**的阶梯（rating 门槛 = ∞、评级 = 0），出分与最优队照常算，
     * 只是行上的评级显示「—」。music-data 更新后自动走正常阶梯。
     */
    const syntheticSongs: number[] = [];
    for (const id of wantedIds) {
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
                musicMs
            };
        });
        ladderBySong.set(id, {
            musicId: id,
            bandId: Number(meta?.[3] ?? 0),
            musicType: Number(meta?.[7] ?? 0),
            bestMusicTagIDs: (meta?.[8] ?? []) as number[],
            efficiency: 0,
            charts: [],
            levels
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
    for (const id of wantedIds) {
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
                scorer: new ChartLiveScorer(rules, chartData)
            });
        }
    }
    if (!targets.length) {
        return empty(`这次活动的${kindLabel === '试炼live' ? '试炼曲' : '挑战曲'}都没有可用的逐键谱面（或评级门槛），「最大出分」算不出来。`);
    }

    const targetSentence = input.difficulties?.length
        ? `${targetDiffText} 各张谱面分开算，各自给出该谱面的最优编队。`
        : 'EZ / NM / HD / EX 四张谱面分开算，各自给出该谱面的最优编队。';
    notes.push(
        `${kindLabel}「最大出分」：**逐（曲 × 难度）**各求一次**出分最大**的队伍（不是收益最大）—— ` +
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
            '所以综合力对 120 种顺序是同一个数；行上的出分 = 其中**最大**的那套（默认最优顺序）。'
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
            const levels = s && snapCard ? bundle.supportRank[String(snapCard[6])]?.[s.limitBreak] : undefined;
            const snapSkillLevels: [number, number] | null = levels ? [levels[1] ?? 1, levels[2] ?? 1] : null;
            resolved = resolveSlotSkill(rules, profile, card[15], m.liveSkillLevel ?? 1, snapCard ?? null, snapSkillLevels);
        }
        for (const issue of resolved.unsupported) unsupportedSeen.set(issue, (unsupportedSeen.get(issue) ?? 0) + 1);
        slotCache.set(key, resolved);
        return resolved;
    };

    /** 留影卡「最多能给技能窗口延长多少 ms」 */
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
    const skillShapeOf = (m: OwnedMember): number => Number(cardById.get(m.cardId)?.[15] ?? -1);
    const memberPool = buildMaxScoreMemberPool(bundle, members, skillShapeOf);
    const supportCombos = buildSupportCombos(
        bundle,
        event.eventId,
        supports,
        s => supportCardValue(bundle, event.eventId, s),
        supportExtensionOf
    );
    const rows = enumerateDecks(bundle, event.eventId, input, memberPool, supportCombos, characterRanks, bandItemLevels, precision);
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
            `候选编队 ${rows.length} 套 → ${candidates.length} 套（支配剪枝后）；算分目标 ${targets.length} 张（曲 × 难度）。` +
            '「同一套队同一张谱面」按出分最大的卡序（技能槽位·队长·留影配对）联合优化。'
    );

    /** 每张成员卡的「自然摆法」排序值（技能基准，原始 bp 口径） */
    const skillValue = new Map<number, number>();
    for (const row of candidates) {
        for (const m of row.members) {
            if (!skillValue.has(m.cardId)) skillValue.set(m.cardId, liveSkillValue(bundle, m));
        }
    }

    interface ScorePick {
        musicId: number;
        difficulty: number;
        score: number;
        power: number;
        rate: number;
        members: OwnedMember[];
        supports: OwnedSupport[];
        orderScores: OrderScoreBreakdown;
    }

    // 综合力只跟（曲子 × 摆法）走、与难度无关 —— 四难度共用一份缓存
    const powerCache = new Map<string, number>();
    const picks: ScorePick[] = [];
    const songContexts = new Map<number, { musicId: number; musicType: number; bestMusicTagIDs: number[] }>();
    const contextOfSong = (musicId: number) => {
        let ctx = songContexts.get(musicId);
        if (!ctx) {
            const ladder = ladderBySong.get(musicId)!;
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
            leaderRatesFn: (leaderCard, leaderSkillLevel, cards) =>
                leaderRatesExtended(rules, leaderCard, leaderSkillLevel, cards, song),
            bonus: { perMember: bonus.perMember, perSupport: bonus.perSupport }
        }).total;
        powerCache.set(key, total);
        return total;
    };

    // 逐（曲 × 难度）：同一候选池上做「以该谱面出分为目标」的卡序爬山，取该张的最优队
    for (const target of targets) {
        const scoreOf = (ms: OwnedMember[], ss: OwnedSupport[]): number =>
            target.scorer.score(
                powerOf(target.musicId, ms, ss),
                ms.map((m, i) => resolveSlot(m, ss[i]))
            );

        let best: { members: OwnedMember[]; supports: OwnedSupport[]; score: number } | null = null;
        for (const row of candidates) {
            const arranged = arrangeBest(bundle, row.members, row.supports, scoreOf, undefined, m => skillValue.get(m.cardId) ?? 0);
            if (!best || arranged.power > best.score) {
                best = { members: arranged.members, supports: arranged.supports, score: arranged.power };
            }
        }
        if (!best) continue;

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
            mean: perms.length ? sum / perms.length : 0
        };

        picks.push({
            musicId: target.musicId,
            difficulty: target.difficulty,
            score: orderScores.best,
            power,
            rate: power > 0 ? orderScores.best / power : 0,
            members: best.members,
            supports: best.supports,
            orderScores
        });
    }

    // ---- 出榜：一行为一张谱面（曲 × 难度、最佳队、模拟出分、顺带评级）----
    const decks: DeckSuggestion[] = [];
    const deckCache = new Map<string, DeckSuggestion>();
    const materialize = (pick: ScorePick): DeckSuggestion => {
        const key = `${pick.musicId}|${pick.members.map(m => m.cardId).join('-')}/${pick.supports.map(s => s.cardId).join('-')}`;
        const hit = deckCache.get(key);
        if (hit) return hit;
        const bonus = eventBonus(bundle, event.eventId, pick.members, pick.supports);
        const ladder = ladderBySong.get(pick.musicId)!;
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
                bonus: { perMember: bonus.perMember, perSupport: bonus.perSupport }
            }),
            bonus: { eventPt: bonus.total.eventPt, shopPt: bonus.total.shopPt },
            score: pick.power
        };
        deckCache.set(key, suggestion);
        decks.push(suggestion);
        return suggestion;
    };

    // 一行为一张谱面（曲 × 难度）；**行按曲分组**，组内按难度从难到易，组间按该曲最高出分降序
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
        const ladder = ladderBySong.get(pick.musicId)!;
        const levels = ladder.levels.filter(l => l.difficulty === pick.difficulty);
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
            score: Math.floor(pick.score),
            power: pick.power,
            playMs: level?.playMs ?? 0,
            playsPerHour: level?.playsPerHour ?? 0,
            pointsPerPlay: 0,
            itemsPerPlay: 0,
            pointsPerHour: 0,
            itemsPerHour: 0,
            sumScore: 0,
            drops: [],
            orderScores: pick.orderScores
        };
    });

    const board: EventBoard = {
        scope: 'challenge',
        title: '最大出分',
        ptMax: 0,
        itemsMax: 0,
        tables: [{ metric: 'score', rows: tableRows }]
    };
    const bestRow = tableRows[0];
    if (bestRow) {
        notes.push(
            `最高出分行：曲 ${bestRow.musicId}（${bestRow.difficultyLabel} ${bestRow.displayLevel}）` +
                `逐键模拟 ${bestRow.score.toLocaleString('en-US')} 分（综合力 ${Math.round(bestRow.power).toLocaleString('en-US')}）。`
        );
    }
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
