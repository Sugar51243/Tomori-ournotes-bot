<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { chartApi } from '@/api/chart';
import { useAsync } from '@/composables/useAsync';
import { useDebounceFn } from '@/composables/useDebounce';
import { DIFFICULTY_LABELS, type ChartDifficulty } from '@/types/chart';
import { SERVER_LABELS, SERVER_LIST, type ServerKey } from '@/types/api';
import BasePagination from '@/components/ui/BasePagination.vue';
import StateBlock from '@/components/ui/StateBlock.vue';
import NavIcon from '@/components/layout/NavIcon.vue';
import SourceNote from '@/components/ui/SourceNote.vue';

/**
 * 谱面区块的歌曲列表。数据直接来自上游主数据，不经过 bot。
 * 封面用 assets.bdon.moe 的直链 —— 那是公开素材域名，浏览器直接取即可。
 */
const route = useRoute();
const router = useRouter();

const server = ref<ServerKey>((route.query.server as ServerKey) || 'jp');
const text = ref(typeof route.query.q === 'string' ? route.query.q : '');
const difficulty = ref<ChartDifficulty | ''>((route.query.difficulty as ChartDifficulty) || '');
const page = ref(Number(route.query.page) || 1);
const pageSize = 24;

const list = useAsync(() =>
    chartApi.songs({
        server: server.value,
        q: text.value.trim() || undefined,
        difficulty: difficulty.value || undefined,
        page: page.value,
        pageSize,
    })
);

/** 输入防抖：别每敲一个字就打一次主数据索引 */
const searchDebounce = useDebounceFn(() => applyFilter());
watch(text, () => searchDebounce.run());
watch([server, difficulty], () => applyFilter());

/** 换页码：只在这里触发请求（以前 watch(page) + 手动 run() 会打两次） */
function setPage(n: number): void {
    page.value = n;
    syncQuery();
    void list.run();
}

/** 改筛选：页码退回第一页再请求 */
function applyFilter(): void {
    page.value = 1;
    syncQuery();
    void list.run();
}

/** 状态进地址栏，方便把筛选结果发给别人 */
function syncQuery(): void {
    void router.replace({
        query: {
            server: server.value,
            q: text.value.trim() || undefined,
            difficulty: difficulty.value || undefined,
            page: page.value === 1 ? undefined : page.value,
        },
    });
}

onMounted(() => void list.run());

const items = computed(() => list.data.value?.items ?? []);
const total = computed(() => list.data.value?.total ?? 0);
const DIFFS: ChartDifficulty[] = ['easy', 'normal', 'hard', 'expert'];

/** 卡片上四个难度的等级；没收录的显示占位 */
function levelsOf(song: { difficulties: Array<{ key: ChartDifficulty; displayLevel: number }> }) {
    return DIFFS.map(key => ({
        key,
        label: DIFFICULTY_LABELS[key],
        level: song.difficulties.find(d => d.key === key)?.displayLevel ?? null,
    }));
}
</script>

<template>
    <div class="page">
        <div class="page-head">
            <div>
                <h1 class="page-title">谱面</h1>
                <p class="page-sub">浏览游戏曲目与谱面，可直接试玩或下载原始谱面数据</p>
            </div>
        </div>

        <div class="toolbar">
            <div class="servers">
                <button v-for="s in SERVER_LIST" :key="s" class="sv" :class="{ on: s === server }" @click="server = s">
                    {{ SERVER_LABELS[s] }}
                </button>
            </div>

            <div class="search">
                <NavIcon name="search" :size="15" />
                <input v-model="text" type="search" placeholder="搜索曲名或乐团…" />
                <button v-if="text" class="clear" aria-label="清空" @click="text = ''">
                    <NavIcon name="close" :size="14" />
                </button>
            </div>

            <div class="diffs">
                <button class="df" :class="{ on: difficulty === '' }" @click="difficulty = ''">全部</button>
                <button
                    v-for="d in DIFFS"
                    :key="d"
                    class="df"
                    :class="[d, { on: difficulty === d }]"
                    @click="difficulty = d"
                >
                    {{ DIFFICULTY_LABELS[d] }}
                </button>
            </div>
        </div>

        <StateBlock v-if="list.loading.value && !list.data.value" state="loading" title="正在读取曲目数据…" />
        <StateBlock v-else-if="list.error.value" state="error" :description="list.error.value" retryable @retry="list.run()" />
        <StateBlock v-else-if="!items.length" state="empty" title="没有匹配的曲目" description="换个关键词或筛选条件试试" />

        <template v-else>
            <p class="summary xs muted">共 {{ total }} 首</p>
            <div class="grid">
                <RouterLink v-for="song in items" :key="song.musicId" :to="`/game/chart/${song.musicId}?server=${server}`" class="song">
                    <div class="cover">
                        <img v-if="song.jacketUrl" :src="song.jacketUrl" :alt="song.title" loading="lazy" />
                        <div v-else class="cover-fallback">{{ song.title.slice(0, 1) }}</div>
                    </div>
                    <div class="meta">
                        <div class="title" :title="song.title">{{ song.title }}</div>
                        <div class="band xs muted">{{ song.bandName }}</div>
                        <div class="levels">
                            <span
                                v-for="lv in levelsOf(song)"
                                :key="lv.key"
                                class="lv"
                                :class="[lv.key, { none: lv.level === null }]"
                                :title="lv.label"
                            >
                                {{ lv.level ?? '—' }}
                            </span>
                        </div>
                    </div>
                </RouterLink>
            </div>
            <BasePagination :page="page" :page-size="pageSize" :total="total" hide-total @update:page="setPage" />
        </template>
        <SourceNote text="乐曲与谱面数据来源" source="bdon.moe（metadata / assets）" />
    </div>
</template>

<style scoped>
.toolbar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-3);
    margin-bottom: var(--space-4);
}

.servers { display: flex; gap: var(--space-1); }
.sv {
    border: 1px solid var(--border);
    background: var(--bg-elev-2);
    color: var(--text-dim);
    border-radius: var(--radius-pill);
    padding: 4px var(--space-3);
    font-size: var(--text-sm);
    transition: all var(--transition);
}
.sv:hover { color: var(--text); }
.sv.on { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); font-weight: 600; }
/* 触屏：筛选胶囊是手机上最常点的一排，26px 太矮 */
@media (pointer: coarse) { .sv, .df { min-height: 34px; padding: 6px var(--space-3); } }

.search {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    flex: 1;
    min-width: 200px;
    max-width: 320px;
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    height: 34px;
    padding: 0 var(--space-3);
    color: var(--text-mute);
}
.search:focus-within { border-color: var(--accent); box-shadow: var(--shadow-focus); }
.search input { flex: 1; min-width: 0; background: none; border: 0; outline: none; color: var(--text); }
.search input::-webkit-search-cancel-button { display: none; }
.clear { background: none; border: 0; color: var(--text-mute); padding: 2px; }
.clear:hover { color: var(--text); }

.diffs { display: flex; gap: var(--space-1); }
.df {
    border: 1px solid var(--border);
    background: var(--bg-elev-2);
    color: var(--text-dim);
    border-radius: var(--radius-sm);
    padding: 3px var(--space-3);
    font-size: var(--text-xs);
    font-weight: 600;
}
.df:hover { color: var(--text); }
.df.on { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); }

.summary { margin-bottom: var(--space-3); }
.grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
    gap: var(--space-3);
}

.song {
    display: flex;
    gap: var(--space-3);
    padding: var(--space-3);
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    color: var(--text);
    transition: border-color var(--transition), transform var(--transition);
}
.song:hover { color: var(--text); border-color: var(--accent); transform: translateY(-2px); }

.cover {
    width: 64px;
    height: 64px;
    flex: none;
    border-radius: var(--radius);
    overflow: hidden;
    background: var(--bg-elev-3);
}
.cover img { width: 100%; height: 100%; object-fit: cover; }
.cover-fallback {
    width: 100%;
    height: 100%;
    display: grid;
    place-items: center;
    font-size: 24px;
    font-weight: 700;
    color: var(--text-mute);
}

.meta { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.band { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.levels { display: flex; gap: 4px; margin-top: auto; }
.lv {
    min-width: 22px;
    text-align: center;
    font-size: 11px;
    font-weight: 700;
    border-radius: var(--radius-sm);
    padding: 1px 4px;
    background: var(--bg-elev-3);
    color: var(--text-dim);
}
.lv.none { opacity: 0.35; }
.lv.easy { color: #6ecb7a; }
.lv.normal { color: #57c8f5; }
.lv.hard { color: #ffb454; }
.lv.expert { color: #ff6b9d; }
</style>
