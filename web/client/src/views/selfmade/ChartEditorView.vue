<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { customChartApi, downloadChartJson, probeAudio } from '@/api/chart';
import { ApiError } from '@/api/http';
import { useToastStore } from '@/stores/toast';
import { useDirtyGuard } from '@/composables/useDirtyGuard';
import { useAuthStore } from '@/stores/auth';
import { fileToCoverDataUrl } from '@/utils/image';
import { CHART_DIFFICULTIES, DIFFICULTY_LABELS, CHART_OPS, type ChartDifficulty, type CustomChartDetail } from '@/types/chart';
import { OP_TOOLBAR, PRIMARY_BRUSHES, bpmPointsOf, clampNum, ensureEngineFields, sigPointsOf } from '@/components/editor/chartMath';
import { KEY_HINTS } from '@/components/editor/keys';
import { useChartEditor, type ChartEditor } from '@/components/editor/useChartEditor';
import { useWaveform } from '@/components/editor/useWaveform';
import { useNoteSkin } from '@/components/editor/useNoteSkin';
import EditorCanvas from '@/components/editor/EditorCanvas.vue';
import EditorToolbar from '@/components/editor/EditorToolbar.vue';
import NoteInspector from '@/components/editor/NoteInspector.vue';
import LineInspector from '@/components/editor/LineInspector.vue';
import BpmInspector from '@/components/editor/BpmInspector.vue';
import AudioBar from '@/components/editor/AudioBar.vue';
import ValidationPanel from '@/components/editor/ValidationPanel.vue';
import SonolusCompat from '@/components/editor/SonolusCompat.vue';
import BaseButton from '@/components/ui/BaseButton.vue';
import BaseTabs from '@/components/ui/BaseTabs.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import StateBlock from '@/components/ui/StateBlock.vue';
import NavIcon from '@/components/layout/NavIcon.vue';
import ChartStage from '@/components/chart/ChartStage.vue';

/**
 * 自制谱编辑器。左边画布、右边属性面板、下面试听条。
 * 数据每 3 秒自动保存一次（乐观锁），也能手动存或直接发布。
 */
const route = useRoute();
const router = useRouter();
const toast = useToastStore();
const auth = useAuthStore();

const id = computed(() => Number(route.params.id));
const detail = ref<CustomChartDetail | null>(null);
const loading = ref(true);
const error = ref<string | null>(null);
const errorCode = ref<string | null>(null);

// shallowRef：编辑器对象里全是 Ref/大数组，被 ref() 深解包会把类型和性能一起搞坏
const ed = shallowRef<ChartEditor | null>(null);

/**
 * 右侧属性面板的页签。跟着选中内容走：选中判定键→音符，选中变速点→变速，选中长条线→长条 / 轨迹
 * （这几块共用一块地方，手动切过之后下一次选中又会自动跟过去）。
 */
const panelTab = ref<'note' | 'line' | 'bpm' | 'check'>('note');
/** BaseTabs 回传的是 string，这里收窄成页签联合类型 */
const panelTabModel = computed({
    get: () => panelTab.value,
    set: (v: string) => (panelTab.value = v as typeof panelTab.value),
});
const panelTabs = [
    { key: 'note', label: '音符' },
    { key: 'line', label: '长条' },
    { key: 'bpm', label: '变速' },
    { key: 'check', label: '校验' },
];
watch(
    () => [ed.value?.selection.value.size ?? 0, ed.value?.selectedLineId.value ?? null, ed.value?.selectedBpmBar.value ?? null] as const,
    ([notes, line, bar]) => {
        if (notes) panelTab.value = 'note';
        else if (bar !== null) panelTab.value = 'bpm';
        else if (line !== null) panelTab.value = 'line';
    }
);

/**
 * 面板 ↔ 工具栏的**默认联动**：选中的音符如果都是同一个占轨宽度，就把它记成画笔宽度 ——
 * 于是"选中一个 2 轨的音符，接下来点出来的音符也是 2 轨"。多选宽度不一致时不动画笔。
 */
watch(
    () => {
        const notes = ed.value?.selectedNotes.value ?? [];
        if (!notes.length) return null;
        const w = notes[0].width ?? notes[0].laneEndFloat - notes[0].laneStartFloat + 1;
        return notes.every(n => Math.abs((n.width ?? n.laneEndFloat - n.laneStartFloat + 1) - w) < 1e-6) ? w : null;
    },
    w => {
        // silent：这是"跟着选区走"的被动同步，不该弹操作提示
        if (w != null && Number.isFinite(w)) ed.value?.setBrushWidth(w, { silent: true });
    }
);

const titleDraft = ref('');
const descDraft = ref('');
const publishing = ref(false);
const uploading = ref(false);
const fileInput = ref<HTMLInputElement | null>(null);
const coverUploading = ref(false);
const coverInput = ref<HTMLInputElement | null>(null);
const audioBar = ref<{ toggle: () => void } | null>(null);
const canvasRef = ref<{ fit: () => void } | null>(null);
const confirmPublish = ref(false);
const confirmClear = ref(false);
const shortcutsOpen = ref(false);
/** 操作反馈（被拒绝的放置、量化结果…）：2.5 秒后自动消失 */
const actionHint = ref('');
let hintTimer: ReturnType<typeof setTimeout> | null = null;
watch(
    () => ed.value?.lastAction.value,
    v => {
        if (!v) return;
        actionHint.value = v;
        if (hintTimer) clearTimeout(hintTimer);
        hintTimer = setTimeout(() => (actionHint.value = ''), 2500);
    }
);

const chartJson = ref('');
const jsonError = ref<string | null>(null);

async function load(): Promise<void> {
    loading.value = true;
    error.value = null;
    errorCode.value = null;
    try {
        const res = await customChartApi.detail(id.value);
        const chart = res.chart.chart;
        if (!chart) throw new ApiError('INTERNAL', '谱面数据缺失', 500);
        // 老草稿可能缺引擎字段（播放器会直接报错），打开时补齐并立刻存回去
        const fixed = ensureEngineFields(chart);
        if (auth.user && res.chart.author.id !== auth.user.id && !auth.isAdmin) {
            throw new ApiError('FORBIDDEN', '只能编辑自己的自制谱', 403);
        }
        detail.value = res.chart;
        titleDraft.value = res.chart.title;
        descDraft.value = res.chart.description ?? '';
        songTitleDraft.value = res.chart.songTitle;
        songArtistDraft.value = res.chart.songArtist ?? '';
        difficultyDraft.value = res.chart.difficulty;
        levelDraft.value = res.chart.displayLevel ?? '';
        ed.value = useChartEditor({
            id: res.chart.id,
            initial: chart,
            updatedAt: res.chart.updatedAt ?? Date.now(),
            onSaved: d => {
                detail.value = { ...(detail.value as CustomChartDetail), updatedAt: d.updatedAt, audio: d.audio, postId: d.postId, status: d.status };
            },
        });
        syncChartJson();
        syncTimepoints();
        // 官方音符皮肤：默认就开着，打开编辑器时把这首歌的精灵表拉来（拿不到自动退回色块）
        if (ed.value.tool.value.showSkin) void skin.load(res.chart.musicId, res.chart.difficulty);
        // 调试用：地址栏带 ?debug=1 时把编辑器实例挂到 window，方便在控制台查状态
        if (new URLSearchParams(location.search).has('debug')) {
            (window as unknown as Record<string, unknown>).__tomoriEditor = ed.value;
        }
        if (fixed) {
            toast.info(`补齐了 ${fixed} 个音符缺失的引擎字段（否则播放器会报错），正在保存…`);
            void ed.value?.save(true);
        }
    } catch (e) {
        errorCode.value = e instanceof ApiError ? e.code : 'INTERNAL';
        error.value = e instanceof ApiError ? e.message : '加载失败';
    } finally {
        loading.value = false;
    }
}
onMounted(() => void load());

const saveLabel = computed(() => {
    const s = ed.value?.saveState.value;
    if (!s) return '';
    if (s.status === 'saving') return '保存中…';
    if (s.status === 'dirty') return '未保存';
    if (s.status === 'conflict') return '有冲突';
    if (s.status === 'error') return '保存失败';
    return '已保存';
});

const previewSrc = computed(() => (detail.value ? customChartApi.manifestUrl(detail.value.id, detail.value.updatedAt) : ''));
/** 播放器的重载键：点「重新加载」时 +1，强制重建 ChartStage */
const previewKey = ref(0);
function reloadPreview(): void {
    previewKey.value++;
}

/** 冲突横幅里的「重新载入（丢弃本地改动）」：破坏性操作，先问一句再丢 */
const reloading = ref(false);
async function reloadDiscarding(): Promise<void> {
    if (!window.confirm('重新载入会丢弃这台设备上还没保存的改动，确定吗？')) return;
    reloading.value = true;
    try {
        await load();
    } finally {
        reloading.value = false;
    }
}

// ---------------- 标题 / 保存 / 发布 ----------------

const songTitleDraft = ref('');
const songArtistDraft = ref('');
const difficultyDraft = ref<ChartDifficulty>('expert');
/** 难度等级输入框的草稿（数字或空串）；空串 = 清掉 */
const levelDraft = ref<number | string>('');
const metaBusy = ref(false);

/**
 * 元信息（标题 / 简介 / 曲名 / 难度 / 等级…）的**统一保存口**。
 *
 * 两条容易漏的纪律：
 *  1. 每次都把响应里的 `updatedAt` 回填给编辑器（`ed.setUpdatedAt`）。服务端每次 PUT 都会推进
 *     `updated_at`，编辑器不知道的话**下一次自动保存必然撞乐观锁 409** —— "改标题"这条路
 *     以前就漏了这一步，改完标题继续画谱会在 3 秒后莫名进入冲突态。
 *  2. 带 `expectedUpdatedAt` 做乐观锁，撞车时给 409 而不是覆盖别人的改动。
 */
async function patchMeta(
    patch: Omit<Parameters<typeof customChartApi.update>[1], 'expectedUpdatedAt'>,
    opts: { okMsg: string; errMsg: string; onError?: () => void }
): Promise<boolean> {
    const d = detail.value;
    if (!d) return false;
    metaBusy.value = true;
    try {
        const res = await customChartApi.update(d.id, { ...patch, expectedUpdatedAt: d.updatedAt });
        // 只合并元信息：响应里那份 chart 是快照，编辑器有自己的实时状态，别拿它覆盖
        const { chart: _snapshot, ...meta } = res.chart;
        void _snapshot;
        detail.value = { ...d, ...meta };
        ed.value?.setUpdatedAt(res.chart.updatedAt ?? Date.now());
        toast.success(opts.okMsg);
        return true;
    } catch (e) {
        opts.onError?.();
        toast.error(e instanceof ApiError ? e.message : opts.errMsg);
        return false;
    } finally {
        metaBusy.value = false;
    }
}

async function saveTitle(): Promise<void> {
    const d = detail.value;
    if (!d) return;
    const t = titleDraft.value.trim();
    if (!t || t === d.title) return;
    const ok = await patchMeta({ title: t }, { okMsg: '标题已更新', errMsg: '标题保存失败', onError: () => (titleDraft.value = d.title) });
    if (!ok) titleDraft.value = d.title;
}

/** 简介：发布后会带进论坛帖，所以在「谱面信息」页也能改 */
async function saveDescription(): Promise<void> {
    const d = detail.value;
    if (!d) return;
    const text = descDraft.value.trim();
    if (text === (d.description ?? '')) return;
    await patchMeta({ description: text || null }, { okMsg: '简介已更新', errMsg: '简介保存失败' });
}

/** 曲名 / 艺术家：只有自带音源的谱面有这两项（服务端也这么限） */
async function saveSongMeta(): Promise<void> {
    const d = detail.value;
    if (!d || d.origin !== 'standalone' || metaBusy.value) return;
    const songTitle = songTitleDraft.value.trim();
    const songArtist = songArtistDraft.value.trim();
    if (!songTitle) {
        toast.warn('曲名不能为空（列表和别人看到的就是它）');
        songTitleDraft.value = d.songTitle;
        return;
    }
    if (songTitle === d.songTitle && songArtist === (d.songArtist ?? '')) return;
    await patchMeta(
        { songTitle, songArtist },
        {
            okMsg: '曲目信息已更新',
            errMsg: '曲目信息保存失败',
            onError: () => {
                songTitleDraft.value = d.songTitle;
                songArtistDraft.value = d.songArtist ?? '';
            },
        }
    );
}

/**
 * 难度档位：它同时是「用哪一档的官方素材」的开关（背景/皮肤/官方 bundle 都按 music_id + difficulty 取），
 * 所以服务端会校验那一档有没有素材；改完要把音符皮肤重新拉一遍，否则画布还照着旧档画。
 */
async function saveDifficulty(): Promise<void> {
    const d = detail.value;
    if (!d || metaBusy.value || difficultyDraft.value === d.difficulty) return;
    const next = difficultyDraft.value;
    const ok = await patchMeta(
        { difficulty: next },
        { okMsg: `难度已改成 ${DIFFICULTY_LABELS[next]}`, errMsg: '难度保存失败', onError: () => (difficultyDraft.value = d.difficulty) }
    );
    if (!ok) return;
    if (ed.value?.tool.value.showSkin && detail.value) void skin.load(detail.value.musicId, detail.value.difficulty);
}

/** 难度等级数字（像官谱的 Lv.25）：留空 = 清掉 */
async function saveLevel(): Promise<void> {
    const d = detail.value;
    if (!d || metaBusy.value) return;
    const raw = typeof levelDraft.value === 'string' ? levelDraft.value.trim() : String(levelDraft.value);
    const next = raw === '' ? null : clampNum(Number(raw), 0, 99, 0);
    if (next === (d.displayLevel ?? null)) return;
    const ok = await patchMeta(
        { displayLevel: next },
        { okMsg: next === null ? '已清掉难度等级' : `难度等级已设为 Lv.${next}`, errMsg: '难度等级保存失败', onError: () => (levelDraft.value = d.displayLevel ?? '') }
    );
    if (ok) levelDraft.value = detail.value?.displayLevel ?? '';
}

async function saveNow(): Promise<void> {
    await ed.value?.save(true);
    const s = ed.value?.saveState.value;
    if (s?.status === 'conflict') toast.warn(s.message ?? '有冲突');
    else if (s?.status === 'error') toast.error(s.message ?? '保存失败');
}

async function publish(): Promise<void> {
    const e = ed.value;
    if (!e || !detail.value) return;
    confirmPublish.value = false;
    publishing.value = true;
    try {
        await e.save(true);
        if (e.saveState.value.status === 'conflict') {
            toast.warn('先解决冲突再发布');
            return;
        }
        const res = await customChartApi.publish(detail.value.id);
        detail.value = { ...detail.value, status: 'published', postId: res.chart.postId };
        toast.success('已发布，论坛帖也建好了');
        void router.push(`/community/selfmade/${detail.value.id}`);
    } catch (err) {
        toast.error(err instanceof ApiError ? err.message : '发布失败');
    } finally {
        publishing.value = false;
    }
}

function downloadJson(): void {
    const c = ed.value?.chart.value;
    if (!c || !detail.value) return;
    const safe = (detail.value.songTitle || 'chart').replace(/[\\/:*?"<>|]/g, '_');
    downloadChartJson(c, `${safe}_${detail.value.difficulty}_自制`);
}

// ---------------- 音源 ----------------

async function pickAudio(e: Event): Promise<void> {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file || !detail.value || !ed.value) return;
    if (!file.name.toLowerCase().endsWith('.mp3') && file.type !== 'audio/mpeg') {
        toast.warn('只支持 mp3，请先把音频转成 mp3');
        return;
    }
    uploading.value = true;
    try {
        const durationMs = await probeAudio(file);
        const res = await customChartApi.uploadAudio(file, {
            musicId: detail.value.musicId,
            difficulty: detail.value.difficulty,
            durationMs,
        });
        const updated = await customChartApi.update(detail.value.id, {
            audio: { kind: 'upload', ...res.audio },
            expectedUpdatedAt: detail.value.updatedAt,
        });
        detail.value = { ...detail.value, audio: updated.chart.audio, updatedAt: updated.chart.updatedAt };
        ed.value.setUpdatedAt(updated.chart.updatedAt ?? Date.now());
        toast.success('音源已换成上传的 mp3');
    } catch (err) {
        toast.error(err instanceof ApiError ? err.message : err instanceof Error ? err.message : '上传失败');
    } finally {
        uploading.value = false;
    }
}

async function useUpstreamAudio(): Promise<void> {
    if (!detail.value || !ed.value) return;
    try {
        const updated = await customChartApi.update(detail.value.id, {
            audio: { kind: 'upstream' },
            expectedUpdatedAt: detail.value.updatedAt,
        });
        detail.value = { ...detail.value, audio: updated.chart.audio, updatedAt: updated.chart.updatedAt };
        ed.value.setUpdatedAt(updated.chart.updatedAt ?? Date.now());
        toast.success('已切回官方音源');
    } catch (err) {
        toast.error(err instanceof ApiError ? err.message : '切换失败');
    }
}

// ---------------- 封面 ----------------

/** 换封面: 先在浏览器里裁成方形并压缩, 再上传拿文件名, 最后挂到谱面上 */
async function pickCover(e: Event): Promise<void> {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file || !detail.value || !ed.value) return;
    coverUploading.value = true;
    try {
        const res = await customChartApi.uploadCover(await fileToCoverDataUrl(file));
        const updated = await customChartApi.update(detail.value.id, {
            coverFile: res.cover.file,
            expectedUpdatedAt: detail.value.updatedAt,
        });
        detail.value = { ...detail.value, coverUrl: updated.chart.coverUrl, updatedAt: updated.chart.updatedAt };
        ed.value.setUpdatedAt(updated.chart.updatedAt ?? Date.now());
        toast.success('封面已更新');
    } catch (err) {
        toast.error(err instanceof ApiError ? err.message : err instanceof Error ? err.message : '上传失败');
    } finally {
        coverUploading.value = false;
    }
}

async function clearCover(): Promise<void> {
    if (!detail.value || !ed.value) return;
    try {
        const updated = await customChartApi.update(detail.value.id, {
            coverFile: null,
            expectedUpdatedAt: detail.value.updatedAt,
        });
        detail.value = { ...detail.value, coverUrl: updated.chart.coverUrl, updatedAt: updated.chart.updatedAt };
        ed.value.setUpdatedAt(updated.chart.updatedAt ?? Date.now());
        toast.success('已移除封面，改回官方封面');
    } catch (err) {
        toast.error(err instanceof ApiError ? err.message : '移除失败');
    }
}

// ---------------- 谱面级 JSON ----------------

const JSON_KEYS = ['bpmChanges', 'barChanges', 'tickSegments', 'fever', 'skill', 'call'] as const;

function syncChartJson(): void {
    const c = ed.value?.chart.value;
    if (!c) return;
    const obj: Record<string, unknown> = {};
    for (const k of JSON_KEYS) obj[k] = (c as unknown as Record<string, unknown>)[k];
    chartJson.value = JSON.stringify(obj, null, 2);
    jsonError.value = null;
}

function applyChartJson(): void {
    if (!ed.value) return;
    try {
        const parsed = JSON.parse(chartJson.value) as Record<string, unknown>;
        ed.value.patchChartFields(parsed);
        ed.value.recomputeTiming();
        jsonError.value = null;
        toast.success('谱面字段已更新，时间已重算');
    } catch (e) {
        jsonError.value = e instanceof Error ? e.message : 'JSON 解析失败';
    }
}

// 波形：开开关时才解码（解码整首歌要一两秒）
const waveform = useWaveform();
watch(
    () => ed.value?.tool.value.showWaveform,
    on => {
        if (on && detail.value) void waveform.load(detail.value.audio.url);
    }
);

// 官方音符皮肤：开关打开时才去拉（首次打开由 load() 触发，这里管之后的来回切换）
const skin = useNoteSkin();
watch(
    () => ed.value?.tool.value.showSkin,
    on => {
        if (on && detail.value) void skin.load(detail.value.musicId, detail.value.difficulty);
    }
);

/** 画布上拖标尺 → 播放头跟着走（音频条的 watcher 再把它同步给音频） */
function seek(ms: number): void {
    if (ed.value) ed.value.playheadMs.value = Math.max(0, ms);
}

/** 清空整张谱（确认后执行；保留时间轴，可 Ctrl+Z 撤销） */
function doClear(): void {
    confirmClear.value = false;
    ed.value?.clearAllNotes();
}

// ---- 时间点（变速 / 拍号）草稿 ----
const bpmDraft = ref<Array<{ bar: number; bpm: number }>>([]);
const sigDraft = ref<Array<{ bar: number; numerator: number; denominator: number }>>([]);

function syncTimepoints(): void {
    const c = ed.value?.chart.value;
    if (!c) return;
    bpmDraft.value = bpmPointsOf(c).map(p => ({ ...p }));
    sigDraft.value = sigPointsOf(c).map(p => ({ ...p }));
}

function addBpmPoint(): void {
    const c = ed.value?.chart.value;
    const lastBar = bpmDraft.value.length ? Math.max(...bpmDraft.value.map(p => p.bar)) : 0;
    void c;
    bpmDraft.value.push({ bar: lastBar + 8, bpm: bpmDraft.value[0]?.bpm ?? 120 });
}

function addSigPoint(): void {
    const lastBar = sigDraft.value.length ? Math.max(...sigDraft.value.map(p => p.bar)) : 0;
    const last = sigDraft.value[sigDraft.value.length - 1];
    sigDraft.value.push({ bar: lastBar + 8, numerator: last?.numerator ?? 4, denominator: last?.denominator ?? 4 });
}

function applyTimepoints(): void {
    // 输入一律夹到合规范围：小节 ≥ 0、BPM 1~1000、拍号 n/m 在合理区间；第一个点必须在第 0 小节
    const bpms = bpmDraft.value
        .map(p => ({ bar: Math.round(clampNum(Number(p.bar), 0, 100_000, 0)), bpm: Math.round(clampNum(Number(p.bpm), 1, 1000, 120)) }))
        .sort((a, b) => a.bar - b.bar);
    const sigs = sigDraft.value
        .map(p => ({
            bar: Math.round(clampNum(Number(p.bar), 0, 100_000, 0)),
            numerator: Math.round(clampNum(Number(p.numerator), 1, 64, 4)),
            denominator: Math.round(clampNum(Number(p.denominator), 1, 32, 4)),
        }))
        .sort((a, b) => a.bar - b.bar);
    if (bpms.length && bpms[0].bar !== 0) bpms[0].bar = 0;
    if (sigs.length && sigs[0].bar !== 0) sigs[0].bar = 0;
    bpmDraft.value = bpms.map(p => ({ ...p }));
    sigDraft.value = sigs.map(p => ({ ...p }));
    ed.value?.setTimepoints(bpms, sigs);
    saveAfterTimingEdit();
    syncTimepoints();
}

/** BPM / 起始时间 / 时间点都是"改一下就该落库"的离散操作，改完立刻保存，不等自动保存 */
function saveAfterTimingEdit(): void {
    void ed.value?.save(true);
}

function onBpmInput(e: Event): void {
    const input = e.target as HTMLInputElement;
    ed.value?.setBaseBpm(Number(input.value));
    saveAfterTimingEdit();
    // 非法值（0、负数、超上限）不会生效，把输入框拉回真实值
    input.value = String(ed.value?.timing.value.baseBpm ?? '');
}

/** 界面用秒，内部用毫秒 */
function onStartInput(e: Event): void {
    const v = Number((e.target as HTMLInputElement).value);
    if (Number.isFinite(v)) {
        ed.value?.setStartTime(v * 1000);
        saveAfterTimingEdit();
    }
}

// ---------------- 键盘 ----------------

/** 常用画笔画笔的字母键：直接从工具栏前六个画笔生成，不会和按钮顺序脱节 */
const OP_KEYS: Record<string, number> = Object.fromEntries(
    // 只映射真实存在的画笔（以前固定取 6 个，画笔精简后多出来的键会兜底成"单键"，
    // 于是按 Y 和按 Q 一样 —— 现在有几个画笔就映射几个）
    ['q', 'w', 'e', 'r', 't', 'y'].slice(0, PRIMARY_BRUSHES.length).map((k, i) => [k, PRIMARY_BRUSHES[i].op])
);

/** 帮助面板按分组渲染（数据源见 components/editor/keys.ts） */
const keyHintGroups = computed(() => {
    const out: Record<string, typeof KEY_HINTS> = {};
    for (const h of KEY_HINTS) (out[h.group] ??= []).push(h);
    return out;
});

function onKey(e: KeyboardEvent): void {
    const target = e.target as HTMLElement;
    const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(target?.tagName) || target?.isContentEditable;
    if (typing) return;
    const editor = ed.value;
    if (!editor) return;
    const mod = e.ctrlKey || e.metaKey;

    // 只有「谱面编辑」页签里才吃编辑器快捷键；Ctrl+S 在任何页签都能存
    if (!mod && topTab.value !== 'edit') return;
    if (mod && e.key.toLowerCase() !== 's' && topTab.value !== 'edit') return;
    if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) editor.redo();
        else editor.undo();
        return;
    }
    if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        editor.redo();
        return;
    }
    if (mod && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void saveNow();
        return;
    }
    if (mod && e.key.toLowerCase() === 'c') {
        // 不拦的话浏览器自身的复制会跟着一起发生（与下面 V/D 的处理保持一致）
        e.preventDefault();
        return void editor.copy();
    }
    if (mod && e.key.toLowerCase() === 'v') {
        e.preventDefault();
        return void editor.paste();
    }
    if (mod && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        return void editor.duplicate();
    }
    if (mod && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        return editor.setSelection(editor.chart.value.notes.map(n => n.id));
    }

    if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        // 画布上选中了"一段连接"时，Delete 断的是这段连接（键都留着）；否则才是删音符
        if (editor.selectedSegment.value) editor.breakSegment();
        else editor.deleteSelection();
        return;
    }
    if (e.key === ' ') {
        e.preventDefault();
        audioBar.value?.toggle();
        return;
    }
    if (e.key === 'Escape') {
        if (shortcutsOpen.value) shortcutsOpen.value = false;
        else editor.setSelection([]);
        return;
    }
    if (e.key === '?' || e.key === '/') {
        e.preventDefault();
        shortcutsOpen.value = !shortcutsOpen.value;
        return;
    }
    if (e.key === 'Home') {
        e.preventDefault();
        return editor.jumpToStart();
    }
    if (e.key === 'End') {
        e.preventDefault();
        return editor.jumpToEnd();
    }

    // 视图与缩放
    if (e.key === 'm' || e.key === 'M') {
        editor.view.value.mode = editor.view.value.mode === 'fall' ? 'roll' : 'fall';
        return;
    }
    if (e.key === 'f' || e.key === 'F') {
        canvasRef.value?.fit();
        return;
    }
    if (e.key === '[') {
        editor.view.value.pxPerMs = Math.max(0.005, editor.view.value.pxPerMs / 1.4);
        return;
    }
    if (e.key === ']') {
        editor.view.value.pxPerMs = Math.min(2, editor.view.value.pxPerMs * 1.4);
        return;
    }

    // 工具切换：V 选择，B 画笔，S 长条，H 拖时间
    const lower = e.key.toLowerCase();
    if (lower === 'v') {
        editor.tool.value.mode = 'select';
        return;
    }
    if (lower === 's') {
        editor.tool.value.mode = 'slide';
        return;
    }
    if (lower === 'h') {
        editor.tool.value.mode = 'pan';
        return;
    }
    if (lower === 'p') {
        editor.tool.value.mode = 'bpm';
        return;
    }
    if (lower === 'b') {
        editor.tool.value.mode = 'note';
        return;
    }
    if (!mod && OP_KEYS[lower] !== undefined) {
        editor.tool.value.mode = 'note';
        editor.tool.value.op = OP_KEYS[lower];
        return;
    }

    // 数字键快速换画笔
    if (/^[1-9]$/.test(e.key)) {
        const item = OP_TOOLBAR[Number(e.key) - 1];
        if (item) {
            editor.tool.value.mode = 'note';
            editor.tool.value.op = item.op;
        }
        return;
    }

    const step = e.shiftKey ? 10 : 1;
    const sigStep = e.shiftKey ? 10 : 1;
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        const sig = editor.chart.value;
        const grid = (sig.tickSegments as { sig?: Array<{ ticksPerMeasure: number }> } | undefined)?.sig?.[0]?.ticksPerMeasure ?? 1920;
        const dTick = (e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0) * (grid / 16) * sigStep;
        const dLane = (e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0) * 0.25 * step;
        editor.moveSelection(dTick, dLane);
    }
}

onMounted(() => window.addEventListener('keydown', onKey));
onBeforeUnmount(() => {
    window.removeEventListener('keydown', onKey);
    ed.value?.dispose();
});

/**
 * 「还有没落库的改动」。
 * **必须包含 conflict**：冲突时 `save()` 直接 return（不覆盖别人的改动），
 * 所以那一刻本地改动只活在内存里 —— 以前这里漏了它，切路由/关标签时既不提示也不保存，
 * 辛苦画的谱会静默消失（只有一条小横幅曾经提过）。
 */
const dirtyGuard = computed(() => {
    const s = ed.value?.saveState.value.status;
    return s === 'dirty' || s === 'saving' || s === 'error' || s === 'conflict';
});

useDirtyGuard({
    isDirty: () => !!ed.value && dirtyGuard.value,
    beforeLeave: async () => {
        const editor = ed.value;
        if (!editor) return true;
        if (editor.saveState.value.status === 'conflict') {
            // 冲突时不能自动保存（会覆盖别人的改动）：让用户自己决定，留下就是主动放弃
            return window.confirm('这份谱面在别处被改过，本地改动还没保存。现在离开会丢掉这些改动，确定走吗？');
        }
        await editor.save(true);
        return true;
    },
});

/** 顶部横向分页：谱面编辑 / 播放器预览 / 谱面信息 */
const topTab = ref<'edit' | 'preview' | 'info'>('edit');
</script>

<template>
    <div class="editor-page">
        <StateBlock v-if="loading" state="loading" title="正在打开编辑器…" />
        <StateBlock
            v-else-if="error"
            :state="errorCode === 'NOT_FOUND' || errorCode === 'FORBIDDEN' ? 'empty' : 'error'"
            :title="errorCode === 'FORBIDDEN' ? '只能编辑自己的谱面' : '打不开编辑器'"
            :description="error"
            :retryable="errorCode !== 'NOT_FOUND' && errorCode !== 'FORBIDDEN'"
            @retry="load()"
        />

        <template v-else-if="ed && detail">
            <header class="topbar">
                <RouterLink to="/community/selfmade" class="back" title="返回列表"><NavIcon name="chevron" :size="16" /></RouterLink>
                <input
                    v-model="titleDraft"
                    class="title-input"
                    maxlength="120"
                    @blur="saveTitle"
                    @keydown.enter="($event.target as HTMLInputElement).blur()"
                />
                <span class="chip diff">{{ DIFFICULTY_LABELS[detail.difficulty] }}</span>
                <span class="chip" :class="ed.saveState.value.status">{{ saveLabel }}</span>
                <span class="xs mute-2 nowrap hide-sm">{{ detail.songTitle }}<template v-if="detail.songArtist"> · {{ detail.songArtist }}</template> · {{ ed.chart.value.notes.length }} 音符</span>

                <span class="spacer" />
                <input ref="fileInput" type="file" accept="audio/mpeg,.mp3" class="sr-only" @change="pickAudio" />
                <BaseButton size="sm" @click="downloadJson"><NavIcon name="external" :size="14" /> 导出</BaseButton>
                <BaseButton size="sm" @click="topTab = 'preview'"><NavIcon name="chart" :size="14" /> 播放器预览</BaseButton>
                <BaseButton size="sm" :loading="ed.saveState.value.status === 'saving'" @click="saveNow">保存</BaseButton>
                <BaseButton v-if="detail.status === 'draft'" size="sm" variant="primary" :loading="publishing" @click="confirmPublish = true">
                    发布
                </BaseButton>
                <RouterLink v-else :to="`/community/selfmade/${detail.id}`"><BaseButton size="sm">查看详情</BaseButton></RouterLink>
            </header>

            <!-- 顶部分页：谱面编辑 / 播放器预览 / 谱面信息 -->
            <Transition name="fade">
                <div v-if="actionHint" class="page-hint">{{ actionHint }}</div>
            </Transition>

            <nav class="page-tabs">
                <button class="pt" :class="{ on: topTab === 'edit' }" @click="topTab = 'edit'">
                    <NavIcon name="edit" :size="15" /> 谱面编辑
                </button>
                <button class="pt" :class="{ on: topTab === 'preview' }" @click="topTab = 'preview'">
                    <NavIcon name="chart" :size="15" /> 播放器预览
                </button>
                <button class="pt" :class="{ on: topTab === 'info' }" @click="topTab = 'info'">
                    <NavIcon name="info" :size="15" /> 谱面信息
                </button>
                <span class="spacer" />
                <span class="xs mute-2 nowrap">
                    {{ detail.songTitle }}<template v-if="detail.songArtist"> · {{ detail.songArtist }}</template> · {{ DIFFICULTY_LABELS[detail.difficulty] }} · {{ ed.chart.value.notes.length }} 音符
                </span>
            </nav>

            <div v-if="ed.saveState.value.status === 'conflict'" class="banner warn">
                <span>{{ ed.saveState.value.message }} —— 为避免覆盖别人的改动，自动保存已暂停。</span>
                <span class="row-wrap">
                    <BaseButton size="sm" :loading="reloading" @click="reloadDiscarding">重新载入（丢弃本地改动）</BaseButton>
                    <BaseButton size="sm" @click="saveNow()">再试一次保存</BaseButton>
                </span>
            </div>
            <div v-if="ed.saveState.value.status === 'error'" class="banner error">
                <span>{{ ed.saveState.value.message }}</span>
                <BaseButton size="sm" @click="saveNow()">重试保存</BaseButton>
            </div>

            <div v-if="topTab === 'edit'" class="workspace">
                <div class="left">
                    <EditorToolbar
                        :editor="ed"
                        :waveform-loading="waveform.loading.value"
                        :skin-loading="skin.loading.value"
                        :skin-unavailable="skin.unavailable.value"
                        @clear="confirmClear = true"
                    />
                    <div class="canvas-wrap">
                        <EditorCanvas
                            ref="canvasRef"
                            :editor="ed"
                            :waveform="waveform.data.value"
                            :skin="skin.pack.value"
                            :skin-image="skin.atlas.value"
                            @seek="seek"
                            @timing="saveAfterTimingEdit"
                        />
                        <div v-if="shortcutsOpen" class="shortcuts">
                            <div class="sc-head">
                                <b>操作与快捷键</b>
                                <button class="sc-close" @click="shortcutsOpen = false">×</button>
                            </div>
                            <!-- 由 keys.ts 的同一份表渲染，跟实现不会漂移 -->
                            <template v-for="(items, group) in keyHintGroups" :key="group">
                                <div class="sc-group">{{ group }}</div>
                                <ul>
                                    <li v-for="h in items" :key="h.keys + h.desc">
                                        <kbd>{{ h.keys }}</kbd>
                                        <span>{{ h.desc }}</span>
                                    </li>
                                </ul>
                            </template>
                            <p class="xs mute-2 sc-tip">
                                带控制键的组合（Ctrl/Shift/Alt）不会在输入框里抢键；打字时所有快捷键都让路。
                            </p>
                        </div>
                    </div>
                    <AudioBar
                        ref="audioBar"
                        :editor="ed"
                        :src="detail.audio.url"
                        :fallback-src="detail.audio.kind === 'upstream' ? `/api/charts/audio/upstream/${detail.musicId}/${detail.difficulty}` : undefined"
                        :music-id="detail.musicId"
                        :difficulty="detail.difficulty"
                    />
                </div>

                <!-- 右侧属性面板：与顶部工具栏默认联动（选中音符会把它的占轨宽度记成画笔宽度，见脚本里的 watch） -->
                <aside class="right">
                    <BaseTabs :tabs="panelTabs" :model-value="panelTabModel" @update:model-value="panelTabModel = $event" />
                    <div class="panel">
                        <NoteInspector v-if="panelTab === 'note'" :editor="ed" />
                        <LineInspector v-else-if="panelTab === 'line'" :editor="ed" />
                        <BpmInspector v-else-if="panelTab === 'bpm'" :editor="ed" @changed="saveAfterTimingEdit" />
                        <template v-else>
                            <ValidationPanel :editor="ed" />
                            <!-- Sonolus 兼容性：服务端规则（不阻断保存/发布） -->
                            <SonolusCompat :editor="ed" :chart-id="detail.id" />
                        </template>
                    </div>
                </aside>
            </div>

            <!-- 播放器预览：进这个页签才挂载（约 40MB 共享素材），默认已保存的版本 -->
            <section v-else-if="topTab === 'preview'" class="preview">
                <div class="preview-head">
                    <h2 class="card-title">用游戏播放器预览</h2>
                    <div class="row-wrap">
                        <BaseButton size="sm" @click="saveNow()">保存并重载</BaseButton>
                        <BaseButton size="sm" @click="reloadPreview()">重新加载</BaseButton>
                    </div>
                </div>
                <p class="xs mute-2">
                    播放器播的是**已保存**的版本：刚改完先点「保存并重载」。首次加载要拉约 40MB 场景/音符素材（之后各曲共享、走浏览器缓存）。
                </p>
                <!-- 限宽：免得舞台把播放条挤出屏幕（小窗口下会以为"用不了"） -->
                <div class="preview-stage">
                    <ChartStage :key="previewKey" :src="previewSrc" :cache-key="detail.updatedAt" />
                </div>
            </section>

            <!-- 谱面信息：曲目设置 / 音源 / 谱面级 JSON / 操作码对照 -->
            <section v-else class="info-page">
                <div class="info-grid">
                    <div class="card">
                        <h3 class="sec">基本信息</h3>
                        <dl class="facts">
                            <div><dt>音符数</dt><dd>{{ ed.chart.value.notes.length }}</dd></div>
                            <div><dt>长条线</dt><dd>{{ (ed.chart.value.lines ?? []).length }}</dd></div>
                            <div><dt>状态</dt><dd>{{ detail.status === 'published' ? '已发布' : '草稿' }}</dd></div>
                        </dl>

                        <!-- 曲名/艺术家只有「自带音源」的谱面改得了（官方来源的曲名就是那首官方歌的名字） -->
                        <div v-if="detail.origin === 'standalone'" class="two">
                            <label class="field">
                                <span class="lbl">曲名</span>
                                <input v-model="songTitleDraft" maxlength="200" :disabled="metaBusy" @blur="saveSongMeta" />
                            </label>
                            <label class="field">
                                <span class="lbl">艺术家</span>
                                <input v-model="songArtistDraft" maxlength="120" :disabled="metaBusy" placeholder="可以留空" @blur="saveSongMeta" />
                            </label>
                        </div>
                        <p v-else class="xs mute-2">
                            曲目：{{ detail.songTitle }}<span v-if="detail.songArtist"> · {{ detail.songArtist }}</span>
                            （官方来源的谱面，曲名跟着那首歌走）
                        </p>

                        <div class="two">
                            <label class="field">
                                <span class="lbl">难度档位</span>
                                <select v-model="difficultyDraft" :disabled="metaBusy" @change="saveDifficulty">
                                    <option v-for="d in CHART_DIFFICULTIES" :key="d" :value="d">{{ DIFFICULTY_LABELS[d] }}</option>
                                </select>
                            </label>
                            <label class="field">
                                <span class="lbl">难度等级（Lv.，留空就不显示）</span>
                                <input v-model="levelDraft" type="number" min="0" max="99" :disabled="metaBusy" placeholder="比如 25" @change="saveLevel" />
                            </label>
                        </div>
                        <p class="xs mute-2">
                            难度档位同时决定用哪一档的官方素材（背景/音符皮肤），改到哪一档就得哪一档有素材；
                            等级数字只是给大家看的（列表和 Sonolus 里显示成那个数字）。
                        </p>
                        <label class="field">
                            <span class="lbl">简介（发布后带进论坛帖）</span>
                            <textarea v-model="descDraft" rows="3" maxlength="2000" @blur="saveDescription" />
                        </label>
                    </div>

                    <div class="card">
                        <h3 class="sec">曲目设置</h3>
                        <p class="detected xs">
                            识别结果：<b>{{ ed.detected.baseBpm }} BPM</b> ·
                            起始 <b>{{ (ed.detected.startMs / 1000).toFixed(3) }} 秒</b> ·
                            {{ ed.timing.value.changes > 1 ? `全曲 ${ed.timing.value.changes} 处变速` : '无变速' }}
                        </p>
                        <div class="two">
                            <label class="field">
                                <span class="lbl">
                                    BPM
                                    <span class="tag" :class="ed.bpmTouched.value ? 'edited' : 'ok'">
                                        {{ ed.bpmTouched.value ? '已修改' : '识别值' }}
                                    </span>
                                </span>
                                <input type="number" min="1" max="1000" :value="ed.timing.value.baseBpm" @change="onBpmInput" />
                            </label>
                            <label class="field">
                                <span class="lbl">
                                    起始时间（秒）
                                    <span class="tag" :class="ed.startTouched.value ? 'edited' : 'ok'">
                                        {{ ed.startTouched.value ? '已修改' : '识别值' }}
                                    </span>
                                </span>
                                <input
                                    type="number"
                                    step="0.001"
                                    :value="(ed.timing.value.startMs / 1000).toFixed(3)"
                                    @change="onStartInput"
                                />
                            </label>
                        </div>
                        <p class="xs mute-2">
                            BPM 是整首速度，改了所有音符按小节位置重算时间（排布不动）；起始时间是 bar 0 落在音频的第几秒，
                            对不齐音源时调它。多段变速在下面的 JSON（bpmChanges）里改。
                        </p>
                        <div v-if="ed.bpmTouched.value || ed.startTouched.value" class="row-wrap">
                            <BaseButton size="sm" @click="ed.resetTiming()">恢复识别值</BaseButton>
                        </div>
                    </div>

                    <div class="card wide">
                        <h3 class="sec">时间点（变速 BPM / 拍号）</h3>
                        <p class="xs mute-2">
                            「小节」是与该点对应的小节号；改完点「应用」，全谱按新时间轴重算（音符的小节位置不动）。
                            第一行是起始值，不能删。
                        </p>
                        <div class="tp-grid">
                            <div class="tp-col">
                                <div class="xs muted">变速（BPM）</div>
                                <div v-for="(p, i) in bpmDraft" :key="`b${i}`" class="tp-row">
                                    <input v-model.number="p.bar" type="number" min="0" title="小节" />
                                    <input v-model.number="p.bpm" type="number" min="1" max="1000" title="BPM" />
                                    <button class="q" :disabled="i === 0" title="删掉这个变速点" @click="bpmDraft.splice(i, 1)">×</button>
                                </div>
                                <button class="q" @click="addBpmPoint">+ 加变速点</button>
                            </div>
                            <div class="tp-col">
                                <div class="xs muted">拍号</div>
                                <div v-for="(p, i) in sigDraft" :key="`s${i}`" class="tp-row">
                                    <input v-model.number="p.bar" type="number" min="0" title="起始小节" />
                                    <input v-model.number="p.numerator" type="number" min="1" max="64" title="每小节几拍" />
                                    <span class="xs">/</span>
                                    <input v-model.number="p.denominator" type="number" min="1" max="32" title="以几分音符为一拍" />
                                    <button class="q" :disabled="i === 0" title="删掉这段拍号" @click="sigDraft.splice(i, 1)">×</button>
                                </div>
                                <button class="q" @click="addSigPoint">+ 加拍号段</button>
                            </div>
                        </div>
                        <div class="row-wrap">
                            <BaseButton size="sm" @click="applyTimepoints">应用</BaseButton>
                            <BaseButton size="sm" @click="syncTimepoints">还原</BaseButton>
                        </div>
                    </div>

                    <div class="card">
                        <h3 class="sec">音源</h3>
                        <p class="xs muted">
                            {{ detail.audio.kind === 'upload' ? (detail.origin === 'standalone' ? '你上传的 mp3' : '作者上传的 mp3') : '官方音源' }} ·
                            {{ detail.audio.durationMs ? (detail.audio.durationMs / 1000).toFixed(1) + 's' : '长度随歌曲' }}
                        </p>
                        <audio class="audio" controls preload="metadata" :src="detail.audio.url" />
                        <div class="row-wrap">
                            <!-- 自带音源的谱面没有「官方音源」可切: 切过去会变成场景模板那首歌 -->
                            <BaseButton
                                v-if="detail.origin === 'official'"
                                size="sm"
                                :disabled="detail.audio.kind === 'upstream'"
                                @click="useUpstreamAudio"
                            >用官方音源</BaseButton>
                            <BaseButton size="sm" :loading="uploading" @click="fileInput?.click()">上传 mp3</BaseButton>
                        </div>
                        <p class="xs mute-2">换音源后，用编辑器里的「偏移」把谱面与音频对齐。</p>
                    </div>

                    <div class="card">
                        <h3 class="sec">封面</h3>
                        <p class="xs muted">
                            {{
                                detail.coverUrl
                                    ? '你自己上传的封面'
                                    : detail.origin === 'standalone'
                                      ? '还没传封面，Sonolus 里会显示场景模板那首歌的官方封面'
                                      : '用的这首官方歌的封面'
                            }}
                        </p>
                        <img v-if="detail.coverUrl" class="cover-preview" :src="detail.coverUrl" alt="" />
                        <div class="row-wrap">
                            <BaseButton size="sm" :loading="coverUploading" @click="coverInput?.click()">
                                {{ detail.coverUrl ? '换一张' : '上传封面' }}
                            </BaseButton>
                            <BaseButton v-if="detail.coverUrl" size="sm" @click="clearCover">移除</BaseButton>
                            <input ref="coverInput" type="file" accept="image/png,image/jpeg,image/webp" class="sr-only" @change="pickCover" />
                        </div>
                    </div>

                    <div class="card">
                        <h3 class="sec">谱面级字段（JSON）</h3>
                        <textarea v-model="chartJson" rows="10" class="mono json" spellcheck="false" />
                        <p v-if="jsonError" class="xs err">{{ jsonError }}</p>
                        <div class="row-wrap">
                            <BaseButton size="sm" @click="applyChartJson">应用并重算时间</BaseButton>
                            <BaseButton size="sm" @click="syncChartJson">还原</BaseButton>
                        </div>
                        <p class="xs mute-2">改 BPM / 拍号就在这里（bpmChanges / tickSegments）。应用后所有音符的时间会按新时间轴重算。</p>
                    </div>

                    <div class="card wide">
                        <h3 class="sec">操作码对照（中文名 / 原格式名）</h3>
                        <ul class="op-list">
                            <li v-for="o in CHART_OPS" :key="o.op" class="xs">
                                <b>{{ o.label }}</b> · {{ o.name }} ({{ o.op }})
                                <span class="mute-2">— {{ o.hint }}</span>
                            </li>
                        </ul>
                    </div>
                </div>
            </section>

            <ConfirmDialog
                :open="confirmClear"
                title="清空整张谱"
                :message="`会删掉全部 ${ed.chart.value.notes.length} 个音符和长条线（时间轴、BPM 与素材模板保留）。这一步可以用 Ctrl+Z 撤销，确定吗？`"
                confirm-text="清空"
                danger
                @confirm="doClear"
                @cancel="confirmClear = false"
            />

            <ConfirmDialog
                :open="confirmPublish"
                title="发布自制谱"
                message="发布后所有人可见，并会在论坛「自制谱」板块生成一篇讨论帖（再次发布不会重复发帖）。确定发布吗？"
                confirm-text="发布"
                :loading="publishing"
                @confirm="publish"
                @cancel="confirmPublish = false"
            />
        </template>
    </div>
</template>

<style scoped>
.editor-page { display: flex; flex-direction: column; gap: var(--space-3); }

.topbar { display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap; }
.back { display: inline-flex; color: var(--text-dim); padding: 4px; }
.back:hover { color: var(--accent); }
.title-input {
    background: none;
    border: 1px solid transparent;
    border-radius: var(--radius-sm);
    color: var(--text);
    font-size: var(--text-lg);
    font-weight: 600;
    padding: 3px 6px;
    min-width: 200px;
    max-width: 380px;
    flex: 1;
}
.title-input:hover { border-color: var(--border); }
.title-input:focus { border-color: var(--accent); outline: none; box-shadow: var(--shadow-focus); }
.chip { font-size: var(--text-xs); border-radius: var(--radius-sm); padding: 2px 8px; background: var(--bg-elev-3); color: var(--text-mute); }
.chip.diff { color: var(--accent); }
.chip.dirty { color: var(--warn); }
.chip.saving { color: var(--accent-2); }
.chip.conflict, .chip.error { color: var(--danger); }
.chip.saved { color: var(--ok); }

/* 顶部横向分页 */
.page-tabs {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    border-bottom: 1px solid var(--border);
    padding-bottom: 0;
}
.pt {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    background: none;
    border: 0;
    border-bottom: 2px solid transparent;
    color: var(--text-dim);
    padding: 6px var(--space-4);
    font-size: var(--text-sm);
    margin-bottom: -1px;
}
.pt:hover { color: var(--text); }
.pt.on { color: var(--accent); border-bottom-color: var(--accent); font-weight: 600; }

/* 谱面信息页 */
.info-page { padding-top: var(--space-2); }
.info-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: var(--space-3); align-items: start; }
.info-grid .wide { grid-column: 1 / -1; }
.sec { font-size: var(--text-sm); font-weight: 700; color: var(--text-dim); margin-bottom: var(--space-2); }
.facts { display: flex; flex-direction: column; gap: 4px; margin-bottom: var(--space-3); }
.facts > div { display: flex; justify-content: space-between; font-size: var(--text-sm); }
.facts dt { color: var(--text-mute); }
.audio { width: 100%; margin-bottom: var(--space-2); }
.cover-preview { width: 96px; height: 96px; border-radius: var(--radius-sm); object-fit: cover; margin-bottom: var(--space-2); }

/* 时间点编辑 */
.tp-grid { display: grid; grid-template-columns: 1fr 1fr; gap: var(--space-4); margin-bottom: var(--space-3); }
.tp-col { display: flex; flex-direction: column; gap: 4px; }
.tp-row { display: flex; align-items: center; gap: 6px; }
.tp-row input {
    width: 74px;
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text);
    padding: 2px 6px;
    font-size: var(--text-xs);
}
@media (max-width: 760px) { .tp-grid { grid-template-columns: 1fr; } }

.banner {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-2) var(--space-3);
    border-radius: var(--radius);
    font-size: var(--text-sm);
}
.banner.warn { background: var(--warn-soft); color: var(--warn); }
.banner.error { background: var(--danger-soft); color: var(--danger); }

/* 左画布 + 右属性面板。面板与顶部工具栏默认联动（选中音符会带上占轨宽度） */
.workspace { display: grid; grid-template-columns: minmax(0, 1fr) 310px; gap: var(--space-3); align-items: start; }
/*
 * 画布高度用 clamp：低到 260px（横屏手机 64vh≈240px 时画布仍撑得开），
 * 而 EditorCanvas 内部有 min-height: 320px —— 两者差值必须由这里兜住，
 * 否则横屏时画布会溢出压到下面的播放条上（wrapper 自己也裁一下，双保险）。
 */
.canvas-wrap { position: relative; overflow: hidden; height: clamp(260px, 64vh, 720px); height: clamp(260px, 64dvh, 720px); }
.left { display: flex; flex-direction: column; gap: var(--space-2); min-width: 0; }
.right {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    padding: var(--space-3);
}
.panel { max-height: min(64vh, 720px); max-height: min(64dvh, 720px); overflow-y: auto; padding-top: var(--space-2); }
.chart-panel { display: flex; flex-direction: column; gap: var(--space-2); }
.json { width: 100%; background: var(--bg-elev-2); border: 1px solid var(--border); border-radius: var(--radius-sm); color: var(--text); font-size: 11px; padding: 6px; }
.err { color: var(--danger); }
.row-wrap { display: flex; gap: var(--space-2); flex-wrap: wrap; }

/* 操作反馈：放在页签栏右侧，三个页签里都看得见（改 BPM / 时间点时尤其需要） */
.page-hint {
    position: fixed;
    top: 92px;
    right: 22px;
    z-index: var(--z-toast);
    background: var(--bg-overlay);
    border: 1px solid var(--accent);
    border-radius: var(--radius);
    color: var(--text);
    font-size: var(--text-sm);
    padding: 6px 12px;
    box-shadow: var(--shadow);
    pointer-events: none;
}
.shortcuts {
    position: absolute;
    top: 34px;
    left: 10px;
    width: 330px;
    max-height: 78%;
    overflow-y: auto;
    background: var(--bg-overlay);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    padding: var(--space-3);
    font-size: var(--text-xs);
    z-index: 5;
}
.sc-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; }
.sc-close { background: none; border: 0; color: var(--text-mute); font-size: 16px; line-height: 1; }
.shortcuts ul { display: flex; flex-direction: column; gap: 4px; margin-bottom: 6px; }
.shortcuts li { display: flex; gap: 6px; align-items: baseline; }
.shortcuts kbd {
    background: var(--bg-elev-3);
    border: 1px solid var(--border);
    border-radius: 4px;
    padding: 0 4px;
    font-family: var(--font-mono);
    font-size: 10px;
    white-space: nowrap;
    flex: none;
}
.sc-group { font-weight: 700; color: var(--accent); margin: 6px 0 3px; }
.sc-tip { margin-top: 6px; border-top: 1px solid var(--border-subtle); padding-top: 5px; }
.op-list { display: flex; flex-direction: column; gap: 3px; max-height: 220px; overflow-y: auto; }
.detected { background: var(--bg-elev-2); border: 1px solid var(--border); border-radius: var(--radius-sm); padding: 5px 8px; color: var(--text-dim); }
.detected b { color: var(--accent-2); font-family: var(--font-mono); }
.two { display: grid; grid-template-columns: 1fr 1fr; gap: var(--space-2); }
.field { display: flex; flex-direction: column; gap: 2px; }
.lbl { font-size: 11px; color: var(--text-mute); display: flex; align-items: center; gap: 5px; }
.tag { font-size: 10px; border-radius: var(--radius-sm); padding: 0 4px; background: var(--bg-elev-3); color: var(--text-mute); }
.tag.ok { color: var(--ok); }
.tag.edited { color: var(--warn); }

.preview { display: flex; flex-direction: column; gap: var(--space-2); }
/* 舞台限宽 + 限高：16:9 的播放器在小窗口里也要留出下面的播放条 */
.preview-stage { width: 100%; max-width: min(100%, 960px); }
.preview-stage :deep(.stage) { max-height: 56vh; max-height: 56dvh; }
@media (max-height: 800px) {
    .preview-stage { max-width: min(100%, 760px); }
}
.preview-head { display: flex; align-items: center; justify-content: space-between; }
.card-title { font-size: var(--text-sm); font-weight: 700; color: var(--text-dim); }

@media (max-width: 1100px) {
    .workspace { grid-template-columns: 1fr; }
}

/* 窄屏：画布再矮一点（画布 touch-action: none，占满屏时手机上没地方滚页面），面板也不再吃满高度 */
@media (max-width: 640px) {
    .canvas-wrap { height: clamp(220px, 46vh, 420px); height: clamp(220px, 46dvh, 420px); }
    .panel { max-height: 50vh; max-height: 50dvh; }
}
</style>
