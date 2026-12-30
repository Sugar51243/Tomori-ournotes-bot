<script setup lang="ts">
import { computed, onMounted, ref, shallowRef } from 'vue';
import { adminApi, type UsageBreakdownItem, type UsageKind, type UsageReport } from '@/api/admin';
import { ApiError } from '@/api/http';
import { useUiStore } from '@/stores/ui';
import { formatScore } from '@/utils/format';
import type { ChartSeries } from '@/components/chart/chartScale';
import LineChart from '@/components/chart/LineChart.vue';
import BaseButton from '@/components/ui/BaseButton.vue';
import StateBlock from '@/components/ui/StateBlock.vue';
import NavIcon from '@/components/layout/NavIcon.vue';

/**
 * 网页数据(仅超级管理员)。
 *
 * 展示页面访问(前端路由切换上报)与接口请求(服务端按功能归类)的按天折线图、
 * 汇总数字与分项表。数据按小时聚合存在数据库里, 这里只读。
 *
 * 图表配色取自 dataviz 参考色板的分类色(前四个槽位, 已按深/浅色背景分别校验过
 * 亮度、色觉障碍区分度与对比度); 浅色模式下对比度偏低靠表格数字与悬浮提示兜底。
 */
const RANGES = [7, 14, 30, 90] as const;
const PALETTE: Record<'dark' | 'light', string[]> = {
    dark: ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b'],
    light: ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac'],
};

const ui = useUiStore();
const colors = computed(() => PALETTE[ui.theme] ?? PALETTE.dark);

const days = ref<number>(7);
const data = shallowRef<UsageReport | null>(null);
const loading = ref(true);
const refreshing = ref(false);
const error = ref<string | null>(null);
const hidden = ref<string[]>([]);
/** 当前选中要在图上单独画一条线的分项(切换期间保留选择态, 直到响应回来) */
const focusSel = ref<{ kind: UsageKind; key: string } | null>(null);
let requestSeq = 0;

async function load(): Promise<void> {
    const seq = ++requestSeq;
    if (!data.value) loading.value = true;
    else refreshing.value = true;
    error.value = null;
    try {
        const sel = focusSel.value;
        const res = await adminApi.usage({
            days: days.value,
            tzOffset: -new Date().getTimezoneOffset(),
            ...(sel ? { focusKind: sel.kind, focusName: sel.key } : {}),
        });
        if (seq !== requestSeq) return;
        data.value = res;
        focusSel.value = res.focus ? { kind: res.focus.kind, key: res.focus.key } : null;
    } catch (e) {
        if (seq !== requestSeq) return;
        error.value = e instanceof ApiError ? e.message : '加载失败';
        // 聚焦请求失败时退回当前数据里实际的聚焦状态
        const actual = data.value?.focus;
        focusSel.value = actual ? { kind: actual.kind, key: actual.key } : null;
    } finally {
        if (seq === requestSeq) {
            loading.value = false;
            refreshing.value = false;
        }
    }
}

function selectRange(n: number): void {
    if (days.value === n) return;
    days.value = n;
    focusSel.value = null;
    hidden.value = [];
    void load();
}

function toggleFocus(kind: UsageKind, item: UsageBreakdownItem): void {
    if (item.hits === 0) return;
    const same = focusSel.value?.kind === kind && focusSel.value?.key === item.key;
    focusSel.value = same ? null : { kind, key: item.key };
    void load();
}

function isFocused(kind: UsageKind, key: string): boolean {
    return focusSel.value?.kind === kind && focusSel.value?.key === key;
}

const summary = computed(() => data.value?.summary);
const rangeText = computed(() => `近 ${data.value?.days ?? days.value} 天`);

const deltaText = computed(() => {
    const s = summary.value;
    if (!s) return '';
    const t = s.today.total;
    const y = s.yesterday.total;
    if (y === 0) return t === 0 ? '与昨日持平' : '昨日无数据';
    const pct = ((t - y) / y) * 100;
    if (Math.abs(pct) < 0.05) return '较昨日持平';
    return `较昨日 ${pct > 0 ? '+' : ''}${pct.toFixed(1)}%`;
});

const statTiles = computed(() => {
    const s = summary.value;
    const d = data.value;
    if (!s || !d) return [];
    const avg = d.days > 0 ? Math.round(s.total / d.days) : 0;
    const pctOf = (v: number) => (s.total > 0 ? `${((v / s.total) * 100).toFixed(1)}%` : '—');
    return [
        {
            key: 'total',
            label: `总请求数（${rangeText.value}）`,
            value: formatScore(s.total),
            sub: `日均 ${formatScore(avg)} 次 · 峰值 ${s.peak.total > 0 ? `${s.peak.day}（${formatScore(s.peak.total)}）` : '—'}`,
        },
        {
            key: 'page',
            label: '页面访问',
            value: formatScore(s.page),
            sub: `占总请求 ${pctOf(s.page)}`,
        },
        {
            key: 'api',
            label: '接口请求',
            value: formatScore(s.api),
            sub: `占总请求 ${pctOf(s.api)}`,
        },
        {
            key: 'today',
            label: '今日请求',
            value: formatScore(s.today.total),
            sub: `${deltaText.value} · 页面 ${formatScore(s.today.page)} / 接口 ${formatScore(s.today.api)}`,
        },
    ];
});

const chartSeries = computed<ChartSeries[]>(() => {
    const d = data.value;
    if (!d) return [];
    const c = colors.value;
    const series: ChartSeries[] = [
        { id: 'page', label: '页面访问', color: c[0], points: d.daily.map(p => ({ at: p.at, score: p.page })) },
        { id: 'api', label: '接口请求', color: c[1], points: d.daily.map(p => ({ at: p.at, score: p.api })) },
        { id: 'total', label: '合计', color: c[2], points: d.daily.map(p => ({ at: p.at, score: p.total })) },
    ];
    if (d.focus) {
        series.push({
            id: 'focus',
            label: `${d.focus.kind === 'page' ? '页面' : '接口'} · ${d.focus.label}`,
            color: c[3],
            points: d.focus.points.map(p => ({ at: p.at, score: p.hits })),
        });
    }
    return series;
});

const domainStart = computed(() => data.value?.daily[0]?.at);
const domainEnd = computed(() => {
    const list = data.value?.daily;
    return list && list.length > 1 ? list[list.length - 1].at : undefined;
});

const breakdownGroups = computed(() => {
    const d = data.value;
    if (!d) return [];
    return [
        {
            kind: 'page' as UsageKind,
            title: '页面',
            desc: '前端路由切换时上报（游客也计）',
            color: colors.value[0],
            items: d.breakdown.pages,
        },
        {
            kind: 'api' as UsageKind,
            title: '功能接口',
            desc: '服务端按 /api 路径归类统计',
            color: colors.value[1],
            items: d.breakdown.apis,
        },
    ];
});

onMounted(() => void load());
</script>

<template>
    <div class="page">
        <div class="page-head">
            <div>
                <h1 class="page-title">网页数据</h1>
                <p class="page-sub">通过请求次数查看各页面与功能的使用情况（仅超级管理员可见）</p>
            </div>
            <div class="row-wrap">
                <div class="range-group" role="group" aria-label="时间范围">
                    <button
                        v-for="n in RANGES"
                        :key="n"
                        class="range-btn"
                        :class="{ on: days === n }"
                        :aria-pressed="days === n"
                        @click="selectRange(n)"
                    >
                        近 {{ n }} 天
                    </button>
                </div>
                <BaseButton size="sm" :loading="loading || refreshing" @click="load()">
                    <NavIcon name="refresh" :size="14" /> 刷新
                </BaseButton>
            </div>
        </div>

        <StateBlock v-if="loading && !data" state="loading" />
        <StateBlock v-else-if="error && !data" state="error" :description="error" retryable @retry="load()" />

        <template v-else-if="data">
            <p v-if="error" class="error-note" role="alert">
                <NavIcon name="warning" :size="14" />
                <span>{{ error }}</span>
                <button class="retry-link" @click="load()">重试</button>
            </p>

            <StateBlock
                v-if="data.summary.total === 0"
                state="empty"
                title="这个时间范围内还没有请求数据"
                description="页面访问与接口请求会按小时汇总，每 10 秒批量写入一次；有人使用站点后稍等片刻再刷新即可看到。"
            />

            <template v-else>
                <!-- 汇总数字 -->
                <section class="stat-grid" aria-label="汇总">
                    <article v-for="tile in statTiles" :key="tile.key" class="stat">
                        <div class="stat-label">{{ tile.label }}</div>
                        <div class="stat-value">{{ tile.value }}</div>
                        <div class="stat-sub">{{ tile.sub }}</div>
                    </article>
                </section>

                <!-- 折线图 -->
                <section class="card chart-card">
                    <header class="chart-head">
                        <div>
                            <h2 class="card-title">请求趋势 <span class="xs muted">（按天汇总）</span></h2>
                            <p class="xs muted">
                                每个点是当天的总次数（按本地日期汇总）；悬浮可看各条线的具体数值，点击图例可隐藏/显示
                            </p>
                        </div>
                        <span v-if="refreshing" class="xs muted">更新中…</span>
                    </header>
                    <LineChart
                        v-model:hidden="hidden"
                        :series="chartSeries"
                        :height="320"
                        :domain-start="domainStart"
                        :domain-end="domainEnd"
                        :sample-interval-ms="86400000"
                        :gap-factor="2"
                        x-format="date"
                        aria-label="网页请求趋势折线图"
                    />
                </section>

                <!-- 分项统计 -->
                <div class="breakdown-grid">
                    <section v-for="group in breakdownGroups" :key="group.kind" class="card breakdown-card">
                        <header class="bd-head">
                            <h2 class="bd-title">
                                {{ group.title }}
                                <span class="bd-count">{{ group.items.length }} 项</span>
                            </h2>
                            <p class="xs muted">{{ group.desc }}；点击有数据的行可在折线图中查看它的单独曲线</p>
                        </header>
                        <div class="table-wrap">
                            <table class="bd-table">
                                <thead>
                                    <tr>
                                        <th scope="col">{{ group.title }}</th>
                                        <th scope="col" class="num">近 {{ data.days }} 天</th>
                                        <th scope="col" class="num">今日</th>
                                        <th scope="col" title="占本类总数的比例（页面访问或接口请求各自的合计）">占同类</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    <tr
                                        v-for="item in group.items"
                                        :key="item.key"
                                        :class="{ active: isFocused(group.kind, item.key), zero: item.hits === 0 }"
                                    >
                                        <td class="name-cell">
                                            <button
                                                class="name-btn"
                                                :class="{ active: isFocused(group.kind, item.key) }"
                                                :disabled="item.hits === 0"
                                                :aria-pressed="isFocused(group.kind, item.key)"
                                                :title="
                                                    item.hits > 0
                                                        ? isFocused(group.kind, item.key)
                                                            ? `取消「${item.label}」的单独曲线`
                                                            : `在折线图中查看「${item.label}」`
                                                        : undefined
                                                "
                                                @click="toggleFocus(group.kind, item)"
                                            >
                                                <span
                                                    class="focus-dot"
                                                    :style="{
                                                        background: isFocused(group.kind, item.key) ? colors[3] : undefined,
                                                        borderColor: isFocused(group.kind, item.key) ? colors[3] : undefined,
                                                    }"
                                                    aria-hidden="true"
                                                />
                                                <span class="name-text">{{ item.label }}</span>
                                                <span v-if="item.key !== item.label" class="xs mute-2 mono key">{{ item.key }}</span>
                                            </button>
                                        </td>
                                        <td class="num mono">{{ formatScore(item.hits) }}</td>
                                        <td class="num mono">{{ formatScore(item.today) }}</td>
                                        <td class="share-cell">
                                            <div class="share">
                                                <div class="share-track">
                                                    <div
                                                        class="share-fill"
                                                        :style="{
                                                            width: `${Math.max(item.share * 100, item.hits > 0 ? 1.5 : 0)}%`,
                                                            background: isFocused(group.kind, item.key) ? colors[3] : group.color,
                                                        }"
                                                    />
                                                </div>
                                                <span class="xs muted mono share-num">{{ (item.share * 100).toFixed(1) }}%</span>
                                            </div>
                                        </td>
                                    </tr>
                                </tbody>
                            </table>
                        </div>
                    </section>
                </div>
            </template>

            <p class="footnote xs muted">
                统计口径：页面访问由浏览器在切换页面时上报（游客也计）；接口请求为服务端统计的 /api 调用次数，
                不含健康检查、机器人专用接口、头像静态文件以及统计接口本身。数据按小时聚合后按本地日期汇总，
                每 10 秒批量写入一次；服务重启会丢失最多 10 秒内尚未写入的计数。
            </p>
        </template>
    </div>
</template>

<style scoped>
.range-group {
    display: inline-flex;
    gap: 2px;
    padding: 2px;
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius);
}
.range-btn {
    border: 0;
    background: none;
    color: var(--text-dim);
    padding: 4px 10px;
    border-radius: var(--radius-sm);
    font-size: var(--text-sm);
    white-space: nowrap;
}
.range-btn:hover { color: var(--text); }
.range-btn.on {
    background: var(--bg-active);
    color: var(--text);
    font-weight: 600;
}

.error-note {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    margin-bottom: var(--space-3);
    color: var(--danger);
    font-size: var(--text-sm);
}
.retry-link {
    border: 0;
    background: none;
    padding: 0;
    color: var(--accent-2);
    font-size: var(--text-sm);
}

.stat-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
    gap: var(--space-3);
    margin-bottom: var(--space-4);
}
.stat {
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    padding: var(--space-4);
    min-width: 0;
}
.stat-label { font-size: var(--text-xs); color: var(--text-dim); }
.stat-value {
    font-size: var(--text-2xl);
    font-weight: 600;
    line-height: 1.25;
    margin-top: var(--space-1);
}
.stat-sub { font-size: var(--text-xs); color: var(--text-mute); margin-top: var(--space-1); }

.chart-card { margin-bottom: var(--space-4); }
.chart-head {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--space-3);
    margin-bottom: var(--space-3);
}
.card-title { font-size: var(--text-md); }

.breakdown-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--space-4);
    align-items: start;
}
.breakdown-card { margin-top: 0 !important; min-width: 0; }
@media (max-width: 960px) {
    .breakdown-grid { grid-template-columns: 1fr; }
}

.bd-head { min-width: 0; }
.bd-title {
    display: flex;
    align-items: baseline;
    gap: var(--space-2);
    font-size: var(--text-md);
}
.bd-count { font-size: var(--text-xs); font-weight: 400; color: var(--text-mute); }

.table-wrap { overflow-x: auto; margin-top: var(--space-3); }
.bd-table { width: 100%; border-collapse: collapse; font-size: var(--text-sm); }
.bd-table th {
    text-align: left;
    font-size: var(--text-xs);
    font-weight: 500;
    color: var(--text-mute);
    padding: 6px 8px;
    border-bottom: 1px solid var(--border);
    white-space: nowrap;
}
.bd-table th.num, .bd-table td.num { text-align: right; }
.bd-table td {
    padding: 5px 8px;
    border-bottom: 1px solid var(--border-subtle);
    vertical-align: middle;
    white-space: nowrap;
}
.bd-table tbody tr:last-child td { border-bottom: 0; }
.bd-table td.num { font-variant-numeric: tabular-nums; }
.bd-table tr.active td { background: var(--bg-active); }
.bd-table tr.zero td { color: var(--text-mute); }

.name-cell { max-width: 230px; }
.name-btn {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    min-width: 0;
    padding: 2px 0;
    border: 0;
    background: none;
    color: inherit;
    text-align: left;
}
.name-btn:disabled { cursor: default; }
.name-btn:hover:not(:disabled) .name-text { color: var(--accent); }
.name-btn.active .name-text { font-weight: 600; }
.focus-dot {
    width: 8px;
    height: 8px;
    flex: none;
    border-radius: 2px;
    border: 1px solid var(--border-strong);
    box-sizing: border-box;
}
.name-text { overflow: hidden; text-overflow: ellipsis; }
.key { flex: none; }

.share-cell { min-width: 130px; }
.share { display: flex; align-items: center; gap: var(--space-2); }
.share-track {
    flex: 1;
    height: 6px;
    min-width: 48px;
    background: var(--bg-elev-3);
    border-radius: var(--radius-pill);
    overflow: hidden;
}
.share-fill { height: 100%; border-radius: var(--radius-pill); }
.share-num { width: 44px; text-align: right; flex: none; font-variant-numeric: tabular-nums; }

.footnote { margin-top: var(--space-5); line-height: 1.7; }
</style>
