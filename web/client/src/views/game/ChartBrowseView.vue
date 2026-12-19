<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { chartApi, downloadChartJson } from '@/api/chart';
import { ApiError } from '@/api/http';
import { useAsync } from '@/composables/useAsync';
import { useDebounceFn } from '@/composables/useDebounce';
import { useToastStore } from '@/stores/toast';
import { useMusicPlayerStore } from '@/stores/musicPlayer';
import { officialTrackOf } from '@/utils/chartPlayer';
import { DIFFICULTY_LABELS, type ChartDifficulty, type SongSummary } from '@/types/chart';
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
const toast = useToastStore();
const player = useMusicPlayerStore();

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

// ---------------------------------------------------------------- 曲目音频播放 / 谱面下载

const dlMenu = ref<number | null>(null);

function isCurrent(song: SongSummary): boolean {
    return player.currentTrack?.id === `official:${song.musicId}`;
}

function playSong(song: SongSummary): void {
    dlMenu.value = null;
    const track = officialTrackOf(song);
    if (!track) {
        toast.warn('这首歌暂时没有可用音源');
        return;
    }
    player.playTrack(track);
}

function queueSong(song: SongSummary): void {
    dlMenu.value = null;
    const track = officialTrackOf(song);
    if (!track) {
        toast.warn('这首歌暂时没有可用音源');
        return;
    }
    if (player.enqueue(track)) toast.success(`已加入播放清单：${song.title}`);
    else toast.info('播放清单里已经有这首歌了');
}

function queuePage(): void {
    let added = 0;
    for (const song of items.value) {
        const track = officialTrackOf(song);
        if (track && player.enqueue(track)) added++;
    }
    if (added) toast.success(`已把本页 ${added} 首歌加入播放清单`);
    else toast.info('本页歌曲都已经在播放清单里了');
}

function openDownloadMenu(song: SongSummary): void {
    if (!song.difficulties.length) {
        toast.warn('这首歌还没有已收录的谱面');
        return;
    }
    if (song.difficulties.length === 1) {
        void downloadChart(song, song.difficulties[0].key);
        return;
    }
    dlMenu.value = dlMenu.value === song.musicId ? null : song.musicId;
}

async function downloadChart(song: SongSummary, difficulty: ChartDifficulty): Promise<void> {
    dlMenu.value = null;
    try {
        const res = await chartApi.officialChart(song.musicId, difficulty);
        const safe = song.title.replace(/[\\/:*?"<>|]/g, '_');
        downloadChartJson(res.chart, `${safe}_${difficulty}_${song.musicId}`);
        toast.success(`已下载 ${DIFFICULTY_LABELS[difficulty]} 谱面`);
    } catch (e) {
        toast.error(e instanceof ApiError ? e.message : '谱面下载失败，请稍后再试');
    }
}
</script>

<template>
    <div class="page" @click="dlMenu = null">
        <div class="page-head">
            <div>
                <h1 class="page-title">谱面</h1>
                <p class="page-sub">浏览游戏曲目与谱面，可在底部播放器里听曲目音频、管理播放清单，或试玩/下载谱面文件</p>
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
            <div class="list-bar">
                <p class="summary xs muted">共 {{ total }} 首</p>
                <button type="button" class="page-act" title="把当前页的曲目都加入底部播放器的播放清单" @click="queuePage">
                    ＋ 全部加入播放清单
                </button>
            </div>
            <div class="grid">
                <article
                    v-for="song in items"
                    :key="song.musicId"
                    class="song"
                    :class="{ current: isCurrent(song) }"
                >
                    <RouterLink :to="`/game/chart/${song.musicId}?server=${server}`" class="song-main">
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

                    <div class="card-acts" @click.stop>
                        <button
                            type="button"
                            class="act"
                            :class="{ on: isCurrent(song) }"
                            :title="isCurrent(song) && player.playing ? '正在播放' : '立即播放音频'"
                            :aria-label="`播放 ${song.title}`"
                            @click="playSong(song)"
                        >
                            ▶
                        </button>
                        <button
                            type="button"
                            class="act"
                            title="加入播放清单"
                            :aria-label="`把 ${song.title} 加入播放清单`"
                            @click="queueSong(song)"
                        >
                            ＋
                        </button>
                        <div class="dl-wrap">
                            <button
                                type="button"
                                class="act"
                                title="下载谱面文件"
                                :aria-label="`下载 ${song.title} 的谱面文件`"
                                @click="openDownloadMenu(song)"
                            >
                                ⬇
                            </button>
                            <div v-if="dlMenu === song.musicId" class="dl-menu" role="menu">
                                <button
                                    v-for="d in song.difficulties"
                                    :key="d.key"
                                    type="button"
                                    class="dl-item"
                                    :class="d.key"
                                    role="menuitem"
                                    @click="downloadChart(song, d.key)"
                                >
                                    <span>{{ DIFFICULTY_LABELS[d.key] }}</span>
                                    <b>{{ d.displayLevel }}</b>
                                </button>
                            </div>
                        </div>
                    </div>
                </article>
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

.list-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: var(--space-2);
    margin-bottom: var(--space-3);
}
.summary { margin: 0; }
.page-act {
    border: 1px solid var(--border);
    background: var(--bg-elev-2);
    color: var(--text-dim);
    border-radius: var(--radius-pill);
    padding: 4px 12px;
    font-size: var(--text-xs);
}
.page-act:hover { color: var(--accent); border-color: var(--accent); }

.grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
    gap: var(--space-3);
}

.song {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding: var(--space-3);
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    color: var(--text);
    transition: border-color var(--transition), transform var(--transition);
}
.song:hover { color: var(--text); border-color: var(--accent); transform: translateY(-2px); }
.song.current { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 5%, var(--bg-elev-1)); }
.song-main { display: flex; gap: var(--space-3); flex: 1; min-width: 0; color: inherit; }
.song-main:hover { color: inherit; }

.card-acts {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 4px;
    padding-top: var(--space-2);
    border-top: 1px solid var(--border-subtle);
}
.act {
    width: 28px;
    height: 28px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg-elev-2);
    color: var(--text-dim);
    font-size: var(--text-xs);
    line-height: 1;
}
.act:hover { color: var(--accent); border-color: var(--accent); }
.act.on { color: var(--accent); border-color: var(--accent); background: var(--accent-soft); }
@media (pointer: coarse) { .act { width: 34px; height: 34px; } }

.dl-wrap { position: relative; }
.dl-menu {
    position: absolute;
    right: 0;
    bottom: calc(100% + 4px);
    z-index: 10;
    min-width: 108px;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 4px;
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    box-shadow: var(--shadow);
}
.dl-item {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: var(--space-3);
    padding: 4px 6px;
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    color: var(--text-dim);
    font-size: var(--text-xs);
}
.dl-item b { font-size: var(--text-sm); }
.dl-item:hover { background: var(--bg-hover); color: var(--text); }
.dl-item.easy span, .dl-item.easy b { color: #6ecb7a; }
.dl-item.normal span, .dl-item.normal b { color: #57c8f5; }
.dl-item.hard span, .dl-item.hard b { color: #ffb454; }
.dl-item.expert span, .dl-item.expert b { color: #ff6b9d; }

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
