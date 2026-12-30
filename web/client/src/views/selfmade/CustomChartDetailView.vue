<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { customChartApi, downloadChartJson, officialAudioUrl } from '@/api/chart';
import { ApiError } from '@/api/http';
import { useMarkdown } from '@/composables/useMarkdown';
import { useAuthStore } from '@/stores/auth';
import { useToastStore } from '@/stores/toast';
import { useMusicPlayerStore, type PlayerTrack } from '@/stores/musicPlayer';
import { DIFFICULTY_LABELS, type CustomChartDetail } from '@/types/chart';
import { useTitle } from '@/composables/useTitle';
import { formatNumber, relativeTime } from '@/utils/format';
import BaseButton from '@/components/ui/BaseButton.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import StateBlock from '@/components/ui/StateBlock.vue';
import UserAvatar from '@/components/ui/UserAvatar.vue';
import RoleBadge from '@/components/ui/RoleBadge.vue';
import NavIcon from '@/components/layout/NavIcon.vue';
import DifficultyBadge from '@/components/ui/DifficultyBadge.vue';
import ChartStage from '@/components/chart/ChartStage.vue';

/**
 * 自制谱详情：信息 + 轻量试听 + 门控的游戏播放器试玩 + 下载。
 * 播放器要拉约 40MB 的共享资源，所以**点按钮才挂载**，不让人一点进来就被吃掉流量。
 */
const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const toast = useToastStore();
const player = useMusicPlayerStore();

const id = computed(() => Number(route.params.id));
const detail = ref<CustomChartDetail | null>(null);
// 标签页标题带上谱面标题
useTitle(() => (detail.value ? `${detail.value.title}（自制谱）` : null));
const loading = ref(true);
const error = ref<string | null>(null);
const errorCode = ref<string | null>(null);

const playerOpen = ref(false);
const busy = ref(false);
const confirmKind = ref<'delete' | 'unpublish' | null>(null);

const { html: descHtml } = useMarkdown(() => detail.value?.description ?? '');

const isOwner = computed(() => !!detail.value && auth.user?.id === detail.value.author.id);
const canManage = computed(() => isOwner.value || auth.isAdmin);

async function load(): Promise<void> {
    loading.value = true;
    error.value = null;
    errorCode.value = null;
    try {
        const res = await customChartApi.detail(id.value);
        detail.value = res.chart;
    } catch (e) {
        errorCode.value = e instanceof ApiError ? e.code : 'INTERNAL';
        error.value = e instanceof ApiError ? e.message : '加载失败';
        detail.value = null;
    } finally {
        loading.value = false;
    }
}
onMounted(() => void load());

function goEdit(): void {
    void router.push(`/community/selfmade/${id.value}/edit`);
}

function download(): void {
    const chart = detail.value?.chart;
    if (!chart) {
        toast.error('谱面数据还没加载完');
        return;
    }
    const safe = (detail.value?.songTitle || 'chart').replace(/[\\/:*?"<>|]/g, '_');
    downloadChartJson(chart, `${safe}_${detail.value?.difficulty}_自制`);
}

/** 试听走底部播放器（仅音频；谱面预览播放时优先暂停曲目音频） */
const customAudioTrack = computed<PlayerTrack | null>(() => {
    const d = detail.value;
    if (!d) return null;
    const upload = d.audio.kind === 'upload';
    return {
        id: `custom:${d.id}`,
        title: d.title,
        bandName: d.songArtist || d.songTitle || '自制谱',
        jacketUrl: d.coverUrl,
        audioUrl: upload ? `/api/charts/custom/${d.id}/audio.mp3` : officialAudioUrl(d.musicId, d.difficulty),
        downloadUrl: upload
            ? `/api/charts/custom/${d.id}/audio.mp3?download=1`
            : officialAudioUrl(d.musicId, d.difficulty, { download: true }),
        sourceLabel: upload ? '自制谱 · 自带音源' : '自制谱',
    };
});

const isCurrentAudio = computed(
    () => !!detail.value && player.currentTrack?.id === `custom:${detail.value.id}`
);

function playAudio(): void {
    if (!customAudioTrack.value) return;
    player.playTrack(customAudioTrack.value);
}

function queueAudio(): void {
    if (!customAudioTrack.value) return;
    if (player.enqueue(customAudioTrack.value)) toast.success('已加入播放清单');
    else toast.info('播放清单里已经有这份谱面了');
}

async function publish(): Promise<void> {
    busy.value = true;
    try {
        await customChartApi.publish(id.value);
        toast.success('已发布，论坛帖也建好了');
        await load();
    } catch (e) {
        toast.error(e instanceof ApiError ? e.message : '发布失败');
    } finally {
        busy.value = false;
    }
}

async function doConfirm(): Promise<void> {
    const kind = confirmKind.value;
    if (!kind) return;
    busy.value = true;
    try {
        if (kind === 'delete') {
            await customChartApi.remove(id.value);
            toast.success('已删除');
            await router.replace('/community/selfmade');
            return;
        }
        await customChartApi.unpublish(id.value);
        toast.success('已下架，回到草稿状态');
        await load();
    } catch (e) {
        toast.error(e instanceof ApiError ? e.message : '操作失败');
    } finally {
        busy.value = false;
        confirmKind.value = null;
    }
}
</script>

<template>
    <div class="page">
        <StateBlock v-if="loading" state="loading" title="正在加载自制谱…" />
        <StateBlock
            v-else-if="error"
            :state="errorCode === 'NOT_FOUND' ? 'empty' : 'error'"
            :title="errorCode === 'NOT_FOUND' ? '看不到这份自制谱' : '加载失败'"
            :description="error"
            :retryable="errorCode !== 'NOT_FOUND'"
            @retry="load()"
        />
        <StateBlock
            v-else-if="!detail"
            state="empty"
            title="看不到这份自制谱"
            description="它可能还是草稿，或者已被作者删除"
        />

        <template v-else>
            <div class="page-head">
                <img v-if="detail.coverUrl" class="head-cover" :src="detail.coverUrl" alt="" />
                <div class="head-main">
                    <h1 class="page-title">
                        {{ detail.title }}
                        <DifficultyBadge :difficulty="detail.difficulty" :level="detail.displayLevel" />
                        <span v-if="detail.status === 'draft'" class="draft-badge">草稿</span>
                    </h1>
                    <p class="page-sub">
                        曲目：{{ detail.songTitle }}<template v-if="detail.songArtist"> · {{ detail.songArtist }}</template> ·
                        {{ formatNumber(detail.noteCount) }} 个音符 ·
                        更新于 {{ relativeTime(detail.updatedAt) }}
                        <template v-if="detail.audio.kind === 'upload'"> · 自带音源</template>
                    </p>
                </div>
                <div class="head-actions">
                    <BaseButton v-if="isOwner" @click="goEdit"><NavIcon name="edit" :size="15" /> 编辑</BaseButton>
                    <BaseButton v-if="isOwner && detail.status === 'draft'" variant="primary" :loading="busy" @click="publish">
                        <NavIcon name="send" :size="15" /> 发布
                    </BaseButton>
                    <BaseButton v-if="canManage && detail.status === 'published'" @click="confirmKind = 'unpublish'">下架</BaseButton>
                    <BaseButton v-if="canManage" variant="danger" @click="confirmKind = 'delete'">
                        <NavIcon name="trash" :size="15" /> 删除
                    </BaseButton>
                </div>
            </div>

            <div class="cols">
                <div class="stack">
                    <section class="card">
                        <div class="author-row">
                            <UserAvatar :name="detail.author.nickname" :src="detail.author.avatarUrl" :seed="String(detail.author.id)" :size="36" />
                            <div>
                                <RouterLink :to="`/u/${detail.author.id}`" class="name">{{ detail.author.nickname }}</RouterLink>
                                <RoleBadge :role="detail.author.role" />
                            </div>
                            <RouterLink v-if="detail.postId" class="to-post xs" :to="`/community/forum/post/${detail.postId}`">
                                <NavIcon name="community" :size="13" /> 去论坛讨论
                            </RouterLink>
                        </div>
                        <div v-if="detail.description" class="md" v-html="descHtml" />
                        <p v-else class="muted small">作者没有写简介</p>
                    </section>

                    <section class="card">
                        <h2 class="card-title">试听</h2>
                        <div class="listen-actions">
                            <BaseButton @click="playAudio">
                                ▶ {{ isCurrentAudio && player.playing ? '正在播放' : '播放曲目音频' }}
                            </BaseButton>
                            <BaseButton @click="queueAudio">＋ 加入播放清单</BaseButton>
                            <a
                                v-if="customAudioTrack"
                                class="dl-audio"
                                :href="customAudioTrack.downloadUrl"
                                download
                                @click="toast.success('已开始下载音频')"
                            >
                                <NavIcon name="external" :size="15" /> 下载音频
                            </a>
                        </div>
                        <p class="xs mute-2">
                            在底部播放器里仅播放音频（可管理播放清单/循环模式）；用下面的游戏播放器试玩时谱面预览优先，会自动暂停曲目音频。
                        </p>
                    </section>

                    <section class="card">
                        <div class="play-head">
                            <h2 class="card-title">用游戏播放器试玩</h2>
                            <BaseButton v-if="!playerOpen" @click="playerOpen = true">
                                <NavIcon name="chart" :size="15" /> 加载播放器
                            </BaseButton>
                        </div>
                        <ChartStage
                            v-if="playerOpen"
                            :src="customChartApi.manifestUrl(detail.id, detail.updatedAt)"
                            :cache-key="detail.updatedAt"
                        />
                        <p v-else class="xs mute-2">
                            首次加载要拉约 40MB 的场景/音符素材（之后各曲共享、走浏览器缓存），点上面的按钮开始
                        </p>
                    </section>
                </div>

                <aside class="stack">
                    <section class="card">
                        <h2 class="card-title">谱面数据</h2>
                        <dl class="facts">
                            <div>
                                <dt>难度</dt>
                                <dd>
                                    {{ DIFFICULTY_LABELS[detail.difficulty] }}
                                    <template v-if="detail.displayLevel !== undefined && detail.displayLevel !== null"> · Lv.{{ detail.displayLevel }}</template>
                                </dd>
                            </div>
                            <div><dt>音符数</dt><dd>{{ formatNumber(detail.noteCount) }}</dd></div>
                            <div><dt>音源</dt><dd>{{ detail.audio.kind === 'upload' ? '作者上传' : '官方音源' }}</dd></div>
                            <div><dt>状态</dt><dd>{{ detail.status === 'published' ? '已发布' : '草稿' }}</dd></div>
                        </dl>
                        <BaseButton block :disabled="!detail.chart" @click="download">
                            <NavIcon name="external" :size="15" /> 下载 .json 原数据
                        </BaseButton>
                    </section>
                    <p class="xs mute-2">
                        谱面是游戏原格式（nnnotes.live-score/1）。下载后可以直接在编辑器里导入，或者自己写工具处理。
                    </p>
                </aside>
            </div>

            <ConfirmDialog
                :open="!!confirmKind"
                :title="confirmKind === 'delete' ? '确认删除' : '确认下架'"
                :message="confirmKind === 'delete'
                    ? '删除后谱面与它的论坛帖都会消失（帖子会留成墓碑，旧链接仍在），确定吗？'
                    : '下架后别人看不到这份谱面，论坛帖会保留。之后可以再发布，帖子还是同一篇。'"
                :confirm-text="confirmKind === 'delete' ? '删除' : '下架'"
                :danger="confirmKind === 'delete'"
                :loading="busy"
                @confirm="doConfirm"
                @cancel="confirmKind = null"
            />
        </template>
    </div>
</template>

<style scoped>
.page-head { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--space-3); flex-wrap: wrap; }
.head-main { min-width: 0; flex: 1; }
.head-cover { width: 96px; height: 96px; border-radius: var(--radius); object-fit: cover; flex: none; }
.head-actions { display: flex; gap: var(--space-2); flex-wrap: wrap; }

.diff-badge {
    font-size: var(--text-xs);
    font-weight: 700;
    border-radius: var(--radius-sm);
    padding: 2px 8px;
    vertical-align: middle;
    background: var(--bg-elev-3);
}
.diff-badge.easy { color: #6ecb7a; }
.diff-badge.normal { color: #57c8f5; }
.diff-badge.hard { color: #ffb454; }
.diff-badge.expert { color: #ff6b9d; }
.draft-badge {
    font-size: var(--text-xs);
    border-radius: var(--radius-sm);
    padding: 2px 8px;
    vertical-align: middle;
    background: var(--bg-elev-3);
    color: var(--text-mute);
}

.cols { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 1fr); gap: var(--space-4); align-items: start; }
@media (max-width: 900px) { .cols { grid-template-columns: 1fr; } }

.card-title { font-size: var(--text-sm); font-weight: 700; color: var(--text-dim); margin-bottom: var(--space-2); }
.author-row { display: flex; align-items: center; gap: var(--space-3); margin-bottom: var(--space-3); }
.author-row .name { font-weight: 600; margin-right: 6px; }
.to-post { margin-left: auto; display: inline-flex; align-items: center; gap: 4px; color: var(--text-mute); }
.to-post:hover { color: var(--accent-2); }

.listen-actions { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2); margin-bottom: var(--space-2); }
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
}
.dl-audio:hover { background: var(--bg-elev-3); color: var(--text); }
.play-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); margin-bottom: var(--space-2); }

.facts { display: flex; flex-direction: column; gap: 6px; margin-bottom: var(--space-3); }
.facts > div { display: flex; justify-content: space-between; font-size: var(--text-sm); }
.facts dt { color: var(--text-mute); }
.facts dd { color: var(--text); }
</style>
