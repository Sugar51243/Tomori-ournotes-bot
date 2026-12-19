import {
    EXACT_DIFFICULTIES,
    isEventMetricKind,
    isGekisouGoal,
    isPlayedLiveGoal,
    type ExactAggregation,
    type ExactCatalog,
    type ExactCatalogEvent,
    type ExactCombinedTermOption,
    type ExactOptions,
} from './exactTypes';

/**
 * 把界面选项拼成 `ournotes-deck.recommendation-request/2` 请求 JSON。
 *
 * 请求格式由引擎的 wire.rs 严格校验（未知字段 / 字段与目标不匹配都会被拒绝）。这里按引擎规则
 * 只发送对当前目标有意义的字段，并对用户输入做最基本的合法性检查（出错时抛中文 Error，由界面显示）。
 */

export const EXACT_REQUEST_FORMAT = 'ournotes-deck.recommendation-request/2';
export const MAX_COMBINED_LEVELS = 4;
export const MAX_COMBINED_TERMS = 8;
export const MAX_TERM_WEIGHT = 1_000_000_000;
export const MAX_K = 100;
export const CHALLENGE_POINT_COSTS = [200, 400, 800, 1600] as const;

export interface ExactRequestContext {
    catalog: ExactCatalog;
    nowMs?: number;
}

/** JST DateTime ticks（0001-01-01 起、UTC+9 墙钟的 100ns tick 数），超过 2^53 所以用字符串发给引擎。 */
export function jstTicks(epochMs: number): string {
    const ms = BigInt(Math.trunc(epochMs)) + 9n * 3_600_000n;
    return String(ms * 10_000n + 621_355_968_000_000_000n);
}

function intOrThrow(v: number, label: string, min: number, max: number): number {
    if (!Number.isFinite(v)) throw new Error(`${label}必须是数字`);
    const n = Math.trunc(v);
    if (n < min || n > max) throw new Error(`${label}必须在 ${min}~${max} 之间`);
    return n;
}

function clampInt(v: number, min: number, max: number): number {
    if (!Number.isFinite(v)) return min;
    return Math.min(max, Math.max(min, Math.trunc(v)));
}

function pct(v: number): number {
    if (!Number.isFinite(v)) return 0;
    return Math.round(Math.min(100, Math.max(0, v))) / 100;
}

function pctRaw(v: number): number {
    if (!Number.isFinite(v)) return 0;
    return Math.min(100, Math.max(0, Math.round(v)));
}

function idList(values: readonly number[]): number[] {
    const out: number[] = [];
    const seen = new Set<number>();
    for (const raw of values) {
        const id = Math.trunc(Number(raw));
        if (!Number.isFinite(id) || id <= 0 || seen.has(id)) continue;
        seen.add(id);
        out.push(id);
    }
    return out;
}

function eventById(catalog: ExactCatalog, id: number | null): ExactCatalogEvent | null {
    if (id === null || !Number.isFinite(id)) return null;
    return catalog.events.find(e => e.id === id) ?? null;
}

function supportsCrossSongMean(kind: ExactOptions['goalKind'], options: ExactOptions, aggregation: ExactAggregation): boolean {
    return (
        !isEventMetricKind(options.metricKind) &&
        options.metricKind === 'score' &&
        aggregation === 'expected' &&
        ['freeLive', 'challengeLive', 'tryLive', 'battleLive', 'missionLive'].includes(kind)
    );
}

function effectiveAggregation(options: ExactOptions): ExactAggregation {
    const kind = options.goalKind;
    if (!isPlayedLiveGoal(kind)) return 'expected';
    if (kind === 'arenaLive' && options.arenaCustom && options.arenaObjective === 'sections') return 'expected';
    if (options.crossSong && options.multiSong === 'mean') {
        return supportsCrossSongMean(kind, options, options.aggregation) ? 'expected' : options.aggregation;
    }
    return options.aggregation;
}

function metricHasEventTerms(options: ExactOptions): boolean {
    if (isEventMetricKind(options.metricKind)) return true;
    if (options.metricKind === 'combined') {
        return options.combinedLevels.some(level =>
            level.some(t => t.kind === 'eventPoints' || t.kind === 'challengePoints' || t.kind === 'eventItems')
        );
    }
    return false;
}

function metricHasScoreAndLife(options: ExactOptions): boolean {
    if (options.metricKind === 'scoreAndLife') return true;
    if (options.metricKind === 'combined') {
        return options.combinedLevels.some(level => level.some(t => t.kind === 'scoreAndLife'));
    }
    return false;
}

function consumptionFor(options: ExactOptions): number {
    const challengeRoute = options.goalKind === 'challengeLive' || (options.goalKind === 'skip' && options.skipSource === 'challenge');
    if (challengeRoute) {
        const allowed = CHALLENGE_POINT_COSTS as readonly number[];
        const cp = Math.trunc(Number(options.consumption));
        if (!allowed.includes(cp)) throw new Error('挑战演出 / 挑战曲跳过消耗的 CP 必须是 200 / 400 / 800 / 1600');
        return cp;
    }
    return clampInt(Number(options.consumption), 0, 10);
}

function buildCombinedLevels(
    options: ExactOptions,
    event: ExactCatalogEvent | null
): { levels: Array<Array<{ kind: string; weight: number } & Record<string, unknown>>>; anyEventTerm: boolean } {
    const levels = options.combinedLevels;
    if (!Array.isArray(levels) || levels.length < 1 || levels.length > MAX_COMBINED_LEVELS) {
        throw new Error(`组合指标需要 1~${MAX_COMBINED_LEVELS} 层`);
    }
    const totalTerms = levels.reduce((n, level) => n + (Array.isArray(level) ? level.length : 0), 0);
    if (totalTerms < 1 || totalTerms > MAX_COMBINED_TERMS) {
        throw new Error(`组合指标总共需要 1~${MAX_COMBINED_TERMS} 个指标项`);
    }
    let anyEventTerm = false;
    const out: Array<Array<{ kind: string; weight: number } & Record<string, unknown>>> = levels.map((level, li) => {
        if (!Array.isArray(level) || !level.length) throw new Error(`第 ${li + 1} 层至少需要一个指标项`);
        return level.map((term: ExactCombinedTermOption, ti) => {
            const weight = Math.trunc(Number(term.weight));
            if (!Number.isFinite(weight) || weight < 1 || weight > MAX_TERM_WEIGHT) {
                throw new Error(`第 ${li + 1} 层第 ${ti + 1} 项的权重必须是 1~${MAX_TERM_WEIGHT} 的整数`);
            }
            const base = { weight };
            switch (term.kind) {
                case 'score':
                    return { kind: 'score', ...base };
                case 'scoreAtLeast':
                case 'cappedScore': {
                    const threshold = intOrThrow(term.threshold ?? options.threshold, '目标分', 1, 2147483647);
                    return { kind: term.kind, threshold, ...base };
                }
                case 'scoreAndLife': {
                    const threshold = intOrThrow(term.threshold ?? options.threshold, '目标分', 1, 2147483647);
                    const minLife = intOrThrow(term.minFinalLife ?? options.minFinalLife, '最低结算生命', 1, 2147483647);
                    return { kind: 'scoreAndLife', threshold, minFinalLife: minLife, ...base };
                }
                case 'eventPoints':
                case 'challengePoints': {
                    if (!event) throw new Error('组合指标里有活动类指标，请先选择活动');
                    anyEventTerm = true;
                    return { kind: term.kind, eventId: event.id, ...base };
                }
                case 'eventItems': {
                    if (!event) throw new Error('组合指标里有活动道具指标，请先选择活动');
                    if (!(event.itemId > 0)) throw new Error('所选活动没有活动道具（MasterEvent._eventItemId 为空）');
                    anyEventTerm = true;
                    return { kind: 'eventItems', eventId: event.id, resourceType: 1, resourceId: event.itemId, ...base };
                }
                default:
                    throw new Error(`不支持的组合指标项：${String((term as { kind?: unknown }).kind)}`);
            }
        });
    });
    return { levels: out, anyEventTerm };
}

function buildMetric(
    options: ExactOptions,
    event: ExactCatalogEvent | null
): { metric: Record<string, unknown> | null; eventMetric: boolean; consumption: number | null } {
    const kind = options.metricKind;
    if (options.goalKind === 'power') return { metric: null, eventMetric: false, consumption: null };
    if (kind === 'score') return { metric: { kind: 'score' }, eventMetric: false, consumption: null };
    if (kind === 'scoreAtLeast' || kind === 'cappedScore') {
        const threshold = intOrThrow(options.threshold, kind === 'scoreAtLeast' ? '目标分' : '分数上限', 1, 2147483647);
        return { metric: { kind, threshold }, eventMetric: false, consumption: null };
    }
    if (kind === 'scoreAndLife') {
        const threshold = intOrThrow(options.threshold, '目标分', 1, 2147483647);
        const minFinalLife = intOrThrow(options.minFinalLife, '最低结算生命', 1, 2147483647);
        return { metric: { kind: 'scoreAndLife', threshold, minFinalLife }, eventMetric: false, consumption: null };
    }
    if (kind === 'combined') {
        const { levels, anyEventTerm } = buildCombinedLevels(options, event);
        if (!anyEventTerm) return { metric: { kind: 'combined', levels }, eventMetric: false, consumption: null };
        const consumption = consumptionFor(options);
        return { metric: { kind: 'combined', levels, consumption }, eventMetric: true, consumption };
    }
    if (!event) throw new Error('活动类指标需要先选择活动');
    const consumption = consumptionFor(options);
    if (kind === 'eventPoints') {
        return { metric: { kind: 'eventPoints', eventId: event.id, consumption }, eventMetric: true, consumption };
    }
    if (kind === 'challengePoints') {
        const metric: Record<string, unknown> = { kind: 'challengePoints', eventId: event.id, consumption };
        if (options.challengePointPriority) {
            if (!(event.itemId > 0)) throw new Error('挑战点数的次级优先级需要活动道具（MasterEvent._eventItemId），所选活动没有');
            metric.secondaryPriority = options.challengePointPriority;
            metric.resourceType = 1;
            metric.resourceId = event.itemId;
        }
        return { metric, eventMetric: true, consumption };
    }
    if (kind === 'eventItems') {
        if (!(event.itemId > 0)) throw new Error('所选活动没有活动道具（MasterEvent._eventItemId 为空）');
        return {
            metric: { kind: 'eventItems', eventId: event.id, resourceType: 1, resourceId: event.itemId, consumption },
            eventMetric: true,
            consumption,
        };
    }
    throw new Error(`不支持的指标：${String(kind)}`);
}

function buildPlayFields(options: ExactOptions, metricKind: ExactOptions['metricKind']): Record<string, unknown> {
    const kind = options.goalKind;
    const isGekisou = isGekisouGoal(kind);
    const aggregation = effectiveAggregation(options);
    const greatRaw = pctRaw(options.greatPercent);
    const great = greatRaw / 100;
    let good = 0;
    let bad = 0;
    let miss = 0;
    if (!isGekisou) {
        const goodRaw = pctRaw(options.goodPercent);
        const badRaw = pctRaw(options.badPercent);
        const missRaw = pctRaw(options.missPercent);
        if (greatRaw + goodRaw + badRaw + missRaw > 100 + 0.5) {
            throw new Error('判定占比（GREAT + GOOD + BAD + MISS）之和不能超过 100%');
        }
        good = goodRaw / 100;
        bad = badRaw / 100;
        miss = missRaw / 100;
    } else if (pctRaw(options.goodPercent) || pctRaw(options.badPercent) || pctRaw(options.missPercent)) {
        throw new Error('Gekisou 演出（Battle / Mission / Arena）不支持 GOOD / BAD / MISS 判定占比，只支持 GREAT / PERFECT(JUST)');
    }
    const just =
        isGekisou && (options.justPercent > 100 || options.justPercent < 0)
            ? pct(Math.min(100, Math.max(0, options.justPercent)))
            : isGekisou
              ? pct(Math.min(options.justPercent, Math.max(0, 100 - greatRaw)))
              : 0;
    const hasLower = good > 0 || bad > 0 || miss > 0;

    const frameRates = [30, 60, 90, 120];
    const frameRate = !isGekisou && Number.isFinite(options.frameRate) && frameRates.includes(options.frameRate) ? options.frameRate : 60;

    const timingAllowed =
        !isGekisou && isPlayedLiveGoal(kind) && metricKind === 'score' && aggregation === 'maximum';
    const timing = timingAllowed && (options.cumulativeTiming === 'best' || options.cumulativeTiming === 'worst')
        ? options.cumulativeTiming
        : 'nominal';

    const explicitPlayNeeded = metricHasScoreAndLife(options);
    const pattern = options.playMode === 'pattern';
    if (pattern && !Number.isSafeInteger(options.missEvery)) {
        throw new Error('漏键间隔（missEvery）必须是非负整数');
    }
    const missEvery = pattern ? intOrThrow(options.missEvery, '漏键间隔（missEvery）', 0, 2147483647) : 0;
    const usePlayObject = pattern || timing !== 'nominal' || frameRate !== 60 || hasLower || explicitPlayNeeded;

    const playTail: Record<string, unknown> = {};
    if (good > 0) playTail.goodFraction = good;
    if (bad > 0) playTail.badFraction = bad;
    if (miss > 0) playTail.missFraction = miss;
    if (frameRate !== 60) playTail.frameRate = frameRate;
    if (timing !== 'nominal') playTail.cumulativeTiming = timing;

    if (pattern) {
        return {
            play: {
                kind: 'pattern',
                greatFraction: great,
                justFraction: isGekisou ? just : 0,
                missEvery,
                ...playTail,
            },
        };
    }
    if (usePlayObject) {
        return {
            play: {
                greatFraction: great,
                justFraction: isGekisou ? just : 0,
                ...playTail,
            },
        };
    }
    if (isGekisou) return { accuracy: { greatFraction: great, justFraction: just } };
    return { accuracy: { greatFraction: great, ...(good > 0 ? { goodFraction: good } : {}), ...(bad > 0 ? { badFraction: bad } : {}), ...(miss > 0 ? { missFraction: miss } : {}) } };
}

function finiteOr(v: number, fallback: number): number {
    return Number.isFinite(v) ? v : fallback;
}

function resolveJustWindow(options: ExactOptions): Record<string, unknown> | null {
    if (options.justWindowMode === 'off') return null;
    let minimumMs: number;
    if (options.justWindowUnit === 'ms') {
        minimumMs = finiteOr(options.justWindowMs, 0);
    } else {
        const base = finiteOr(options.baseJustWindowMs, 25) > 0 ? finiteOr(options.baseJustWindowMs, 25) : 25;
        const p = finiteOr(options.justWindowPercent, 0);
        minimumMs = Number((base * (1 + p / 100)).toFixed(4));
    }
    if (!(minimumMs > 0)) return null;
    if (options.justWindowMode === 'steady') return { minJustWindowMs: minimumMs };
    const coveragePct = Math.max(0, Math.min(100, finiteOr(options.justWindowCoveragePercent, 80)));
    const toMs = (sec: number) => (Number.isFinite(sec) && sec > 0 ? Math.min(2147483647, Math.round(sec * 1000)) : 0);
    let durationMs = toMs(options.justWindowDurationSec);
    let continuousMs = toMs(options.justWindowContinuousSec);
    if (durationMs > 0 && continuousMs > durationMs) continuousMs = durationMs;
    return {
        justWindow: {
            minimumMs,
            minCoverage: Number((coveragePct / 100).toFixed(4)),
            minDurationMs: durationMs,
            minContinuousMs: continuousMs,
        },
    };
}

function availabilityOf(catalog: ExactCatalog, musicId: number, difficulty: string): boolean {
    const m = catalog.musics.find(row => row.id === musicId);
    return !!m && (m.difficulties as readonly string[]).includes(difficulty);
}

export function buildExactRequest(options: ExactOptions, ctx: ExactRequestContext): string {
    const catalog = ctx.catalog;
    const nowMs = ctx.nowMs ?? Date.now();
    const kind = options.goalKind;
    const isPower = kind === 'power';
    const isSkip = kind === 'skip';
    const isLive = isPlayedLiveGoal(kind);
    const isGekisou = isGekisouGoal(kind);
    const isArena = kind === 'arenaLive';
    const difficulty = EXACT_DIFFICULTIES.some(d => d.value === options.difficulty) ? options.difficulty : 'expert';
    const aggregation = effectiveAggregation(options);

    if (!catalog) throw new Error('引擎目录尚未就绪');

    // ---- 歌曲范围与场景事件 ----
    let sceneEventId: number | null = null;
    let challengeRow: ExactCatalog['challengeMusics'][number] | null = null;
    let tryRow: ExactCatalog['tryMusics'][number] | null = null;
    const crossSong = options.crossSong && !isPower && !isArena;

    if (kind === 'challengeLive' || (isSkip && options.skipSource === 'challenge')) {
        if (crossSong) {
            if (options.eventId === null) throw new Error('跨曲搜索挑战曲需要先选择活动');
            const rows = catalog.challengeMusics.filter(r => r.eventId === options.eventId);
            if (!rows.length) throw new Error('所选活动没有挑战曲');
            sceneEventId = options.eventId;
        } else {
            challengeRow = catalog.challengeMusics.find(r => r.id === options.challengeMusicId) ?? null;
            if (!challengeRow) throw new Error('请选择挑战曲（本活动可能没有挑战曲）');
            sceneEventId = challengeRow.eventId;
        }
    }
    if (kind === 'tryLive' || (isSkip && options.skipSource === 'try')) {
        if (crossSong) {
            if (options.eventId === null) throw new Error('跨曲搜索试炼曲需要先选择活动');
            const rows = catalog.tryMusics.filter(r => r.eventId === options.eventId);
            if (!rows.length) throw new Error('所选活动没有试炼曲');
            sceneEventId = options.eventId;
        } else {
            tryRow = catalog.tryMusics.find(r => r.id === options.tryMusicId) ?? null;
            if (!tryRow) throw new Error('请选择试炼曲（本活动可能没有试炼曲）');
            sceneEventId = tryRow.eventId;
        }
    }

    // ---- 活动（事件指标 / 综合力的活动参数）----
    const wantsEventMetric = !isPower && metricHasEventTerms(options);
    let metricEventId: number | null = null;
    let event: ExactCatalogEvent | null = null;
    if (wantsEventMetric) {
        if (options.eventId === null) throw new Error('活动类指标需要先选择活动');
        event = eventById(catalog, options.eventId);
        if (!event) throw new Error('所选活动不在当前主数据里');
        metricEventId = event.id;
        if (sceneEventId !== null && sceneEventId !== event.id) {
            throw new Error('所选挑战 / 试炼曲不属于所选活动');
        }
    }
    if (isPower && options.eventParameter && options.eventId !== null) {
        const ev = eventById(catalog, options.eventId);
        if (ev) metricEventId = ev.id;
    }

    const metricInfo = buildMetric(options, event);
    if (metricInfo.eventMetric) {
        // 组合指标里带活动项但 event 可能已在 buildMetric 内取到
        if (metricEventId === null) throw new Error('活动类指标需要先选择活动');
    }

    // ---- 目标（goal）----
    const goal: Record<string, unknown> = { kind };
    if (isPower) {
        const effectiveEventParameter = options.eventParameter && metricEventId !== null;
        goal.eventParameter = effectiveEventParameter;
        if (options.powerSong) {
            if (options.musicId === null) throw new Error('综合力计入歌曲加成时需要选择歌曲');
            if (!catalog.musics.some(m => m.id === options.musicId)) throw new Error('所选歌曲不在当前主数据里');
            goal.musicId = options.musicId;
        }
    } else {
        if (isArena) {
            if (options.arenaCustom) {
                const bandId = intOrThrow(options.arenaBandId, 'Arena 乐队', 1, 5);
                const musicType = Math.trunc(Number(options.arenaMusicType));
                if (!(musicType === 0 || (musicType >= 1 && musicType <= 5) || musicType === 99)) {
                    throw new Error('Arena 曲目类型必须是 0、1~5 或 99');
                }
                const missions = options.arenaMissions.map((m, i) => intOrThrow(m, `Arena 第 ${i + 1} 段任务类型`, 0, 3)) as [number, number, number];
                const arena: Record<string, unknown> = { bandId, musicType, missions };
                if (options.arenaObjective === 'sections') {
                    arena.objective = 'sections';
                    arena.maxBaseLoss = Math.min(1, Math.max(0, finiteOr(options.arenaMaxBaseLoss, 0.03)));
                }
                goal.arena = arena;
            } else {
                if (options.arenaRegulationId === null) throw new Error('请选择 Arena 联赛规则（或改用自定义规则）');
                if (!catalog.arenaRegulations.some(r => r.id === options.arenaRegulationId)) {
                    throw new Error('所选 Arena 联赛规则不在当前主数据里');
                }
                goal.arenaLeagueRegulationId = options.arenaRegulationId;
            }
            if (options.musicId === null) throw new Error('请选择歌曲');
            if (!availabilityOf(catalog, options.musicId, difficulty)) throw new Error('所选歌曲没有所选难度的谱面');
            goal.musicId = options.musicId;
            goal.difficulty = difficulty;
        } else if (crossSong) {
            // 跨曲：列表字段
            if (kind === 'challengeLive') {
                const ids = catalog.challengeMusics.filter(r => r.eventId === sceneEventId).map(r => r.id);
                if (!ids.length) throw new Error('所选活动没有挑战曲');
                goal.challengeMusicIds = ids;
            } else if (kind === 'tryLive') {
                const ids = catalog.tryMusics.filter(r => r.eventId === sceneEventId).map(r => r.id);
                if (!ids.length) throw new Error('所选活动没有试炼曲');
                goal.tryMusicIds = ids;
            } else if (isSkip && options.skipSource === 'challenge') {
                const ids = catalog.challengeMusics.filter(r => r.eventId === sceneEventId).map(r => r.id);
                if (!ids.length) throw new Error('所选活动没有挑战曲');
                goal.challengeMusicIds = ids;
            } else if (isSkip && options.skipSource === 'try') {
                const ids = catalog.tryMusics.filter(r => r.eventId === sceneEventId).map(r => r.id);
                if (!ids.length) throw new Error('所选活动没有试炼曲');
                goal.tryMusicIds = ids;
            } else {
                const ids = catalog.musics.filter(m => m.difficulties.includes(difficulty)).map(m => m.id);
                if (!ids.length) throw new Error('所选难度下没有可用谱面');
                goal.musicIds = ids;
            }
            goal.difficulty = difficulty;
            if (isLive && options.multiSong === 'mean') {
                if (!supportsCrossSongMean(kind, options, aggregation)) {
                    throw new Error('共享编队（平均分）只支持「分数」指标、期望分聚合、非活动指标的非 Arena 演出');
                }
                goal.multiSong = 'mean';
            }
        } else if (kind === 'challengeLive') {
            goal.challengeMusicId = challengeRow!.id;
            goal.difficulty = difficulty;
        } else if (kind === 'tryLive') {
            goal.tryMusicId = tryRow!.id;
            goal.difficulty = difficulty;
        } else if (isSkip && options.skipSource === 'challenge') {
            goal.challengeMusicId = challengeRow!.id;
            goal.difficulty = difficulty;
        } else if (isSkip && options.skipSource === 'try') {
            goal.tryMusicId = tryRow!.id;
            goal.difficulty = difficulty;
        } else {
            if (options.musicId === null) throw new Error('请选择歌曲');
            if (!availabilityOf(catalog, options.musicId, difficulty)) throw new Error('所选歌曲没有所选难度的谱面');
            goal.musicId = options.musicId;
            goal.difficulty = difficulty;
        }

        if (!isArena) {
            const musicType = Math.trunc(Number(options.songRulesMusicType));
            if (!(musicType === 0 || (musicType >= 1 && musicType <= 5) || musicType === 99)) {
                throw new Error('曲目规则覆盖的 musicType 必须是 0、1~5 或 99');
            }
            const missions = (isGekisou ? options.songRulesMissions : [0, 0, 0]).map((m, i) =>
                intOrThrow(m, `曲目规则第 ${i + 1} 段任务类型`, 0, 3)
            );
            if (musicType !== 0 || missions.some(m => m !== 0)) {
                goal.songRules = { musicType, missions };
            }
        }

        // Gekisou 选项（Battle / Mission / Arena）
        if (isGekisou) {
            if (!(isArena && options.arenaCustom && options.arenaObjective === 'sections')) {
                const rank = intOrThrow(options.rank, 'Gekisou 名次', 1, 5);
                if (kind === 'battleLive' || kind === 'arenaLive') {
                    goal.rank = rank;
                    if (options.useRangeRanks) {
                        goal.ranks = options.ranks.map((r, i) => intOrThrow(r, `第 ${i + 1} 段名次`, 1, 5)) as [number, number, number];
                    }
                }
            }
            if (options.minComboBonus > 1) {
                goal.minComboBonus = intOrThrow(options.minComboBonus, '最低开场 COMBO BONUS', 1, 2147483647);
            }
            const justWindow = resolveJustWindow(options);
            if (justWindow) Object.assign(goal, justWindow);
            if (options.luckSamplingManual && options.luckSamples > 0) {
                goal.luckSamples = intOrThrow(options.luckSamples, 'LUCK 采样数', 1, 2147483647);
            }
        }

        if (isLive) {
            Object.assign(goal, buildPlayFields(options, options.metricKind));
        }
    }

    // ---- 组装顶层 ----
    const parts: Record<string, unknown> = {
        format: EXACT_REQUEST_FORMAT,
        goal,
    };
    if (!isPower && aggregation === 'maximum') parts.aggregation = 'maximum';
    if (metricInfo.metric) parts.metric = metricInfo.metric;

    // eventIds：活动参数加成（power / 挑战 / 试炼）与事件指标的目标活动
    const eventIds: number[] = [];
    if (wantsEventMetric && metricEventId !== null) eventIds.push(metricEventId);
    else if (sceneEventId !== null) eventIds.push(sceneEventId);
    else if (isPower && options.eventParameter && options.eventId !== null && eventById(catalog, options.eventId)) {
        eventIds.push(options.eventId);
    }
    parts.eventIds = [...new Set(eventIds)];

    if (wantsEventMetric) {
        if (metricEventId === null) throw new Error('活动类指标需要先选择活动');
        const clock: Record<string, unknown> = isSkip
            ? { kind: 'skip', serverNowJstTicks: jstTicks(nowMs) }
            : { kind: 'played', liveStartJstTicks: null, serverNowJstTicks: jstTicks(nowMs) };
        parts.eventContext = { resultClock: clock, rewardProjection: true };
        if (kind === 'battleLive' || kind === 'arenaLive' || kind === 'freeLive') {
            const players = clampInt(options.roomPlayers, 1, 5);
            const others =
                options.othersAverageScore === null || !Number.isFinite(Number(options.othersAverageScore))
                    ? null
                    : Math.max(0, Math.trunc(Number(options.othersAverageScore)));
            if (kind === 'freeLive') {
                if (options.roomMode === 'battle') parts.room = { mode: 'battle', players, othersAverageScore: others };
                else if (options.roomMode === 'solo') parts.room = { mode: 'solo', players: 1, othersAverageScore: null };
            } else if (options.roomMode === 'solo') {
                parts.room = { mode: 'solo', players: 1, othersAverageScore: null };
            } else {
                parts.room = { mode: 'battle', players, othersAverageScore: others };
            }
        }
    }

    // ---- 约束 ----
    const includeMembers = idList(options.includeMembers);
    const includeSnaps = idList(options.includeSnaps);
    const excludeMembers = idList(options.excludeMembers);
    const excludeSnaps = idList(options.excludeSnaps);
    const leader = options.leader !== null && Number.isFinite(Number(options.leader)) && Math.trunc(Number(options.leader)) > 0
        ? Math.trunc(Number(options.leader))
        : null;
    if (leader !== null && excludeMembers.includes(leader)) throw new Error('队长不能同时在排除列表里');
    if (includeMembers.some(id => excludeMembers.includes(id))) throw new Error('同一张成员卡不能既指定必选又排除');
    if (includeSnaps.some(id => excludeSnaps.includes(id))) throw new Error('同一张留影卡不能既指定必选又排除');
    if (options.noSnaps && includeSnaps.length) throw new Error('勾选「不带留影卡」时不能再指定必选留影卡');
    const minMissionMembers = options.minMissionMembers.map((v, i) => intOrThrow(v, `Gekisou 第 ${i + 1} 类任务最低人数`, 0, 5)) as [
        number, number, number,
    ];
    if (minMissionMembers.reduce((a, b) => a + b, 0) > 5) throw new Error('Gekisou 三类任务最低人数之和不能超过 5');
    if (minMissionMembers.some(v => v > 0) && !isGekisou) throw new Error('Gekisou 任务最低人数只适用于 Battle / Mission / Arena');

    const constraints: Record<string, unknown> = {
        leader,
        includeMembers,
        includeSnaps,
        excludeMembers,
        excludeSnaps,
        noSnaps: options.noSnaps === true,
    };
    if (isGekisou && minMissionMembers.some(v => v > 0)) constraints.minMissionMembers = minMissionMembers;
    parts.constraints = constraints;

    const k = clampInt(options.k, 1, MAX_K);
    parts.k = k;
    const timeLimitMs =
        options.timeLimitSec === null || !Number.isFinite(Number(options.timeLimitSec))
            ? null
            : Math.max(1, Math.round(Number(options.timeLimitSec) * 1000));
    parts.limits = { timeLimitMs };

    return JSON.stringify(parts);
}

// 仅用于避免未使用导入的告警（类型层面保留）
export type { ExactCatalog };
