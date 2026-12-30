import { computed, ref } from 'vue';
import { gameAccountApi, type LiveScoreKitPayload } from '@/api/gameAccount';
import type { GameAccountCardsData, GameAccountItemsData, ServerKey } from '@/types/api';
import { beginBackgroundTask, type BackgroundTaskHandle } from '@/stores/backgroundTasks';
import { toChartEfficiency, type ChartEfficiency } from './deck';
import { loadMasterBundle } from './master';

/**
 * 组卡器要用的那几份数据的缓存 —— **只活在这一次页面会话里，而且有时效**。
 *
 * 算一次组卡得先凑齐四份东西：主数据 bundle、谱面效率表（约 100KB）、卡库、道具。
 * 早先全都等按了「开始计算」才去拉，于是每次点按钮都要先干等一轮网络。
 * 现在的口径是：**点进页面就在后台拉起来**，用户看完活动、挑完方案再按按钮时，
 * 数据早就躺在缓存里了 —— 按钮上等的那几秒就只剩真正的穷举。
 *
 * ## 时效性（三条一起才成立）
 *
 * 1. **不跨会话**：缓存是一个模块级 Map，只在该页面的 JS 堆里 —— 关掉页面/标签页就没了，
 *    下次开是全新的、重新下载。**绝不能把它挪去 localStorage / IndexedDB / Cache Storage**，
 *    那会让「上次的数据」活过关闭，正好违背这条要求。
 * 2. **有 TTL**：`DATA_TTL_MS` 之后一律当没缓存，重新取。光靠第 1 条不够 ——
 *    组卡器这种页面很可能被开着挂好几个小时，中间活动换了、账号包重导了，
 *    会话不结束但数据已经旧了。（卡库那份本来还用记录的 `updatedAt` 当键，
 *    但那只挡得住「本页面看到了新记录」，挡不住「另一个标签页里重导了」。）
 * 3. **服务端那份也别留下**：`/chart-efficiency` 特意发 `Cache-Control: no-store`，
 *    否则浏览器会把 100KB 的表写进磁盘缓存，关了页面下次照样直接给你旧的 ——
 *    第 1、2 条就全白做了。
 *
 * ## 为什么缓存放在模块级
 *
 * 用户进组卡器之后常常先翻去别的页面再回来，组件一卸载，写在组件里的缓存就没了。
 * 放模块里，请求一发出就与组件无关：**页内切页不会中断它**（也**不要**给它绑 AbortSignal），
 * 回来直接吃缓存。注意第 1 条说的是「页面」而不是「组件」——
 * SPA 内部换路由不会触发 pagehide，所以这份缓存在页内来回切是保留的，符合预期。
 */

/** 缓存有效期：够用户从容按几次「开始计算」，又不至于把几个小时前的数据端上来 */
const DATA_TTL_MS = 10 * 60 * 1000;

interface Entry {
    /** 请求本身。存 promise 而不是结果，好让并发调用共用同一次请求 */
    task: Promise<unknown>;
    at: number;
}

const cache = new Map<string, Entry>();

/** 还在飞的请求数，给界面显示「后台准备中」用 */
const pendingCount = ref(0);
export const deckDataLoading = computed(() => pendingCount.value > 0);

/** 正在请求的数据名字（全局后台任务提示里展示：正在请求：主数据、谱面效率表…） */
const loadingLabels = new Map<string, number>();
let dataTask: BackgroundTaskHandle | null = null;
/** 本轮连续活动里已完成的请求数 —— 配合 pendingCount 给进度条一个「已完成/总数」的近似 */
let finishedCount = 0;

function labelOf(key: string): string {
    if (key === 'chart-efficiency') return '谱面效率表';
    if (key === 'master-bundle') return '游戏主数据';
    if (key.startsWith('live-score-kit/')) return '逐键计分套件';
    if (key.startsWith('record/')) return '账号卡库与道具';
    return '组卡数据';
}

function refreshDataTask(): void {
    if (pendingCount.value > 0) {
        const names = [...new Set([...loadingLabels.keys()].map(labelOf))].join('、');
        const detail = names ? `正在请求：${names}（不影响继续操作页面）` : '正在请求组卡所需数据…';
        // 至少完成一项后才给确定百分比；刚发起时用不确定进度条，避免 0% 看着像卡住
        const progress = finishedCount > 0
            ? Math.min(100, Math.round((finishedCount / (finishedCount + pendingCount.value)) * 100))
            : null;
        if (dataTask) dataTask.update({ detail, progress });
        else dataTask = beginBackgroundTask('组卡数据后台准备中', { kind: 'data', detail, progress });
    } else if (dataTask) {
        dataTask.done();
        dataTask = null;
        finishedCount = 0;
    }
}

/** 给一次异步请求计入「后台准备中」统计（不缓存；用于不走 once 的主数据请求） */
function track(labelKey: string, task: Promise<unknown>): Promise<unknown> {
    pendingCount.value++;
    loadingLabels.set(labelKey, (loadingLabels.get(labelKey) ?? 0) + 1);
    refreshDataTask();
    return task.finally(() => {
        pendingCount.value--;
        finishedCount++;
        const left = (loadingLabels.get(labelKey) ?? 1) - 1;
        if (left <= 0) loadingLabels.delete(labelKey);
        else loadingLabels.set(labelKey, left);
        refreshDataTask();
    });
}

function once<T>(key: string, load: () => Promise<T>): Promise<T> {
    const hit = cache.get(key);
    // 过期的直接当没有：下面会用同一个键覆盖掉它
    if (hit && Date.now() - hit.at < DATA_TTL_MS) return hit.task as Promise<T>;

    const task = track(key, load()) as Promise<T>;
    // 失败的不留在表里：否则 TTL 内每次重试都拿到同一个失败，得刷新页面才能恢复
    task.catch(() => cache.delete(key));
    cache.set(key, { task, at: Date.now() });
    return task;
}

/**
 * 关掉页面时把缓存清掉。
 *
 * 正常关标签页时整个 JS 堆都会被丢掉，这一步是多余的；它的真正用处是 **bfcache**：
 * 页面被冻结存一块、过一阵再「后退」回来时，堆是原样恢复的 ——
 * 不清就会端上一次访问时留下的旧数据（而用户以为自己是重新打开的）。
 */
export function clearDeckDataCache(): void {
    cache.clear();
}

if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', clearDeckDataCache);
}

/**
 * 谱面效率表（摊平成对象之后的那一份）。
 * 与服务器无关，四个服共用，所以键里不带 server。
 */
export function loadChartEfficiency(): Promise<ChartEfficiency[]> {
    return once('chart-efficiency', async () => {
        const res = await gameAccountApi.chartEfficiency();
        return res.charts.map(toChartEfficiency);
    });
}

/**
 * 逐键计分套件（挑战live「最大出分」用）：计分规则 + 指定挑战曲 × **所选难度** 的逐键谱面
 * （该模式逐（歌 × 难度）各求一次最优队；难度由组卡器的搜索难度选择决定，缺省四难度全给）。
 *
 * 时效口径与上面那份完全一致（会话内 + TTL + 关页面清空，服务端也是 no-store）。
 * **这个模式没有它就不出榜** —— 拿不到时上层要落到「明确说算不了」，不许崩。
 * 缓存键带上 server、曲子集合与难度集合：活动/选择/账号服一变，拉的就是新的一份。
 */
export function loadLiveScoreKit(musicIds: number[], difficulties: number[] | undefined, server: ServerKey): Promise<LiveScoreKitPayload> {
    const ids = [...musicIds].sort((a, b) => a - b);
    // 难度与 server 都进缓存键：同一批挑战曲换难度/换服时，定数与规则都不同
    const diffs = [...new Set(difficulties ?? [0, 1, 2, 3])].sort((a, b) => a - b);
    return once(`live-score-kit/${server}/${ids.join(',')}/${diffs.join(',')}`, () =>
        gameAccountApi.liveScoreKit(ids, diffs, server)
    );
}

export interface RecordDetail {
    cards: GameAccountCardsData;
    items: GameAccountItemsData;
}

/** 某条记录的卡库与道具 */
export function loadRecordDetail(recordId: number, updatedAt: number): Promise<RecordDetail> {
    return once(`record/${recordId}/${updatedAt}`, async () => {
        const [cardsRes, itemsRes] = await Promise.all([
            gameAccountApi.detail(recordId, 'cards'),
            gameAccountApi.detail(recordId, 'items'),
        ]);
        return {
            cards: cardsRes.data as GameAccountCardsData,
            items: itemsRes.data as GameAccountItemsData,
        };
    });
}

/**
 * 进页面就在后台把这些拉起来（`void` 掉，不等它，也不挡任何操作）。
 *
 * 故意不传 AbortSignal：下载不该跟着组件生命周期走 —— 用户切页时它该继续跑，
 * 回来就能直接用。（真失败了也无所谓，按「开始计算」时还会再拉一次。）
 */
export function prefetchDeckData(server: ServerKey, record?: { id: number; updatedAt: number }): void {
    void track('master-bundle', loadMasterBundle(server)).catch(() => undefined);
    void loadChartEfficiency().catch(() => undefined);
    if (record) void loadRecordDetail(record.id, record.updatedAt).catch(() => undefined);
    // 「逐键计分套件」要挑战曲集合与搜索难度才知道拉哪些谱面 —— 由调用方在拿到活动上下文 /
    // 选中「最大出分」时再调 `loadLiveScoreKit(challengeMusicIds, difficulties)`（见 DeckBuilder 的两处触发）。
}
