<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { cutoffApi } from '@/api/game';
import { useAsync } from '@/composables/useAsync';
import { SERVER_LABELS, SERVER_LIST, type CutoffEventSummary, type ServerKey } from '@/types/api';
import { formatDate, formatDuration, formatScore } from '@/utils/format';
import { colorFor, type ChartSeries } from '@/components/chart/chartScale';
import LineChart from '@/components/chart/LineChart.vue';
import BaseButton from '@/components/ui/BaseButton.vue';
import StateBlock from '@/components/ui/StateBlock.vue';
import NavIcon from '@/components/layout/NavIcon.vue';

/**
 * 榜线。数值从后端跨库读 bot 的 MySQL 表, 前端自己画交互图 ——
 * 比机器人出的那张静态图多了悬浮看数值、按档位筛选、隐藏单条曲线。
 *
 * 一个必须如实交代的点: bot 在 MySQL 不可用时会降级到 SQLite 采样,
 * 那段时间这边读到的是旧数据。所以页头会明确提示"数据可能滞后", 而不是假装它是最新的。
 */
const server = ref<ServerKey>('tw');
const selectedEvent = ref<number | null>(null);
const hidden = ref<string[]>([]);
const selectedTiers = ref<number[]>([]);

const events = useAsync(() => cutoffApi.events(server.value, 30));
const seriesData = useAsync(() => cutoffApi.series(server.value, selectedEvent.value!, selectedTiers.value.length ? selectedTiers.value : undefined));

/** 当前活动的可选档位(来自已加载的数据, 而不是配置里的全集) */
const availableTiers = computed(() => seriesData.data.value?.tiers ?? []);

const chartSeries = computed<ChartSeries[]>(() => {
    const res = seriesData.data.value;
    if (!res) return [];
    const musicIds = [...new Set(res.series.map(s => s.musicId))];
    return res.series.map(s => {
        const title = res.titles[String(s.musicId)] ?? `#${s.musicId}`;
        const songIndex = musicIds.indexOf(s.musicId);
        const tierIndex = availableTiers.value.indexOf(s.tier);
        return {
            id: `${s.musicId}|${s.tier}`,
            label: `${title} · 前 ${s.tier}`,
            color: colorFor(songIndex, Math.max(0, tierIndex)),
            points: s.points,
        };
    });
});

/** 横轴铺满活动时长: 用最早/最晚采样, 但至少覆盖 12 小时, 免得刚开始采样时图被拉得极窄 */
const domain = computed<{ start?: number; end?: number }>(() => {
    const res = seriesData.data.value;
    if (!res?.series.length) return {};
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    for (const s of res.series) {
        for (const p of s.points) {
            if (p.at < min) min = p.at;
            if (p.at > max) max = p.at;
        }
    }
    if (!Number.isFinite(min)) return {};
    const MIN_SPAN = 12 * 3600_000;
    if (max - min < MIN_SPAN) {
        const mid = (min + max) / 2;
        return { start: mid - MIN_SPAN / 2, end: mid + MIN_SPAN / 2 };
    }
    return { start: min, end: max };
});

/** 最新一档的分数概览, 放在图上面 */
const latestSummary = computed(() => {
    const res = seriesData.data.value;
    if (!res?.series.length) return [];
    return res.series
        .map(s => {
            const last = s.points[s.points.length - 1];
            const prev = s.points[s.points.length - 2];
            return {
                id: `${s.musicId}|${s.tier}`,
                label: `${res.titles[String(s.musicId)] ?? `#${s.musicId}`} · 前 ${s.tier}`,
                score: last?.score ?? 0,
                at: last?.at,
                delta: last && prev ? last.score - prev.score : undefined,
            };
        })
        .filter(s => s.score > 0)
        .sort((a, b) => b.score - a.score);
});

function staleText(): string {
    const ms = seriesData.data.value?.staleAgeMs ?? -1;
    if (ms < 0) return '还没有任何采样记录';
    return `最近一次采样是 ${formatDuration(Math.round(ms / 1000))}前`;
}

async function pickEvent(id: number): Promise<void> {
    selectedEvent.value = id;
    selectedTiers.value = [];
    hidden.value = [];
    await seriesData.run();
}

function toggleTier(tier: number): void {
    const next = selectedTiers.value.includes(tier)
        ? selectedTiers.value.filter(t => t !== tier)
        : [...selectedTiers.value, tier];
    selectedTiers.value = next;
    hidden.value = [];
    void seriesData.run();
}

async function loadAll(): Promise<void> {
    await events.run();
    const first = events.data.value?.items[0];
    if (first && selectedEvent.value === null) await pickEvent(first.eventId);
}

onMounted(() => void loadAll());

watch(server, async () => {
    selectedEvent.value = null;
    selectedTiers.value = [];
    hidden.value = [];
    await loadAll();
});

function eventLabel(e: CutoffEventSummary): string {
    return `活动 ${e.eventId}`;
}
</script>

<template>
    <div class="page">
        <div class="page-head">
            <div>
                <h1 class="page-title">榜线</h1>
                <p class="page-sub">活动各档分数线随时间的变化（数据由 Tomori 后端按小时采样）</p>
            </div>
            <BaseButton size="sm" :loading="events.loading.value" @click="loadAll()">
                <NavIcon name="refresh" :size="14" /> 刷新
            </BaseButton>
        </div>

        <!-- 服务器 + 活动选择 -->
        <div class="picker">
            <div class="servers">
                <button v-for="s in SERVER_LIST" :key="s" class="sv" :class="{ on: s === server }" @click="server = s">
                    {{ SERVER_LABELS[s] }}
                </button>
            </div>

            <div v-if="events.data.value?.items.length" class="event-chips">
                <button
                    v-for="e in events.data.value.items"
                    :key="e.eventId"
                    class="chip"
                    :class="{ on: e.eventId === selectedEvent }"
                    @click="pickEvent(e.eventId)"
                >
                    {{ eventLabel(e) }}
                    <span class="chip-sub xs">{{ e.musicCount }} 曲</span>
                </button>
            </div>
        </div>

        <StateBlock v-if="events.loading.value && !events.data.value" state="loading" />
        <StateBlock v-else-if="events.error.value" state="error" :description="events.error.value" retryable @retry="loadAll()" />
        <StateBlock
            v-else-if="!events.data.value?.items.length"
            state="empty"
            title="这个服务器还没有榜线记录"
            description="榜线数据由后端按小时采样，需要活动开放一段时间后才会累积出来。"
        />

        <template v-else>
            <!-- 档位筛选 -->
            <div v-if="availableTiers.length > 1" class="tier-bar">
                <span class="muted small">档位：</span>
                <button
                    v-for="t in availableTiers"
                    :key="t"
                    class="tier"
                    :class="{ on: selectedTiers.includes(t) }"
                    @click="toggleTier(t)"
                >
                    前 {{ t }}
                </button>
                <span v-if="selectedTiers.length" class="muted xs">（已筛选 {{ selectedTiers.length }} 档，点一下取消）</span>
            </div>

            <StateBlock v-if="seriesData.loading.value" state="loading" />
            <StateBlock
                v-else-if="seriesData.error.value"
                state="error"
                :description="seriesData.error.value"
                retryable
                @retry="seriesData.run()"
            />

            <template v-else-if="seriesData.data.value">
                <!-- 数据滞后提示: 唯一会让用户误判的地方, 必须显眼 -->
                <div v-if="seriesData.data.value.stale" class="banner warn">
                    <NavIcon name="warning" :size="16" />
                    <div>
                        <strong>数据可能滞后</strong>
                        <p class="small">
                            {{ staleText() }}。这通常意味着采样服务正在降级运行，页面显示的是最后一次同步到的数据点。
                        </p>
                    </div>
                </div>

                <!-- 最新分数概览 -->
                <div v-if="latestSummary.length" class="summary">
                    <div v-for="s in latestSummary" :key="s.id" class="sum-card">
                        <div class="sum-label">{{ s.label }}</div>
                        <div class="sum-score mono">{{ formatScore(s.score) }}</div>
                        <div class="sum-delta xs">
                            <span v-if="s.delta !== undefined && s.delta !== 0" :class="s.delta > 0 ? 'up' : 'down'">
                                {{ s.delta > 0 ? '+' : '' }}{{ formatScore(s.delta) }}
                            </span>
                            <span v-else class="muted">较上次无变化</span>
                        </div>
                    </div>
                </div>

                <div class="card chart-card">
                    <LineChart
                        :series="chartSeries"
                        :hidden="hidden"
                        :domain-start="domain.start"
                        :domain-end="domain.end"
                        :height="380"
                        @update:hidden="hidden = $event"
                    />

                    <p v-if="seriesData.data.value.outlierCount > 0" class="outlier-note xs muted">
                        有 {{ seriesData.data.value.outlierCount }} 个采样点的数值异常（上游偶发脏数据），
                        已用 ▲ 标出并排除在纵轴定标之外。
                    </p>
                </div>

                <div class="foot xs muted">
                    <span>采样间隔：1 小时</span>
                    <span v-if="seriesData.data.value.lastRecordedAt">
                        Tomori 记录：{{ formatDate(seriesData.data.value.lastRecordedAt) }}
                    </span>
                    <span v-if="seriesData.data.value.lastUpstreamAt">
                        上游数据更新：{{ formatDate(seriesData.data.value.lastUpstreamAt) }}
                    </span>
                    <span v-if="(seriesData.data.value.origins ?? []).length">
                        数据来源：{{ (seriesData.data.value.origins ?? []).join(' / ') }}
                    </span>
                    <span v-else>数据来源：未记录（历史数据）</span>
                </div>
            </template>
        </template>
    </div>
</template>

<style scoped>
.picker { margin-bottom: var(--space-4); display: flex; flex-direction: column; gap: var(--space-3); }

.servers { display: flex; gap: var(--space-1); flex-wrap: wrap; }
.sv {
    border: 1px solid var(--border);
    background: var(--bg-elev-2);
    color: var(--text-dim);
    border-radius: var(--radius-pill);
    padding: 4px var(--space-4);
    font-size: var(--text-sm);
    transition: all var(--transition);
}
.sv:hover { color: var(--text); border-color: var(--border-strong); }
.sv.on { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); font-weight: 600; }

.event-chips { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.chip {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    border: 1px solid var(--border);
    background: var(--bg-elev-1);
    color: var(--text-dim);
    border-radius: var(--radius);
    padding: 4px var(--space-3);
    font-size: var(--text-sm);
    transition: all var(--transition);
}
.chip:hover { border-color: var(--accent); color: var(--text); }
.chip.on { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); font-weight: 600; }
/* 触屏：活动胶囊 + 档位条都是小目标 */
@media (pointer: coarse) { .chip, .tier, .sv { min-height: 34px; padding: 6px var(--space-3); } }
.chip-sub { color: var(--text-mute); }
.chip.on .chip-sub { color: inherit; opacity: 0.7; }

.tier-bar { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2); margin-bottom: var(--space-4); }
.tier {
    border: 1px solid var(--border);
    background: var(--bg-elev-2);
    color: var(--text-dim);
    border-radius: var(--radius-pill);
    padding: 2px var(--space-3);
    font-size: var(--text-xs);
}
.tier:hover { color: var(--text); }
.tier.on { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); font-weight: 600; }

.banner {
    display: flex;
    gap: var(--space-3);
    padding: var(--space-3) var(--space-4);
    border-radius: var(--radius);
    margin-bottom: var(--space-4);
    font-size: var(--text-sm);
}
.banner.warn {
    color: var(--warn);
    background: var(--warn-soft);
    border: 1px solid color-mix(in srgb, var(--warn) 30%, transparent);
}
.banner svg { flex: none; margin-top: 3px; }

.summary {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
    gap: var(--space-3);
    margin-bottom: var(--space-4);
}
.sum-card {
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: var(--space-3) var(--space-4);
}
.sum-label { font-size: var(--text-xs); color: var(--text-mute); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sum-score { font-size: var(--text-lg); font-weight: 600; margin: 2px 0; }
.up { color: var(--ok); }
.down { color: var(--danger); }

.chart-card { padding: var(--space-4) var(--space-3) var(--space-3); }
.outlier-note { margin-top: var(--space-2); }

.foot {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-4);
    margin-top: var(--space-3);
}
</style>
