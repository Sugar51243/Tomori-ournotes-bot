import type { ServerKey } from '@/types/api';

/**
 * 精确组卡模式（ournotes-deck WASM）的类型定义。
 *
 * 引擎是一份编译成 WebAssembly 的 Rust 实现（StarMoe-org/ournotes-deck，MIT OR Apache-2.0）：
 *  - 账号输入：`ournotes.account/1`
 *  - 请求：`ournotes-deck.recommendation-request/2`
 *  - 回答：`ournotes-deck.account-recommendation/1`
 *  - 养成评估：`moenotes.deck-growth/1`
 * 这些格式的权威说明在仓库 docs/recommendation.md、docs/account-input.md 与各类型定义里。
 */

export type ExactGoalKind =
    | 'power'
    | 'skip'
    | 'freeLive'
    | 'missionLive'
    | 'battleLive'
    | 'arenaLive'
    | 'challengeLive'
    | 'tryLive';

export type ExactMetricKind =
    | 'score'
    | 'scoreAtLeast'
    | 'cappedScore'
    | 'scoreAndLife'
    | 'eventPoints'
    | 'challengePoints'
    | 'eventItems'
    | 'combined';

export type ExactAggregation = 'expected' | 'maximum';
export type ExactDifficulty = 'easy' | 'normal' | 'hard' | 'expert';
export type ExactPlayMode = 'accuracy' | 'pattern';
export type ExactFrameRate = 30 | 60 | 90 | 120;
export type ExactCumulativeTiming = 'nominal' | 'best' | 'worst';
export type ExactEventRewardKind = 'eventPoints' | 'challengePoints' | 'eventItems';
export type ExactCombinedTermKind =
    | 'score'
    | 'scoreAtLeast'
    | 'cappedScore'
    | 'scoreAndLife'
    | 'eventPoints'
    | 'challengePoints'
    | 'eventItems';

export const EXACT_GOAL_LABELS: Record<ExactGoalKind, string> = {
    power: '综合力（Power）',
    skip: '跳过演出（Skip 分数）',
    freeLive: '自由演出（Gekisou 关）',
    missionLive: 'Mission 演出（Gekisou 开）',
    battleLive: 'Battle 演出（Gekisou 开）',
    arenaLive: 'Arena 演出（Gekisou 开）',
    challengeLive: '挑战演出（活动挑战曲）',
    tryLive: '试炼演出（活动试炼曲）',
};

export const EXACT_METRIC_LABELS: Record<ExactMetricKind, string> = {
    score: '结算分数',
    scoreAtLeast: '达到目标分的概率',
    cappedScore: '封顶分 E[min(S, t)]',
    scoreAndLife: '分数与结算生命',
    eventPoints: '活动点数（PT）',
    challengePoints: '挑战点数（CP）',
    eventItems: '活动道具',
    combined: '组合指标（分层加权）',
};

export const EXACT_GOAL_ORDER: ExactGoalKind[] = [
    'power',
    'skip',
    'freeLive',
    'missionLive',
    'battleLive',
    'arenaLive',
    'challengeLive',
    'tryLive',
];

export const EXACT_DIFFICULTIES: Array<{ value: ExactDifficulty; label: string; index: number }> = [
    { value: 'easy', label: 'EZ', index: 0 },
    { value: 'normal', label: 'NM', index: 1 },
    { value: 'hard', label: 'HD', index: 2 },
    { value: 'expert', label: 'EX', index: 3 },
];

export function isGekisouGoal(kind: ExactGoalKind): boolean {
    return kind === 'battleLive' || kind === 'missionLive' || kind === 'arenaLive';
}

export function isPlayedLiveGoal(kind: ExactGoalKind): boolean {
    return kind !== 'power' && kind !== 'skip';
}

export function isEventMetricKind(kind: ExactMetricKind): boolean {
    return kind === 'eventPoints' || kind === 'challengePoints' || kind === 'eventItems';
}

/** 引擎 capabilities() 里我们关心的部分（容错解析，缺字段按不支持处理）。 */
export interface ExactSolverCapabilities {
    goals: string[];
    metrics: Record<string, string[]>;
    aggregations: Record<string, Record<string, string[]>>;
    frameRates: number[];
    crossSong: boolean;
    crossSongMean: boolean;
    songRules: boolean;
    resume: boolean;
    teamGrowth: boolean;
    arenaRules: boolean;
    arenaSections: boolean;
    gekisouRank: boolean;
    gekisouRangeRanks: boolean;
    minMissionMembers: boolean;
    minComboBonus: boolean;
    minJustWindow: boolean;
    justWindowCoverage: boolean;
    luckSampling: boolean;
    cumulativeTiming: boolean;
    patternPlay: boolean;
    accuracy: { great: boolean; good: boolean; bad: boolean; miss: boolean; just: boolean };
    eventItemRewards: boolean;
    combinedMetric: { maxLevels: number; maxTerms: number; maxWeight: number } | null;
    challengePointPriorities: string[];
    eventIds: Record<string, unknown>;
    raw: Record<string, unknown>;
}

export interface ExactCatalogEvent {
    id: number;
    name: string;
    startAt: string;
    endAt: string;
    displayEndAt: string;
    eventType: number;
    itemId: number;
}

export interface ExactCatalogMusic {
    id: number;
    /** 已确认有谱面的难度（来自合并后的 master + charts） */
    difficulties: ExactDifficulty[];
    hasLuck: boolean | null;
}

export interface ExactCatalogChallengeMusic {
    id: number;
    eventId: number;
    musicId: number;
    musicType?: number;
    missions?: [number, number, number];
}

export interface ExactCatalogTryMusic {
    id: number;
    eventId: number;
    musicId: number;
}

export interface ExactCatalogArenaMusic {
    id: number;
    musicId: number;
}

export interface ExactCatalogArenaRegulation {
    id: number;
    leagueId: number;
    musicType: number;
    missions: [number, number, number];
    startAt: string;
    endAt: string;
}

export interface ExactCatalog {
    eventIds: number[];
    events: ExactCatalogEvent[];
    musics: ExactCatalogMusic[];
    challengeMusics: ExactCatalogChallengeMusic[];
    tryMusics: ExactCatalogTryMusic[];
    arenaMusics: ExactCatalogArenaMusic[];
    arenaRegulations: ExactCatalogArenaRegulation[];
    eventItemRewards: Array<{ id: number; itemId: number; normal: boolean; challenge: boolean }>;
}

export interface ExactRuntimeDescriptor {
    status: 'available';
    line: 'intl' | 'jp';
    server: ServerKey;
    deckData: { url: string; sha256: string; bytes: number };
    masterOverlayUrl: string;
    chartsOverlayUrl: string;
    dataVersion: string | null;
    masterVersion: string | null;
    resolvedAt: number;
    publishedEngine: { model: { name?: string; version?: string; commit: string } | null } | null;
}

export interface ExactEngineRuntime {
    deckData: { url: string; sha256: string; bytes: number };
    wasm: { url: string; sha256: string; bytes: number };
    glue: { url: string; sha256: string; bytes: number };
    masterOverlayUrl: string | null;
    chartsOverlayUrl: string | null;
    model: { name: string; version: string; source: string; commit: string };
    publishedEngine: ExactRuntimeDescriptor['publishedEngine'];
    masterVersion: string | null;
    dataVersion: string | null;
}

export interface ExactPreparedRuntime {
    datasetId: string;
    initMs: number;
    capabilities: ExactSolverCapabilities;
    capabilitiesJson: string;
    catalog: ExactCatalog;
    engine: ExactEngineRuntime;
}

/** 组合指标的一个项（UI 里可逐个编辑）。 */
export interface ExactCombinedTermOption {
    kind: ExactCombinedTermKind;
    weight: number;
    threshold?: number;
    minFinalLife?: number;
}

/** 精确组卡的全部可选参数（UI 状态与请求构造之间的契约）。 */
export interface ExactOptions {
    goalKind: ExactGoalKind;
    metricKind: ExactMetricKind;
    difficulty: ExactDifficulty;
    musicId: number | null;
    /** 跨曲搜索：使用所选范围内、所选难度下有谱面的全部歌曲 */
    crossSong: boolean;
    /** 跨曲搜索模式：individual = 每首分别出 Top-K；mean = 一套共享编队最大化平均分（仅期望分） */
    multiSong: 'individual' | 'mean';
    /** 挑战 / 试炼曲目的 MasterChallengeMusic._id / MasterTryMusic._id */
    challengeMusicId: number | null;
    tryMusicId: number | null;
    /** 跳过演出的曲目来源 */
    skipSource: 'music' | 'challenge' | 'try';
    /** 挑战 / 试炼 / 活动指标选中的活动（挑战·试炼曲由曲目行决定） */
    eventId: number | null;
    /** 综合力：是否计入所选歌曲的属性/标签加成 */
    powerSong: boolean;
    /** 综合力：是否计入活动参数加成 */
    eventParameter: boolean;
    aggregation: ExactAggregation;

    // ---- 指标参数 ----
    threshold: number;
    minFinalLife: number;
    /** 消耗：自由/Battle/Mission 等为火（0..10）；挑战 live/skip 为 CP（200/400/800/1600） */
    consumption: number;
    challengePointPriority: '' | 'eventPointsFirst' | 'eventItemsFirst';
    combinedLevels: ExactCombinedTermOption[][];

    // ---- 演出 / 打法 ----
    playMode: ExactPlayMode;
    greatPercent: number;
    goodPercent: number;
    badPercent: number;
    missPercent: number;
    justPercent: number;
    missEvery: number;
    frameRate: ExactFrameRate;
    cumulativeTiming: ExactCumulativeTiming;

    // ---- Gekisou（Battle / Mission / Arena）----
    rank: number;
    useRangeRanks: boolean;
    ranks: [number, number, number];
    minComboBonus: number;
    justWindowMode: 'off' | 'steady' | 'partial';
    justWindowUnit: 'percent' | 'ms';
    justWindowPercent: number;
    justWindowMs: number;
    justWindowCoveragePercent: number;
    justWindowDurationSec: number;
    justWindowContinuousSec: number;
    baseJustWindowMs: number;
    luckSamplingManual: boolean;
    luckSamples: number;
    minMissionMembers: [number, number, number];

    // ---- Arena ----
    arenaCustom: boolean;
    arenaRegulationId: number | null;
    arenaBandId: number;
    arenaMusicType: number;
    arenaMissions: [number, number, number];
    arenaObjective: 'score' | 'sections';
    arenaMaxBaseLoss: number;

    // ---- 曲目规则覆盖（non-Power, non-Arena）----
    songRulesMusicType: number;
    songRulesMissions: [number, number, number];

    // ---- 房间（事件收益的多人 / 单人评定）----
    roomMode: '' | 'solo' | 'battle';
    roomPlayers: number;
    othersAverageScore: number | null;

    // ---- 约束 ----
    leader: number | null;
    includeMembers: number[];
    includeSnaps: number[];
    excludeMembers: number[];
    excludeSnaps: number[];
    noSnaps: boolean;

    // ---- 预算 ----
    k: number;
    timeLimitSec: number | null;
}

export function defaultExactOptions(): ExactOptions {
    return {
        goalKind: 'freeLive',
        metricKind: 'score',
        difficulty: 'expert',
        musicId: null,
        crossSong: false,
        multiSong: 'individual',
        challengeMusicId: null,
        tryMusicId: null,
        skipSource: 'music',
        eventId: null,
        powerSong: false,
        eventParameter: false,
        aggregation: 'expected',

        threshold: 1000000,
        minFinalLife: 1,
        consumption: 0,
        challengePointPriority: '',
        combinedLevels: [[{ kind: 'eventPoints', weight: 1 }]],

        playMode: 'accuracy',
        greatPercent: 0,
        goodPercent: 0,
        badPercent: 0,
        missPercent: 0,
        justPercent: 100,
        missEvery: 0,
        frameRate: 60,
        cumulativeTiming: 'nominal',

        rank: 1,
        useRangeRanks: false,
        ranks: [1, 1, 1],
        minComboBonus: 1,
        justWindowMode: 'off',
        justWindowUnit: 'percent',
        justWindowPercent: 0,
        justWindowMs: 0,
        justWindowCoveragePercent: 80,
        justWindowDurationSec: 0,
        justWindowContinuousSec: 0,
        baseJustWindowMs: 25,
        luckSamplingManual: false,
        luckSamples: 0,
        minMissionMembers: [0, 0, 0],

        arenaCustom: false,
        arenaRegulationId: null,
        arenaBandId: 1,
        arenaMusicType: 0,
        arenaMissions: [0, 0, 0],
        arenaObjective: 'score',
        arenaMaxBaseLoss: 0.03,

        songRulesMusicType: 0,
        songRulesMissions: [0, 0, 0],

        roomMode: '',
        roomPlayers: 5,
        othersAverageScore: null,

        leader: null,
        includeMembers: [],
        includeSnaps: [],
        excludeMembers: [],
        excludeSnaps: [],
        noSnaps: false,

        k: 5,
        timeLimitSec: 60,
    };
}

// ---------------------------------------------------------------- 回答

export interface ExactFraction {
    numerator: string;
    denominator: string;
}

export interface ExactInterval {
    lower: number;
    upper: number;
    exact: { lower: ExactFraction; upper: ExactFraction };
}

export interface ExactPayoffValue {
    score: number;
    exact: ExactFraction | null;
    interval: ExactInterval | null;
}

export interface ExactValue extends ExactPayoffValue {
    payoff: ExactPayoffValue | null;
}

export interface ExactOrderStat {
    score: number;
    order: number[];
}

export interface ExactTeamPair {
    member: number;
    snap: number | null;
}

export interface ExactTeamLevel {
    value: number;
    terms: number[];
}

export interface ExactTeamSongScore {
    song: { musicId: number; difficulty: string };
    power: number;
    mean: number;
    min: number;
    median: number;
    max: number;
}

export interface ExactEventRewardValue {
    score: number;
    exact: ExactFraction | null;
    interval: ExactInterval | null;
}

export interface ExactTeam {
    rank: number;
    rankCertified: boolean;
    song?: { musicId: number; difficulty: string };
    aggregate?: { kind: 'mean'; songs: ExactTeamSongScore[] };
    leader: ExactTeamPair;
    others: ExactTeamPair[];
    layout: { members: number[]; snaps: Array<number | null> };
    power: number;
    value: ExactValue | null;
    bonusPercent?: number;
    levels?: ExactTeamLevel[];
    orders: { count: number; min: ExactOrderStat; median: ExactOrderStat; max: ExactOrderStat } | null;
    bestOrder: ExactOrderStat | null;
    eventRewards?: Partial<Record<ExactEventRewardKind, ExactEventRewardValue>>;
}

export interface ExactIssue {
    path: string;
    code: string;
    message: string;
}

export interface ExactResult {
    phase: 'preprocess' | 'search' | 'proof' | 'done';
    coverage?: { covered: number; total: number; proven: number };
    elapsedMs: number | null;
    optimality: { proven: boolean; lowerBound: number | null; upperBound: number | null; fraction: number | null };
    teams: ExactTeam[];
    coversAllOwnedCards: boolean;
    metric: string;
    levels?: Array<Array<{ kind: string; weight: number }>>;
    aggregation: ExactAggregation;
    goalKind: string | null;
    exitReason: string | null;
    play?: { judged: number; misses: number } | null;
}

export interface ExactAnswer {
    final: boolean;
    status: 'ok' | 'incomplete' | 'invalid' | 'failed';
    missing: ExactIssue[];
    errors: ExactIssue[];
    result: ExactResult | null;
}

// ---------------------------------------------------------------- 养成评估

export type ExactGrowthAction =
    | 'level'
    | 'levelCap'
    | 'awake'
    | 'awakeCap'
    | 'rank'
    | 'rankCap'
    | 'liveSkillLevel'
    | 'liveSkillCap'
    | 'gekisouSkillLevel'
    | 'gekisouSkillCap'
    | 'full';

export interface ExactGrowthSnapshot {
    primary: number;
    score: number | null;
    power: number;
    lexVector?: string[];
    orders?: number;
}

export interface ExactGrowthScenario {
    slot: number;
    kind: 'member' | 'snap';
    cardId: number;
    action: ExactGrowthAction;
    target?: string;
    from: number | null;
    to: number | null;
    after: ExactGrowthSnapshot;
    primaryGain: number;
    scoreGain: number;
    powerGain: number;
}

export interface ExactGrowthReport {
    format: string;
    status: 'ok' | 'invalid' | 'incomplete';
    metricKind: string;
    baseline: ExactGrowthSnapshot | null;
    scenarios: ExactGrowthScenario[];
    cards: Array<{ slot: number; kind: 'member' | 'snap'; cardId: number; status: string }>;
    elapsedMs: number;
    message?: string;
}

export function emptyCapabilities(): ExactSolverCapabilities {
    return {
        goals: [],
        metrics: {},
        aggregations: {},
        frameRates: [],
        crossSong: false,
        crossSongMean: false,
        songRules: false,
        resume: false,
        teamGrowth: false,
        arenaRules: false,
        arenaSections: false,
        gekisouRank: false,
        gekisouRangeRanks: false,
        minMissionMembers: false,
        minComboBonus: false,
        minJustWindow: false,
        justWindowCoverage: false,
        luckSampling: false,
        cumulativeTiming: false,
        patternPlay: false,
        accuracy: { great: false, good: false, bad: false, miss: false, just: false },
        eventItemRewards: false,
        combinedMetric: null,
        challengePointPriorities: [],
        eventIds: {},
        raw: {},
    };
}
