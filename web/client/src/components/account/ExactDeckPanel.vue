<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, toRaw, watch } from 'vue';
import { gameAccountApi } from '@/api/gameAccount';
import { beginBackgroundTask, type BackgroundTaskHandle } from '@/stores/backgroundTasks';
import type { GameAccountCardsData, GameAccountItemsData, GameAccountSummary } from '@/types/api';
import { loadMasterBundle } from '@/accountPackage/master';
import { loadRecordDetail } from '@/accountPackage/deckDataCache';
import { masterLookups } from '@/accountPackage/analyze';
import { cardThumbUrl, supportThumbUrl } from '@/accountPackage/assets';
import { buildExactAccountJson } from '@/accountPackage/exactAccount';
import { buildExactRequest, CHALLENGE_POINT_COSTS, MAX_COMBINED_TERMS } from '@/accountPackage/exactRequest';
import { fractionText, parseExactAnswer, parseExactGrowth } from '@/accountPackage/exactAnswer';
import {
    getExactRuntime,
    parseCapabilities,
    prepareExactEngine,
    runExactGrowth,
    runExactRecommendation,
    stopExactJob,
} from '@/accountPackage/exactRuntime';
import {
    EXACT_DIFFICULTIES,
    EXACT_GOAL_LABELS,
    EXACT_GOAL_ORDER,
    EXACT_METRIC_LABELS,
    defaultExactOptions,
    isEventMetricKind,
    isGekisouGoal,
    isPlayedLiveGoal,
    type ExactAnswer,
    type ExactCatalog,
    type ExactCombinedTermOption,
    type ExactCombinedTermKind,
    type ExactEventRewardKind,
    type ExactGoalKind,
    type ExactGrowthAction,
    type ExactGrowthReport,
    type ExactMetricKind,
    type ExactOptions,
    type ExactPreparedRuntime,
    type ExactTeam,
} from '@/accountPackage/exactTypes';
import type { MasterBundle } from '@/accountPackage/types';
import BaseButton from '@/components/ui/BaseButton.vue';
import BaseField from '@/components/ui/BaseField.vue';

/**
 * 「精确搜索（ournotes-deck）」组卡面板。
 *
 * 全部计算都在浏览器里：专用 Worker 载入本站自带的 ournotes-deck WASM 引擎（StarMoe-org/ournotes-deck 源码
 * 构建），把账号记录换算成引擎的账号格式，按所选目标/指标/打法求出精确 Top-K 并给出证明状态。
 * 引擎能力覆盖：综合力、跳过、自由/Mission/Battle/Arena/挑战/试炼演出；分数/目标分/封顶分/分数与生命/
 * 活动点数/挑战点数/活动道具/组合指标；期望分与最大值聚合；Battle/Arena 激奏名次、JUST 窗口、LUCK 采样；
 * 跨曲（逐曲 / 共享编队均值）；固定队伍养成评估（evaluateGrowth）。
 */

const props = defineProps<{
    records: GameAccountSummary[];
    initialRecordId: number | null;
}>();
const emit = defineEmits<{
    (e: 'exit'): void;
    (e: 'record-change', id: number): void;
}>();

const recordId = ref<number | null>(props.initialRecordId ?? props.records[0]?.id ?? null);
const record = computed(() => props.records.find(r => r.id === recordId.value) ?? null);
const server = computed(() => record.value?.server ?? 'tw');

const bundle = shallowRef<MasterBundle | null>(null);
const detail = shallowRef<{ cards: GameAccountCardsData; items: GameAccountItemsData } | null>(null);
const lookups = computed(() => (bundle.value ? masterLookups(bundle.value) : null));

const engineState = ref<'loading' | 'ready' | 'error'>('loading');
const engineError = ref('');
const prepared = shallowRef<ExactPreparedRuntime | null>(null);
const dataNotes = ref<string[]>([]);
const assetError = ref('');

const options = ref<ExactOptions>(defaultExactOptions());
const tgwRank = ref(1);

const caps = computed(() => prepared.value?.capabilities ?? null);
const catalog = computed<ExactCatalog | null>(() => prepared.value?.catalog ?? null);
const events = computed(() => catalog.value?.events ?? []);
const isGekisou = computed(() => isGekisouGoal(options.value.goalKind));
const isLive = computed(() => isPlayedLiveGoal(options.value.goalKind));
const isArena = computed(() => options.value.goalKind === 'arenaLive');
const isPower = computed(() => options.value.goalKind === 'power');
const isSkip = computed(() => options.value.goalKind === 'skip');
const challengeRoute = computed(
    () =>
        options.value.goalKind === 'challengeLive' ||
        (options.value.goalKind === 'skip' && options.value.skipSource === 'challenge')
);
const tryRoute = computed(
    () => options.value.goalKind === 'tryLive' || (options.value.goalKind === 'skip' && options.value.skipSource === 'try')
);

const diffIndex = computed(() => EXACT_DIFFICULTIES.find(d => d.value === options.value.difficulty)?.index ?? 3);

const metricChoices = computed<ExactMetricKind[]>(() => {
    const g = options.value.goalKind;
    if (g === 'power') return [];
    const list: ExactMetricKind[] = [];
    const base = caps.value?.metrics[g] ?? [];
    for (const k of base) {
        if (['score', 'scoreAtLeast', 'cappedScore', 'scoreAndLife', 'eventPoints', 'challengePoints', 'eventItems'].includes(k)) {
            list.push(k as ExactMetricKind);
        }
    }
    if (caps.value?.combinedMetric) list.push('combined');
    return list;
});

const combinedTermKinds = computed<ExactCombinedTermKind[]>(() => {
    const g = options.value.goalKind;
    const base = caps.value?.metrics[g] ?? [];
    return (['score', 'scoreAtLeast', 'cappedScore', 'scoreAndLife', 'eventPoints', 'challengePoints', 'eventItems'] as ExactCombinedTermKind[]).filter(
        k => base.includes(k)
    );
});

const metricNeedsEvent = computed(() => {
    const kind = options.value.metricKind;
    if (isEventMetricKind(kind)) return true;
    if (kind === 'combined') {
        return options.value.combinedLevels.some(level =>
            level.some(t => t.kind === 'eventPoints' || t.kind === 'challengePoints' || t.kind === 'eventItems')
        );
    }
    return false;
});

const canMaximum = computed(() => {
    if (!isLive.value) return false;
    if (isArena.value && options.value.arenaCustom && options.value.arenaObjective === 'sections') return false;
    if (options.value.crossSong && options.value.multiSong === 'mean') return false;
    return !!caps.value?.aggregations.maximum?.[options.value.goalKind]?.includes(options.value.metricKind);
});

const cumulativeTimingAllowed = computed(
    () =>
        !isGekisou.value &&
        isLive.value &&
        options.value.metricKind === 'score' &&
        options.value.aggregation === 'maximum' &&
        caps.value?.cumulativeTiming === true
);

const crossSongAllowed = computed(
    () => !isPower.value && !isArena.value && !!options.value.goalKind && options.value.goalKind !== 'power'
);

const selectedEvent = computed(() => events.value.find(e => e.id === options.value.eventId) ?? null);

const challengeChoices = computed(() => {
    const rows = catalog.value?.challengeMusics ?? [];
    if (options.value.eventId === null) return rows;
    const filtered = rows.filter(r => r.eventId === options.value.eventId);
    return filtered;
});
const tryChoices = computed(() => {
    const rows = catalog.value?.tryMusics ?? [];
    if (options.value.eventId === null) return rows;
    return rows.filter(r => r.eventId === options.value.eventId);
});

const availableSongs = computed(() => {
    const cat = catalog.value;
    if (!cat) return [];
    const list = cat.musics.filter(m => m.difficulties.includes(options.value.difficulty));
    const lk = lookups.value;
    return [...list].sort((a, b) => {
        const ta = lk?.songTitle(a.id) || `#${a.id}`;
        const tb = lk?.songTitle(b.id) || `#${b.id}`;
        return ta.localeCompare(tb, 'zh-CN');
    });
});

const arenaRegulationChoices = computed(() => {
    const regs = catalog.value?.arenaRegulations ?? [];
    return [...regs].sort((a, b) => b.id - a.id);
});

const ownedMembers = computed(() => detail.value?.cards.members ?? []);
const ownedSupports = computed(() => detail.value?.cards.supports ?? []);

const metricNeedsConsumption = computed(() => metricNeedsEvent.value);
const consumptionIsChallenge = computed(
    () => options.value.goalKind === 'challengeLive' || (options.value.goalKind === 'skip' && options.value.skipSource === 'challenge')
);

const needsEventItemField = computed(() => {
    if (options.value.metricKind === 'eventItems' || options.value.challengePointPriority) return true;
    if (options.value.metricKind === 'combined') {
        return options.value.combinedLevels.some(l => l.some(t => t.kind === 'eventItems'));
    }
    return false;
});

const currentEventItemId = computed(() => selectedEvent.value?.itemId ?? 0);

// ---------------------------------------------------------------- 载入数据与引擎

function parseMasterDate(s: string): number {
    if (!s) return 0;
    const ms = Date.parse(s.replace(/\//g, '-').replace(' ', 'T') + '+09:00');
    return Number.isFinite(ms) ? ms : 0;
}

function pickDefaultEvent(goal: ExactGoalKind, prefer: 'challenge' | 'try' | null): number | null {
    const list = events.value;
    if (!list.length) return null;
    const now = Date.now();
    let pool = list;
    if (prefer === 'challenge') {
        const ids = new Set((catalog.value?.challengeMusics ?? []).map(r => r.eventId));
        const filtered = list.filter(e => ids.has(e.id));
        if (filtered.length) pool = filtered;
    } else if (prefer === 'try') {
        const ids = new Set((catalog.value?.tryMusics ?? []).map(r => r.eventId));
        const filtered = list.filter(e => ids.has(e.id));
        if (filtered.length) pool = filtered;
    }
    const active = pool.filter(e => {
        const s = parseMasterDate(e.startAt);
        const t = parseMasterDate(e.endAt);
        return s > 0 && t > 0 && now >= s && now < t;
    });
    if (active.length) return Math.max(...active.map(e => e.id));
    const started = pool.filter(e => parseMasterDate(e.startAt) > 0 && parseMasterDate(e.startAt) <= now);
    if (started.length) {
        started.sort((a, b) => parseMasterDate(b.startAt) - parseMasterDate(a.startAt));
        return started[0]!.id;
    }
    return pool[pool.length - 1]!.id;
}

function pickDefaultRegulation(): number | null {
    const regs = arenaRegulationChoices.value;
    if (!regs.length) return null;
    const now = Date.now();
    const active = regs.find(r => {
        const s = parseMasterDate(r.startAt);
        const t = parseMasterDate(r.endAt);
        return s > 0 && t > 0 && now >= s && now < t;
    });
    return (active ?? regs[0]).id;
}

function ensureSelections(): void {
    if (!prepared.value) return;
    const cat = prepared.value.catalog;
    const o = options.value;
    o.goalKind = EXACT_GOAL_ORDER.includes(o.goalKind) ? o.goalKind : 'freeLive';

    // 指标合法化
    if (o.goalKind === 'power') {
        // no metric
    } else {
        const choices = metricChoices.value;
        if (choices.length && !choices.includes(o.metricKind)) {
            o.metricKind = choices.includes('score') ? 'score' : choices[0]!;
        }
    }
    if (o.metricKind === 'combined') {
        const allowed = combinedTermKinds.value;
        if (!allowed.length) o.metricKind = 'score';
        else {
            if (!o.combinedLevels.length) o.combinedLevels = [[{ kind: allowed.includes('eventPoints') ? 'eventPoints' : allowed[0]!, weight: 1 }]];
            for (const level of o.combinedLevels) {
                for (const term of level) if (!allowed.includes(term.kind)) term.kind = allowed[0]!;
            }
        }
    }
    if (o.metricKind === 'combined' && metricNeedsEvent.value && o.eventId === null) {
        o.eventId = pickDefaultEvent(o.goalKind, null);
    }
    if (metricNeedsEvent.value && o.eventId === null) o.eventId = pickDefaultEvent(o.goalKind, null);
    if (o.eventId !== null && !events.value.some(e => e.id === o.eventId)) {
        o.eventId = pickDefaultEvent(o.goalKind, challengeRoute.value ? 'challenge' : tryRoute.value ? 'try' : null);
    }
    if (o.goalKind === 'power' && o.eventParameter && o.eventId === null) {
        o.eventId = pickDefaultEvent(o.goalKind, null);
    }

    // 挑战 / 试炼曲目
    if (challengeRoute.value) {
        if (!o.crossSong) {
            if (o.eventId === null || !(cat.challengeMusics ?? []).some(r => r.eventId === o.eventId)) {
                o.eventId = pickDefaultEvent(o.goalKind, 'challenge');
            }
            const rows = (cat.challengeMusics ?? []).filter(r => r.eventId === o.eventId);
            if (!rows.some(r => r.id === o.challengeMusicId)) o.challengeMusicId = rows[0]?.id ?? null;
            const row = rows.find(r => r.id === o.challengeMusicId);
            if (row) o.eventId = row.eventId;
        } else {
            if (o.eventId === null || !(cat.challengeMusics ?? []).some(r => r.eventId === o.eventId)) {
                o.eventId = pickDefaultEvent(o.goalKind, 'challenge');
            }
        }
    }
    if (tryRoute.value) {
        if (!o.crossSong) {
            if (o.eventId === null || !(cat.tryMusics ?? []).some(r => r.eventId === o.eventId)) {
                o.eventId = pickDefaultEvent(o.goalKind, 'try');
            }
            const rows = (cat.tryMusics ?? []).filter(r => r.eventId === o.eventId);
            if (!rows.some(r => r.id === o.tryMusicId)) o.tryMusicId = rows[0]?.id ?? null;
            const row = rows.find(r => r.id === o.tryMusicId);
            if (row) o.eventId = row.eventId;
        } else {
            if (o.eventId === null || !(cat.tryMusics ?? []).some(r => r.eventId === o.eventId)) {
                o.eventId = pickDefaultEvent(o.goalKind, 'try');
            }
        }
    }

    // 默认歌曲
    if (!isPower.value || o.powerSong) {
        const songs = availableSongs.value;
        if (songs.length && (o.musicId === null || !songs.some(s => s.id === o.musicId))) {
            o.musicId = songs[0]!.id;
        }
    }

    // Arena 默认联赛规则
    if (isArena.value && !o.arenaCustom) {
        const regs = catalog.value?.arenaRegulations ?? [];
        if (!regs.some(r => r.id === o.arenaRegulationId)) o.arenaRegulationId = pickDefaultRegulation();
    }

    const challengeConsume = o.goalKind === 'challengeLive' || (o.goalKind === 'skip' && o.skipSource === 'challenge');
    if (challengeConsume) {
        if (!(CHALLENGE_POINT_COSTS as readonly number[]).includes(Math.trunc(Number(o.consumption)))) o.consumption = 200;
    } else if (!Number.isFinite(Number(o.consumption)) || Number(o.consumption) < 0 || Number(o.consumption) > 10 || Math.trunc(Number(o.consumption)) !== Number(o.consumption)) {
        o.consumption = Math.min(10, Math.max(0, Math.trunc(Number(o.consumption) || 0)));
    }
    if (o.multiSong === 'mean') {
        const meanOk =
            o.crossSong &&
            o.goalKind !== 'skip' &&
            o.goalKind !== 'arenaLive' &&
            o.goalKind !== 'power' &&
            o.metricKind === 'score' &&
            o.aggregation === 'expected';
        if (!meanOk) o.multiSong = 'individual';
    }
    if (!canMaximum.value && o.aggregation === 'maximum') o.aggregation = 'expected';
    if (!cumulativeTimingAllowed.value && o.cumulativeTiming !== 'nominal') o.cumulativeTiming = 'nominal';
    if (o.playMode === 'pattern' && !caps.value?.patternPlay) o.playMode = 'accuracy';
    if (o.timeLimitSec !== null && (!Number.isFinite(o.timeLimitSec) || o.timeLimitSec <= 0)) o.timeLimitSec = null;
}

let loadToken = 0;
/** 引擎/数据载入登记的全局后台任务 */
let loadTask: BackgroundTaskHandle | null = null;

function finishLoadTask(task: BackgroundTaskHandle): void {
    task.done();
    if (loadTask === task) loadTask = null;
}

async function loadRecord(): Promise<void> {
    const r = record.value;
    const token = ++loadToken;
    engineState.value = 'loading';
    engineError.value = '';
    assetError.value = '';
    prepared.value = null;
    dataNotes.value = [];
    detail.value = null;
    bundle.value = null;
    loadTask?.done();
    loadTask = null;
    if (!r) {
        engineState.value = 'error';
        engineError.value = '没有可用的账号记录';
        return;
    }
    const task = beginBackgroundTask('精确组卡准备中', {
        kind: 'data',
        detail: '正在下载引擎、实时主数据与谱面数据…（首次约 12MB，之后复用；页面可继续操作）',
    });
    loadTask = task;
    tgwRank.value = r.tgwCardRank || 1;
    const targetServer = r.server;
    const engineTask = prepareExactEngine(targetServer)
        .then(async out => {
            if (token !== loadToken) return;
            if (out.status === 'ready') {
                const runtime = await getExactRuntime(targetServer);
                if (token !== loadToken) return;
                prepared.value = {
                    datasetId: out.datasetId,
                    initMs: out.initMs,
                    capabilities: parseCapabilities(out.capabilitiesJson),
                    capabilitiesJson: out.capabilitiesJson ?? '',
                    catalog: out.catalog,
                    engine: runtime,
                };
                engineState.value = 'ready';
                ensureSelections();
            } else {
                engineState.value = 'error';
                engineError.value = out.status === 'failed' ? out.message : '引擎初始化被停止';
            }
        })
        .catch(e => {
            if (token !== loadToken) return;
            engineState.value = 'error';
            engineError.value = e instanceof Error ? e.message : '引擎初始化失败';
        })
        .finally(() => finishLoadTask(task));
    try {
        const [b, d] = await Promise.all([loadMasterBundle(targetServer), loadRecordDetail(r.id, r.updatedAt)]);
        if (token !== loadToken) return;
        bundle.value = b;
        detail.value = d;
        ensureSelections();
    } catch (e) {
        if (token !== loadToken) return;
        assetError.value = e instanceof Error ? e.message : '读取账号卡库失败';
    }
    await engineTask;
}

onMounted(() => {
    void loadRecord();
});

function onRecordSelect(): void {
    const r = record.value;
    // 换记录时正在跑的搜索直接作废：停掉线程，并把令牌推进一位，丢弃它后续的回包
    if (running.value) {
        stopRun();
        runToken++;
        growthToken++;
    }
    if (r) emit('record-change', r.id);
    answer.value = null;
    answerRaw.value = null;
    progressAnswer.value = null;
    runError.value = '';
    lastUsed.value = null;
    void loadRecord();
}

onBeforeUnmount(() => {
    stopTicker();
    finishRunTask();
    loadTask?.done();
    if (loadTask) loadTask = null;
    stopExactJob();
});

// ---------------------------------------------------------------- 选项变化时保持选择合法

watch(
    () => options.value.goalKind,
    goal => {
        if (goal === 'power') {
            options.value.crossSong = false;
        } else if (!['freeLive', 'battleLive', 'missionLive', 'challengeLive', 'tryLive', 'arenaLive', 'skip'].includes(goal)) {
            options.value.goalKind = 'freeLive';
        }
        if (options.value.goalKind === 'arenaLive') options.value.crossSong = false;
        ensureSelections();
    }
);
watch(
    () => options.value.difficulty,
    () => ensureSelections()
);
watch(
    () => options.value.skipSource,
    () => ensureSelections()
);
watch(
    () => options.value.eventId,
    () => ensureSelections()
);
watch(
    () => [options.value.challengeMusicId, options.value.tryMusicId],
    () => {
        const o = options.value;
        if (challengeRoute.value && !o.crossSong) {
            const row = challengeChoices.value.find(r => r.id === o.challengeMusicId);
            if (row && row.eventId !== o.eventId) o.eventId = row.eventId;
        }
        if (tryRoute.value && !o.crossSong) {
            const row = tryChoices.value.find(r => r.id === o.tryMusicId);
            if (row && row.eventId !== o.eventId) o.eventId = row.eventId;
        }
    }
);
watch(
    () => options.value.metricKind,
    () => ensureSelections()
);
watch(
    () => options.value.arenaCustom,
    () => {
        if (!options.value.arenaCustom && options.value.arenaRegulationId === null) {
            options.value.arenaRegulationId = pickDefaultRegulation();
        }
    }
);
watch(
    () => prepared.value,
    () => ensureSelections()
);

// ---------------------------------------------------------------- 组合指标编辑

function addCombinedLevel(): void {
    const o = options.value;
    if (o.combinedLevels.length >= (caps.value?.combinedMetric?.maxLevels ?? 4)) return;
    const total = o.combinedLevels.reduce((n, l) => n + l.length, 0);
    if (total >= (caps.value?.combinedMetric?.maxTerms ?? MAX_COMBINED_TERMS)) return;
    const allowed = combinedTermKinds.value;
    o.combinedLevels.push([{ kind: allowed[0] ?? 'score', weight: 1 }]);
}
function removeCombinedLevel(index: number): void {
    if (options.value.combinedLevels.length <= 1) return;
    options.value.combinedLevels.splice(index, 1);
}
function addCombinedTerm(levelIndex: number): void {
    const o = options.value;
    const total = o.combinedLevels.reduce((n, l) => n + l.length, 0);
    if (total >= (caps.value?.combinedMetric?.maxTerms ?? MAX_COMBINED_TERMS)) return;
    const allowed = combinedTermKinds.value;
    o.combinedLevels[levelIndex]!.push({ kind: allowed[0] ?? 'score', weight: 1 });
}
function removeCombinedTerm(levelIndex: number, termIndex: number): void {
    const level = options.value.combinedLevels[levelIndex];
    if (!level || level.length <= 1) return;
    level.splice(termIndex, 1);
}
function onCombinedKindChange(term: ExactCombinedTermOption): void {
    if (term.kind === 'scoreAtLeast' || term.kind === 'cappedScore' || term.kind === 'scoreAndLife') {
        if (term.threshold === undefined) term.threshold = options.value.threshold;
    }
    if (term.kind === 'scoreAndLife' && term.minFinalLife === undefined) {
        term.minFinalLife = options.value.minFinalLife;
    }
}

// ---------------------------------------------------------------- 运行

const running = ref(false);
const runError = ref('');
const progressText = ref('');
const progressAnswer = ref<ExactAnswer | null>(null);
const answer = ref<ExactAnswer | null>(null);
const answerRaw = ref<string | null>(null);
const nowTick = ref(Date.now());
const runStartedAt = ref(0);
const elapsedText = computed(() => {
    if (!running.value) return '';
    const ms = Math.max(0, nowTick.value - runStartedAt.value);
    return `${(ms / 1000).toFixed(1)}s`;
});
let ticker: ReturnType<typeof setInterval> | undefined;
let revisionCounter = 0;
let runToken = 0;
let growthToken = 0;
/** 正在跑的搜索登记到全局后台任务提示里的那一条 */
let runTask: BackgroundTaskHandle | null = null;
/** 进度文案里的「已评估出 N 组」 */
let progressTeams = 0;
let lastRunTaskDetail = '';
/** 正在做开始前的准备（刷新引擎/构建输入），防止连点重复启动 */
let preparing = false;

interface LastUsed {
    options: ExactOptions;
    accountJson: string;
    requestText: string;
    accountNotes: string[];
    revision: number;
    server: typeof server.value;
}
const lastUsed = shallowRef<LastUsed | null>(null);

function runDetailText(): string {
    const base = `搜索中… ${elapsedText.value}`;
    return progressTeams > 0 ? `${base} · 已评估出 ${progressTeams} 组` : base;
}

function syncRunTaskDetail(force = false): void {
    if (!runTask) return;
    const text = runDetailText();
    if (!force && text === lastRunTaskDetail) return;
    lastRunTaskDetail = text;
    runTask.update({ detail: text });
}

function finishRunTask(): void {
    runTask?.done();
    runTask = null;
    lastRunTaskDetail = '';
}

function startTicker(): void {
    stopTicker();
    nowTick.value = Date.now();
    ticker = setInterval(() => {
        nowTick.value = Date.now();
        // 顺带刷新全局提示里的耗时（每 200ms 一次，但内容没变时不写入）
        syncRunTaskDetail();
    }, 200);
}
function stopTicker(): void {
    if (ticker !== undefined) {
        clearInterval(ticker);
        ticker = undefined;
    }
}

function cloneOptions(): ExactOptions {
    return JSON.parse(JSON.stringify(toRaw(options.value))) as ExactOptions;
}

async function startRun(reuse?: LastUsed, seedJson?: string): Promise<void> {
    const r = record.value;
    let eng = prepared.value;
    const d = detail.value;
    const b = bundle.value;
    if (running.value || preparing) return;
    if (!r) {
        runError.value = '请先选择账号记录';
        return;
    }
    if (!eng || engineState.value !== 'ready') {
        runError.value = engineState.value === 'loading' ? '引擎与数据还在载入，请稍候' : engineError.value || '引擎尚未就绪';
        return;
    }
    if (!d || !b) {
        runError.value = assetError.value || '账号卡库或主数据还没载入完成，请稍候';
        return;
    }
    // ★ 开始时拍快照：搜索在后台线程跑，用户可以在搜索期间继续改前台参数（下次生效），
    //   不会影响本次搜索的输入与结果标注。
    const runTgwRank = tgwRank.value;
    let snapshot: ExactOptions = reuse ? reuse.options : cloneOptions();
    let requestText: string;
    let accountJson: string;
    let accountNotes: string[];
    let revision: number;
    let runServer: typeof server.value;
    preparing = true;
    try {
        if (!reuse) {
            // 刷新会话级缓存（TTL 到期会重建 Worker / 重取上游发布）；数据集哈希变了就用新的重建账号输入。
            const fresh = await prepareExactEngine(r.server);
            if (fresh.status === 'failed') {
                runError.value = fresh.message;
                return;
            }
            if (fresh.status !== 'ready') return;
            if (!prepared.value || prepared.value.datasetId !== fresh.datasetId) {
                const runtime = await getExactRuntime(r.server);
                prepared.value = {
                    datasetId: fresh.datasetId,
                    initMs: fresh.initMs,
                    capabilities: parseCapabilities(fresh.capabilitiesJson),
                    capabilitiesJson: fresh.capabilitiesJson ?? '',
                    catalog: fresh.catalog,
                    engine: runtime,
                };
                engineState.value = 'ready';
                ensureSelections();
            }
            eng = prepared.value;
            if (!eng || record.value?.id !== r.id) {
                if (!eng) runError.value = '引擎尚未就绪';
                return;
            }
            snapshot = cloneOptions();
        }
        if (reuse) {
            snapshot = reuse.options;
            requestText = reuse.requestText;
            accountJson = reuse.accountJson;
            accountNotes = reuse.accountNotes;
            revision = reuse.revision;
            runServer = reuse.server;
        } else {
            const built = buildExactAccountJson({
                datasetId: eng.datasetId,
                server: r.server,
                recordId: r.id,
                updatedAt: r.updatedAt,
                tgwCardRank: runTgwRank,
                cards: d.cards,
                items: d.items,
                bundle: b,
            });
            accountJson = built.accountJson;
            accountNotes = built.notes;
            requestText = buildExactRequest(snapshot, { catalog: eng.catalog, nowMs: Date.now() });
            revision = ++revisionCounter;
            runServer = r.server;
        }
    } catch (e) {
        runError.value = e instanceof Error ? e.message : '参数校验失败';
        return;
    } finally {
        preparing = false;
    }

    const token = ++runToken;
    growthToken++;
    runError.value = '';
    answer.value = null;
    answerRaw.value = null;
    progressAnswer.value = null;
    growthOpen.value = null;
    growthReports.value = {};
    growthErrors.value = {};
    growthBusy.value = null;
    dataNotes.value = accountNotes;
    lastUsed.value = { options: snapshot, accountJson, requestText, accountNotes, revision, server: runServer };
    running.value = true;
    runStartedAt.value = Date.now();
    progressText.value = '正在启动引擎…';
    progressTeams = 0;
    finishRunTask();
    runTask = beginBackgroundTask('精确搜索进行中（后台线程）', {
        kind: 'search',
        detail: '正在启动引擎…（后台线程计算，页面可继续操作）',
        progress: null,
        cancel: stopRun,
        cancelLabel: '停止',
    });
    startTicker();
    try {
        const result = await runExactRecommendation({
            server: runServer,
            inputRevision: revision,
            accountJson: () => accountJson,
            requestJson: () => requestText,
            seedJson,
            progressIntervalMs: 250,
            onProgress: json => {
                if (token !== runToken) return;
                try {
                    const parsed = parseExactAnswer(json);
                    progressAnswer.value = parsed;
                    progressTeams = parsed.result?.teams.length ?? 0;
                    progressText.value = `搜索中… ${elapsedText.value} · 已评估出 ${progressTeams} 组`;
                    syncRunTaskDetail();
                } catch {
                    /* 忽略坏进度 */
                }
            },
        });
        if (token !== runToken) return;
        const outcome = result.outcome;
        if (outcome.status === 'failed') {
            runError.value = outcome.message;
        }
        if (outcome.resultJson) {
            try {
                answer.value = parseExactAnswer(outcome.resultJson);
                answerRaw.value = outcome.resultJson;
            } catch (e) {
                runError.value = runError.value || (e instanceof Error ? e.message : '解析引擎回答失败');
            }
        }
        if (answer.value?.status === 'ok' && !reuse) {
            if (r.tgwCardRank !== runTgwRank) {
                void gameAccountApi.patch(r.id, { tgwCardRank: runTgwRank }).catch(() => undefined);
            }
        }
    } catch (e) {
        if (token === runToken) runError.value = e instanceof Error ? e.message : '搜索失败';
    } finally {
        if (token === runToken) {
            running.value = false;
            progressText.value = '';
            stopTicker();
            finishRunTask();
        }
    }
}

function stopRun(): void {
    stopExactJob();
    running.value = false;
    progressText.value = '';
    stopTicker();
    finishRunTask();
}

function resumeRun(): void {
    if (!lastUsed.value || !answerRaw.value) return;
    void startRun(lastUsed.value, answerRaw.value);
}

// ---------------------------------------------------------------- 养成评估

const growthBusy = ref<number | null>(null);
const growthOpen = ref<number | null>(null);
const growthReports = ref<Record<number, ExactGrowthReport>>({});
const growthErrors = ref<Record<number, string>>({});

const ACTION_LABELS: Record<ExactGrowthAction, string> = {
    level: '升级',
    levelCap: '升到等级上限',
    awake: '特训',
    awakeCap: '特训到上限',
    rank: '觉醒',
    rankCap: '觉醒到上限',
    liveSkillLevel: '演出技能升级',
    liveSkillCap: '演出技能满级',
    gekisouSkillLevel: '激奏技能升级',
    gekisouSkillCap: '激奏技能满级',
    full: '满养成',
};

async function evaluateGrowth(teamIndex: number): Promise<void> {
    const meta = lastUsed.value;
    const eng = prepared.value;
    const r = record.value;
    const team = answer.value?.result?.teams[teamIndex];
    if (!meta || !eng || !r || !team) return;
    if (growthBusy.value !== null) return;
    const members = [team.leader.member, ...team.others.map(o => o.member)];
    const snaps = [team.leader.snap, ...team.others.map(o => o.snap)];
    const song =
        team.song ??
        (!meta.options.crossSong && meta.options.goalKind !== 'power' && meta.options.musicId !== null
            ? { musicId: meta.options.musicId, difficulty: meta.options.difficulty }
            : undefined);
    const aggregateSongs = team.aggregate?.songs.map(s => s.song);
    const teamJson = JSON.stringify({
        members,
        snaps,
        ...(song ? { song } : {}),
        ...(aggregateSongs && aggregateSongs.length ? { aggregateSongs } : {}),
    });
    const gToken = growthToken;
    growthBusy.value = teamIndex;
    growthOpen.value = teamIndex;
    const nextErrors = { ...growthErrors.value };
    delete nextErrors[teamIndex];
    growthErrors.value = nextErrors;
    try {
        const out = await runExactGrowth({
            server: meta.server,
            prepared: eng,
            inputRevision: meta.revision,
            accountJson: meta.accountJson,
            requestJson: meta.requestText,
            teamJson,
        });
        if (gToken !== growthToken) return;
        if (out.status === 'complete') {
            growthReports.value = { ...growthReports.value, [teamIndex]: parseExactGrowth(out.growthJson) };
        } else if (out.status === 'failed') {
            growthErrors.value = { ...growthErrors.value, [teamIndex]: out.message };
        }
    } catch (e) {
        if (gToken !== growthToken) return;
        growthErrors.value = { ...growthErrors.value, [teamIndex]: e instanceof Error ? e.message : '养成评估失败' };
    } finally {
        if (gToken === growthToken && growthBusy.value === teamIndex) growthBusy.value = null;
    }
}

function sortedGrowthScenarios(report: ExactGrowthReport) {
    return [...report.scenarios].sort((a, b) => b.primaryGain - a.primaryGain || b.powerGain - a.powerGain);
}

// ---------------------------------------------------------------- 展示辅助

function fmtNum(v: number | null | undefined, digits = 0): string {
    if (v === null || v === undefined || !Number.isFinite(v)) return '—';
    return v.toLocaleString('zh-CN', { maximumFractionDigits: digits });
}

function fmtValue(val: { score: number; exact?: { numerator: string; denominator: string } | null; interval?: { lower: number; upper: number } | null } | null | undefined): string {
    if (!val) return '—';
    if (val.interval) return `${fmtNum(val.interval.lower, 2)} ~ ${fmtNum(val.interval.upper, 2)}`;
    if (val.exact) return fractionText(val.exact, 2);
    return fmtNum(val.score, 2);
}

function payoffPercentText(val: { score: number; exact?: { numerator: string; denominator: string } | null; interval?: { lower: number; upper: number } | null } | null | undefined): string {
    if (!val) return '—';
    if (val.interval) return `${(val.interval.lower * 100).toFixed(2)}% ~ ${(val.interval.upper * 100).toFixed(2)}%`;
    if (val.exact) {
        const n = Number(val.exact.numerator);
        const d = Number(val.exact.denominator);
        if (Number.isFinite(n) && Number.isFinite(d) && d !== 0) return `${((n / d) * 100).toFixed(2)}%`;
        return `${val.exact.numerator}/${val.exact.denominator}`;
    }
    return `${(val.score * 100).toFixed(2)}%`;
}

function activeOpts(): ExactOptions {
    return lastUsed.value?.options ?? options.value;
}

function isProbabilityMetric(): boolean {
    const m = activeOpts().metricKind;
    return m === 'scoreAtLeast' || m === 'scoreAndLife';
}

function teamMainValueText(team: ExactTeam): string {
    const o = activeOpts();
    const m = o.metricKind;
    if (o.goalKind === 'power' || m === 'score') return fmtValue(team.value);
    const payoff = team.value?.payoff;
    if (!payoff) return fmtValue(team.value);
    if (m === 'scoreAtLeast' || m === 'scoreAndLife') return payoffPercentText(payoff);
    return fmtValue(payoff);
}

function teamSecondaryText(team: ExactTeam): string | null {
    const o = activeOpts();
    const m = o.metricKind;
    if (o.goalKind === 'power' || m === 'score' || !team.value) return null;
    return `出分 ${fmtValue(team.value)}`;
}

const METRIC_VALUE_LABELS: Record<string, string> = {
    scoreAtLeast: '达标概率',
    cappedScore: '封顶分期望',
    scoreAndLife: '达标且存活概率',
    eventPoints: '期望活动点数',
    challengePoints: '期望挑战点数',
    eventItems: '期望活动道具',
    combined: '组合指标首层值',
};

function teamMetricLabel(): string {
    const o = activeOpts();
    const m = o.metricKind;
    if (o.goalKind === 'power') return '综合力';
    return METRIC_VALUE_LABELS[m] ?? '结算分数';
}

function currentMetricLabel(): string {
    return EXACT_METRIC_LABELS[activeOpts().metricKind];
}

function songTitle(id: number): string {
    return lookups.value?.songTitle(id) || `曲 ${id}`;
}
function diffLabel(d: string): string {
    return EXACT_DIFFICULTIES.find(x => x.value === d)?.label ?? d;
}
function songOptionLabel(id: number, diff?: string): string {
    const d = (diff ?? options.value.difficulty) as ExactOptions['difficulty'];
    const idx = EXACT_DIFFICULTIES.find(dd => dd.value === d)?.index ?? 3;
    const level = lookups.value?.songLevels(id)?.[idx] ?? 0;
    return `${songTitle(id)}${level ? `（${diffLabel(d)} ${level}）` : ''}`;
}
function difficultyLevel(id: number): number {
    return lookups.value?.songLevels(id)?.[diffIndex.value] ?? 0;
}

function memberOptionLabel(entry: [number, number, number, number, number, number]): string {
    const name = lookups.value?.cardName(entry[0]) || `#${entry[0]}`;
    return `${name} · Lv.${entry[1]}（#${entry[0]}）`;
}
function supportOptionLabel(entry: [number, number, number]): string {
    const name = lookups.value?.supportName(entry[0]) || `#${entry[0]}`;
    return `${name} · Lv.${entry[1]}（#${entry[0]}）`;
}

function memberName(id: number): string {
    return lookups.value?.cardName(id) || `卡 #${id}`;
}
function snapName(id: number): string {
    return lookups.value?.supportName(id) || `留影 #${id}`;
}

const LEADER_SLOT = 2;

function teamSlots(team: ExactTeam): Array<{ slot: number; member: number; snap: number | null }> {
    return team.layout.members.map((member, slot) => ({ slot, member, snap: team.layout.snaps[slot] ?? null }));
}

function eventLabel(id: number): string {
    const ev = events.value.find(e => e.id === id);
    if (!ev) return `活动 #${id}`;
    return `#${ev.id} ${ev.name}${ev.startAt ? `（${ev.startAt} ~ ${ev.endAt}）` : ''}`;
}
function challengeLabel(id: number): string {
    const row = catalog.value?.challengeMusics.find(r => r.id === id);
    return row ? `#${row.id} · ${songOptionLabel(row.musicId)}` : `挑战曲 #${id}`;
}
function tryLabel(id: number): string {
    const row = catalog.value?.tryMusics.find(r => r.id === id);
    return row ? `#${row.id} · ${songOptionLabel(row.musicId)}` : `试炼曲 #${id}`;
}
function regulationLabel(id: number): string {
    const r = catalog.value?.arenaRegulations.find(x => x.id === id);
    if (!r) return `规则 #${id}`;
    const missions = r.missions.map(m => (m === 0 ? '随曲' : m === 1 ? 'COMBO' : m === 2 ? 'LUCK' : 'JUST')).join('/');
    return `#${r.id} · 联赛 ${r.leagueId} · 任务 ${missions} · 类型 ${r.musicType}${r.startAt ? ` · ${r.startAt} ~ ${r.endAt}` : ''}`;
}

function eventRewardEntries(team: ExactTeam): Array<{ key: ExactEventRewardKind; label: string; value: string }> {
    if (!team.eventRewards) return [];
    const labels: Record<ExactEventRewardKind, string> = { challengePoints: '期望 CP', eventPoints: '期望 PT', eventItems: '期望活动道具' };
    const out: Array<{ key: ExactEventRewardKind; label: string; value: string }> = [];
    for (const key of ['challengePoints', 'eventPoints', 'eventItems'] as ExactEventRewardKind[]) {
        const v = team.eventRewards[key];
        if (v) out.push({ key, label: labels[key], value: fmtValue(v) });
    }
    return out;
}

function combinedTermLabel(levelIndex: number, termIndex: number): string {
    const levels = lastUsed.value?.options.combinedLevels ?? options.value.combinedLevels;
    const term = levels[levelIndex]?.[termIndex];
    if (!term) return `项 ${termIndex + 1}`;
    return `${EXACT_METRIC_LABELS[term.kind]} × ${term.weight}`;
}

function issueLine(issue: { path: string; message: string }): string {
    return issue.path ? `${issue.path}：${issue.message}` : issue.message;
}

function statusLabel(ans: ExactAnswer): string {
    if (ans.status === 'ok') return ans.result?.optimality.proven ? '已证明最优' : '未证明最优（结果合法且数值精确，但不保证排名）';
    if (ans.status === 'incomplete') return '账号数据不完整（缺少引擎需要的字段）';
    if (ans.status === 'invalid') return '输入不合法';
    return '计算失败';
}

function growthSnapshotText(s: { primary: number; power: number; score: number | null } | null): string {
    if (!s) return '—';
    return `主指标 ${fmtNum(s.primary, 2)} · 综合力 ${fmtNum(s.power)}${s.score !== null ? ` · 出分 ${fmtNum(s.score, 2)}` : ''}`;
}

function growthGainText(v: number): string {
    const s = fmtNum(v, 2);
    return v > 0 ? `+${s}` : s;
}

const activeOptions = computed(() => lastUsed.value?.options ?? options.value);
const metricNeedsTarget = computed(
    () =>
        options.value.metricKind === 'scoreAtLeast' ||
        options.value.metricKind === 'cappedScore' ||
        options.value.metricKind === 'scoreAndLife'
);

const hasMetricParams = computed(
    () =>
        options.value.goalKind !== 'power' &&
        (options.value.metricKind === 'scoreAtLeast' ||
            options.value.metricKind === 'cappedScore' ||
            options.value.metricKind === 'scoreAndLife' ||
            options.value.metricKind === 'combined' ||
            options.value.metricKind === 'challengePoints' ||
            metricNeedsEvent.value)
);

const eventItemAvailable = computed(() => currentEventItemId.value > 0);

const canResume = computed(
    () =>
        !!answer.value &&
        answer.value.status === 'ok' &&
        !!answer.value.result &&
        !answer.value.result.optimality.proven &&
        !!answerRaw.value &&
        !!lastUsed.value
);

const resultMetricKind = computed(() => {
    const a = answer.value;
    if (!a?.result) return null;
    return a.result.metric;
});
</script>

<template>
    <div class="exact-panel">
        <section class="card exact-head">
            <div class="head-row">
                <div>
                    <h2 class="card-title">精确搜索（ournotes-deck）</h2>
                    <p class="xs muted">
                        引擎为 <b>StarMoe-org/ournotes-deck</b>（MIT OR Apache-2.0）编译的 WebAssembly，所有计算都在你的浏览器里完成；
                        支持综合力 / 跳过 / 自由 / Mission / Battle / Arena / 挑战 / 试炼演出与全部指标，并按引擎模型给出精确 Top-K 与证明状态。
                    </p>
                </div>
                <BaseButton size="sm" variant="ghost" @click="emit('exit')">切换到常规组卡</BaseButton>
            </div>
            <div class="row-wrap">
                <BaseField label="账号记录" hint="使用这条记录里的卡库、道具与 T.G.W 等级">
                    <select v-model.number="recordId" @change="onRecordSelect">
                        <option v-for="r in props.records" :key="r.id" :value="r.id">
                            {{ r.label || r.playerName || `记录 ${r.id}` }} · {{ r.server }}
                        </option>
                    </select>
                </BaseField>
                <BaseField label="T.G.W CARD 等级" hint="1~21；记录里没存这个值，按 1 级 = 无加成；改完搜索时自动存回记录">
                    <input v-model.number="tgwRank" type="number" min="1" max="21" step="1" />
                </BaseField>
            </div>
            <div class="engine-state" :class="engineState">
                <template v-if="engineState === 'loading'">
                    正在载入引擎、实时主数据与谱面数据…（首次会下载约 12MB 的引擎与数据，之后复用）
                </template>
                <template v-else-if="engineState === 'error'">
                    <span class="bad">引擎载入失败：{{ engineError }}</span>
                    <BaseButton size="sm" @click="loadRecord">重试</BaseButton>
                </template>
                <template v-else-if="prepared">
                    <span class="ok">引擎就绪</span>
                    <span class="xs muted">
                        模型 <code>{{ prepared.engine.model.version }}</code>（{{ prepared.engine.model.commit.slice(0, 10) }}）·
                        数据集 <code>{{ prepared.datasetId.slice(0, 12) }}…</code> ·
                        主数据版本 <code>{{ prepared.engine.masterVersion || '未知' }}</code> ·
                        初始化 {{ prepared.initMs.toFixed(0) }}ms ·
                        曲目 {{ prepared.catalog.musics.length }} 首 · 活动 {{ prepared.catalog.events.length }} 个 ·
                        挑战曲 {{ prepared.catalog.challengeMusics.length }} · 试炼曲 {{ prepared.catalog.tryMusics.length }} ·
                        Arena 规则 {{ prepared.catalog.arenaRegulations.length }}
                    </span>
                </template>
            </div>
            <p v-if="assetError" class="error">读取账号卡库 / 主数据失败：{{ assetError }}</p>
            <ul v-if="dataNotes.length" class="notes-list xs">
                <li v-for="(n, i) in dataNotes" :key="i">{{ n }}</li>
            </ul>
        </section>

        <section class="card exact-options">
            <h3 class="sub-title">目标与指标</h3>
            <div class="row-wrap">
                <BaseField label="目标（场景）" hint="场景决定看哪些谱面、是否启用激奏（Gekisou）与活动加成">
                    <select v-model="options.goalKind">
                        <option v-for="g in EXACT_GOAL_ORDER" :key="g" :value="g" :disabled="!!caps && !caps.goals.includes(g)">
                            {{ EXACT_GOAL_LABELS[g] }}{{ caps && !caps.goals.includes(g) ? '（当前引擎不支持）' : '' }}
                        </option>
                    </select>
                </BaseField>
                <BaseField v-if="options.goalKind !== 'power'" label="指标" hint="排名所优化的量；分数之外的指标会按期望结算">
                    <select v-model="options.metricKind">
                        <option v-for="m in metricChoices" :key="m" :value="m">{{ EXACT_METRIC_LABELS[m] }}</option>
                    </select>
                </BaseField>
                <BaseField v-if="isLive" label="聚合方式" hint="expected = 120 种等概率演出顺序的平均；maximum = 120 种顺序中最好的一种">
                    <select v-model="options.aggregation">
                        <option value="expected">期望（120 种演出顺序平均）</option>
                        <option value="maximum" :disabled="!canMaximum">最大值（最好的演出顺序）</option>
                    </select>
                </BaseField>
                <BaseField label="返回队伍数 K" hint="1~100，默认 5">
                    <input v-model.number="options.k" type="number" min="1" max="100" step="1" />
                </BaseField>
                <BaseField label="时间上限" hint="到达上限会返回当前结果并标为「未证明」；可选「不限」直到证明最优">
                    <select v-model="options.timeLimitSec">
                        <option :value="10">10 秒</option>
                        <option :value="30">30 秒</option>
                        <option :value="60">60 秒</option>
                        <option :value="120">120 秒</option>
                        <option :value="300">300 秒</option>
                        <option :value="null">不限（直到证明最优）</option>
                    </select>
                </BaseField>
            </div>

            <h3 class="sub-title">歌曲与难度</h3>
            <div class="row-wrap">
                <BaseField label="谱面难度" hint="跨曲搜索时所有曲目都用这个难度">
                    <select v-model="options.difficulty">
                        <option v-for="d in EXACT_DIFFICULTIES" :key="d.value" :value="d.value">{{ d.label }}</option>
                    </select>
                </BaseField>

                <template v-if="options.goalKind === 'power'">
                    <BaseField as="div" label="综合力口径">
                        <label class="check-line">
                            <input v-model="options.powerSong" type="checkbox" />
                            <span>计入所选歌曲的属性 / 标签加成</span>
                        </label>
                        <label class="check-line">
                            <input v-model="options.eventParameter" type="checkbox" />
                            <span>计入活动参数加成（需要选择活动）</span>
                        </label>
                    </BaseField>
                    <BaseField v-if="options.powerSong" label="歌曲">
                        <select v-model.number="options.musicId">
                            <option v-for="m in availableSongs" :key="m.id" :value="m.id">{{ songOptionLabel(m.id) }}</option>
                        </select>
                    </BaseField>
                    <BaseField v-if="options.eventParameter" label="活动" hint="计入该活动的活动参数加成">
                        <select v-model.number="options.eventId">
                            <option :value="null">不使用活动加成</option>
                            <option v-for="e in events" :key="e.id" :value="e.id">{{ eventLabel(e.id) }}</option>
                        </select>
                    </BaseField>
                </template>

                <template v-else>
                    <BaseField v-if="isSkip" label="跳过曲目来源" hint="普通曲 / 活动挑战曲 / 活动试炼曲">
                        <select v-model="options.skipSource">
                            <option value="music">普通曲</option>
                            <option value="challenge" :disabled="!prepared?.catalog.challengeMusics.length">活动挑战曲</option>
                            <option value="try" :disabled="!prepared?.catalog.tryMusics.length">活动试炼曲</option>
                        </select>
                    </BaseField>

                    <BaseField v-if="challengeRoute || tryRoute || metricNeedsEvent || (options.goalKind === 'challengeLive' || options.goalKind === 'tryLive')" label="活动">
                        <select v-model.number="options.eventId">
                            <option :value="null">请选择活动</option>
                            <option v-for="e in events" :key="e.id" :value="e.id">{{ eventLabel(e.id) }}</option>
                        </select>
                    </BaseField>

                    <template v-if="challengeRoute">
                        <BaseField v-if="!options.crossSong" label="挑战曲" hint="MasterChallengeMusic 条目；挑战 Live 的场景会读它的属性与活动参数">
                            <select v-model.number="options.challengeMusicId">
                                <option v-for="r in challengeChoices" :key="r.id" :value="r.id">{{ challengeLabel(r.id) }}</option>
                            </select>
                        </BaseField>
                        <BaseField v-else as="div" label="跨曲范围">
                            <span class="xs muted">所选活动下的全部挑战曲（{{ challengeChoices.length }} 首）</span>
                        </BaseField>
                    </template>

                    <template v-if="tryRoute">
                        <BaseField v-if="!options.crossSong" label="试炼曲">
                            <select v-model.number="options.tryMusicId">
                                <option v-for="r in tryChoices" :key="r.id" :value="r.id">{{ tryLabel(r.id) }}</option>
                            </select>
                        </BaseField>
                        <BaseField v-else as="div" label="跨曲范围">
                            <span class="xs muted">所选活动下的全部试炼曲（{{ tryChoices.length }} 首）</span>
                        </BaseField>
                    </template>

                    <template v-if="isArena">
                        <BaseField label="Arena 规则来源" hint="使用主数据里的联赛规则（MasterArenaLeagueRegulation），或自定义乐队/曲目类型/任务">
                            <select v-model="options.arenaCustom">
                                <option :value="false">联赛规则（arenaLeagueRegulationId）</option>
                                <option :value="true">自定义规则（goal.arena）</option>
                            </select>
                        </BaseField>
                        <BaseField v-if="!options.arenaCustom" label="Arena 联赛规则">
                            <select v-model.number="options.arenaRegulationId">
                                <option v-for="r in arenaRegulationChoices" :key="r.id" :value="r.id">{{ regulationLabel(r.id) }}</option>
                            </select>
                        </BaseField>
                        <template v-else>
                            <BaseField label="Arena 乐队" hint="1~5；Arena 编队只能用该乐队的成员卡">
                                <select v-model.number="options.arenaBandId">
                                    <option v-for="b in [1, 2, 3, 4, 5]" :key="b" :value="b">乐队 {{ b }}</option>
                                </select>
                            </BaseField>
                            <BaseField label="曲目类型覆盖" hint="0 = 按曲目自身；1~5 = 指定属性；99 = 无属性">
                                <select v-model.number="options.arenaMusicType">
                                    <option :value="0">按曲目自身</option>
                                    <option v-for="t in [1, 2, 3, 4, 5]" :key="t" :value="t">属性 {{ t }}</option>
                                    <option :value="99">99（无属性）</option>
                                </select>
                            </BaseField>
                            <BaseField as="div" label="Arena 三段任务覆盖" hint="每段 0 = 随曲，1 = COMBO，2 = LUCK，3 = JUST">
                                <div class="triple-inputs">
                                    <select v-for="i in 3" :key="i" v-model.number="options.arenaMissions[i - 1]">
                                        <option v-for="v in [0, 1, 2, 3]" :key="v" :value="v">{{ v }}</option>
                                    </select>
                                </div>
                            </BaseField>
                            <BaseField v-if="caps?.arenaSections" label="Arena 目标">
                                <select v-model="options.arenaObjective">
                                    <option value="score">按分数（score）</option>
                                    <option value="sections">按分段胜场（sections）</option>
                                </select>
                            </BaseField>
                            <BaseField v-if="options.arenaObjective === 'sections'" label="允许基础分损失 maxBaseLoss" hint="0~1，默认 0.03">
                                <input v-model.number="options.arenaMaxBaseLoss" type="number" min="0" max="1" step="0.01" />
                            </BaseField>
                        </template>
                    </template>

                    <template v-if="!isArena && !challengeRoute && !tryRoute">
                        <BaseField v-if="crossSongAllowed" as="div" label="跨曲搜索">
                            <label class="check-line">
                                <input v-model="options.crossSong" type="checkbox" />
                                <span>对该难度下全部可用谱面搜索（逐曲结果）</span>
                            </label>
                        </BaseField>
                        <BaseField v-if="!options.crossSong || !isSkip" label="歌曲">
                            <select v-model.number="options.musicId">
                                <option v-for="m in availableSongs" :key="m.id" :value="m.id">{{ songOptionLabel(m.id) }}</option>
                            </select>
                        </BaseField>
                        <BaseField v-if="options.crossSong" label="跨曲模式">
                            <select v-model="options.multiSong">
                                <option value="individual">逐曲分别给出 Top-K（每队绑定一首歌）</option>
                                <option
                                    value="mean"
                                    :disabled="!caps?.crossSongMean || options.metricKind !== 'score' || options.aggregation !== 'expected' || isSkip || options.goalKind === 'arenaLive'"
                                >
                                    共享编队：一套队伍最大化平均分（仅期望分 + 分数指标）
                                </option>
                            </select>
                        </BaseField>
                    </template>

                    <template v-if="challengeRoute || tryRoute">
                        <BaseField v-if="crossSongAllowed" as="div" label="跨曲搜索">
                            <label class="check-line">
                                <input v-model="options.crossSong" type="checkbox" />
                                <span>对所选活动下的全部{{ challengeRoute ? '挑战曲' : '试炼曲' }}搜索</span>
                            </label>
                        </BaseField>
                        <BaseField v-if="options.crossSong && !isSkip" label="跨曲模式">
                            <select v-model="options.multiSong">
                                <option value="individual">逐曲分别给出 Top-K</option>
                                <option
                                    value="mean"
                                    :disabled="!caps?.crossSongMean || options.metricKind !== 'score' || options.aggregation !== 'expected'"
                                >
                                    共享编队：一套队伍最大化平均分
                                </option>
                            </select>
                        </BaseField>
                    </template>
                </template>
            </div>

            <template v-if="options.goalKind !== 'power'">
                <template v-if="hasMetricParams">
                <h3 class="sub-title">指标参数</h3>
                <div class="row-wrap">
                    <BaseField
                        v-if="metricNeedsTarget"
                        :label="options.metricKind === 'cappedScore' ? '分数上限 t' : '目标分 t'"
                        hint="整数；用于目标分 / 封顶分 / 分数与生命指标"
                    >
                        <input v-model.number="options.threshold" type="number" min="1" step="1" />
                    </BaseField>
                    <BaseField v-if="options.metricKind === 'scoreAndLife'" label="最低结算生命" hint="整数，至少 1">
                        <input v-model.number="options.minFinalLife" type="number" min="1" step="1" />
                    </BaseField>

                    <BaseField
                        v-if="metricNeedsConsumption"
                        :label="consumptionIsChallenge ? '消耗 CP' : '消耗（火 / Boost）'"
                        :hint="consumptionIsChallenge ? '挑战演出 / 挑战曲跳过消耗的挑战点数' : '0~10 火（倍率按主数据的加成表）'"
                    >
                        <select v-if="consumptionIsChallenge" v-model.number="options.consumption">
                            <option v-for="cp in CHALLENGE_POINT_COSTS" :key="cp" :value="cp">{{ cp }} CP</option>
                        </select>
                        <select v-else v-model.number="options.consumption">
                            <option v-for="b in 11" :key="b" :value="b - 1">{{ b - 1 }} 火（consumption={{ b - 1 }}）</option>
                        </select>
                    </BaseField>

                    <BaseField v-if="options.metricKind === 'challengePoints'" label="同点数次级优先级" hint="先比挑战点数；同 CP 时按所选顺序比较活动点数与活动道具">
                        <select v-model="options.challengePointPriority">
                            <option value="">不使用（只按 CP，并列按综合力与规范顺序）</option>
                            <option value="eventPointsFirst">同 CP 先比活动点数，再比活动道具</option>
                            <option value="eventItemsFirst">同 CP 先比活动道具，再比活动点数</option>
                        </select>
                    </BaseField>

                    <BaseField v-if="needsEventItemField" as="div" label="活动道具（resourceId）">
                        <span class="xs" :class="eventItemAvailable ? 'muted' : 'warn-text'">
                            {{ eventItemAvailable ? `活动 #${selectedEvent?.id} 的道具 id = ${currentEventItemId}` : '所选活动没有活动道具（_eventItemId 为空）' }}
                        </span>
                    </BaseField>

                    <template v-if="metricNeedsEvent && (options.goalKind === 'battleLive' || options.goalKind === 'arenaLive' || options.goalKind === 'freeLive')">
                        <BaseField label="房间等级模式" hint="活动点数 / 道具按单人或多人房间评定">
                            <select v-model="options.roomMode">
                                <option value="">默认（Battle/Arena = 多人；自由 = 单人）</option>
                                <option value="solo">单人（Solo 评级）</option>
                                <option value="battle">多人房间（Battle 评级）</option>
                            </select>
                        </BaseField>
                        <BaseField v-if="options.roomMode === 'battle' || (options.roomMode === '' && (options.goalKind === 'battleLive' || options.goalKind === 'arenaLive'))" label="房间人数" hint="1~5">
                            <select v-model.number="options.roomPlayers">
                                <option v-for="p in [1, 2, 3, 4, 5]" :key="p" :value="p">{{ p }} 人</option>
                            </select>
                        </BaseField>
                        <BaseField
                            v-if="options.roomMode === 'battle' || (options.roomMode === '' && (options.goalKind === 'battleLive' || options.goalKind === 'arenaLive'))"
                            label="其他玩家平均分"
                            hint="留空 = 与自己分数相同；填 0 表示其他玩家 0 分"
                        >
                            <input v-model.number="options.othersAverageScore" type="number" min="0" step="1" placeholder="留空 = 同分" />
                        </BaseField>
                    </template>
                </div>
                </template>

                <div v-if="options.metricKind === 'combined'" class="combined-editor">
                    <p class="xs muted">
                        组合指标按「层」做词典序比较：先比第 1 层的加权和；第 1 层完全相等再比第 2 层，依此类推。
                        每层是若干「指标 × 整数权重」的和；权重之比表达兑换率（如 PT 权重 2、CP 权重 35 表示 1 CP = 17.5 PT）。
                        最多 {{ caps?.combinedMetric?.maxLevels ?? 4 }} 层、共 {{ caps?.combinedMetric?.maxTerms ?? MAX_COMBINED_TERMS }} 个指标项。
                    </p>
                    <div v-for="(level, li) in options.combinedLevels" :key="li" class="combined-level">
                        <div class="combined-level-head">
                            <b>第 {{ li + 1 }} 层</b>
                            <BaseButton size="sm" variant="ghost" :disabled="options.combinedLevels.length <= 1" @click="removeCombinedLevel(li)">删除该层</BaseButton>
                            <BaseButton size="sm" @click="addCombinedTerm(li)">添加指标项</BaseButton>
                        </div>
                        <div v-for="(term, ti) in level" :key="ti" class="combined-term">
                            <select v-model="term.kind" @change="onCombinedKindChange(term)">
                                <option v-for="k in combinedTermKinds" :key="k" :value="k">{{ EXACT_METRIC_LABELS[k] }}</option>
                            </select>
                            <label class="inline-label">
                                权重
                                <input v-model.number="term.weight" type="number" min="1" max="1000000000" step="1" />
                            </label>
                            <label
                                v-if="term.kind === 'scoreAtLeast' || term.kind === 'cappedScore' || term.kind === 'scoreAndLife'"
                                class="inline-label"
                            >
                                目标分
                                <input v-model.number="term.threshold" type="number" min="1" step="1" />
                            </label>
                            <label v-if="term.kind === 'scoreAndLife'" class="inline-label">
                                最低生命
                                <input v-model.number="term.minFinalLife" type="number" min="1" step="1" />
                            </label>
                            <BaseButton size="sm" variant="ghost" :disabled="level.length <= 1" @click="removeCombinedTerm(li, ti)">移除</BaseButton>
                        </div>
                    </div>
                    <BaseButton size="sm" @click="addCombinedLevel">添加一层</BaseButton>
                </div>
            </template>

            <template v-if="isLive">
                <h3 class="sub-title">打法与判定</h3>
                <div class="row-wrap">
                    <BaseField label="判定输入方式" hint="accuracy = 按判定占比均匀铺开；pattern = 外加每隔 N 个判定音符漏一个">
                        <select v-model="options.playMode">
                            <option value="accuracy">判定占比（accuracy / play 对象）</option>
                            <option value="pattern" :disabled="!caps?.patternPlay">漏键分布（pattern）</option>
                        </select>
                    </BaseField>
                    <BaseField label="GREAT 占比 %" hint="0~100；Great 均匀分布到判定音符上">
                        <input v-model.number="options.greatPercent" type="number" min="0" max="100" step="1" />
                    </BaseField>
                    <BaseField v-if="isGekisou" label="JUST 占比 %" hint="Gekisou 演出：Just 占（Perfect 以上）的比例；默认 100">
                        <input v-model.number="options.justPercent" type="number" min="0" max="100" step="1" />
                    </BaseField>
                    <template v-if="!isGekisou">
                        <BaseField label="GOOD 占比 %">
                            <input v-model.number="options.goodPercent" type="number" min="0" max="100" step="1" />
                        </BaseField>
                        <BaseField label="BAD 占比 %">
                            <input v-model.number="options.badPercent" type="number" min="0" max="100" step="1" />
                        </BaseField>
                        <BaseField label="MISS 占比 %">
                            <input v-model.number="options.missPercent" type="number" min="0" max="100" step="1" />
                        </BaseField>
                    </template>
                    <BaseField v-if="options.playMode === 'pattern'" label="每隔 N 个漏一个" hint="0 = 不漏；正整数 = 每第 N 个判定音符（按谱面时间与 id 流顺序）记为 Miss">
                        <input v-model.number="options.missEvery" type="number" min="0" step="1" />
                    </BaseField>
                    <BaseField v-if="!isGekisou" label="帧率" hint="判定流的逐帧计算帧率（Hz）">
                        <select v-model.number="options.frameRate">
                            <option v-for="f in [30, 60, 90, 120]" :key="f" :value="f" :disabled="!!caps?.frameRates.length && !caps.frameRates.includes(f)">
                                {{ f }} Hz
                            </option>
                        </select>
                    </BaseField>
                    <BaseField v-if="cumulativeTimingAllowed" label="累计型技能结算时机" hint="只在最大聚合 + 分数指标下可用：优化累计条件的达成时机">
                        <select v-model="options.cumulativeTiming">
                            <option value="nominal">名义（nominal）</option>
                            <option value="best">最优（best）</option>
                            <option value="worst">最差（worst）</option>
                        </select>
                    </BaseField>
                </div>
                <p v-if="options.metricKind === 'scoreAndLife'" class="xs muted">
                    「分数与结算生命」需要完整判定流：引擎会按上面的设置展开完整判定序列（声明的是打法假设，不是人类失误分布）。
                </p>
            </template>

            <template v-if="isGekisou">
                <h3 class="sub-title">激奏（Gekisou）</h3>
                <div class="row-wrap">
                    <BaseField v-if="options.goalKind === 'missionLive'" as="div" label="名次">
                        <span class="xs muted">Mission 演出按单人第 1 名结算（不可设置）</span>
                    </BaseField>
                    <template v-else-if="!(isArena && options.arenaObjective === 'sections')">
                        <BaseField label="激奏名次" hint="每段激奏按该名次结算（1 = 第一名；Battle / Arena 可分段设置）">
                            <select v-model.number="options.rank">
                                <option v-for="r in [1, 2, 3, 4, 5]" :key="r" :value="r">第 {{ r }} 名</option>
                            </select>
                        </BaseField>
                        <BaseField as="div" label="分三段名次">
                            <label class="check-line">
                                <input v-model="options.useRangeRanks" type="checkbox" />
                                <span>三段各自指定名次</span>
                            </label>
                        </BaseField>
                        <BaseField v-if="options.useRangeRanks" as="div" label="三段名次（1~5）">
                            <div class="triple-inputs">
                                <input v-for="i in 3" :key="i" v-model.number="options.ranks[i - 1]" type="number" min="1" max="5" step="1" />
                            </div>
                        </BaseField>
                    </template>
                    <BaseField label="最低开场 COMBO BONUS" hint="≥1；默认 1 不设门槛">
                        <input v-model.number="options.minComboBonus" type="number" min="1" step="1" />
                    </BaseField>
                    <BaseField label="JUST 窗口约束" hint="off 不设；steady 要求常驻窗口 ≥ 目标；partial 要求技能覆盖后的窗口达标">
                        <select v-model="options.justWindowMode">
                            <option value="off">不设</option>
                            <option value="steady" :disabled="!caps?.minJustWindow">steady（常驻）</option>
                            <option value="partial" :disabled="!caps?.justWindowCoverage">partial（技能覆盖）</option>
                        </select>
                    </BaseField>
                    <template v-if="options.justWindowMode !== 'off'">
                        <BaseField label="目标窗口单位">
                            <select v-model="options.justWindowUnit">
                                <option value="percent">相对基础窗口 +%</option>
                                <option value="ms">半窗 ± ms</option>
                            </select>
                        </BaseField>
                        <BaseField v-if="options.justWindowUnit === 'percent'" label="提升百分比 %">
                            <input v-model.number="options.justWindowPercent" type="number" min="0" step="1" />
                        </BaseField>
                        <BaseField v-else label="半窗毫秒数">
                            <input v-model.number="options.justWindowMs" type="number" min="0" step="1" />
                        </BaseField>
                        <BaseField v-if="options.justWindowUnit === 'percent'" label="基础半窗（ms）" hint="主数据 MasterLiveJudgementTiming 的 tap 半窗，默认 25">
                            <input v-model.number="options.baseJustWindowMs" type="number" min="1" step="1" />
                        </BaseField>
                        <template v-if="options.justWindowMode === 'partial'">
                            <BaseField label="最低覆盖率 %">
                                <input v-model.number="options.justWindowCoveragePercent" type="number" min="0" max="100" step="1" />
                            </BaseField>
                            <BaseField label="最低覆盖时长（秒）">
                                <input v-model.number="options.justWindowDurationSec" type="number" min="0" step="0.1" />
                            </BaseField>
                            <BaseField label="最长连续覆盖（秒）" hint="0 = 不限制；不超过最低覆盖时长">
                                <input v-model.number="options.justWindowContinuousSec" type="number" min="0" step="0.1" />
                            </BaseField>
                        </template>
                    </template>
                    <BaseField v-if="caps?.luckSampling" as="div" label="LUCK 采样">
                        <label class="check-line">
                            <input v-model="options.luckSamplingManual" type="checkbox" />
                            <span>手动指定 LUCK 抽签采样数</span>
                        </label>
                    </BaseField>
                    <BaseField v-if="options.luckSamplingManual" label="LUCK 采样数">
                        <input v-model.number="options.luckSamples" type="number" min="0" step="1" />
                    </BaseField>
                </div>
                <div class="row-wrap">
                    <BaseField as="div" label="Gekisou 任务最低人数" hint="COMBO / LUCK / JUST 三类任务各至少需要几名成员；之和 ≤ 5">
                        <div class="triple-inputs wide">
                            <label>COMBO <input v-model.number="options.minMissionMembers[0]" type="number" min="0" max="5" step="1" /></label>
                            <label>LUCK <input v-model.number="options.minMissionMembers[1]" type="number" min="0" max="5" step="1" /></label>
                            <label>JUST <input v-model.number="options.minMissionMembers[2]" type="number" min="0" max="5" step="1" /></label>
                        </div>
                    </BaseField>
                </div>
            </template>

            <details class="advanced">
                <summary>高级选项（曲目规则覆盖 / 编队约束）</summary>
                <template v-if="!isPower && !isArena">
                    <h4 class="adv-title">曲目规则覆盖（songRules）</h4>
                    <div class="row-wrap">
                        <BaseField label="musicType 覆盖" hint="0 = 按曲目自身；1~5 = 指定属性；99 = 无属性">
                            <select v-model.number="options.songRulesMusicType">
                                <option :value="0">按曲目自身</option>
                                <option v-for="t in [1, 2, 3, 4, 5]" :key="t" :value="t">属性 {{ t }}</option>
                                <option :value="99">99（无属性）</option>
                            </select>
                        </BaseField>
                        <BaseField v-if="isGekisou" as="div" label="三段任务覆盖" hint="0 = 随曲；1 = COMBO；2 = LUCK；3 = JUST">
                            <div class="triple-inputs">
                                <select v-for="i in 3" :key="i" v-model.number="options.songRulesMissions[i - 1]">
                                    <option v-for="v in [0, 1, 2, 3]" :key="v" :value="v">{{ v }}</option>
                                </select>
                            </div>
                        </BaseField>
                    </div>
                </template>
                <h4 class="adv-title">编队约束</h4>
                <div class="constraint-grid">
                    <BaseField label="指定队长" hint="队长固定在 3 号位（第 3 槽）">
                        <select v-model="options.leader">
                            <option :value="null">不限</option>
                            <option v-for="m in ownedMembers" :key="m[0]" :value="m[0]">{{ memberOptionLabel(m) }}</option>
                        </select>
                    </BaseField>
                    <BaseField as="div" label="必选成员" hint="必须出现在队伍里的成员卡（可多选）">
                        <select v-model="options.includeMembers" multiple size="4">
                            <option v-for="m in ownedMembers" :key="m[0]" :value="m[0]">{{ memberOptionLabel(m) }}</option>
                        </select>
                    </BaseField>
                    <BaseField as="div" label="排除成员" hint="不参与搜索的成员卡（仍算持有）">
                        <select v-model="options.excludeMembers" multiple size="4">
                            <option v-for="m in ownedMembers" :key="m[0]" :value="m[0]">{{ memberOptionLabel(m) }}</option>
                        </select>
                    </BaseField>
                    <BaseField as="div" label="必选留影" hint="必须配上的留影卡（可多选；noSnaps 时不可用）">
                        <select v-model="options.includeSnaps" multiple size="4" :disabled="options.noSnaps">
                            <option v-for="s in ownedSupports" :key="s[0]" :value="s[0]">{{ supportOptionLabel(s) }}</option>
                        </select>
                    </BaseField>
                    <BaseField as="div" label="排除留影">
                        <select v-model="options.excludeSnaps" multiple size="4">
                            <option v-for="s in ownedSupports" :key="s[0]" :value="s[0]">{{ supportOptionLabel(s) }}</option>
                        </select>
                    </BaseField>
                    <BaseField as="div" label="留影开关">
                        <label class="check-line">
                            <input v-model="options.noSnaps" type="checkbox" />
                            <span>不带任何留影卡（noSnaps）</span>
                        </label>
                    </BaseField>
                </div>
                <p class="xs muted">
                    回忆（_memory）不在本站账号记录里保存：引擎按不含回忆加成计算；当前主数据的回忆表为空，不影响综合力。
                    角色总等级按主数据里全部可游玩角色（未列出的按经验 0）计算。
                </p>
            </details>

            <div class="actions">
                <BaseButton variant="primary" :loading="running" :disabled="engineState !== 'ready' || !detail || !bundle" @click="startRun()">
                    开始精确搜索
                </BaseButton>
                <BaseButton v-if="running" variant="ghost" @click="stopRun">停止</BaseButton>
                <BaseButton v-if="!running && canResume" @click="resumeRun">继续搜索（沿用上次输入）</BaseButton>
                <span v-if="running" class="muted small">{{ progressText || `搜索中… ${elapsedText}` }}</span>
                <span v-else-if="engineState === 'loading'" class="muted small">正在准备引擎…</span>
                <span class="xs muted">所有数据只在当前页面会话内使用，关闭页面即清除</span>
            </div>
            <p v-if="running" class="xs muted search-concurrent-hint">
                搜索在后台线程进行，页面仍可正常操作；可以继续调整下方参数（修改不会影响本次搜索，停止后可再开始）。
            </p>
            <p v-if="runError" class="error">{{ runError }}</p>
        </section>

        <section v-if="progressAnswer && running" class="card result-card">
            <h3 class="sub-title">搜索进度（{{ elapsedText }}）</h3>
            <p class="xs muted">
                当前状态：{{ progressAnswer.status }} · 已找到 {{ progressAnswer.result?.teams.length ?? 0 }} 组队伍 ·
                证明：{{ progressAnswer.result?.optimality.proven ? '已证明' : '尚未证明' }} ·
                阶段 {{ progressAnswer.result?.phase ?? '—' }}
            </p>
        </section>

        <section v-if="answer" class="card result-card">
            <div class="result-head">
                <h3 class="sub-title">
                    结果
                    <span class="status-tag" :class="answer.status === 'ok' ? (answer.result?.optimality.proven ? 'proven' : 'unproven') : 'bad'">
                        {{ statusLabel(answer) }}
                    </span>
                </h3>
                <div class="xs muted">
                    目标 {{ activeOptions.goalKind }}
                    <template v-if="activeOptions.goalKind !== 'power'"> · 指标 {{ currentMetricLabel() }}</template>
                    <template v-if="activeOptions.goalKind !== 'power' && isPlayedLiveGoal(activeOptions.goalKind)">
                        · 聚合 {{ activeOptions.aggregation === 'maximum' ? '最大值' : '期望' }}
                    </template>
                    <template v-if="answer.result">
                        · 用时 {{ fmtNum(answer.result.elapsedMs, 0) }}ms
                        · Top-K {{ answer.result.teams.length }}
                        <template v-if="answer.result.coverage">
                            · 跨曲覆盖 {{ answer.result.coverage.covered }}/{{ answer.result.coverage.total }}（已证明 {{ answer.result.coverage.proven }}）
                        </template>
                        <template v-if="answer.result.play">
                            · 判定 {{ answer.result.play.judged }} 个 · Miss {{ answer.result.play.misses }}
                        </template>
                        <template v-if="answer.result.exitReason"> · 结束原因 {{ answer.result.exitReason }}</template>
                    </template>
                </div>
            </div>

            <p v-if="answer.result && !answer.result.optimality.proven" class="unproven-note xs">
                这次搜索没有完成最优性证明（通常是达到时间上限）：下面的队伍合法且数值精确，但排名不保证是全局最优。
                可以点上方「继续搜索」沿用同一输入与已有候选继续。
            </p>
            <p v-if="answer.result && answer.result.optimality && answer.result.optimality.lowerBound !== null" class="xs muted">
                证明上界：下界 {{ fmtNum(answer.result.optimality.lowerBound, 2) }}
                <template v-if="answer.result.optimality.upperBound !== null"> / 上界 {{ fmtNum(answer.result.optimality.upperBound, 2) }}</template>
            </p>

            <div v-if="answer.missing.length || answer.errors.length" class="issues">
                <p v-for="(i, idx) in answer.missing" :key="'m' + idx" class="issue-line xs">缺失：{{ issueLine(i) }}</p>
                <p v-for="(i, idx) in answer.errors" :key="'e' + idx" class="issue-line xs error">错误：{{ issueLine(i) }}</p>
            </div>

            <template v-if="answer.result && answer.result.teams.length">
                <article v-for="(team, ti) in answer.result.teams" :key="ti" class="team-card">
                    <div class="team-head">
                        <b>第 {{ team.rank }} 名</b>
                        <span class="xs muted" :class="team.rankCertified ? 'ok-text' : 'warn-text'">
                            {{ team.rankCertified ? '名次已证明' : '名次未证明' }}
                        </span>
                        <span v-if="team.song" class="chip">
                            曲目：{{ songTitle(team.song.musicId) }} · {{ diffLabel(team.song.difficulty) }}
                        </span>
                        <span v-if="team.aggregate" class="chip">共享编队 · 平均分</span>
                        <span class="power-pill">综合力 <b>{{ fmtNum(team.power) }}</b></span>
                        <template v-if="team.bonusPercent !== undefined">
                            <span class="chip">加成 {{ team.bonusPercent }}%</span>
                        </template>
                        <span v-if="activeOptions.goalKind !== 'power'" class="value-pill">
                            {{ teamMetricLabel() }}：<b>{{ teamMainValueText(team) }}</b>
                            <template v-if="teamSecondaryText(team)"> · {{ teamSecondaryText(team) }}</template>
                        </span>
                        <BaseButton size="sm" :loading="growthBusy === ti" :disabled="growthBusy !== null || running" @click="evaluateGrowth(ti)">
                            {{ growthOpen === ti ? '刷新养成评估' : '养成评估' }}
                        </BaseButton>
                    </div>

                    <div class="team-slots">
                        <div v-for="s in teamSlots(team)" :key="s.slot" class="slot" :class="{ leader: s.slot === LEADER_SLOT }">
                            <div class="slot-head">
                                <span class="slot-no">{{ s.slot + 1 }} 号位</span>
                                <span v-if="s.slot === LEADER_SLOT" class="leader-tag">队长</span>
                            </div>
                            <div class="slot-card">
                                <img
                                    v-if="record"
                                    class="thumb"
                                    :src="cardThumbUrl(record.server, s.member)"
                                    :alt="memberName(s.member)"
                                    loading="lazy"
                                />
                                <div class="slot-text">
                                    <div class="slot-name">{{ memberName(s.member) }}</div>
                                    <div class="xs muted">#{{ s.member }}{{ lookups?.cardCharacter(s.member) ? ` · ${lookups.cardCharacter(s.member)}` : '' }}</div>
                                </div>
                            </div>
                            <div class="slot-snap">
                                <template v-if="s.snap !== null">
                                    <img
                                        v-if="record && lookups"
                                        class="thumb small"
                                        :src="supportThumbUrl(record.server, lookups.supportAssetId(s.snap))"
                                        :alt="snapName(s.snap)"
                                        loading="lazy"
                                    />
                                    <span class="slot-name small">{{ snapName(s.snap) }}</span>
                                </template>
                                <span v-else class="xs muted">无留影</span>
                            </div>
                        </div>
                    </div>

                    <div v-if="team.aggregate" class="aggregate">
                        <p class="xs muted">共享编队在各曲上的表现（平均分 = {{ fmtNum(team.value?.score, 2) }}）：</p>
                        <div class="aggregate-rows">
                            <div v-for="s in team.aggregate.songs" :key="s.song.musicId + s.song.difficulty" class="aggregate-row xs">
                                <span>{{ songTitle(s.song.musicId) }} · {{ diffLabel(s.song.difficulty) }}</span>
                                <span>综合力 {{ fmtNum(s.power) }}</span>
                                <span>均分 {{ fmtNum(s.mean, 2) }}（{{ fmtNum(s.min, 0) }} ~ {{ fmtNum(s.max, 0) }}）</span>
                            </div>
                        </div>
                    </div>

                    <div v-if="team.eventRewards && eventRewardEntries(team).length" class="event-rewards">
                        <span v-for="er in eventRewardEntries(team)" :key="er.key" class="chip">{{ er.label }} {{ er.value }}</span>
                    </div>

                    <div v-if="team.levels && team.levels.length" class="team-levels">
                        <div v-for="(lv, li) in team.levels" :key="li" class="level-row xs">
                            <span class="level-name">第 {{ li + 1 }} 层：{{ fmtValue({ score: lv.value, interval: null }) }}</span>
                            <span v-for="(v, vi) in lv.terms" :key="vi" class="chip">{{ combinedTermLabel(li, vi) }} = {{ fmtNum(v, 2) }}</span>
                        </div>
                    </div>

                    <div v-if="team.orders" class="orders xs muted">
                        120 种演出顺序出分：最低 {{ fmtNum(team.orders.min.score, 2) }} · 中位 {{ fmtNum(team.orders.median.score, 2) }} · 最高 {{ fmtNum(team.orders.max.score, 2) }}
                        <template v-if="team.bestOrder"> · 最优顺序 {{ team.bestOrder.order.map((x: number) => x + 1).join('→') }}</template>
                    </div>

                    <div v-if="growthOpen === ti" class="growth-panel">
                        <p v-if="growthErrors[ti]" class="error xs">{{ growthErrors[ti] }}</p>
                        <template v-else-if="growthReports[ti]">
                            <div class="growth-head xs">
                                <span>养成评估（{{ growthReports[ti]?.status }}）</span>
                                <span class="muted">基线：{{ growthSnapshotText(growthReports[ti]?.baseline ?? null) }}</span>
                                <span class="muted">用时 {{ fmtNum(growthReports[ti]?.elapsedMs, 0) }}ms</span>
                            </div>
                            <p v-if="growthReports[ti]?.message" class="xs muted">{{ growthReports[ti]?.message }}</p>
                            <div v-if="(growthReports[ti]?.scenarios.length ?? 0)" class="growth-table-wrap">
                                <table class="growth-table">
                                    <thead>
                                        <tr>
                                            <th>槽位 / 卡</th>
                                            <th>操作</th>
                                            <th>变化</th>
                                            <th>主指标增益</th>
                                            <th>综合力增益</th>
                                            <th>出分增益</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        <tr v-for="(sc, si) in sortedGrowthScenarios(growthReports[ti] as ExactGrowthReport)" :key="si">
                                            <td>
                                                <template v-if="sc.kind === 'member'">{{ sc.slot === 0 ? '队长位 · ' : '' }}{{ memberName(sc.cardId) }}</template>
                                                <template v-else>留影 · {{ snapName(sc.cardId) }}</template>
                                            </td>
                                            <td>{{ ACTION_LABELS[sc.action] ?? sc.action }}</td>
                                            <td>{{ sc.from ?? '—' }} → {{ sc.to ?? '—' }}</td>
                                            <td class="num">{{ growthGainText(sc.primaryGain) }}</td>
                                            <td class="num">{{ growthGainText(sc.powerGain) }}</td>
                                            <td class="num">{{ growthGainText(sc.scoreGain) }}</td>
                                        </tr>
                                    </tbody>
                                </table>
                            </div>
                            <p v-else class="xs muted">没有可评估的养成步骤（卡都已到上限或状态未知）。</p>
                        </template>
                        <p v-else class="xs muted">正在评估养成收益…</p>
                    </div>
                </article>
            </template>
            <p v-else-if="answer.status === 'ok'" class="muted">引擎没有返回队伍（可能候选域为空或约束互相冲突）。</p>
        </section>
    </div>
</template>

<style scoped>
.exact-panel {
    display: flex;
    flex-direction: column;
    gap: var(--space-4, 14px);
}
.exact-panel .card {
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    padding: var(--space-4);
    color: var(--text);
}
.exact-panel .card + .card {
    margin-top: 0;
}
.exact-head .head-row {
    display: flex;
    justify-content: space-between;
    gap: 12px;
    align-items: flex-start;
    margin-bottom: 10px;
}
.card-title {
    margin: 0 0 4px;
    font-size: 18px;
}
.sub-title {
    margin: 16px 0 8px;
    font-size: 15px;
    font-weight: 600;
}
.adv-title {
    margin: 12px 0 6px;
    font-size: 13px;
    font-weight: 600;
}
.row-wrap {
    display: flex;
    flex-wrap: wrap;
    gap: 12px 16px;
    align-items: flex-start;
}
.engine-state {
    margin-top: 12px;
    display: flex;
    flex-wrap: wrap;
    gap: 6px 12px;
    align-items: center;
    font-size: 13px;
}
.engine-state .ok,
.ok-text {
    color: var(--ok);
}
.engine-state .bad,
.error {
    color: var(--danger);
}
.warn-text {
    color: var(--warn);
}
.xs {
    font-size: var(--text-xs, 12px);
}
.muted {
    color: var(--text-dim);
}
.small {
    font-size: var(--text-sm, 13px);
}
.notes-list {
    margin: 8px 0 0;
    padding-left: 18px;
    color: var(--warn);
}
.check-line {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 13px;
    margin-bottom: 4px;
    cursor: pointer;
}
.check-line input[type='checkbox'] {
    width: 16px;
    height: 16px;
    min-width: 0;
    flex: none;
    margin: 0;
    padding: 0;
}
.triple-inputs {
    display: flex;
    gap: 6px;
}
.triple-inputs input,
.triple-inputs select {
    width: 64px;
}
.triple-inputs.wide label {
    display: flex;
    flex-direction: column;
    font-size: 12px;
    gap: 3px;
}
.triple-inputs.wide input {
    width: 72px;
}
.combined-editor {
    margin-top: 10px;
    border: 1px dashed var(--border);
    border-radius: var(--radius);
    padding: 10px 12px;
}
.combined-level {
    margin-top: 10px;
    padding: 8px 10px;
    border-radius: 8px;
    background: var(--bg-elev-2);
}
.combined-level-head {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 6px;
}
.combined-term {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    margin-top: 6px;
}
.inline-label {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 12px;
}
.inline-label input {
    width: 92px;
}
.advanced {
    margin-top: 14px;
    border-top: 1px solid var(--border);
    padding-top: 10px;
}
.advanced summary {
    cursor: pointer;
    font-size: 13px;
    color: var(--text-dim);
}
.constraint-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    gap: 10px 14px;
    margin-top: 8px;
}
.constraint-grid select[multiple] {
    width: 100%;
    height: auto;
    min-height: 88px;
    padding: 4px;
}
.actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    margin-top: 16px;
}
.result-card {
    display: flex;
    flex-direction: column;
    gap: 10px;
}
.result-head {
    display: flex;
    flex-direction: column;
    gap: 4px;
}
.status-tag {
    display: inline-block;
    margin-left: 8px;
    padding: 1px 8px;
    border-radius: 999px;
    font-size: 12px;
    vertical-align: middle;
}
.status-tag.proven {
    background: var(--ok-soft);
    color: var(--ok);
}
.status-tag.unproven {
    background: var(--warn-soft);
    color: var(--warn);
}
.status-tag.bad {
    background: var(--danger-soft);
    color: var(--danger);
}
.unproven-note {
    color: var(--warn);
    margin: 0;
}
.issues {
    display: flex;
    flex-direction: column;
    gap: 3px;
}
.issue-line {
    margin: 0;
    color: var(--warn);
    word-break: break-word;
}
.issue-line.error {
    color: var(--danger);
}
.team-card {
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    background: var(--bg-elev-2);
}
.team-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
}
.chip {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 999px;
    background: var(--bg-elev-3);
    color: var(--text-dim);
    font-size: 12px;
}
.power-pill,
.value-pill {
    font-size: 13px;
    padding: 2px 8px;
    border-radius: 6px;
    background: var(--info-soft);
    color: var(--text);
}
.team-slots {
    display: grid;
    grid-template-columns: repeat(5, minmax(0, 1fr));
    gap: 8px;
}
.slot {
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 8px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
    background: var(--bg-elev-1);
}
.slot.leader {
    border-color: var(--warn);
    box-shadow: 0 0 0 1px var(--warn-soft) inset;
}
.slot-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 12px;
    color: var(--text-dim);
}
.leader-tag {
    color: var(--warn);
    font-weight: 600;
}
.slot-card {
    display: flex;
    gap: 6px;
    align-items: center;
    min-width: 0;
}
.thumb {
    width: 44px;
    height: 58px;
    object-fit: cover;
    border-radius: 4px;
    flex: none;
    background: var(--bg-elev-3);
}
.thumb.small {
    width: 32px;
    height: 32px;
}
.slot-text {
    min-width: 0;
}
.slot-name {
    font-size: 12px;
    line-height: 1.25;
    overflow: hidden;
    text-overflow: ellipsis;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    word-break: break-word;
}
.slot-name.small {
    font-size: 11px;
}
.slot-snap {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
}
.aggregate-rows {
    display: flex;
    flex-direction: column;
    gap: 2px;
}
.aggregate-row {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 12px;
}
.event-rewards {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
}
.team-levels {
    display: flex;
    flex-direction: column;
    gap: 4px;
}
.level-row {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    align-items: center;
}
.orders {
    line-height: 1.5;
}
.growth-panel {
    border-top: 1px dashed var(--border-strong);
    padding-top: 8px;
}
.growth-head {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 14px;
    margin-bottom: 6px;
}
.growth-table-wrap {
    overflow: auto;
    max-height: 320px;
}
.growth-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12px;
    color: var(--text);
}
.growth-table th,
.growth-table td {
    padding: 4px 6px;
    border-bottom: 1px solid var(--border);
    text-align: left;
    white-space: nowrap;
    color: var(--text);
}
.growth-table th {
    color: var(--text-dim);
}
.growth-table td.num {
    text-align: right;
    font-variant-numeric: tabular-nums;
}
@media (max-width: 900px) {
    .team-slots {
        grid-template-columns: repeat(2, minmax(0, 1fr));
    }
}
</style>
