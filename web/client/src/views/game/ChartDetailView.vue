<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { chartApi, downloadChartJson } from '@/api/chart';
import { ApiError } from '@/api/http';
import { errorBlockOf, errorCodeOf } from '@/utils/errorState';
import { useTitle } from '@/composables/useTitle';
import { useToastStore } from '@/stores/toast';
import { useMusicPlayerStore } from '@/stores/musicPlayer';
import { officialTrackOf } from '@/utils/chartPlayer';
import { bpmSegments } from '@/components/chart/chartGeometry';
import { DIFFICULTY_LABELS, type ChartDifficulty, type RawChart, type SongDetail } from '@/types/chart';
import { SERVER_LABELS, type ServerKey } from '@/types/api';
import { formatDuration, formatNumber } from '@/utils/format';
import BaseButton from '@/components/ui/BaseButton.vue';
import StateBlock from '@/components/ui/StateBlock.vue';
import NavIcon from '@/components/layout/NavIcon.vue';
import ChartStage from '@/components/chart/ChartStage.vue';
import SourceNote from '@/components/ui/SourceNote.vue';

/**
 * 单曲详情：曲目信息 + 选难度 + 内嵌模拟器试玩 + 下载原始谱面。
 * 用的是官方谱面的**原数据**，与自制谱、与对外 API 完全同一结构。
 */
const route = useRoute();
const router = useRouter();
const toast = useToastStore();
const player = useMusicPlayerStore();

const musicId = computed(() => Number(route.params.musicId));
const server = ref<ServerKey>((route.query.server as ServerKey) || 'jp');
const difficulty = ref<ChartDifficulty>((route.query.difficulty as ChartDifficulty) || 'expert');

const song = ref<SongDetail | null>(null);
const songLoading = ref(true);
const songError = ref<string | null>(null);
const songErrorCode = ref<string | null>(null);

const chart = ref<RawChart | null>(null);
const chartLoading = ref(false);
const chartError = ref<string | null>(null);
const chartErrorCode = ref<string | null>(null);

/** 这首歌该服收录了哪些难度 */
const available = computed(() => song.value?.difficulties ?? []);

// 标签页标题带上曲名与难度（路由给的静态标题是"曲目详情"，多开几个标签页分不清）
useTitle(() => (song.value ? `${song.value.title} ${DIFFICULTY_LABELS[difficulty.value]}` : null));

/*
 * 竞态守卫：这里能一键连点切换难度/服务器，两次请求谁先回来是随机的 ——
 * 慢的旧响应后到就会把新谱面覆盖掉（标题写着 HARD，画布画的是 EXPERT）。
 * 用递增序号只认最后一次请求的结果（`useAsync` 里的 seq 是同一个做法）。
 */
let songSeq = 0;
let chartSeq = 0;

async function loadSong(): Promise<void> {
    const seq = ++songSeq;
    songLoading.value = true;
    songError.value = null;
    songErrorCode.value = null;
    try {
        const res = await chartApi.song(musicId.value, server.value);
        if (seq !== songSeq) return;
        song.value = res.song;
        // 默认选一个已收录的难度，没收录 expert 就退到最高的那个
        if (!res.song.difficulties.some(d => d.key === difficulty.value)) {
            const best = [...res.song.difficulties].sort((a, b) => b.id - a.id)[0];
            if (best) difficulty.value = best.key;
        }
    } catch (e) {
        if (seq !== songSeq) return;
        songError.value = e instanceof ApiError ? e.message : '歌曲加载失败';
        songErrorCode.value = errorCodeOf(e);
        song.value = null;
    } finally {
        if (seq === songSeq) songLoading.value = false;
    }
}

async function loadChart(): Promise<void> {
    const seq = ++chartSeq;
    chartLoading.value = true;
    chartError.value = null;
    chartErrorCode.value = null;
    chart.value = null;
    try {
        const res = await chartApi.officialChart(musicId.value, difficulty.value);
        if (seq !== chartSeq) return;
        chart.value = res.chart;
    } catch (e) {
        if (seq !== chartSeq) return;
        // 音频取不到不影响看谱面，所以这里只报谱面的错
        chartError.value = e instanceof ApiError ? e.message : '谱面加载失败';
        chartErrorCode.value = errorCodeOf(e);
    } finally {
        if (seq === chartSeq) chartLoading.value = false;
    }
}

/** 换个难度：写进地址栏，方便分享到具体难度 */
function pickDifficulty(key: ChartDifficulty): void {
    if (key === difficulty.value) return;
    difficulty.value = key;
    void router.replace({ query: { ...route.query, difficulty: key } });
}

watch(difficulty, () => void loadChart());
watch(server, () => {
    void router.replace({ query: { ...route.query, server: server.value } });
    // 曲目信息与谱面各自独立，并行请求（谱面几百 KB，原先要等曲目回来才开始拉）
    void loadSong();
    void loadChart();
});

onMounted(() => {
    void loadSong();
    void loadChart();
});

const bpmText = computed(() => {
    if (!chart.value) return '';
    const segs = bpmSegments(chart.value);
    const values = [...new Set(segs.map(s => Math.round(s.bpm)))];
    return values.length > 1 ? `${values.join(' → ')}` : String(values[0] ?? '—');
});

const noteCount = computed(() => {
    if (!chart.value) return 0;
    return chart.value.notes?.filter(n => n.judgement !== false).length ?? 0;
});

function onDownload(): void {
    if (!chart.value || !song.value) return;
    const name = `${song.value.title}_${difficulty.value}_${musicId.value}`;
    downloadChartJson(chart.value, name);
    toast.success('已下载谱面文件');
}

// ---------------------------------------------------------------- 曲目音频（仅音频；与谱面预览冲突时预览优先）

const audioTrack = computed(() => (song.value ? officialTrackOf(song.value, difficulty.value) : null));
const audioDownloadUrl = computed(() => audioTrack.value?.downloadUrl ?? '');
const isCurrentAudio = computed(
    () => !!song.value && player.currentTrack?.id === `official:${song.value.musicId}`
);

function playAudio(): void {
    if (!audioTrack.value) {
        toast.warn('这首歌暂时没有可用音源');
        return;
    }
    player.playTrack(audioTrack.value);
}

function queueAudio(): void {
    if (!audioTrack.value) {
        toast.warn('这首歌暂时没有可用音源');
        return;
    }
    if (player.enqueue(audioTrack.value)) toast.success('已加入播放清单');
    else toast.info('播放清单里已经有这首歌了');
}
</script>

<template>
    <div class="page">
        <nav class="crumbs xs">
            <RouterLink to="/game/chart">谱面</RouterLink>
            <NavIcon name="chevron" :size="12" />
            <span>{{ song?.title ?? '加载中…' }}</span>
        </nav>

        <StateBlock v-if="songLoading" state="loading" />
        <!-- 不存在 ≠ 加载失败：NOT_FOUND 是空态，给重试只会一直失败 -->
        <StateBlock v-else-if="songError" v-bind="errorBlockOf(songErrorCode, songError, '这首歌不存在，或这个服还没收录')" @retry="loadSong" />

        <template v-else-if="song">
            <section class="card head-card">
                <div class="cover">
                    <img v-if="song.jacketUrl" :src="song.jacketUrl" :alt="song.title" />
                    <div v-else class="cover-fallback">{{ song.title.slice(0, 1) }}</div>
                </div>

                <div class="info">
                    <h1 class="title">{{ song.title }}</h1>
                    <p class="band muted">{{ song.bandName }}</p>
                    <div class="facts">
                        <span v-if="song.durationMs" class="fact">
                            <b>{{ formatDuration(Math.round(song.durationMs / 1000)) }}</b><i>时长</i>
                        </span>
                        <span v-if="chart" class="fact"><b>{{ bpmText }}</b><i>BPM</i></span>
                        <span v-if="chart" class="fact"><b>{{ formatNumber(noteCount) }}</b><i>音符</i></span>
                        <span class="fact"><b class="mono">{{ musicId }}</b><i>曲目 ID</i></span>
                    </div>
                </div>

                <div class="server-pick">
                    <div class="sp-label xs muted">数据服</div>
                    <div class="sp-list">
                        <button
                            v-for="s in (['tw', 'jp', 'kr', 'en'] as ServerKey[])"
                            :key="s"
                            class="sp"
                            :class="{ on: s === server }"
                            @click="server = s"
                        >
                            {{ SERVER_LABELS[s] }}
                        </button>
                    </div>
                </div>
            </section>

            <section v-if="audioTrack" class="card audio-card">
                <div>
                    <h2 class="audio-title">曲目音频</h2>
                    <p class="xs muted audio-hint">
                        仅播放曲目音频；谱面预览播放时会优先暂停曲目音频。可在底部播放器里管理播放清单、切换循环模式。
                    </p>
                </div>
                <div class="audio-actions">
                    <BaseButton @click="playAudio">
                        ▶ {{ isCurrentAudio && player.playing ? '正在播放' : '播放曲目' }}
                    </BaseButton>
                    <BaseButton @click="queueAudio">＋ 加入播放清单</BaseButton>
                    <a
                        v-if="audioDownloadUrl"
                        class="dl-audio"
                        :href="audioDownloadUrl"
                        download
                        @click="toast.success('已开始下载曲目音频')"
                    >
                        <NavIcon name="external" :size="15" /> 下载曲目音频
                    </a>
                    <span v-if="isCurrentAudio" class="xs now-note">
                        底部播放器：{{ player.playing ? '播放中' : player.previewPlaying ? '被谱面预览暂停' : '已暂停' }}
                    </span>
                </div>
            </section>

            <!-- 难度 -->
            <div class="diff-bar">
                <button
                    v-for="d in available"
                    :key="d.key"
                    class="diff"
                    :class="[d.key, { on: d.key === difficulty }]"
                    @click="pickDifficulty(d.key)"
                >
                    <span class="d-name">{{ DIFFICULTY_LABELS[d.key] }}</span>
                    <span class="d-level">{{ d.displayLevel }}</span>
                </button>
                <span v-if="available.length" class="xs mute-2">
                    该难度满连 {{ available.find(d => d.key === difficulty)?.fullComboCount ?? '—' }} 音符
                </span>
            </div>

            <!-- 谱面 -->
            <StateBlock v-if="chartLoading" state="loading" title="正在读取谱面数据…" />
            <StateBlock v-else-if="chartError" v-bind="errorBlockOf(chartErrorCode, chartError, '这个难度还没有谱面数据')" @retry="loadChart" />

            <template v-else-if="chart">
                <ChartStage
                    :key="`p-${musicId}-${difficulty}`"
                    :music-id="musicId"
                    :difficulty="difficulty"
                />

                <div class="actions">
                    <BaseButton @click="onDownload">
                        <NavIcon name="external" :size="15" /> 下载原始谱面 (.json)
                    </BaseButton>
                    <RouterLink :to="`/community/selfmade/new?musicId=${musicId}&difficulty=${difficulty}&server=${server}`">
                        <BaseButton variant="primary">
                            <NavIcon name="edit" :size="15" /> 据此创作自制谱
                        </BaseButton>
                    </RouterLink>
                    <span class="xs mute-2">
                        格式 <code>nnnotes.live-score/1</code> · {{ chart.notes?.length ?? 0 }} 条记录（含滑条辅助点）
                    </span>
                </div>
            </template>
        </template>

        <SourceNote text="曲目与谱面数据来源" source="bdon.moe（metadata / assets）" />
    </div>
</template>

<style scoped>
.crumbs { display: flex; align-items: center; gap: var(--space-2); color: var(--text-mute); margin-bottom: var(--space-3); }
.crumbs a { color: var(--text-mute); }
.crumbs a:hover { color: var(--accent-2); }

.head-card { display: flex; align-items: center; gap: var(--space-5); flex-wrap: wrap; margin-bottom: var(--space-4); }
.cover {
    width: 104px;
    height: 104px;
    flex: none;
    border-radius: var(--radius);
    overflow: hidden;
    background: var(--bg-elev-3);
}
.cover img { width: 100%; height: 100%; object-fit: cover; }
.cover-fallback { width: 100%; height: 100%; display: grid; place-items: center; font-size: 36px; font-weight: 700; color: var(--text-mute); }

.info { flex: 1; min-width: 200px; }
.title { font-size: var(--text-xl); }
.band { margin-top: 2px; }

.facts { display: flex; flex-wrap: wrap; gap: var(--space-5); margin-top: var(--space-3); }
.fact { display: flex; flex-direction: column; }
.fact b { font-size: var(--text-md); }
.fact i { font-size: var(--text-xs); color: var(--text-mute); font-style: normal; }

.server-pick { flex: none; }
.sp-label { margin-bottom: var(--space-1); }
.sp-list { display: flex; flex-direction: column; gap: 2px; }
.sp {
    border: 1px solid var(--border);
    background: var(--bg-elev-2);
    color: var(--text-dim);
    border-radius: var(--radius-sm);
    padding: 3px var(--space-3);
    font-size: var(--text-xs);
}
.sp:hover { color: var(--text); }
.sp.on { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); font-weight: 600; }

.audio-card {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: var(--space-3);
    margin-bottom: var(--space-4);
}
.audio-title { font-size: var(--text-md); }
.audio-hint { margin-top: 2px; line-height: 1.6; }
.audio-actions { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2); }
.dl-audio {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    height: 36px;
    padding: 0 var(--space-4);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-elev-2);
    color: var(--text);
    font-size: var(--text-base);
    font-weight: 500;
    text-decoration: none;
    transition: background var(--transition);
}
.dl-audio:hover { background: var(--bg-elev-3); color: var(--text); }
.now-note { color: var(--accent); }

.diff-bar { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2); margin-bottom: var(--space-4); }
.diff {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    border: 1px solid var(--border);
    background: var(--bg-elev-2);
    color: var(--text-dim);
    border-radius: var(--radius);
    padding: 5px var(--space-4);
    transition: all var(--transition);
}
.diff:hover { color: var(--text); }
.diff.on { background: var(--accent-soft); border-color: var(--accent); }
.d-name { font-size: var(--text-sm); font-weight: 700; letter-spacing: 0.4px; }
.d-level { font-size: var(--text-md); font-weight: 800; }
.diff.easy.on .d-name, .diff.easy.on .d-level { color: #6ecb7a; }
.diff.normal.on .d-name, .diff.normal.on .d-level { color: #57c8f5; }
.diff.hard.on .d-name, .diff.hard.on .d-level { color: #ffb454; }
.diff.expert.on .d-name, .diff.expert.on .d-level { color: #ff6b9d; }

.actions { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-3); margin-top: var(--space-4); }
.actions code { background: var(--bg-elev-2); padding: 1px 6px; border-radius: var(--radius-sm); }
</style>
