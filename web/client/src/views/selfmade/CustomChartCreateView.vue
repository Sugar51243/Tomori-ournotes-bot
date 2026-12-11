<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { chartApi, customChartApi, probeAudio } from '@/api/chart';
import { ApiError } from '@/api/http';
import { useAsync } from '@/composables/useAsync';
import { useToastStore } from '@/stores/toast';
import { fileToCoverDataUrl } from '@/utils/image';
import { DIFFICULTY_LABELS, type ChartDifficulty, type RawChart, type SongSummary } from '@/types/chart';
import { SERVER_LABELS, SERVER_LIST, type ServerKey } from '@/types/api';
import BaseButton from '@/components/ui/BaseButton.vue';
import BaseField from '@/components/ui/BaseField.vue';
import StateBlock from '@/components/ui/StateBlock.vue';
import NavIcon from '@/components/layout/NavIcon.vue';

/**
 * 新建自制谱。两种来源：
 *  - 官方曲目：选一首官方歌当底子 —— 音源、曲名、场景素材都跟着它走。底稿可以空白(保留
 *    官方时间轴与素材模板, 音符清空)或导入官方谱面;
 *  - 自带音源：作者自己的曲目(原创/非官方收录曲)。上传 mp3 + 封面, 自己填曲名与艺术家。
 *    但仍然要指一首官方歌当**场景模板** —— 网页播放器的场景/角色/音效素材是从官方清单
 *    派生的, 只有音符和音源能被替换。默认模板由服务端给出, 想换可以点左边的歌。
 */
const route = useRoute();
const router = useRouter();
const toast = useToastStore();

const server = ref<ServerKey>((route.query.server as ServerKey) || 'jp');
const text = ref('');
const page = ref(1);
const pageSize = 12;

const source = ref<'official' | 'standalone'>('official');

const songs = useAsync(() =>
    chartApi.songs({
        server: server.value,
        q: text.value.trim() || undefined,
        // 自带音源时左栏是「场景模板」选择器: 模板必须含所选难度, 所以按难度筛
        difficulty: source.value === 'standalone' ? difficulty.value : undefined,
        page: page.value,
        pageSize,
    })
);

const picked = ref<SongSummary | null>(null);
const difficulty = ref<ChartDifficulty>('expert');
const title = ref('');
const description = ref('');
const mode = ref<'blank' | 'import'>('blank');
const busy = ref(false);

// ---- 自带音源 ----
const songTitle = ref('');
const songArtist = ref('');
const audioFile = ref<File | null>(null);
const audioDurationMs = ref(0);
const coverFile = ref<File | null>(null);
const coverPreview = ref('');
const audioInput = ref<HTMLInputElement | null>(null);
const coverInput = ref<HTMLInputElement | null>(null);

/** 服务端按配置解析出的默认场景模板(作者不点左边的歌就用它) */
const defaultTemplate = useAsync(() => customChartApi.sceneTemplate(difficulty.value, server.value));
const template = computed(() => picked.value ?? defaultTemplate.data.value?.template ?? null);

let timer: ReturnType<typeof setTimeout> | null = null;
watch(text, () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
        page.value = 1;
        void songs.run();
    }, 300);
});
watch([server], () => {
    page.value = 1;
    picked.value = null;
    void songs.run();
});
watch(page, () => void songs.run());
watch(source, () => {
    page.value = 1;
    picked.value = null;
    void songs.run();
    if (source.value === 'standalone') void defaultTemplate.run();
});
watch(difficulty, () => {
    if (source.value !== 'standalone') return;
    picked.value = null;
    page.value = 1;
    void songs.run();
    void defaultTemplate.run();
});
onMounted(() => void songs.run());

const items = computed(() => songs.data.value?.items ?? []);
const total = computed(() => songs.data.value?.total ?? 0);

function pick(song: SongSummary): void {
    picked.value = song;
    const best = [...song.difficulties].sort((a, b) => b.id - a.id)[0];
    if (best) difficulty.value = best.key;
    // 官方模式下顺手把标题填成「曲名 自制」; 自带音源的标题是作者自己的, 不代填
    if (source.value === 'official' && !title.value.trim()) title.value = `${song.title} 自制`;
}

/** 选 mp3: 用 <audio> 读出时长(服务端要 10 秒~30 分钟), 采样率由服务端从帧头解析 */
async function pickAudioFile(e: Event): Promise<void> {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.mp3') && file.type !== 'audio/mpeg') {
        toast.warn('只支持 mp3，请先把音频转成 mp3');
        return;
    }
    try {
        const ms = await probeAudio(file);
        if (ms < 10_000) {
            toast.warn('音频太短了（至少要 10 秒）');
            return;
        }
        if (ms > 30 * 60 * 1000) {
            toast.warn('音频太长了（最多 30 分钟）');
            return;
        }
        audioFile.value = file;
        audioDurationMs.value = ms;
    } catch (e) {
        toast.error(e instanceof Error ? e.message : '读不出这段音频');
    }
}

/** 选封面: 先在浏览器里裁成方形并压缩, 顺便当预览 */
async function pickCoverFile(e: Event): Promise<void> {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    try {
        coverPreview.value = await fileToCoverDataUrl(file);
        coverFile.value = file;
    } catch (e) {
        toast.error(e instanceof Error ? e.message : '这张图读不出来');
    }
}

/** 可选的歌曲：只列该服收录了该难度的（服务器还会再校验一次） */
const available = computed(() => picked.value?.difficulties ?? []);

/** 官方模式下, 官方没这个难度的谱面就不能选; 自带音源模式四档随意 */
function officialLocked(d: ChartDifficulty): boolean {
    return source.value === 'official' && !!picked.value && !available.value.some(x => x.key === d);
}

/** 从 query 里带过来的歌曲（官方谱面详情页的「据此创作」入口） */
async function preselectFromQuery(): Promise<void> {
    const musicId = Number(route.query.musicId);
    if (!Number.isInteger(musicId) || musicId <= 0) return;
    const diff = route.query.difficulty as ChartDifficulty | undefined;
    try {
        const res = await chartApi.song(musicId, server.value);
        pick(res.song);
        if (diff && res.song.difficulties.some(d => d.key === diff)) difficulty.value = diff;
    } catch {
        /* 带过来的歌取不到就让用户自己选 */
    }
}
void preselectFromQuery();

async function submit(): Promise<void> {
    if (source.value === 'standalone') return submitStandalone();
    return submitOfficial();
}

async function submitOfficial(): Promise<void> {
    const song = picked.value;
    if (!song) {
        toast.error('先选一首歌');
        return;
    }
    if (!title.value.trim()) {
        toast.error('给这份谱面起个标题吧');
        return;
    }
    busy.value = true;
    try {
        const official = await chartApi.officialChart(song.musicId, difficulty.value);
        const chart: RawChart = mode.value === 'import' ? official.chart : blankBase(official.chart);
        const res = await customChartApi.create({
            server: server.value,
            musicId: song.musicId,
            difficulty: difficulty.value,
            title: title.value.trim(),
            description: description.value.trim() || undefined,
            chart,
        });
        toast.success('草稿已创建，开始做谱吧');
        await router.replace(`/community/selfmade/${res.chart.id}/edit`);
    } catch (e) {
        toast.error(e instanceof ApiError ? e.message : '创建失败，请稍后再试');
    } finally {
        busy.value = false;
    }
}

/**
 * 自带音源建谱：先把封面/音频传上去拿到文件名(内容寻址, 不需要谱面 id),
 * 再建谱引用它们 —— 一条龙建完, 不留「音频待上传」的中间状态。
 * 底稿固定为空白, 但时间轴/素材字段仍从**场景模板**那份官方谱面继承(引擎字段不能凭空造)。
 */
async function submitStandalone(): Promise<void> {
    if (!songTitle.value.trim()) {
        toast.error('填一下曲名');
        return;
    }
    if (!audioFile.value) {
        toast.error('选一个 mp3 文件');
        return;
    }
    const tpl = template.value;
    if (!tpl) {
        toast.error('暂时没有可用的预览场景，稍后再试');
        return;
    }
    busy.value = true;
    try {
        const coverRef = coverFile.value ? (await customChartApi.uploadCover(await fileToCoverDataUrl(coverFile.value))).cover.file : undefined;
        const up = await customChartApi.uploadAudio(audioFile.value, {
            difficulty: difficulty.value,
            durationMs: audioDurationMs.value,
            server: server.value,
        });
        const official = await chartApi.officialChart(tpl.musicId, difficulty.value);
        const res = await customChartApi.create({
            server: server.value,
            source: 'standalone',
            musicId: tpl.musicId,
            difficulty: difficulty.value,
            // 标题留空就用曲名兜底, 不让作者卡在这一步
            title: title.value.trim() || songTitle.value.trim(),
            songTitle: songTitle.value.trim(),
            songArtist: songArtist.value.trim() || undefined,
            audio: { kind: 'upload', ...up.audio },
            coverFile: coverRef,
            description: description.value.trim() || undefined,
            chart: blankBase(official.chart),
        });
        toast.success('草稿已创建，开始做谱吧');
        await router.replace(`/community/selfmade/${res.chart.id}/edit`);
    } catch (e) {
        // 上传与建谱是两步, 中间失败会留下没人引用的文件 —— 每日清理会扫掉
        toast.error(e instanceof ApiError ? e.message : '创建失败，请稍后再试');
    } finally {
        busy.value = false;
    }
}

/**
 * 空白底稿：只清掉音符与滑条线，其余（时间轴、fever、素材模板…）全保留。
 * 这样新谱从第一个音符起就有正确的坐标系与判定参数，不用凭空造引擎字段。
 */
function blankBase(chart: RawChart): RawChart {
    return {
        ...chart,
        notes: [],
        lines: [],
        counts: {},
        judgementNoteCount: 0,
        lastNoteTimeMs: 0,
        mirror: false,
    };
}
</script>

<template>
    <div class="page">
        <div class="page-head">
            <div>
                <h1 class="page-title">制作自制谱</h1>
                <p class="page-sub">官方曲目可以直接换音源；原创或没被收录的曲子，选「自带音源」传自己的 mp3</p>
            </div>
            <RouterLink to="/community/selfmade"><BaseButton>返回列表</BaseButton></RouterLink>
        </div>

        <div class="src-switch">
            <button class="src" :class="{ on: source === 'official' }" @click="source = 'official'">
                <strong>基于官方曲目</strong>
                <span class="xs muted">选一首官方歌当底子，音源、曲名、场景都跟着它走</span>
            </button>
            <button class="src" :class="{ on: source === 'standalone' }" @click="source = 'standalone'">
                <strong>自带音源</strong>
                <span class="xs muted">传自己的 mp3，曲名与艺术家自己填（原创曲 / 非官方收录曲）</span>
            </button>
        </div>

        <div class="cols">
            <section class="card">
                <h2 class="card-title">{{ source === 'standalone' ? '1. 场景模板（可选）' : '1. 选歌' }}</h2>
                <p v-if="source === 'standalone'" class="xs muted tmpl-hint">
                    播放器的场景、角色、音效素材只能从官方曲目里借 —— 默认用
                    <strong>{{ defaultTemplate.data.value?.template?.title || '自动选择' }}</strong>，想换就点下面的歌。
                </p>
                <div class="toolbar">
                    <div class="servers">
                        <button v-for="s in SERVER_LIST" :key="s" class="sv" :class="{ on: s === server }" @click="server = s">
                            {{ SERVER_LABELS[s] }}
                        </button>
                    </div>
                    <div class="search">
                        <NavIcon name="search" :size="15" />
                        <input v-model="text" type="search" placeholder="搜索曲名或乐团…" />
                    </div>
                </div>

                <StateBlock v-if="songs.loading.value && !songs.data.value" state="loading" />
                <StateBlock v-else-if="songs.error.value" state="error" :description="songs.error.value" retryable @retry="songs.run()" />
                <StateBlock v-else-if="!items.length" state="empty" title="没有匹配的曲目" />

                <ul v-else class="song-list">
                    <li v-for="song in items" :key="song.musicId">
                        <button class="song" :class="{ on: picked?.musicId === song.musicId }" @click="pick(song)">
                            <span class="cover">
                                <img v-if="song.jacketUrl" :src="song.jacketUrl" :alt="song.title" loading="lazy" />
                            </span>
                            <span class="song-meta">
                                <span class="song-title">{{ song.title }}</span>
                                <span class="xs muted">{{ song.bandName }}</span>
                            </span>
                            <span class="lv-row">
                                <span
                                    v-for="d in song.difficulties"
                                    :key="d.key"
                                    class="lv"
                                    :class="d.key"
                                >{{ d.displayLevel }}</span>
                            </span>
                        </button>
                    </li>
                </ul>

                <div v-if="total > pageSize" class="pager">
                    <BaseButton size="sm" :disabled="page <= 1" @click="page--">上一页</BaseButton>
                    <span class="xs muted">{{ page }} / {{ Math.ceil(total / pageSize) }}</span>
                    <BaseButton size="sm" :disabled="page >= Math.ceil(total / pageSize)" @click="page++">下一页</BaseButton>
                </div>
            </section>

            <section class="card">
                <h2 class="card-title">2. 基本信息</h2>

                <!-- 自带音源：曲名/艺术家/音源/封面都是作者自己的 -->
                <template v-if="source === 'standalone'">
                    <BaseField label="曲名" hint="会显示在 Sonolus 的谱面列表里">
                        <input v-model="songTitle" maxlength="200" placeholder="例如：迷星叫" />
                    </BaseField>
                    <BaseField label="艺术家">
                        <input v-model="songArtist" maxlength="120" placeholder="（可选）" />
                    </BaseField>
                </template>
                <BaseField v-else label="歌曲">
                    <div class="picked">
                        <template v-if="picked">
                            <img v-if="picked.jacketUrl" :src="picked.jacketUrl" alt="" />
                            <span>{{ picked.title }} <span class="xs muted">/ {{ picked.bandName }}</span></span>
                        </template>
                        <span v-else class="muted">还没选（在左边点一首）</span>
                    </div>
                </BaseField>

                <BaseField label="难度">
                    <div class="diffs">
                        <button
                            v-for="d in ['easy', 'normal', 'hard', 'expert'] as ChartDifficulty[]"
                            :key="d"
                            class="df"
                            :class="[d, { on: difficulty === d, disabled: officialLocked(d) }]"
                            :disabled="officialLocked(d)"
                            @click="difficulty = d"
                        >
                            {{ DIFFICULTY_LABELS[d] }}
                        </button>
                    </div>
                </BaseField>

                <template v-if="source === 'standalone'">
                    <BaseField label="音源" hint="只收 mp3；建好后也能在编辑器里换">
                        <div class="file-row">
                            <BaseButton size="sm" @click="audioInput?.click()">
                                <NavIcon name="external" :size="14" /> {{ audioFile ? '换个 mp3' : '选择 mp3' }}
                            </BaseButton>
                            <span class="xs muted">
                                {{ audioFile ? `${audioFile.name} · ${(audioDurationMs / 1000).toFixed(1)}s` : '还没选' }}
                            </span>
                            <input ref="audioInput" type="file" accept="audio/mpeg,.mp3" class="sr-only" @change="pickAudioFile" />
                        </div>
                    </BaseField>

                    <BaseField label="封面" hint="方形图；Sonolus 里这张谱面就显示它">
                        <div class="file-row">
                            <BaseButton size="sm" @click="coverInput?.click()">
                                <NavIcon name="external" :size="14" /> {{ coverFile ? '换张封面' : '选择图片' }}
                            </BaseButton>
                            <img v-if="coverPreview" class="cover-preview" :src="coverPreview" alt="" />
                            <span v-else class="xs muted">（可选；不传就用场景模板那首歌的官方封面）</span>
                            <input ref="coverInput" type="file" accept="image/png,image/jpeg,image/webp" class="sr-only" @change="pickCoverFile" />
                        </div>
                    </BaseField>
                </template>

                <BaseField label="标题" hint="发布后论坛帖标题会是「【自制谱】+ 标题」">
                    <input v-model="title" maxlength="120" :placeholder="source === 'standalone' ? '留空就用曲名' : '例如：迷星叫 自制'" />
                </BaseField>

                <BaseField label="简介" hint="可以写思路、难度说明；发布后会带进论坛帖">
                    <textarea v-model="description" rows="3" maxlength="2000" placeholder="（可选）" />
                </BaseField>

                <!-- 底稿只在官方模式下可选：自带音源固定从空白起写 -->
                <template v-if="source === 'official'">
                    <h2 class="card-title">3. 底稿</h2>
                    <div class="modes">
                        <label class="mode" :class="{ on: mode === 'blank' }">
                            <input v-model="mode" type="radio" value="blank" />
                            <span>
                                <strong>空白</strong>
                                <span class="xs muted">保留官方时间轴与素材模板，音符从零写</span>
                            </span>
                        </label>
                        <label class="mode" :class="{ on: mode === 'import' }">
                            <input v-model="mode" type="radio" value="import" />
                            <span>
                                <strong>导入官方谱面</strong>
                                <span class="xs muted">把官方音符整份带进来，在此基础上改</span>
                            </span>
                        </label>
                    </div>
                </template>

                <div class="actions">
                    <BaseButton variant="primary" :loading="busy" :disabled="source === 'official' && !picked" @click="submit">
                        <NavIcon name="edit" :size="15" /> 创建并进入编辑器
                    </BaseButton>
                </div>
            </section>
        </div>
    </div>
</template>

<style scoped>
.page-head { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--space-3); }
.cols { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: var(--space-4); align-items: start; }
@media (max-width: 900px) { .cols { grid-template-columns: 1fr; } }

/* 来源切换: 官方曲目 / 自带音源 */
.src-switch { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-2); margin: var(--space-3) 0; }
@media (max-width: 700px) { .src-switch { grid-template-columns: 1fr; } }
.src {
    display: flex;
    flex-direction: column;
    gap: 2px;
    text-align: left;
    padding: var(--space-2) var(--space-3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-elev-2);
    color: var(--text);
}
.src.on { border-color: var(--accent); background: var(--accent-soft); }
.src strong { font-size: var(--text-sm); }
.tmpl-hint { margin-bottom: var(--space-3); line-height: 1.5; }

.file-row { display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap; }
.cover-preview { width: 40px; height: 40px; border-radius: var(--radius-sm); object-fit: cover; }

.card-title { font-size: var(--text-sm); font-weight: 700; margin-bottom: var(--space-3); color: var(--text-dim); }

.toolbar { display: flex; flex-wrap: wrap; gap: var(--space-2); margin-bottom: var(--space-3); }
.servers { display: flex; gap: var(--space-1); }
.sv {
    border: 1px solid var(--border);
    background: var(--bg-elev-2);
    color: var(--text-dim);
    border-radius: var(--radius-pill);
    padding: 3px var(--space-3);
    font-size: var(--text-xs);
}
.sv.on { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); font-weight: 600; }
.search {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    flex: 1;
    min-width: 140px;
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    height: 30px;
    padding: 0 var(--space-2);
    color: var(--text-mute);
}
.search input { flex: 1; min-width: 0; background: none; border: 0; outline: none; color: var(--text); font-size: var(--text-sm); }

.song-list { display: flex; flex-direction: column; gap: 4px; max-height: 420px; overflow-y: auto; }
.song {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    width: 100%;
    text-align: left;
    padding: 6px;
    border: 1px solid transparent;
    border-radius: var(--radius);
    background: none;
    color: var(--text);
}
.song:hover { background: var(--bg-hover); }
.song.on { border-color: var(--accent); background: var(--accent-soft); }
.cover { width: 34px; height: 34px; flex: none; border-radius: var(--radius-sm); overflow: hidden; background: var(--bg-elev-3); }
.cover img { width: 100%; height: 100%; object-fit: cover; }
.song-meta { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.song-title { font-size: var(--text-sm); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.lv-row { display: flex; gap: 3px; }
.lv { font-size: 10px; font-weight: 700; padding: 1px 4px; border-radius: var(--radius-sm); background: var(--bg-elev-3); color: var(--text-dim); }
.lv.easy { color: #6ecb7a; }
.lv.normal { color: #57c8f5; }
.lv.hard { color: #ffb454; }
.lv.expert { color: #ff6b9d; }

.pager { display: flex; align-items: center; justify-content: center; gap: var(--space-3); margin-top: var(--space-3); }

.picked { display: flex; align-items: center; gap: var(--space-2); }
.picked img { width: 32px; height: 32px; border-radius: var(--radius-sm); object-fit: cover; }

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
.df.on { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); }
.df.disabled { opacity: 0.35; cursor: not-allowed; }

.modes { display: flex; flex-direction: column; gap: var(--space-2); margin-bottom: var(--space-3); }
.mode {
    display: flex;
    align-items: flex-start;
    gap: var(--space-2);
    padding: var(--space-2) var(--space-3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    cursor: pointer;
}
.mode.on { border-color: var(--accent); background: var(--accent-soft); }
.mode span { display: flex; flex-direction: column; }
.actions { display: flex; justify-content: flex-end; }
</style>
