<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import type { ChartDifficulty, RawChart } from '@/types/chart';
import { useToastStore } from '@/stores/toast';
import { downloadBlob } from '@/utils/download';
import BaseButton from '@/components/ui/BaseButton.vue';
import NavIcon from '@/components/layout/NavIcon.vue';
import { useNoteSkin } from '@/components/editor/useNoteSkin';
import {
    loadImageForCanvas,
    NOTE_SPEED_DEFAULT,
    NOTE_SPEED_OPTIONS,
    renderChartImage,
    type ChartImageHeader,
} from './chartImage';

/**
 * 谱面图片预览（本地渲染）。
 *  - 用浏览器 canvas 本地渲染整张谱面图（版式与 bot 的谱面预览图一致）；
 *  - 图片自适应预览区宽度（可切 1:1 原始尺寸），渲染完成后支持下载 PNG。
 *  - 打开页签时自动渲染当前编辑中的谱面（不依赖保存）。
 */
const props = withDefaults(
    defineProps<{
        chart: RawChart;
        /** 谱面版本号（编辑改动后变化，用来触发重新渲染） */
        revision?: number;
        musicId: number;
        difficulty: ChartDifficulty;
        title: string;
        artist?: string;
        author?: string;
        level?: number | string | null;
        coverUrl?: string | null;
        durationMs?: number;
        /** 下载文件名（不含扩展名） */
        fileName?: string;
        defaultSpeed?: number;
    }>(),
    {
        revision: 0,
        artist: '',
        author: '',
        level: null,
        coverUrl: null,
        durationMs: 0,
        fileName: '',
        defaultSpeed: NOTE_SPEED_DEFAULT,
    }
);

const toast = useToastStore();
const skin = useNoteSkin();

const speed = ref(props.defaultSpeed);
const fit = ref(true);
type State = 'idle' | 'rendering' | 'done' | 'error';
const state = ref<State>('idle');
const phase = ref('准备中…');
const error = ref('');

interface RenderedImage {
    url: string;
    blob: Blob;
    width: number;
    height: number;
    colCount: number;
    heightPerSecond: number;
    requestedSpeed: number;
    elapsedMs: number;
}
const result = shallowRef<RenderedImage | null>(null);

const actualSpeed = computed(() => (result.value ? result.value.heightPerSecond / 129.6 : 0));
const downgraded = computed(() => {
    const r = result.value;
    return !!r && Math.abs(r.heightPerSecond - r.requestedSpeed * 129.6) > 1;
});

const downloadName = computed(() => {
    const base = (props.fileName || props.title || 'chart').replace(/[\\/:*?"<>|]+/g, '_').trim() || 'chart';
    return `${base}_谱面.png`;
});

let controller: AbortController | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let mounted = false;

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function ensureSkin(): Promise<void> {
    // 等上一次皮肤加载结束（避免并发 load 提前返回把色块画上去）
    for (let i = 0; i < 200 && skin.loading.value; i++) await sleep(50);
    await skin.load(props.musicId, props.difficulty);
}

async function render(): Promise<void> {
    if (!mounted) return;
    controller?.abort();
    const ctrl = new AbortController();
    controller = ctrl;

    state.value = 'rendering';
    phase.value = '准备素材…';
    error.value = '';

    let cover: ImageBitmap | null = null;
    try {
        await ensureSkin();
        if (ctrl.signal.aborted) return;
        if (props.coverUrl) {
            phase.value = '加载封面…';
            cover = await loadImageForCanvas(props.coverUrl, ctrl.signal);
            if (ctrl.signal.aborted) {
                cover?.close();
                return;
            }
        }
        const header: ChartImageHeader = {
            id: props.musicId,
            title: props.title || '未命名谱面',
            artist: props.artist || '',
            author: props.author || '',
            difficulty: props.difficulty.toUpperCase(),
            level: props.level ?? null,
            cover,
        };
        const durationMs =
            props.durationMs && props.durationMs > 0
                ? props.durationMs
                : Math.max(1000, (props.chart.lastNoteTimeMs ?? 0) + 1000);
        const res = await renderChartImage({
            chart: props.chart,
            header,
            durationMs,
            skin: skin.pack.value,
            skinImage: skin.atlas.value,
            noteSpeed: speed.value,
            signal: ctrl.signal,
            onProgress: p => {
                if (!ctrl.signal.aborted) phase.value = p;
            },
        });
        if (ctrl.signal.aborted) return;
        const old = result.value?.url;
        const url = URL.createObjectURL(res.blob);
        result.value = {
            url,
            blob: res.blob,
            width: res.width,
            height: res.height,
            colCount: res.colCount,
            heightPerSecond: res.heightPerSecond,
            requestedSpeed: speed.value,
            elapsedMs: res.elapsedMs,
        };
        if (old && old !== url) setTimeout(() => URL.revokeObjectURL(old), 1000);
        state.value = 'done';
    } catch (e) {
        if (ctrl.signal.aborted || (e instanceof DOMException && e.name === 'AbortError')) return;
        error.value = e instanceof Error ? e.message : '渲染失败';
        state.value = 'error';
    } finally {
        cover?.close();
        if (controller === ctrl) controller = null;
    }
}

function scheduleRender(delay = 250): void {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
        debounceTimer = null;
        void render();
    }, delay);
}

function download(): void {
    const r = result.value;
    if (!r || state.value !== 'done') return;
    downloadBlob(r.blob, downloadName.value);
    toast.success('已开始下载谱面图片（PNG）');
}

onMounted(() => {
    mounted = true;
    void render();
});

onBeforeUnmount(() => {
    mounted = false;
    controller?.abort();
    controller = null;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = null;
    const url = result.value?.url;
    if (url) URL.revokeObjectURL(url);
});

// 编辑内容 / 曲目信息变化 → 防抖重渲染
watch(
    () => [props.revision, props.musicId, props.difficulty, props.title, props.artist, props.author, props.level, props.coverUrl, props.durationMs],
    () => scheduleRender(350)
);
watch(speed, () => scheduleRender(200));
</script>

<template>
    <div class="img-preview">
        <div class="bar">
            <label class="opt" title="预览流速：数值越大音符间距越大（与 bot 谱面预览图的 NoteSpeed 同一口径）">
                预览流速
                <select v-model.number="speed" class="mini">
                    <option v-for="s in NOTE_SPEED_OPTIONS" :key="s" :value="s">{{ s.toFixed(s % 1 === 0 ? 0 : 1) }}×</option>
                </select>
            </label>
            <div class="seg" role="group" aria-label="图片显示大小">
                <button type="button" class="seg-btn" :class="{ on: fit }" title="适应预览区宽度（手机上推荐）" @click="fit = true">
                    <NavIcon name="zoomOut" :size="13" /> 适应宽度
                </button>
                <button type="button" class="seg-btn" :class="{ on: !fit }" title="按图片原始像素显示，可滚动查看细节" @click="fit = false">
                    <NavIcon name="zoomIn" :size="13" /> 原始尺寸
                </button>
            </div>
            <span class="spacer" />
            <BaseButton size="sm" :loading="state === 'rendering'" @click="render()">
                <NavIcon name="refresh" :size="14" /> 重新渲染
            </BaseButton>
            <BaseButton size="sm" variant="primary" :disabled="state !== 'done' || !result" @click="download">
                <NavIcon name="download" :size="14" /> 下载 PNG
            </BaseButton>
        </div>
        <p class="xs mute-2 hint">
            本地渲染<strong>当前编辑中</strong>的谱面（无需先保存）；渲染完成后点「下载 PNG」保存图片。图片会按预览区宽度自适应，手机上也不会被撑破。
        </p>

        <div class="viewport" :class="{ original: !fit }">
            <img
                v-if="result"
                class="chart-img"
                :class="{ fit, dim: state !== 'done' }"
                :src="result.url"
                :alt="`${title} 谱面预览图`"
                :width="result.width"
                :height="result.height"
                draggable="false"
            />

            <div v-if="state === 'rendering'" class="overlay">
                <div class="ring" aria-hidden="true" />
                <b>{{ result ? '正在重新渲染…' : '正在本地渲染谱面图片…' }}</b>
                <span class="xs">{{ phase }}</span>
            </div>
            <div v-else-if="state === 'error'" class="overlay error">
                <NavIcon name="warning" :size="22" />
                <b>{{ error }}</b>
                <BaseButton size="sm" @click="render()"><NavIcon name="refresh" :size="14" /> 重试</BaseButton>
            </div>
            <div v-else-if="!result" class="overlay">
                <span class="xs">准备渲染…</span>
            </div>
        </div>

        <div v-if="result" class="meta xs mute-2">
            尺寸 {{ result.width }} × {{ result.height }} px · {{ result.colCount }} 列 · 实际流速 {{ actualSpeed.toFixed(2) }}× · 耗时
            {{ (result.elapsedMs / 1000).toFixed(2) }}s
            <span v-if="downgraded">（受画布内存预算限制已自动下调流速）</span>
        </div>
        <p v-if="skin.unavailable.value" class="xs mute-2">
            这首歌的谱面没有可用的音符皮肤，本次用色块画法渲染。
        </p>
    </div>
</template>

<style scoped>
.img-preview { display: flex; flex-direction: column; gap: var(--space-2); }
.bar { display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap; }
.spacer { flex: 1; }
.opt { display: inline-flex; align-items: center; gap: 5px; font-size: var(--text-xs); color: var(--text-dim); }
.mini {
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text);
    height: 26px;
    padding: 0 4px;
    font-size: var(--text-xs);
}
.seg { display: inline-flex; }
.seg-btn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 26px;
    padding: 0 var(--space-2);
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    color: var(--text-dim);
    font-size: var(--text-xs);
    white-space: nowrap;
}
.seg-btn:first-child { border-radius: var(--radius-sm) 0 0 var(--radius-sm); }
.seg-btn:last-child { border-radius: 0 var(--radius-sm) var(--radius-sm) 0; margin-left: -1px; }
.seg-btn.on { position: relative; z-index: 1; background: var(--accent-soft); border-color: var(--accent); color: var(--accent); font-weight: 600; }
.hint { line-height: 1.6; }
.hint strong { color: var(--text); }

/* 图片预览区：默认适应宽度（max-width:100%），原始尺寸时可横向/纵向滚动 */
.viewport {
    position: relative;
    min-height: 240px;
    max-height: min(72vh, 900px);
    overflow: auto;
    padding: 12px;
    background: #0b1129;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    overscroll-behavior: contain;
}
.chart-img {
    display: block;
    margin: 0 auto;
    border-radius: 4px;
    background: #000;
}
.chart-img.fit { max-width: 100%; height: auto; }
.chart-img.dim { opacity: 0.45; }
.viewport.original .chart-img { max-width: none; margin: 0; }
.overlay {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 20px;
    text-align: center;
    color: #e9ebf8;
    background: rgba(11, 17, 41, 0.72);
}
.overlay.error { color: var(--danger); }
.overlay .xs { color: #9aa3cc; }
.ring {
    width: 26px;
    height: 26px;
    border: 3px solid rgba(255, 255, 255, 0.18);
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }
.meta { line-height: 1.6; }

@media (max-width: 640px) {
    .viewport { max-height: 60vh; padding: 6px; }
    .bar .spacer { display: none; }
}
</style>
