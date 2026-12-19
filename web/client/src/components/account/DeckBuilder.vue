<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, toRaw, watch } from 'vue';
import { gameAccountApi, hasRunningEvent, type EventContextPayload } from '@/api/gameAccount';
import { ApiError } from '@/api/http';
import { useToastStore } from '@/stores/toast';
import { beginBackgroundTask, type BackgroundTaskHandle } from '@/stores/backgroundTasks';
import { SERVER_LABELS, type GameAccountSummary, type ServerKey } from '@/types/api';
import { downloadBlob } from '@/utils/download';
import { apiErrorMessage } from '@/utils/errorState';
import { formatDateShort } from '@/utils/format';
import { cardThumbUrl, supportThumbUrl } from '@/accountPackage/assets';
import { masterLookups } from '@/accountPackage/analyze';
import { deckDataLoading, loadChartEfficiency, loadLiveScoreKit, loadRecordDetail, prefetchDeckData } from '@/accountPackage/deckDataCache';
import { renderBoardImage, renderResultImage, type ResultImageMeta } from '@/accountPackage/resultImage';
import { loadMasterBundle } from '@/accountPackage/master';
import { cancelDeckOptimize, isDeckJobCancelled, runDeckOptimizeInWorker } from '@/accountPackage/deckJob';
import {
    deckHistory as history,
    deckHistoryNote as historyNote,
    ensureDeckHistoryLoaded,
    pushDeckHistory,
    removeDeckHistoryEntry,
    type SavedRun,
} from '@/accountPackage/deckHistory';
import {
    DEFAULT_JUDGEMENT,
    DEFAULT_SCHEME,
    DEFAULT_SEARCH_DIFFICULTIES,
    DEFAULT_SKILL_PERCENT,
    LEGACY_SEARCH_DIFFICULTIES,
} from '@/accountPackage/deckDefaults';
import { DIFFICULTY_OPTIONS, MODE_LABELS, difficultyShortLabel, normalizeDifficulties } from '@/accountPackage/labels';
import { CHALLENGE_MUSIC_BOOST, LEADER_SLOT_INDEX, LIVE_MUSIC_BOOST, judgementFactor, type DeckPrecision } from '@/accountPackage/deck';
import {
    optimize,
    type DeckScheme,
    type DeckSuggestion,
    type EventBoard,
    type EventMetric,
    type EventPick,
    type OptimizeResult,
} from '@/accountPackage/optimize';
import type { MasterBundle } from '@/accountPackage/types';
import BaseButton from '@/components/ui/BaseButton.vue';
import ExactDeckPanel from '@/components/account/ExactDeckPanel.vue';
import BaseField from '@/components/ui/BaseField.vue';
import StateBlock from '@/components/ui/StateBlock.vue';
import AssetTile from '@/components/ui/AssetTile.vue';

/**
 * 组卡器。
 *
 * 计算**全在浏览器里做**：卡力、活动加成、期望得分都是查了 bundle 之后在本地算的。
 * 需要的数据（bundle / 谱面效率 / 账号明细 / 最大出分套件）在进页面时后台预取；
 * 活动上下文仍会按所选记录向服务端查询，点「开始计算」一般只等本地穷举。
 */
const toast = useToastStore();

const records = ref<GameAccountSummary[]>([]);
const selectedId = ref<number | null>(null);
const loading = ref(true);
const computing = ref(false);
/** 正在出图的那个榜的下标（普通模式那张用 -1，没在出图为 null）；出图要等卡图，按钮上得转起来 */
const exporting = ref<number | null>(null);
const progress = ref('');
const error = ref<string | null>(null);
/** 组卡计算的任务令牌：停止/重算后旧任务的结果一律丢弃 */
let computeToken = 0;
/** 全局后台任务提示里的那一条（「组卡计算中」） */
let computeTask: BackgroundTaskHandle | null = null;
/** 组件已卸载：计算仍在后台线程跑，算完只写进本机历史、不再碰组件状态 */
let unmounted = false;

onBeforeUnmount(() => {
    unmounted = true;
    // 注意：故意不取消后台计算 —— 用户切去别的页面时它继续跑，完成后结果进本机历史
});

const mode = ref<'normal' | 'free' | 'challenge' | 'challengeScore' | 'exact'>('normal');
/** 默认全量模型（用户口径：默认按全量·暴力枚举算，精度优先） */
const precision = ref<DeckPrecision>('full');
/**
 * 搜索方案（默认方案1·暴力枚举）。**只在活动·自由live 下生效、只有那时才显示**：
 * 普通模式没有「基准取序」（评级一律按实际 live 技能基准），挑战live 固定「全谱搜索」
 * （活动挑战曲全部参与 + 实际基准）—— 两者都不看这个选择器，见 effectiveScheme 与模板里的说明。
 */
const scheme = ref<DeckScheme>(1);
/**
 * 参与搜索的谱面难度，**所有模式共用**（普通效率曲、自由/挑战收益榜、最大出分）。
 * 默认 HD + EX 两个难度混池（用户口径）。
 */
const difficulties = ref<number[]>([...DEFAULT_SEARCH_DIFFICULTIES]);
/** 去重/排序后的实际选择（传给算法与请求；空数组 = 用户一个都没勾） */
const searchDifficulties = computed(() => normalizeDifficulties(difficulties.value));
const difficultiesValid = computed(() => searchDifficulties.value.length > 0);
/** 搜索难度的紧凑文案（EZ/NM/HD/EX，界面/出图/历史都用它） */
function difficultyChoiceText(ids: readonly number[]): string {
    return ids.map(d => DIFFICULTY_OPTIONS.find(o => o.value === d)?.label ?? '?').join('+');
}
/** 选择器只在自由live 显示（其余模式下方案无效，隐藏免得当作它会生效） */
const schemesApply = computed(() => mode.value === 'free');
/**
 * 真正传给算法的方案（选择器隐藏时按模式固定）：
 * - 普通模式 → **方案0**（全曲 + 实际基准）：它本来就全曲参与、评级走实际技能基准；
 * - 挑战live → **方案1 暴力枚举**（用户口径「挑战live 用的应该是全谱搜索」的落地）：活动挑战曲中
 *   **所选难度**的谱面全部参与、不对谱面池做任何剪枝；
 * - 自由live → 用户选的方案。
 * 固定住之后结果与（已隐藏的）选择器无关，载入历史/出图的「方案N」标注也都取自这里。
 */
const effectiveScheme = computed<DeckScheme>(() => (schemesApply.value ? scheme.value : mode.value === 'challenge' ? 1 : 0));
/** 实际用的精度档：「挑战·最大出分」强制全量（算法侧硬编码），其余模式照选择器 */
const effectivePrecision = computed<DeckPrecision>(() => (mode.value === 'challengeScore' ? 'full' : precision.value));
/**
 * **方案4**（基准取序·可自定义）的技能基准手填值（%，五槽；默认全 60 = +60%）。
 * 与参考站「五项手填值」同口径：每槽一个「持续 5 秒、无条件」的普通加分技能值。
 */
const skillPercent = ref<number[]>([...DEFAULT_SKILL_PERCENT]);
/**
 * T.G.W CARD 等级。
 *
 * **存档里没有这个值**（参考实现也明确说了），所以只能让用户自己填 ——
 * 缺数据时给个静默的默认值会让综合力悄悄偏低，不如直接问。默认 1 = 没订阅。
 * 切记录时会用记录里存的值覆盖。
 */
const tgwRank = ref(1);

/**
 * 判定比率（%）：PERFECT/GREAT/GOOD/MISS 的占比。**只影响期望得分与评级门槛**（乘在谱面 rate 上，
 * 权重 P100/G80/O50/M0，见 deck.ts 的 judgementFactor）—— 默认 AP（100/0/0/0）时系数恰为 1.0，
 * 结果与旧版逐字节一致。三个模式都显示、都生效（普通模式的效率曲评级同样按它算）。
 */
const judgementPercent = ref<number[]>([...DEFAULT_JUDGEMENT]);
/** 自由live 的消耗档（火）：0 火 = 不消耗（×1，默认）；1/2/3/4/5/10 火 → ×5/10/15/20/25/50 */
const fireCount = ref(0);
/** 挑战live 的消耗档（CP）：200/400/800/1600 → ×1/2/4/8（默认 200 = ×1） */
const challengeCp = ref(200);
/** 挑战榜收益口径：效率（收益/时，默认）/ 单局（收益/次 —— 三张表都按单局值排，曲长不参与） */
const challengeBasis = ref<'hour' | 'play'>('hour');

/**
 * 「挑战·最大出分」的**回忆点数**（可选输入）：角色回忆（按角色）+ 歌曲回忆（按曲）。
 *
 * 游戏存档里只有解锁标记、没有点数（haneoka 也是让用户手填），所以只能问用户 ——
 * 与 T.G.W 同理：缺数据时静默默认 0 会让综合力偏低，这里默认也是 0，但界面上写明「未填 = 0」。
 * 只作用于「挑战·最大出分」（直加点数进综合力的 common，再吃各百分比放大）。
 * 按**记录**存在 localStorage（不进服务端记录：这是本模式专用的输入，不动账号包的数据面）。
 */
const memoryCharacters = ref<Record<number, number>>({});
const memoryMusic = ref<Record<number, number>>({});
const memoryPanelOpen = ref(false);
const memoryStorageKey = computed(() => (selectedId.value ? `deck-memories/${selectedId.value}` : null));

function loadMemories(): void {
    memoryCharacters.value = {};
    memoryMusic.value = {};
    const key = memoryStorageKey.value;
    if (!key) return;
    try {
        const raw = localStorage.getItem(key);
        if (!raw) return;
        const parsed = JSON.parse(raw) as { characters?: Record<string, number>; music?: Record<string, number> };
        memoryCharacters.value = Object.fromEntries(
            Object.entries(parsed.characters ?? {}).map(([k, v]) => [Number(k), Number(v) || 0])
        );
        memoryMusic.value = Object.fromEntries(Object.entries(parsed.music ?? {}).map(([k, v]) => [Number(k), Number(v) || 0]));
    } catch {
        /* 坏数据当没有 */
    }
}
function saveMemories(): void {
    const key = memoryStorageKey.value;
    if (!key) return;
    const clean = (map: Record<number, number>): Record<string, number> =>
        Object.fromEntries(Object.entries(map).filter(([, v]) => Number(v) > 0));
    try {
        localStorage.setItem(key, JSON.stringify({ characters: clean(memoryCharacters.value), music: clean(memoryMusic.value) }));
    } catch {
        /* 存不下就只影响下次填 */
    }
}

const JUDGE_LABELS = ['PERFECT', 'GREAT', 'GOOD', 'MISS'];

const judgementSum = computed(() => judgementPercent.value.reduce((s, v) => s + (Number.isFinite(Number(v)) ? Number(v) : 0), 0));
/** 判定比率之和必须为 100%（容差 0.5，数字框步进是 5，正常输入都是整数） */
const judgementValid = computed(() => Math.abs(judgementSum.value - 100) <= 0.5);
const judgementFactorValue = computed(() =>
    judgementFactor({
        perfect: Number(judgementPercent.value[0]) || 0,
        great: Number(judgementPercent.value[1]) || 0,
        good: Number(judgementPercent.value[2]) || 0,
        miss: Number(judgementPercent.value[3]) || 0,
    })
);
/** 「AP」一键回到全 PERFECT（= 现口径） */
function resetJudgement(): void {
    judgementPercent.value = [...DEFAULT_JUDGEMENT];
}

/**
 * 本次结果**实际用到**的参数（判定 / 火 / CP / 口径）。
 *
 * 出图与历史的标注都读它、**不读当前选择器**：用户改完选择器不重算时，结果区里的数字仍是上一次的，
 * 标注必须跟着结果走（否则会给出与实际不符的说明）。
 */
interface AppliedParams {
    mode: 'normal' | 'free' | 'challenge' | 'challengeScore';
    precision: DeckPrecision;
    scheme: DeckScheme;
    /** 方案4 的五槽技能基准（实际使用值） */
    skillPercent: number[];
    tgwRank: number;
    judgement: number[];
    liveFire: number;
    challengeCp: number;
    challengeBasis: 'hour' | 'play';
    /** 本次结果实际用的搜索难度（0=EZ…3=EX） */
    difficulties: number[];
}
const defaultApplied = (): AppliedParams => ({
    mode: 'normal',
    precision: 'full',
    scheme: DEFAULT_SCHEME,
    skillPercent: [...DEFAULT_SKILL_PERCENT],
    tgwRank: 1,
    judgement: [...DEFAULT_JUDGEMENT],
    liveFire: 0,
    challengeCp: 200,
    challengeBasis: 'hour',
    difficulties: [...DEFAULT_SEARCH_DIFFICULTIES],
});
const appliedParams = ref<AppliedParams>(defaultApplied());

const isDefaultJudgement = (p: number[] | undefined): boolean =>
    !p || (p[0] === 100 && p[1] === 0 && p[2] === 0 && p[3] === 0);

/** 判定说明（页面上恒显示：默认 AP 时 f=1.000，说明「与旧口径一致」） */
const appliedJudgementText = computed<string>(() => {
    const p = appliedParams.value.judgement;
    const f = judgementFactor({ perfect: p[0] ?? 0, great: p[1] ?? 0, good: p[2] ?? 0, miss: p[3] ?? 0 });
    return `判定 P${p[0] ?? 0}/G${p[1] ?? 0}/O${p[2] ?? 0}/M${p[3] ?? 0}（分数系数 f=${f.toFixed(3)}）`;
});
/** 判定说明（**非默认**才给出）—— 出图页脚用 */
const appliedJudgementLabel = computed<string | null>(() => (isDefaultJudgement(appliedParams.value.judgement) ? null : appliedJudgementText.value));

/**
 * 消耗说明（非默认才给出）：挑战模式看 CP、自由模式看火。
 * 挑战模式下自由榜恒 ×1（那边根本不消耗），所以按模式取一个就够。
 */
const appliedConsumeLabel = computed<string | null>(() => {
    if (appliedParams.value.mode === 'challenge') {
        const cp = appliedParams.value.challengeCp;
        const mult = CHALLENGE_MUSIC_BOOST[cp] ?? 1;
        return mult === 1 ? null : `消耗 ${cp} CP（单局收益 ×${mult}）`;
    }
    if (appliedParams.value.mode === 'free') {
        const fire = appliedParams.value.liveFire;
        const mult = LIVE_MUSIC_BOOST[fire] ?? 1;
        return mult === 1 ? null : `消耗 ${fire} 火（单局收益 ×${mult}）`;
    }
    return null;
});

/** 本次结果实际用的搜索难度（出图/历史标注跟着结果走，不读当前勾选） */
const appliedDifficultiesLabel = computed<string>(() => `难度 ${difficultyChoiceText(appliedParams.value.difficulties)}`);

/**
 * 查表数据（bundle）必须是 **shallowRef**，绝不能写成 `ref`。
 *
 * 组卡算一次要对 bundle 做**几亿次**属性读取（组合枚举里每套队都查卡表、卡力表）。`ref` 会把它
 * 包成 deep reactive 代理，每次读都过一遍 Proxy 的 get 陷阱 —— 实测同一份数据同一台机器：
 * 原对象 1.6 秒，`ref` 的代理 **31 秒**，浏览器主线程堵死到弹「页面无响应」（手机上更久）。
 * 这份数据是**只读**的、永远整体替换（见 ensureBundle），shallow 就够了 ——
 * 换一份时 `bundle.value = …` 照样触发 `lookups` 重算。
 */
const bundle = shallowRef<MasterBundle | null>(null);
/** 上面那份查表数据是**哪个服**的 —— 换服必须换一份，见 ensureBundle */
const bundleServer = ref<ServerKey | null>(null);
const eventContext = ref<EventContextPayload | null>(null);
const eventLoading = ref(false);
const result = ref<OptimizeResult | null>(null);

const selected = computed(() => records.value.find(r => r.id === selectedId.value) ?? null);
// 记录里存过 T.G.W 等级就用它，否则退回 1；回忆点数按记录从 localStorage 读回
// flush: 'sync' —— loadRun 先改 selectedId、随后把历史里的 tgwRank 写回；
// 默认的 pre 队列会在同步代码之后才跑这个 watch，把历史值又覆盖成记录当前值。
watch(
    selectedId,
    () => {
        tgwRank.value = selected.value?.tgwCardRank ?? 1;
        loadMemories();
    },
    { flush: 'sync' }
);
watch([memoryCharacters, memoryMusic], saveMemories, { deep: true });
/**
 * 能拿来组卡的记录。
 *
 * 注意**不能**按 `visible` 过滤：那几个开关管的是「别人能不能看」，
 * 而明细接口对本人的记录是不受开关限制的（属主始终可读）。
 * 按 visible 过滤会把「关了公开开关的自己的号」从列表里剔掉，那显然不对。
 */
const usable = computed(() => records.value);

const lookups = computed(() => (bundle.value ? masterLookups(bundle.value) : null));
const server = computed(() => selected.value?.server ?? 'tw');

const runningEvent = computed(() => (hasRunningEvent(eventContext.value) ? eventContext.value : null));
/** 挑战收益榜要有挑战演出报酬 + 挑战曲池才算得出来（缺任一个就把模式置灰） */
const challengeAvailable = computed(() => {
    const ctx = runningEvent.value;
    return !!(ctx?.challengeRewards?.length && ctx?.challengeMusicIds?.length);
});
/** 试炼活动（eventType=2）：没有挑战曲，但有试炼曲；「最大出分」改用它 */
const isTrialEvent = computed(() => runningEvent.value?.eventType === 2);
/** 「最大出分」的曲池：挑战活动用挑战曲，试炼活动用试炼曲（两者算法完全相同） */
const maxScoreMusicIds = computed(() =>
    runningEvent.value?.challengeMusicIds?.length
        ? runningEvent.value.challengeMusicIds
        : (runningEvent.value?.trialMusicIds ?? [])
);
const maxScoreAvailable = computed(() => maxScoreMusicIds.value.length > 0);

/** 回忆面板：本次活动的挑战曲/试炼曲（歌曲回忆按曲填） */
const challengeSongList = computed(() =>
    maxScoreMusicIds.value.map(id => ({ id, title: lookups.value?.songTitle(id) || `曲 ${id}` }))
);
/** 回忆面板：全部角色（角色回忆按角色填；默认 0，未填 = 不计入） */
const memoryCharacterList = computed(() =>
    (bundle.value?.chars ?? []).map(c => ({ id: c[0], name: lookups.value?.characterName(c[0]) || `角色 ${c[0]}` }))
);

/** 「挑战/试炼·最大出分」要用逐键计分套件：曲池来自活动上下文、难度来自勾选，选中该模式时顺手预取 */
function prefetchLiveScoreKit(): void {
    const ids = maxScoreMusicIds.value;
    const server = selected.value?.server;
    if (!ids.length || !server || !difficultiesValid.value) return;
    void loadLiveScoreKit(ids, [...searchDifficulties.value], server).catch(() => undefined);
}
watch([mode, runningEvent, () => selected.value?.server ?? '', () => searchDifficulties.value.join(',')], () => {
    if (mode.value === 'challengeScore') prefetchLiveScoreKit();
});

async function loadRecords(): Promise<void> {
    loading.value = true;
    try {
        const res = await gameAccountApi.mine();
        records.value = res.items;
        selectedId.value = usable.value[0]?.id ?? null;
    } catch (e) {
        error.value = apiErrorMessage(e, '读取导入记录失败');
    } finally {
        loading.value = false;
    }
}

/** 活动上下文按所选记录的服务器去问；没有正在进行的活动就把活动模式置灰 */
async function loadEventContext(): Promise<void> {
    if (!selected.value) return;
    eventLoading.value = true;
    eventContext.value = null;
    try {
        eventContext.value = await gameAccountApi.eventContext(selected.value.server);
    } catch {
        eventContext.value = null;
    } finally {
        eventLoading.value = false;
    }
}

/**
 * 进页面就把组卡要用的数据在后台拉起来（不 await、不挡操作）。
 * 切页也不会中断它 —— 缓存放在模块级，回来直接接着用。
 */
function warmUp(): void {
    const record = selected.value;
    if (!record) return;
    prefetchDeckData(record.server, record);
    // 光"预热"不够：那份查表数据还得真的装进组件状态，否则结果区会退化成 id 显示
    void ensureBundle();
}

/**
 * 确保查表数据（bundle）已就位 —— 卡名、留影 assetID、曲名、活动加成条件行都靠它。
 *
 * 这里要一起管住两件事：
 *
 * 1. **载入历史结果时也得装**。它原先只在 `compute()` 里赋值，于是从「本机保存的结果」
 *    点「载入」之后，结果区全成了退化显示：曲名变「乐曲 100040」、留影卡变**问号**
 *    （成员卡不受影响 —— 它的缩略图只用 cardId，不查表）。**看着像图挂了，其实是查表数据没加载**。
 * 2. **换服要换一份**。bundle 是按服的查表数据，筛选项换成别的服的记录时若沿用旧的那份，
 *    卡名和 assetID 都会指错（原先写的是 `bundle.value ??=`，永远只加载第一次那个服）。
 */
async function ensureBundle(): Promise<void> {
    const record = selected.value;
    if (!record) return;
    if (bundle.value && bundleServer.value === record.server) return;
    try {
        bundle.value = await loadMasterBundle(record.server);
        bundleServer.value = record.server;
    } catch {
        // 拿不到就退化成 id 显示，不拦着用户看结果
    }
}

/**
 * **只要有结果要显示，就一定把查表数据装上。**
 *
 * 挂在 result 上而不是靠在每个赋值点记得调 warmUp()：上面那条 bug 的成因正是"漏了一处"，
 * 而设置 result 的地方将来还会多（历史、分享、别的入口）。挂在这里，新增路径自动覆盖。
 * 已经装好时 ensureBundle 会立刻返回，所以重复触发没有代价。
 */
watch(result, value => {
    if (value) void ensureBundle();
});

onMounted(async () => {
    ensureDeckHistoryLoaded();
    await loadRecords();
    if (selectedId.value) {
        // 主数据/效率表/卡库的后台预热不用等活动上下文（那一步要问 bot，可能慢好几秒）
        warmUp();
        await loadEventContext();
    }
});

async function onRecordChange(): Promise<void> {
    // 换记录是上下文切换：正在跑的计算作废（否则旧账号的结果一会儿又会冒出来）
    if (computing.value) stopCompute();
    result.value = null;
    await loadEventContext();
    // 换记录 = 换卡库与道具，顺手把新那份也拉到后台去
    warmUp();
}

/** 停止当前组卡计算（终止后台线程，已算了一半的结果丢弃） */
function stopCompute(): void {
    if (!computing.value) return;
    computeToken++;
    cancelDeckOptimize();
    computeTask?.done();
    computeTask = null;
    computing.value = false;
    progress.value = '';
    error.value = null;
    toast.info('已停止计算');
}

async function compute(): Promise<void> {
    const record = selected.value;
    if (!record || computing.value) return;
    const wantsMaxScoreEarly = mode.value === 'challengeScore';
    // 判定比率之和必须是 100%（输入框清空会变成空串 → 和不为 100，同样拦在这里）。
    // 「挑战·最大出分」不读判定比率（固定 100% PERFECT、控件也隐藏），不受这条约束。
    if (!wantsMaxScoreEarly && !judgementValid.value) {
        error.value = `判定比率之和必须是 100%（当前 ${judgementSum.value}%）`;
        return;
    }
    // 至少勾一个难度，否则等于没有谱面可搜（所有模式共用这个选择）
    if (!difficultiesValid.value) {
        error.value = '至少要选一个参与搜索的谱面难度（EZ / NM / HD / EX）';
        return;
    }

    // ★ 先把所有输入拍一份快照：计算在后台线程跑、等待数据时用户可以继续改控件，
    //   这些改动**不该影响本次结果**（结果区的标注也按快照来，与用户随后看到的控件值无关）。
    const snapshot: AppliedParams = {
        mode: mode.value as AppliedParams['mode'],
        precision: effectivePrecision.value,
        scheme: effectiveScheme.value,
        skillPercent: [...skillPercent.value],
        tgwRank: tgwRank.value,
        judgement: wantsMaxScoreEarly
            ? [...DEFAULT_JUDGEMENT]
            : [...judgementPercent.value].map(v => Number(v) || 0),
        liveFire: fireCount.value,
        challengeCp: challengeCp.value,
        challengeBasis: challengeBasis.value,
        difficulties: [...searchDifficulties.value],
    };
    const memoriesSnapshot = {
        characters: { ...memoryCharacters.value },
        music: { ...memoryMusic.value },
    };
    // toRaw：eventContext 是深响应式 ref，里面的数组是 Vue Proxy —— Proxy 不能被结构化克隆，
    // 直接 postMessage 给 Worker 会抛 DataCloneError（could not be cloned）
    const running = toRaw(runningEvent.value);
    const maxScoreIds = [...maxScoreMusicIds.value];
    const recordLabel = record.label || record.playerName || `记录 ${record.id}`;
    const wantsMaxScore = snapshot.mode === 'challengeScore';
    const wantsEvent = snapshot.mode !== 'normal';
    const wantsChallenge = snapshot.mode === 'challenge' || snapshot.mode === 'challengeScore';
    const useEvent = wantsEvent && running;

    const token = ++computeToken;
    computing.value = true;
    error.value = null;
    // 不立刻清空上一次的结果：计算在后台线程跑，旧结果在本次完成前仍可查看/导出（互不冲突）
    progress.value = '正在准备游戏数据…';
    const task = beginBackgroundTask('组卡计算中', {
        kind: 'compute',
        detail: '正在准备游戏数据…（后台进行，页面可继续操作）',
        progress: null,
        cancel: stopCompute,
        cancelLabel: '停止',
    });
    computeTask = task;

    try {
        // 与预热走同一条路（见 ensureBundle）：换服要换一份，缺了就真加载
        await ensureBundle();
        if (token !== computeToken) return;
        // `toRaw` 是**保险**：真有人把上面的 shallowRef 改回了 ref，这里也还是把原对象交给穷举，
        // 不至于又变成 31 秒无响应（bundle 已是原对象时 toRaw 原样返回，零开销）
        const bundleData = toRaw(bundle.value);
        if (!bundleData) throw new Error('游戏数据加载失败，请稍后重试');

        // 这几份数据一般**进页面时就已经在后台拉好了**（见 deckDataCache 的说明），
        // 所以这里通常是直接吃缓存、不再等网络；真没拉完也只等它剩下的那一段。
        progress.value = '正在读取卡库与道具…';
        task.update({ detail: '正在读取卡库与道具…（后台进行，页面可继续操作）' });
        const [{ cards, items }, charts, scoreKit] = await Promise.all([
            loadRecordDetail(record.id, record.updatedAt),
            loadChartEfficiency(),
            // 只有「挑战·最大出分」用得上；只拉勾选的难度，拉不到就传空 —— 那个模式会明确说「算不了」
            wantsMaxScore
                ? loadLiveScoreKit(maxScoreIds, snapshot.difficulties, record.server).catch(() => null)
                : Promise.resolve(null),
        ]);
        if (token !== computeToken) return;

        progress.value = '正在搜索队伍…（后台线程计算中，可继续操作页面）';
        task.update({ detail: '正在搜索队伍…（后台线程计算中，可继续操作页面）' });
        // 让出一帧，把「正在搜索」这句状态先画到界面上
        await new Promise(r => setTimeout(r, 0));
        if (token !== computeToken) return;

        // 真正的穷举在 Web Worker 里跑（deckOptimize.worker.ts）—— 主线程不被占住，
        // 动画/点击/输入都不受影响；这里 await 它的结果即可。
        const output = await runDeckOptimizeInWorker({
            bundle: bundleData,
            cards,
            items,
            charts,
            // 勾选的难度才进搜索池（所有模式共用；默认 HD+EX）
            difficulties: snapshot.difficulties,
            // 实际口径：「最大出分」强制全量（算法侧也硬编码，双保险）
            precision: snapshot.precision,
            // 普通模式与挑战live 固定方案（选择器已隐藏），见 effectiveScheme
            scheme: snapshot.scheme,
            ...(snapshot.scheme === 4 ? { skillBaselinePercent: snapshot.skillPercent } : {}),
            tgwCardRank: snapshot.tgwRank,
            // 判定比率（默认 AP ⇒ 系数恰为 1，结果与旧版一致）：三个模式都参与
            judgement: {
                perfect: snapshot.judgement[0] ?? 0,
                great: snapshot.judgement[1] ?? 0,
                good: snapshot.judgement[2] ?? 0,
                miss: snapshot.judgement[3] ?? 0,
            },
            // 消耗档倍率（缺省 ×1）：自由live 用火、挑战live 用 CP —— 乘在单局收益的取整内
            liveMusicBoost: LIVE_MUSIC_BOOST[snapshot.liveFire] ?? 1,
            challengeMusicBoost: CHALLENGE_MUSIC_BOOST[snapshot.challengeCp] ?? 1,
            challengeBasis: snapshot.challengeBasis,
            // 「挑战·最大出分」：另一套搜索（逐曲求出分最大的队、逐键模拟出分）；
            // 计分套件拉不到就只出说明；回忆点数（可选）跟着一起传
            ...(wantsMaxScore
                ? {
                      challengeMaxScore: true,
                      liveScoreKit: scoreKit ?? undefined,
                      memories: memoriesSnapshot,
                  }
                : {}),
            event: useEvent
                ? {
                      eventId: running.eventId,
                      liveRewards: running.liveRewards ?? [],
                      bonusBandIds: running.bonusBandIds ?? [],
                      eventType: running.eventType,
                      trialMusicIds: running.trialMusicIds ?? [],
                      // 挑战榜要活动挑战报酬与挑战曲池；只看自由live 时不算这块，省一遍挑战候选
                      ...(wantsChallenge
                          ? {
                                challengeRewards: running.challengeRewards ?? [],
                                // 最大出分：试炼活动用试炼曲池（收益挑战榜仍走挑战曲）
                                challengeMusicIds: wantsMaxScore ? maxScoreIds : (running.challengeMusicIds ?? []),
                            }
                          : {}),
                  }
                : undefined,
        });
        if (token !== computeToken) return;

        if (wantsEvent && !running) {
            output.notes.unshift('当前没有进行中的活动，已按普通模式计算。');
        }
        // 活动在跑、主数据里却查不到这个活动的加成条件行 —— 说明那份查表数据是旧的
        //（缓存过期 / 上游还没同步），此时会算出「加成全 0」的结果，必须明确提示，别让人以为活动没加成。
        if (useEvent && running && !bundleData.eventEffects.some(r => r[0] === running.eventId)) {
            output.notes.unshift(
                `⚠ 主数据里查不到活动 ${running.eventId} 的加成条件行（查表数据可能过期），本页结果未计任何活动加成；` +
                    '已尝试重新校核游戏数据，还不行请稍后再试或反馈。'
            );
        }
        // 同理：账号里有、查表数据里没收录的卡会被算法静默跳过 —— 组出来的队会少掉这些卡，
        // 界面上看不出异样。明确说一句，别让人以为是算法漏算了。
        const knownMembers = new Set(bundleData.mcards.map(c => c[0]));
        const knownSupports = new Set(bundleData.scards.map(c => c[0]));
        const unknownMembers = cards.members.filter(m => !knownMembers.has(m[0])).length;
        const unknownSupports = cards.supports.filter(s => !knownSupports.has(s[0])).length;
        if (unknownMembers || unknownSupports) {
            output.notes.unshift(
                `⚠ 账号里有 ${unknownMembers} 张成员卡 / ${unknownSupports} 张留影卡不在查表数据里（游戏数据可能还没更新），本次未参与组卡。`
            );
        }

        // T.G.W 等级是手填的，顺手存回记录里，下次进来不用再填（按快照里的值）
        if (record.tgwCardRank !== snapshot.tgwRank) {
            void gameAccountApi.patch(record.id, { tgwCardRank: snapshot.tgwRank }).catch(() => undefined);
        }

        // 存一份到浏览器本地：下次想看不用重算（也可以导出 PNG）。
        // 即使用户已经切走页面（组件卸载），结果也要进历史 —— 回来就能在「本机保存的结果」里载入。
        pushDeckHistory({
            recordId: record.id,
            recordLabel,
            server: record.server,
            eventName: running?.eventName,
            mode: snapshot.mode,
            precision: snapshot.precision,
            scheme: snapshot.scheme,
            skillPercent: snapshot.skillPercent,
            tgwRank: snapshot.tgwRank,
            judgement: snapshot.judgement,
            liveFire: snapshot.liveFire,
            challengeCp: snapshot.challengeCp,
            challengeBasis: snapshot.challengeBasis,
            difficulties: snapshot.difficulties,
            result: output,
        });

        if (unmounted || token !== computeToken) {
            if (unmounted) toast.success('组卡计算完成，结果已保存到本机「本机保存的结果」列表');
            return;
        }
        // 记录本次结果实际用的参数（出图/历史的标注跟着结果走，不跟当前选择器）；
        // 「最大出分」固定 100% PERFECT（不读判定选择器），按实际口径记 AP —— 历史重放才一致
        appliedParams.value = snapshot;
        result.value = output;
    } catch (e) {
        if (token !== computeToken) return;
        if (isDeckJobCancelled(e)) return;
        const message = e instanceof ApiError ? e.message : e instanceof Error ? e.message : '计算失败';
        if (unmounted) toast.error(`组卡计算失败：${message}`);
        else error.value = message;
    } finally {
        if (token === computeToken) {
            progress.value = '';
            computing.value = false;
            computeTask?.done();
            computeTask = null;
        }
    }
}

/** 各表的标题（前三张按收益排；`rank` 是自由live 的「最高可达评级」表，评级优先；`score` 只在最大出分模式） */
const METRIC_LABELS: Record<EventMetric, string> = {
    pt: '最高点数',
    items: '最高道具量',
    sum: '点数+道具相加最大',
    rank: '最高可达评级',
    score: '最大出分（逐键模拟）',
};

/** 挑战模式（含「挑战·最大出分」）看挑战榜，其余看自由live 的两组榜 */
const visibleBoards = computed<EventBoard[]>(() => {
    const boards = result.value?.boards ?? [];
    // 按**出结果时**的模式过滤：改完选择器没重算时，展示的仍是上一次那组榜
    return appliedParams.value.mode === 'challenge' || appliedParams.value.mode === 'challengeScore'
        ? boards.filter(b => b.scope === 'challenge')
        : boards.filter(b => b.scope === 'free-all' || b.scope === 'free-band');
});

/** 这个榜是不是「最大出分」那张（逐键模拟的出分表，而不是收益表） */
function isMaxScoreBoard(board: EventBoard): boolean {
    return board.tables.some(t => t.metric === 'score');
}

/**
 * 该行自己的编队：一行文字，**按 1→5 号位列出**（队长固定 3 号位）。
 *
 * 号位必须写出来：顺序 = 游戏里的阵型位次 = 技能发动顺序，换一位就可能换评级；
 * 队长技能也只由 3 号位那张卡出（见 deck.ts 的 LEADER_SLOT_INDEX）。
 */
function deckSummary(deck: DeckSuggestion): string {
    const names = deck.members.map(m => lookups.value?.cardName(m.cardId) || `#${m.cardId}`);
    return names
        .map((name, i) => `${i + 1}. ${name}${i === LEADER_SLOT_INDEX ? '（队长）' : ''}`)
        .join('　');
}

/** 曲目时长（mm:ss，不含结算开销） */
function songDuration(row: EventPick): string {
    const seconds = Math.round(row.musicMs / 1000);
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** 同一首歌里同样能拿到该评级的难度（合并展示） */
function difficultyText(row: EventPick): string {
    const variants = row.difficultyVariants?.length ? row.difficultyVariants : [row.difficulty];
    return `${variants.map(difficultyShortLabel).join('/')} ${row.displayLevel}`;
}

/**
 * 行号：「最大出分」表里是**组内序号**（每首歌一组：1.EX … 4.EZ），其余表就是全表序号。
 * 组的判定 = 连续行里 musicId 相同（算法侧已按曲分组、组内 EX→EZ 排好）。
 */
function rowNumber(rows: EventPick[], i: number): number {
    const row = rows[i];
    let n = 1;
    for (let j = i - 1; j >= 0 && rows[j].musicId === row.musicId; j--) n++;
    return n;
}
/** 「最大出分」表：这一行是不是某首歌的第一行（要出歌名小标题） */
function startsSongGroup(rows: EventPick[], i: number): boolean {
    return i === 0 || rows[i - 1].musicId !== rows[i].musicId;
}

/** 单局实际收益（已由算法乘上活动加成**与消耗倍率**并下取整，这里直接用，别再乘一遍） */
function perPlay(row: EventPick): string {
    return `${row.pointsPerPlay.toLocaleString()} pt + ${row.itemsPerPlay.toLocaleString()} 道具`;
}

// ---------------------------------------------------------------- 结果本地留存 + 导出图片

/**
 * 推算结果存在**浏览器本地**（localStorage），换页、关掉重开都还在 ——
 * 算一次要 2~4 秒（还得先拉账号包与谱面数据），存下来就不用重复算了。
 * 也可以「导出图片」存成 PNG 随时翻。
 *
 * 读写在 `accountPackage/deckHistory.ts`（模块级）：计算在后台线程跑，用户切走页面时
 * 组件会卸载，但结果仍要写进同一份历史，回来能直接载入。
 */

function loadRun(run: SavedRun): void {
    const record = records.value.find(r => r.id === run.recordId);
    if (!record) {
        historyNote.value = '这份结果对应的账号记录已被删除，载入不了。';
        return;
    }
    // 正在后台算的话先停掉，免得旧计算完成后再把刚载入的结果覆盖掉
    if (computing.value) stopCompute();
    selectedId.value = run.recordId;
    mode.value = run.mode;
    precision.value = run.precision;
    scheme.value = run.scheme ?? DEFAULT_SCHEME;
    skillPercent.value = run.skillPercent?.length ? [...run.skillPercent] : [...DEFAULT_SKILL_PERCENT];
    tgwRank.value = run.tgwRank;
    // 判定/消耗/口径/难度跟着这份记录还原（旧记录缺省 = 当时的实际口径：AP、×1、效率、四难度全算）
    judgementPercent.value = run.judgement?.length === 4 ? [...run.judgement] : [...DEFAULT_JUDGEMENT];
    fireCount.value = run.liveFire ?? 0;
    challengeCp.value = run.challengeCp ?? 200;
    challengeBasis.value = run.challengeBasis ?? 'hour';
    difficulties.value = run.difficulties?.length ? [...run.difficulties] : [...LEGACY_SEARCH_DIFFICULTIES];
    appliedParams.value = {
        mode: run.mode,
        precision: run.precision,
        scheme: run.scheme ?? DEFAULT_SCHEME,
        skillPercent: [...skillPercent.value],
        tgwRank: run.tgwRank,
        judgement: [...judgementPercent.value],
        liveFire: fireCount.value,
        challengeCp: challengeCp.value,
        challengeBasis: challengeBasis.value,
        difficulties: [...difficulties.value],
    };
    result.value = run.result;
    void loadEventContext();
    warmUp();
}

function removeRun(id: string): void {
    removeDeckHistoryEntry(id);
}

function whenText(ms: number): string {
    return formatDateShort(ms, true);
}

function stamp(): string {
    const d = new Date();
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

/** 正在出图的那个榜的下标（普通模式那张用 -1）；同一时间只出一个，别几路一起抢素材站 */
const exportBusy = computed(() => exporting.value !== null);

function metaOf(record: NonNullable<typeof selected.value>): ResultImageMeta {
    return {
        title: record.label || record.playerName || `记录 ${record.id}`,
        server: record.server,
        serverLabel: SERVER_LABELS[record.server],
        playerId: record.playerId || '—',
        mode: appliedParams.value.mode,
        // 「最大出分」不走搜索方案（它有自己的搜索），别在图上写「方案1」误导
        precisionLabel:
            appliedParams.value.mode === 'challengeScore'
                ? '最大出分·逐键模拟（全量）'
                : `方案${appliedParams.value.scheme}·${appliedParams.value.precision === 'full' ? '全量' : '精确'}`,
        tgwRank: appliedParams.value.tgwRank,
        eventName: runningEvent.value?.eventName,
        // 难度写实际用的那一组（改勾选但没重算时，图上的标注仍与结果一致）
        difficultiesLabel: appliedDifficultiesLabel.value,
        // 判定/消耗只在**非默认**时进图（默认口径图上不必多一行字）
        judgementLabel: appliedJudgementLabel.value ?? undefined,
        consumeLabel: appliedConsumeLabel.value ?? undefined,
        computedAt: Date.now(),
    };
}

function fileNameOf(record: NonNullable<typeof selected.value>, label: string): string {
    return `组卡-${record.label || record.playerName || record.id}-${label}-${stamp()}.png`;
}

/**
 * 活动模式：**一个范围一个按钮**，点哪个就出哪个榜的图（卡图也只拉这个榜用得上的那些）。
 *
 * 出图全在浏览器里画，不经过服务端 —— 只有卡图要从素材站拉回来，所以要等一小会儿。
 */
async function exportBoard(index: number): Promise<void> {
    const record = selected.value;
    const board = result.value?.boards?.[index];
    if (!record || !result.value || !lookups.value || !board || exportBusy.value) return;
    exporting.value = index;
    try {
        const file = await renderBoardImage(metaOf(record), result.value, board, lookups.value);
        downloadBlob(file.blob, fileNameOf(record, file.label));
        toast.success(`已导出「${board.title}」`);
    } catch (e) {
        toast.error(e instanceof Error ? e.message : '导出图片失败');
    } finally {
        exporting.value = null;
    }
}

/** 普通模式：队伍与歌曲排行挤在一张图里就够（行数少），仍旧只出一个文件 */
async function exportPng(): Promise<void> {
    const record = selected.value;
    if (!result.value || !record || !lookups.value || exportBusy.value) return;
    exporting.value = -1;
    try {
        const file = await renderResultImage(metaOf(record), result.value, lookups.value);
        downloadBlob(file.blob, fileNameOf(record, file.label));
        toast.success('已导出 PNG');
    } catch (e) {
        toast.error(e instanceof Error ? e.message : '导出图片失败');
    } finally {
        exporting.value = null;
    }
}
</script>

<template>
    <div class="deck-builder">
        <StateBlock v-if="loading" state="loading" />
        <StateBlock
            v-else-if="!usable.length"
            state="empty"
            title="还没有可用于组卡的记录"
            description="先导入一个游戏账号包，再回到这里组卡。"
        />

        <template v-else>
            <ExactDeckPanel
                v-if="mode === 'exact'"
                :records="usable"
                :initial-record-id="selectedId"
                @exit="mode = 'normal'"
                @record-change="selectedId = $event"
            />
            <template v-else>
            <section class="card controls">
                <div class="row-wrap">
                    <BaseField label="账号记录" hint="多个导入记录时选一个">
                        <select v-model.number="selectedId" @change="onRecordChange">
                            <option v-for="r in usable" :key="r.id" :value="r.id">
                                {{ r.label || r.playerName || `记录 ${r.id}` }} · {{ SERVER_LABELS[r.server] }}
                            </option>
                        </select>
                    </BaseField>

                    <BaseField
                        label="模式"
                        :hint="runningEvent ? `进行中的活动：${runningEvent.eventName}` : '当前没有进行中的活动，活动模式会退回普通模式'"
                    >
                        <select v-model="mode">
                            <option value="normal">普通 · 最高综合力 + 效率曲</option>
                            <option value="free">活动·自由live · 收益最大化</option>
                            <option value="challenge" :disabled="!challengeAvailable">
                                活动·挑战live · 收益最大化{{ challengeAvailable ? '（仅活动挑战曲）' : '（本活动无挑战曲）' }}
                            </option>
                            <option value="challengeScore" :disabled="!maxScoreAvailable">
                                {{ isTrialEvent ? '试炼·最大出分' : '挑战·最大出分' }}{{
                                    maxScoreAvailable
                                        ? (isTrialEvent ? '（逐键模拟 · 三首试炼曲各求最优队）' : '（逐键模拟 · 所选难度逐张求最优队）')
                                        : (isTrialEvent ? '（本活动无试炼曲）' : '（本活动无挑战曲）')
                                }}
                            </option>
                            <option value="exact">精确搜索 · ournotes-deck（精确 Top-K · 全部算法）</option>
                        </select>
                    </BaseField>

                    <!-- 参与搜索的谱面难度（所有模式共用）：勾选哪个，哪个才进搜索池。
                         外壳用 div：里面是勾选框组，不能再套一层 label（点标题会误切第一个框）。 -->
                    <BaseField
                        as="div"
                        label="搜索难度"
                        hint="勾选的难度才进入搜索池（普通效率曲 / 自由·挑战收益榜 / 最大出分共用）；至少选一个。默认 HD + EX"
                    >
                        <div class="diff-checks">
                            <label v-for="d in DIFFICULTY_OPTIONS" :key="d.value" class="diff-check">
                                <!-- 计算在后台线程跑：不锁任何控件，用户可以边算边改参数（改完再点「开始计算」） -->
                                <input v-model="difficulties" type="checkbox" :value="d.value" />
                                <span>{{ d.label }}</span>
                            </label>
                        </div>
                    </BaseField>

                    <!-- 「挑战·最大出分」**强制全量模型**（算法侧硬编码 full），选择器在这里隐藏、改出说明 -->
                    <BaseField
                        v-if="mode !== 'challengeScore'"
                        label="计算精度"
                        hint="全量会多算队长技能/类型链接/类型加成/偏好曲/T.G.W"
                    >
                        <select v-model="precision">
                            <option value="precise">精确 · 卡力 + 角色等级 + 留影 + 乐队道具</option>
                            <option value="full">全量 · 再加上队长技能 / 类型链接 / 类型加成 / 偏好曲 / T.G.W</option>
                        </select>
                    </BaseField>
                    <p v-else class="xs muted fixed-scheme-hint">
                        「{{ isTrialEvent ? '试炼' : '挑战' }}·最大出分」<b>强制全量模型</b>（队长技能按扩展口径：条件组 / 累计型 / 技能类别目标，
                        回忆点数计入）—— 没有精度可选。
                    </p>

                    <!--
                        搜索方案**只在活动·自由live 显示**：它是为自由live 的曲池/取序设计的。
                        普通模式固定「全曲 + 实际 live 技能基准」，挑战live 固定「全谱搜索」（活动挑战曲全部
                        参与 + 实际基准）—— 这两个模式下方案不通向任何不同结果，露着会让人以为它生效。
                        （算法侧见 effectiveScheme：普通模式按方案0、挑战live 按方案1 调用。）
                    -->
                    <BaseField
                        v-if="schemesApply"
                        label="搜索方案"
                        hint="按精准度降序排列（0 最准）；默认方案1·暴力枚举（所选难度的全部谱面、零池剪枝，详见下方对照）。只作用于活动·自由live"
                    >
                        <select v-model.number="scheme">
                            <option :value="0">方案0 · 全曲 + 实际基准（精准度 ★★★★★ / 效率 ★★★）</option>
                            <option :value="1">方案1 · 暴力枚举 · 所选难度全谱面、零池剪枝（默认）（精准度 ★★★★★ / 效率 ★★）</option>
                            <option :value="2">方案2 · 均值基准取序 · 卡库练度识别（精准度 ★★★★☆ / 效率 ★★★）</option>
                            <option :value="3">方案3 · 曲长前 50 · 适合高练度（精准度 ★★★☆ / 效率 ★★★）</option>
                            <option :value="4">方案4 · 基准取序 · 可自定义（精准度 ★★★ / 效率 ★★★）</option>
                            <option :value="5">方案5 · 队伍反采 · 先编队伍反推歌曲（精准度 ★★☆ / 效率 ★★★★★）</option>
                        </select>
                    </BaseField>
                    <p v-else class="xs muted fixed-scheme-hint">
                        <template v-if="mode === 'normal'">
                            普通模式固定「全曲 + 实际技能基准」：不做池筛选，评级与出分按各卡 live 技能
                            在该卡技能等级下的实际比率算 —— 没有搜索方案可选。
                        </template>
                        <template v-else-if="mode === 'challengeScore'">
                            {{ isTrialEvent ? '试炼' : '挑战' }}·最大出分拿官方谱面<b>逐键模拟</b>，
                            对{{ isTrialEvent ? '三首试炼曲' : '每首挑战曲' }}<b>所选难度的谱面各求一次</b>
                            <b>出分最大</b>的队伍（技能窗口逐槽叠加、含留影支援的时长延长；卡序按出分联合优化，
                            并给出该队 120 种<b>技能触发顺序</b>的出分对照）—— 没有搜索方案可选。
                        </template>
                        <template v-else>
                            挑战live 固定<b>方案1 · 暴力枚举</b>：活动挑战曲中<b>所选难度</b>的谱面<b>全部</b>参与、
                            不对谱面池做任何剪枝 —— 没有搜索方案可选。
                        </template>
                    </p>

                    <!-- 方案4（基准取序）：五槽技能基准手填（参考站「五项手填值」同款；默认全 60%）。
                         只有自由live 会走到这里（普通/挑战live 的方案是固定的，选择器与它都不显示）。 -->
                    <BaseField
                        v-if="schemesApply && scheme === 4"
                        label="技能基准（%）"
                        hint="五槽手填值（默认全 60 = +60%）：每槽一个「持续 5 秒、无条件」的普通加分技能值，与参考站「五项手填值」同口径。只作用于活动·自由live"
                    >
                        <div class="skill-inputs">
                            <input
                                v-for="i in 5"
                                :key="i"
                                v-model.number="skillPercent[i - 1]"
                                type="number"
                                min="0"
                                max="1000"
                                step="5"
                            />
                        </div>
                    </BaseField>

                    <!--
                        T.G.W 等级**存档里读不到**，所以让用户自己填（用户明确要求：缺失的数据交给自己输入）。
                        它只在全量模型里参与计算，所以放在精度选项旁边。
                    -->
                    <BaseField
                        v-if="precision === 'full' || mode === 'challengeScore'"
                        label="T.G.W CARD 等级"
                        hint="1~21，没订阅就填 1。账号包里没有这个值，只能手填"
                    >
                        <input v-model.number="tgwRank" type="number" min="1" max="21" step="1" />
                    </BaseField>

                    <!--
                        「挑战·最大出分」专用：回忆点数（可选输入）。
                        游戏存档里只有解锁标记、没有点数（haneoka 同款也是手填），缺省 0 = 不计入。
                        角色回忆按角色、歌曲回忆只列本活动的挑战曲（本模式只用到这些）。
                    -->
                    <div v-if="mode === 'challengeScore'" class="memory-panel">
                        <button type="button" class="memory-toggle" @click="memoryPanelOpen = !memoryPanelOpen">
                            回忆点数（可选）{{ memoryPanelOpen ? ' ▾' : ' ▸' }}
                            <span class="xs muted">未填 = 0；直加点数，计入综合力</span>
                        </button>
                        <div v-if="memoryPanelOpen" class="memory-body">
                            <div v-if="challengeSongList.length" class="memory-group">
                                <p class="xs muted">歌曲回忆（本次活动的{{ isTrialEvent ? '试炼曲' : '挑战曲' }}）</p>
                                <div class="memory-grid">
                                    <label v-for="s in challengeSongList" :key="`song-${s.id}`" class="memory-item">
                                        <span class="xs" :title="s.title">{{ s.title }}</span>
                                        <input
                                            v-model.number="memoryMusic[s.id]"
                                            type="number"
                                            min="0"
                                            step="10"
                                            placeholder="0"
                                        />
                                    </label>
                                </div>
                            </div>
                            <div class="memory-group">
                                <p class="xs muted">角色回忆（按角色）</p>
                                <div class="memory-grid">
                                    <label v-for="c in memoryCharacterList" :key="`char-${c.id}`" class="memory-item">
                                        <span class="xs" :title="c.name">{{ c.name }}</span>
                                        <input
                                            v-model.number="memoryCharacters[c.id]"
                                            type="number"
                                            min="0"
                                            step="10"
                                            placeholder="0"
                                        />
                                    </label>
                                </div>
                            </div>
                        </div>
                    </div>

                    <!--
                        判定比率（PERFECT/GREAT/GOOD/MISS 的占比）：**只影响期望得分与评级门槛**
                        （权重 P100/G80/O50/M0，乘在谱面 rate 上），不影响编队与加成。
                        默认 AP（100/0/0/0）时分数系数恰为 1.0 —— 与旧结果逐字节一致。
                        其余三个模式都显示、都生效；「挑战·最大出分」固定 100% PERFECT（用户口径：不可调），隐藏。
                    -->
                    <BaseField
                        v-if="mode !== 'challengeScore'"
                        label="判定比率（%）"
                        hint="PERFECT/GREAT/GOOD/MISS 的占比（之和须为 100）：只影响期望得分与评级门槛；默认 AP = 现口径"
                    >
                        <div class="skill-inputs judge-inputs">
                            <span v-for="(label, i) in JUDGE_LABELS" :key="label" class="judge-item">
                                <!-- 外层 BaseField 就是 <label>：点小标题会触发它的默认行为（聚焦第一个输入框），
                                     所以这里 prevent 掉 —— 点标题不该动别处的焦点 -->
                                <span class="xs muted" @click.prevent>{{ label }}</span>
                                <input v-model.number="judgementPercent[i]" type="number" min="0" max="100" step="5" />
                            </span>
                            <BaseButton size="sm" variant="ghost" @click="resetJudgement">AP</BaseButton>
                            <span class="judge-state xs" :class="judgementValid ? 'muted' : 'judge-bad'">
                                f = {{ judgementFactorValue.toFixed(3) }}
                                <template v-if="!judgementValid">· 判定比率之和必须是 100%（当前 {{ judgementSum }}%）</template>
                            </span>
                        </div>
                    </BaseField>
                    <p v-else class="xs muted fixed-scheme-hint">
                        「挑战·最大出分」固定 <b>100% PERFECT · 满血</b>：判定比率不可调（逐键模拟里技能按
                        PERFECT 口径吃满；LIFE 条件按满血判定）。
                    </p>

                    <!-- 消耗档：倍率乘在单局收益的**取整内**（点数整笔、道具逐种类），不是先取整再乘 -->
                    <BaseField
                        v-if="mode === 'free'"
                        label="消耗（火）"
                        hint="倍率乘在单局收益的取整内；0 火 = ×1（默认），1/2/3/4/5/10 火 → ×5/10/15/20/25/50"
                    >
                        <select v-model.number="fireCount">
                            <option v-for="(mult, fire) in LIVE_MUSIC_BOOST" :key="fire" :value="Number(fire)">
                                {{ Number(fire) === 0 ? '0 火（×1）' : `${fire} 火（×${mult}）` }}
                            </option>
                        </select>
                    </BaseField>

                    <BaseField
                        v-if="mode === 'challenge'"
                        label="消耗（CP）"
                        hint="倍率乘在单局收益的取整内；200 CP = ×1（默认），400/800/1600 CP → ×2/4/8"
                    >
                        <select v-model.number="challengeCp">
                            <option v-for="(mult, cp) in CHALLENGE_MUSIC_BOOST" :key="cp" :value="Number(cp)">{{ cp }} CP（×{{ mult }}）</option>
                        </select>
                    </BaseField>

                    <BaseField
                        v-if="mode === 'challenge'"
                        label="收益口径"
                        hint="效率 = 收益/时（默认，曲长参与）；单局 = 收益/次（三张表都按单局值排序与取行，曲长不参与）"
                    >
                        <select v-model="challengeBasis">
                            <option value="hour">效率（收益/时）</option>
                            <option value="play">单局（收益/次）</option>
                        </select>
                    </BaseField>
                </div>

                <div class="actions">
                    <BaseButton variant="primary" :loading="computing" @click="compute">开始计算</BaseButton>
                    <BaseButton v-if="computing" variant="ghost" @click="stopCompute">停止计算</BaseButton>
                    <!-- 活动模式一个范围一个按钮：想看哪组榜就出哪张，卡图也只拉那一组要用的 -->
                    <template v-if="result && result.mode === 'event' && result.boards?.length">
                        <BaseButton
                            v-for="(board, i) in result.boards"
                            :key="board.scope"
                            :loading="exporting === i"
                            :disabled="exportBusy && exporting !== i"
                            @click="exportBoard(i)"
                        >
                            导出 {{ board.title }}
                        </BaseButton>
                    </template>
                    <BaseButton v-else-if="result" :loading="exporting === -1" @click="exportPng">导出图片 PNG</BaseButton>
                    <span v-if="progress" class="muted small">{{ progress }}</span>
                    <span v-else-if="eventLoading" class="muted small">正在查当前活动…</span>
                    <!-- 数据是进页面就在后台拉的，这里只说明「为什么第一次按会快」 -->
                    <span v-else-if="deckDataLoading" class="muted small">正在后台准备数据…（可以先看别的，回来就能算）</span>
                    <span v-if="computing" class="xs muted">计算在后台线程进行，页面仍可正常操作；修改参数不会影响本次结果</span>
                </div>

                <!-- 各方案对照只在自由live 显示 —— 其余模式方案被固定，列出来只会误导 -->
                <details v-if="schemesApply" class="scheme-notes">
                    <summary class="xs muted">各方案对照（按精准度降序编号：0 最准；精准度 = 接近真实最优的程度；效率 = 出结果的成本）</summary>
                    <ul class="xs muted">
                        <li>
                            <b>方案0 · 全曲 + 实际基准</b>（精准度 ★★★★★ / 效率 ★★★）：<b>所选难度内全曲</b>参与
                            （不做混池），逐队用各队实际 live 技能判定评级。优势：零漏选、最精确（配支配剪枝后成本≈其余方案）；
                            劣势：实现最重，曲库大时线性扫描成本会增长。
                        </li>
                        <li>
                            <b>方案1 · 暴力枚举 · 所选难度全谱面、零池剪枝（默认）</b>（精准度 ★★★★★ / 效率 ★★）：候选 = <b>所选
                            难度的全部谱面</b>，<b>不对谱面池做任何剪枝</b> —— 不做混池、不按曲长截断，
                            每张谱面都对候选编队求一遍最佳编队与产出。优势：曲池层面零漏选（别的方案的漏选风险都在这里没有）；
                            劣势：谱面多，扫描与精修最费时（挑战live 固定用它）。
                        </li>
                        <li>
                            <b>方案2 · 均值基准取序 · 卡库练度识别</b>（精准度 ★★★★☆ / 效率 ★★★）：
                            先按成员池的权力加权中位数基准（识别卡库练度）排曲选池，再逐队用实际基准定最佳队。
                            优势：成本≈方案0；排序贴近典型队伍，最终数字精确；劣势：池边界仍有 ±10% 漏选。
                        </li>
                        <li>
                            <b>方案3 · 曲长前 50 · 适合高练度</b>（精准度 ★★★☆ / 效率 ★★★）：<b>池子</b>只取 BGM
                            最短的 50 首（这是它与其它方案唯一的区别），挑队/评级与其它以歌为基准的方案同一套口径
                            —— 所以同曲同表产出的队伍与它们完全一致。优势：曲表短、练度越高越贴合；
                            劣势：只看曲长前 50，长曲的高评级高报酬组合不查。
                        </li>
                        <li>
                            <b>方案4 · 基准取序 · 可自定义</b>（精准度 ★★★ / 效率 ★★★）：成员池 18 × 留影 9 组
                            全枚举 + 支配剪枝 + 逐曲扫描；<b>五槽手填值</b>（默认全 +60%，可改；对应参考站「五项手填值」
                            口径）只用于<b>初步排序（选池/取序）</b> —— 评级与收益和别的方案一样按各队实际 live 技能算。
                            优势：成熟稳定、口径可控（bot 活动模式用同款）；劣势：手填值只影响选池，池边界仍是启发式。
                        </li>
                        <li>
                            <b>方案5 · 队伍反采 · 先编队伍反推歌曲</b>（精准度 ★★☆ / 效率 ★★★★★）：从最高综合力队
                            起步逐档替换加成卡（每档按三种准则各取前 2 张代表：力 / 力×技能基准 / 力×参数加成，
                            即每档 6 队），收益停更即止，秒级出结果、直接给出「哪套队打哪些歌」。
                            它是唯一<b>以队伍为基准</b>（反采）的方案，给出的队伍本来就可能与其他「以歌曲为基准」的方案不同
                            （用户口径：可接受）；劣势：单链贪心会漏多槽联动的组合、每档只取代表，产出通常偏弱。
                        </li>
                    </ul>
                </details>

                <!-- 本机保存的推算结果：算一次要几秒，存下来就能反复翻，不用重算 -->
                <div v-if="history.length" class="history">
                    <p class="xs muted">本机保存的结果（存在浏览器里，换页/重开还在）：</p>
                    <ul>
                        <li v-for="h in history" :key="h.id">
                            <span class="hist-label">
                                {{ h.recordLabel }} · {{ MODE_LABELS[h.mode] }} ·
                                <!-- 「最大出分」不走搜索方案，别在历史里写「方案1」误导 -->
                                <template v-if="h.mode === 'challengeScore'">自身搜索</template>
                                <template v-else>
                                    方案{{ h.scheme ?? DEFAULT_SCHEME }}<template v-if="(h.scheme ?? DEFAULT_SCHEME) === DEFAULT_SCHEME">（技能 {{ (h.skillPercent ?? DEFAULT_SKILL_PERCENT).join('/') }}）</template>
                                </template>
                                · 难度 {{ difficultyChoiceText(h.difficulties ?? LEGACY_SEARCH_DIFFICULTIES) }}
                                · {{ h.precision === 'full' ? '全量' : '精确' }}
                                <span class="muted">{{ whenText(h.savedAt) }}</span>
                            </span>
                            <BaseButton size="sm" @click="loadRun(h)">载入</BaseButton>
                            <BaseButton size="sm" variant="ghost" @click="removeRun(h.id)">删除</BaseButton>
                        </li>
                    </ul>
                </div>
                <p v-if="historyNote" class="xs muted">{{ historyNote }}</p>

                <p v-if="error" class="error">{{ error }}</p>
            </section>

            <template v-if="result">
                <section v-if="!result.decks.length" class="card">
                    <p class="muted">{{ result.notes.join(' ') }}</p>
                </section>

                <template v-else>
                    <!-- 队伍（普通模式） -->
                    <!--
                        只有普通模式需要单开这一栏（它没有"每行自带编队"这回事）。
                        活动模式的编队**跟着各行一起排**（见下面 .row-team）——
                        像 bot 出图那样"曲目 + 编队 + 收益"在同一张卡里，
                        而不是把队伍抽出来单放一栏让人来回对。
                    -->
                    <section v-if="result.mode === 'normal'" class="card">
                        <h2 class="card-title">最高综合力队伍</h2>
                        <div v-for="(deck, di) in result.decks" :key="di" class="deck">
                            <div class="deck-head">
                                <b>组合 {{ di + 1 }}</b>
                                <span class="power">综合力 <b>{{ deck.power.total.toLocaleString() }}</b></span>

                                <span v-if="deck.bonus" class="bonus">
                                    活动点 +{{ (deck.bonus.eventPt / 100).toFixed(2) }}%
                                    <template v-if="deck.bonus.shopPt"> · 交换所 +{{ (deck.bonus.shopPt / 100).toFixed(2) }}%</template>
                                </span>
                            </div>

                            <div class="team">
                                <AssetTile
                                    v-for="(m, i) in deck.members"
                                    :key="`m${i}`"
                                    :src="cardThumbUrl(server, m.cardId)"
                                    :name="lookups?.cardName(m.cardId)"
                                    :kind="i === LEADER_SLOT_INDEX ? '队长（3 号位）' : '成员卡'"
                                    :id="m.cardId"
                                    :caption="`Lv.${m.level}`"
                                    :detail="[`特训 ${m.training} · 觉醒 ${m.awakening + 1}`]"
                                />
                                <span class="sep" aria-hidden="true">+</span>
                                <AssetTile
                                    v-for="(s, i) in deck.supports"
                                    :key="`s${i}`"
                                    :src="supportThumbUrl(server, lookups?.supportAssetId(s.cardId) ?? 0)"
                                    :name="lookups?.supportName(s.cardId)"
                                    kind="留影卡"
                                    :id="s.cardId"
                                    :caption="`Lv.${s.level}`"
                                    :detail="[`限界突破 ${s.limitBreak + 1}`]"
                                />
                            </div>

                            <details class="breakdown">
                                <summary>综合力明细</summary>
                                <dl class="facts">
                                    <div><dt>卡片自身</dt><dd>{{ deck.power.components.members?.toLocaleString() }}</dd></div>
                                    <div><dt>角色等级</dt><dd>{{ deck.power.components.characterRank?.toLocaleString() }}</dd></div>
                                    <div><dt>留影卡支援</dt><dd>{{ deck.power.components.snaps?.toLocaleString() }}</dd></div>
                                    <div><dt>乐队道具</dt><dd>{{ deck.power.components.bandItems?.toLocaleString() }}</dd></div>
                                    <!-- 全量模型独有的几项（「最大出分」强制全量，这里的判断要用实际档） -->
                                    <template v-if="effectivePrecision === 'full'">
                                        <div><dt>队长技能</dt><dd>{{ deck.power.components.leaderSkill?.toLocaleString() }}</dd></div>
                                        <div><dt>类型链接</dt><dd>{{ deck.power.components.typeLink?.toLocaleString() }}</dd></div>
                                        <div><dt>T.G.W CARD</dt><dd>{{ deck.power.components.tgwCard?.toLocaleString() }}</dd></div>
                                        <div v-if="deck.power.components.memories">
                                            <dt>回忆点数</dt>
                                            <dd>{{ deck.power.components.memories?.toLocaleString() }}</dd>
                                        </div>
                                    </template>
                                </dl>
                                <p v-if="effectivePrecision === 'full'" class="xs muted">
                                    「类型加成」与「偏好曲」跟着歌走，不在这份队伍基准值里 ——
                                    挑歌时按每首歌单独计入（下面的曲目列表用的就是这个含歌的综合力）。
                                </p>
                                <p v-else class="xs muted">
                                    未计入队长技能、类型链接、类型加成、偏好曲与 T.G.W CARD；
                                    想要这些请把上面的「计算精度」切到全量。
                                </p>
                            </details>
                        </div>
                    </section>

                    <!-- 活动模式：分范围的多表收益（每一行都自带它自己的编队）；「最大出分」是另一套口径 -->
                    <section v-for="board in visibleBoards" :key="board.scope" class="card">
                        <h2 class="card-title">{{ board.title }}</h2>
                        <p v-if="isMaxScoreBoard(board)" class="card-sub">
                            分 = <b>逐键模拟</b>：拿官方谱面逐音符算分、技能按发动时刻逐槽开窗（窗口长含留影支援的时长延长）。
                            本站口径 = 激奏 off / 100% PERFECT / 满血 / 不计 JUST 与 luck，{{ appliedDifficultiesLabel }} 分开算、强制全量模型，
                            每行都配它自己那套「出分最大」的编队。<b>仅供参考</b>：未计激奏与 JUST 判定 —— 游戏内实际分数只会更高。
                            <template v-if="appliedJudgementText"> · {{ appliedJudgementText }}</template>
                        </p>
                        <p v-else class="card-sub">
                            <!-- 单局口径（挑战榜可选）：整段换措辞 —— 三张表都按单局值排，曲长不参与 -->
                            <template v-if="board.basis === 'play'">
                                收益 = 该评级报酬 ×(1+活动加成) × 消耗倍率，按<b>单局</b>计（点数整笔、道具逐种类下取整）；
                                三张表都按单局值排序与取行，<b>曲长不参与</b>。
                                相加分 = 点数/{{ Math.round(board.ptMax).toLocaleString() }} + 道具/{{ Math.round(board.itemsMax).toLocaleString() }}
                                （本组基准，组内可比、跨组不可比）。每一行都配它自己那套编队。
                            </template>
                            <template v-else>
                                收益 = 该评级报酬 ×(1+活动加成) × 局/时（<b>单局收益下取整</b>：点数整笔、道具逐种类）；同评级下加成高者胜，不同评级直接比乘积。
                                相加分 = 点数/{{ Math.round(board.ptMax).toLocaleString() }} + 道具/{{ Math.round(board.itemsMax).toLocaleString() }}
                                （本组基准，组内可比、跨组不可比）。每一行都配它自己那套编队。
                            </template>
                            <template v-if="appliedJudgementText"> · {{ appliedJudgementText }}</template>
                            <template v-if="appliedConsumeLabel"> · {{ appliedConsumeLabel }}</template>
                        </p>

                        <div v-for="table in board.tables" :key="table.metric" class="metric-block">
                            <!-- 「最大出分」的主标题就是 board.title（最大出分），此处不再重复一遍 -->
                            <h3 v-if="table.metric !== 'score'" class="metric-title">{{ METRIC_LABELS[table.metric] }}</h3>
                            <!-- 这一张不按收益排：先看评级，同级才比时长；编队也换成「同评级里加成最高」口径 -->
                            <p v-if="table.metric === 'rank'" class="xs muted metric-hint">
                                按最高可达评级排（同级时长最短）：每曲取该曲可达的最高评级，编队取同评级里
                                加成（活动点+交换所）最高的那套 —— 不按收益排。
                            </p>
                            <!-- 「最大出分」按曲分组：组头 = 歌名（副标题），组内 = 1.EX / 2.HD / 3.NM / 4.EZ -->
                            <ol class="ranks" :class="{ grouped: table.metric === 'score' }">
                                <li v-for="(row, i) in table.rows" :key="`${row.musicId}-${row.difficulty}`">
                                    <div
                                        v-if="table.metric === 'score' && startsSongGroup(table.rows, i)"
                                        class="group-head"
                                    >
                                        {{ lookups?.songTitle(row.musicId) || `乐曲 ${row.musicId}` }}
                                        <span class="mono xs muted">#{{ row.musicId }}</span>
                                        <span class="xs muted">{{ lookups?.songBand(row.musicId) }}</span>
                                    </div>
                                    <span class="rank">{{ table.metric === 'score' ? rowNumber(table.rows, i) : i + 1 }}</span>
                                    <AssetTile
                                        class="mini"
                                        :src="cardThumbUrl(server, row.deck.members[LEADER_SLOT_INDEX]?.cardId ?? 0)"
                                        :name="lookups?.cardName(row.deck.members[LEADER_SLOT_INDEX]?.cardId ?? 0)"
                                        kind="队长"
                                        :id="row.deck.members[LEADER_SLOT_INDEX]?.cardId"
                                    />
                                    <div class="rank-body">
                                        <div class="rank-main">
                                            <!-- 「最大出分」的歌名已在组头，行内不再重复 -->
                                            <template v-if="table.metric !== 'score'">
                                                {{ lookups?.songTitle(row.musicId) || `乐曲 ${row.musicId}` }}
                                                <span class="mono xs muted">#{{ row.musicId }}</span>
                                                <span class="xs muted">{{ lookups?.songBand(row.musicId) }}</span>
                                                <span class="mono xs muted">{{ songDuration(row) }}</span>
                                            </template>
                                            <span class="diff-item">
                                                {{ difficultyText(row) }}
                                                <span class="badge" :class="`r${row.rankNumber}`">{{ row.rankLabel }}</span>
                                                <span class="xs muted">（需综合力 {{ row.requiredPower > 0 ? row.requiredPower.toLocaleString() : '—' }}）</span>
                                            </span>
                                            <span class="eq">=</span>
                                            <!-- 最大出分：主指标就是模拟出分；单局口径：换成「/次」；其余：点/时与道具/时 -->
                                            <template v-if="table.metric === 'score'">
                                                <b class="pt">{{ row.score.toLocaleString() }} 分</b>
                                                <span class="xs muted">（模拟出分）</span>
                                            </template>
                                            <template v-else-if="board.basis === 'play'">
                                                <b class="pt">{{ row.pointsPerPlay.toLocaleString() }} 点数/次</b>
                                                <b class="items">· 道具 {{ row.itemsPerPlay.toLocaleString() }}/次</b>
                                            </template>
                                            <template v-else>
                                                <b class="pt">{{ Math.round(row.pointsPerHour).toLocaleString() }} pt/h</b>
                                                <b class="items">· 道具 {{ Math.round(row.itemsPerHour) }}/h</b>
                                            </template>
                                            <span v-if="table.metric === 'sum'" class="mono">· 相加 {{ row.sumScore.toFixed(2) }}</span>
                                        </div>
                                        <div class="xs muted">
                                            {{ (row.playMs / 1000).toFixed(0) }} 秒/局 ·
                                            {{ row.playsPerHour.toFixed(1) }} 局/时 ·
                                            <template v-if="table.metric === 'score'">队伍综合力 {{ row.power.toLocaleString() }}</template>
                                            <template v-else>
                                                单局 {{ perPlay(row) }} ·
                                                队伍综合力 {{ row.power.toLocaleString() }}
                                                <template v-if="row.drops.length">
                                                    · 掉落 {{ row.drops.map(d => `${d.name}×${d.perPlay}`).join('、') }}
                                                </template>
                                            </template>
                                        </div>
                                        <!--
                                            「最大出分」专用：**队长与编队固定**、只换技能触发顺序时该队的出分对照。
                                            顺序 a-b-c-d-e = 第 1~5 个技能触发点分别放队伍第几张卡的技能；
                                            行上的出分 = 其中最大的一套（展开可见全部对照，按分数归并）。
                                        -->
                                        <details v-if="row.orderScores" class="row-deck order-scores">
                                            <summary>
                                                技能触发顺序出分（队长/编队固定，仅换顺序）：最优
                                                {{ row.orderScores.best.toLocaleString() }}（顺序
                                                {{ row.orderScores.orders[0]?.order.join('-') }}）·
                                                最低 {{ row.orderScores.worst.toLocaleString() }} ·
                                                平均 {{ Math.round(row.orderScores.mean).toLocaleString() }} ·
                                                共 {{ row.orderScores.orders.length }} 档分数（120 种顺序归并）
                                            </summary>
                                            <p class="xs muted order-hint">
                                                顺序 a-b-c-d-e = 第 1~5 个技能触发点分别放「队伍第 a~e 张卡」的技能
                                                （队长 = 3 号位那张，不随顺序变）。
                                            </p>
                                            <ul class="order-list">
                                                <li v-for="(group, gi) in row.orderScores.orders" :key="group.order.join('-')">
                                                    <span class="mono">顺序 {{ group.order.join('-') }}</span>
                                                    <span class="eq">=</span>
                                                    <b :class="gi === 0 ? 'pt' : ''">{{ group.score.toLocaleString() }} 分</b>
                                                    <span v-if="group.count > 1" class="xs muted">（{{ group.count }} 种顺序同分）</span>
                                                    <span v-if="gi === 0" class="xs muted">← 最优（行上出分）</span>
                                                </li>
                                            </ul>
                                        </details>
                                        <!-- 该行自己的编队：默认一行名字，展开才拉卡图（一次几十条，全展开会打爆图片请求） -->
                                        <details class="row-deck">
                                            <summary>
                                                编队：{{ deckSummary(row.deck) }}
                                                <span class="mono">综合力 {{ row.deck.power.total.toLocaleString() }}</span>
                                                <span v-if="row.deck.bonus" class="bonus">
                                                    点 +{{ (row.deck.bonus.eventPt / 100).toFixed(1) }}% · 交换所 +{{ (row.deck.bonus.shopPt / 100).toFixed(1) }}%
                                                </span>
                                            </summary>
                                            <div class="team">
                                                <AssetTile
                                                    v-for="(m, mi) in row.deck.members"
                                                    :key="`m${mi}`"
                                                    :src="cardThumbUrl(server, m.cardId)"
                                                    :name="lookups?.cardName(m.cardId)"
                                                    :kind="mi === LEADER_SLOT_INDEX ? '队长（3 号位）' : '成员卡'"
                                                    :id="m.cardId"
                                                    :caption="`Lv.${m.level}`"
                                                    :detail="[`特训 ${m.training} · 觉醒 ${m.awakening + 1}`]"
                                                />
                                                <span class="sep" aria-hidden="true">+</span>
                                                <AssetTile
                                                    v-for="(s, si) in row.deck.supports"
                                                    :key="`s${si}`"
                                                    :src="supportThumbUrl(server, lookups?.supportAssetId(s.cardId) ?? 0)"
                                                    :name="lookups?.supportName(s.cardId)"
                                                    kind="留影卡"
                                                    :id="s.cardId"
                                                    :caption="`Lv.${s.level}`"
                                                    :detail="[`限界突破 ${s.limitBreak + 1}`]"
                                                />
                                            </div>
                                        </details>
                                    </div>
                                </li>
                            </ol>
                        </div>
                    </section>

                    <!-- 效率曲（普通模式） -->
                    <section v-if="result.songs.length" class="card">
                        <h2 class="card-title">效率曲推荐</h2>
                        <p class="card-sub">
                            按「能打到的评级从高到低、同评级内时长越短越前」排序。
                            排序中连续的同曲难度合并为一行，难度从难到易并排。
                        </p>
                        <div class="scroll">
                            <table>
                                <thead>
                                    <tr>
                                        <th>乐曲</th><th>难度</th><th>时长</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    <tr v-for="s in result.songs" :key="s.musicId">
                                        <td class="name">{{ lookups?.songTitle(s.musicId) || `乐曲 ${s.musicId}` }}</td>
                                        <td>
                                            <!-- EXPERT → HARD → NORMAL → EASY -->
                                            <span
                                                v-for="p in s.picks"
                                                :key="p.difficulty"
                                                class="diff-item"
                                                :title="`${p.difficultyLabel} ${p.displayLevel} · 评分 ${p.rankLabel}`"
                                            >
                                                <span class="diff-label">{{ p.difficultyLabel }}</span>
                                                <span class="lv">{{ p.displayLevel }}</span>
                                                <span class="badge" :class="`r${p.rankNumber}`">{{ p.rankLabel }}</span>
                                            </span>
                                        </td>
                                        <td>{{ (s.lead.playMs / 1000).toFixed(0) }}s</td>
                                    </tr>
                                </tbody>
                            </table>
                        </div>
                    </section>

                    <!-- 必须如实说明的地方 -->
                    <section class="card notes">
                        <h2 class="card-title">说明</h2>
                        <ul>
                            <li v-for="(n, i) in result.notes" :key="i">{{ n }}</li>
                        </ul>
                    </section>
                </template>
            </template>
            </template>
        </template>
    </div>
</template>

<style scoped>
.controls { display: flex; flex-direction: column; gap: var(--space-3); }
/*
 * 输入区用**网格**而不是 flex：两行字段共用同一组列宽，「账号记录 / T.G.W」这类逐列对齐；
 * 提示行数不一时每格仍从顶端排（align-items: start，别用全局 .row-wrap 的 center）。
 * 列宽 auto-fit + minmax：宽屏上 5 列平分，窄屏自动折；空列会被 auto-fit 收掉。
 * （memory-panel 的 `grid-column: 1 / -1` 就是按这个网格写的。）
 */
.controls .row-wrap {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
    gap: var(--space-4);
    align-items: start;
}
.actions { display: flex; align-items: center; gap: var(--space-3); flex-wrap: wrap; }

.card-title { font-size: var(--text-md); }
.card-sub { font-size: var(--text-sm); color: var(--text-mute); margin-bottom: var(--space-3); }
.card + .card { margin-top: var(--space-4); }

.deck { display: flex; flex-direction: column; gap: var(--space-2); }
.deck + .deck { margin-top: var(--space-4); padding-top: var(--space-4); border-top: 1px solid var(--border); }
.deck-head { display: flex; align-items: center; gap: var(--space-3); flex-wrap: wrap; }
.power b { color: var(--accent); font-size: var(--text-md); }
.bonus { font-size: var(--text-xs); color: var(--accent-2); }

.team {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    flex-wrap: wrap;
}
.team :deep(.tile) { width: 64px; }
.sep { color: var(--text-mute); }

.breakdown summary { cursor: pointer; font-size: var(--text-sm); color: var(--accent-2); }
.facts { display: flex; flex-direction: column; gap: 2px; margin: var(--space-2) 0; }
.facts > div { display: flex; justify-content: space-between; font-size: var(--text-sm); max-width: 320px; }
.facts dt { color: var(--text-mute); }
.facts dd { margin: 0; color: var(--text-dim); }

/* 本机保存的结果列表 */
.history { margin-top: var(--space-3); }
.history ul { list-style: none; margin: var(--space-2) 0 0; padding: 0; display: flex; flex-direction: column; gap: var(--space-2); }
.history li { display: flex; align-items: center; gap: var(--space-2); font-size: var(--text-sm); }
.history .hist-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* 活动模式：一个范围下叠三张表（点数 / 道具 / 相加），每行自带一套编队 */
.metric-block + .metric-block { margin-top: var(--space-4); }
.metric-title { font-size: var(--text-sm); color: var(--text-dim); margin: 0 0 var(--space-2); }
.metric-hint { margin: 0 0 var(--space-2); }
/* 搜索方案被固定住（普通模式 / 挑战live）时顶替选择器的那段说明 */
.fixed-scheme-hint { max-width: 560px; line-height: 1.6; align-self: flex-end; }
/* 搜索难度勾选：四个并排的小勾选框；整组占满 36px（与 select/input 同高，逐列对齐） */
.diff-checks { display: flex; align-items: center; gap: var(--space-3); flex-wrap: wrap; min-height: 36px; }
.diff-check { display: inline-flex; align-items: center; gap: 6px; font-size: var(--text-sm); color: var(--text); cursor: pointer; }
/* 覆盖 BaseField 给 slot 内 input 的通用样式（36px 高 / 100% 宽 / 背景边框），否则勾选框会矮一截 */
.diff-checks .diff-check input {
    width: auto;
    height: auto;
    margin: 0;
    padding: 0;
    background: none;
    border: 0;
    border-radius: 0;
    box-shadow: none;
    accent-color: var(--accent);
    cursor: pointer;
}
.row-deck { font-size: var(--text-xs); color: var(--text-mute); }
.row-deck summary { cursor: pointer; }
.row-deck summary .bonus { margin-left: var(--space-2); }
.rank-main .items { color: var(--accent-2); }

.ranks { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: var(--space-3); }
.ranks li { display: flex; align-items: center; gap: var(--space-2); }
.ranks .rank { color: var(--text-mute); width: 1.6em; text-align: right; flex: none; }
.ranks .mini { width: 40px; flex: none; }
/* 「最大出分」：按曲分组 —— 组头（歌名）占整行，行内仍是「序号 + 队长卡 + 明细」三列 */
.ranks.grouped li { display: grid; grid-template-columns: 1.6em 40px minmax(0, 1fr); align-items: center; gap: var(--space-2); }
.ranks.grouped .rank { width: auto; }
.ranks.grouped .group-head {
    grid-column: 1 / -1;
    font-weight: 600;
    font-size: var(--text-md);
    display: flex;
    gap: var(--space-2);
    align-items: baseline;
    padding-top: var(--space-1);
}
.ranks.grouped li + li .group-head { border-top: 1px solid var(--border); margin-top: var(--space-2); padding-top: var(--space-3); }
.rank-body { min-width: 0; }
.rank-main { font-size: var(--text-sm); }
.eq { color: var(--text-mute); margin: 0 4px; }
.pt { color: var(--accent); }

.scroll { max-height: 420px; overflow: auto; border: 1px solid var(--border); border-radius: var(--radius); }
table { width: 100%; border-collapse: collapse; font-size: var(--text-sm); }
.scheme-notes { margin-top: 10px; }
.skill-inputs { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
.skill-inputs input { width: 64px; }
/* 「最大出分」的回忆点数面板：一行标题 + 折叠出来的「名字 + 数字框」网格 */
.memory-panel { grid-column: 1 / -1; }
.memory-toggle { display: flex; gap: 8px; align-items: baseline; background: none; border: 0; padding: 0; color: inherit; cursor: pointer; font: inherit; }
.memory-body { margin-top: 8px; display: grid; gap: 12px; }
.memory-group > .xs { margin: 0 0 6px; }
.memory-grid { display: flex; flex-wrap: wrap; gap: 8px 12px; }
.memory-item { display: inline-flex; flex-direction: column; gap: 2px; }
.memory-item > .xs { max-width: 96px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.memory-item input { width: 72px; }
/* 判定比率：四个「名字 + 数字框」＋ AP 按钮 ＋ 实时系数 */
.judge-inputs input { width: 56px; }
.judge-item { display: inline-flex; flex-direction: column; gap: 2px; }
.judge-item > .xs { cursor: default; }
.judge-state { margin-left: 4px; }
.judge-bad { color: var(--danger); }
.scheme-notes summary { cursor: pointer; }
.scheme-notes ul { margin: 6px 0 0; padding-left: 18px; display: grid; gap: 4px; }
/* 「最大出分」的技能触发顺序出分对照：一行一个顺序（顺序 n-… = 各槽放原队伍第几张卡的技能）。
   ⚠ 选择器必须压过 `.ranks.grouped li` 的三列网格（同级特异度、本块在其后）—— 否则每行会被
   1.6em 的窄列压成逐字竖排（踩过）。 */
.order-scores summary { cursor: pointer; }
.order-hint { margin: 6px 0 0; }
.order-list { list-style: none; margin: 6px 0 0; padding: 0; display: grid; gap: 3px; }
.order-scores .order-list li { display: flex; align-items: baseline; gap: 6px; font-size: var(--text-xs); }
.order-scores .order-list .eq { margin: 0; }
th, td { padding: var(--space-1) var(--space-3); text-align: left; white-space: nowrap; }
thead th { position: sticky; top: 0; background: var(--bg-elev-3); color: var(--text-dim); font-weight: 500; font-size: var(--text-xs); }
tbody tr + tr { border-top: 1px solid var(--border); }
td.name { white-space: normal; min-width: 140px; }

.badge {
    display: inline-block;
    border-radius: var(--radius-pill);
    padding: 0 var(--space-2);
    font-size: var(--text-xs);
    background: var(--bg-elev-3);
    color: var(--text-dim);
}
.badge.r6 { background: var(--info-soft); color: var(--info); }
.badge.r7 { background: var(--accent-soft); color: var(--accent); font-weight: 600; }

/* 同一首歌的多个难度并排（EXPERT → HARD → NORMAL → EASY） */
.diff-item {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    margin-right: var(--space-2);
    white-space: nowrap;
}
.diff-label { font-size: var(--text-xs); color: var(--text-mute); }
.diff-item .lv { color: var(--text); font-weight: 600; }
.diff-item .mono { color: var(--text-dim); font-size: var(--text-xs); }
.diff-line { display: flex; flex-wrap: wrap; margin-top: 2px; }

.notes ul { margin: 0; padding-left: 1.2em; display: flex; flex-direction: column; gap: var(--space-2); }
.notes li { font-size: var(--text-sm); color: var(--text-dim); line-height: 1.6; }

.error {
    font-size: var(--text-sm);
    color: var(--danger);
    background: var(--danger-soft);
    border-radius: var(--radius);
    padding: var(--space-2) var(--space-3);
}
</style>
