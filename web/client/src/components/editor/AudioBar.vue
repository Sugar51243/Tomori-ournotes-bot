<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { http } from '@/api/http';
import { chartSiteAsset } from '@/config/asset';
import type { ChartDifficulty, RawNote } from '@/types/chart';
import { bpmSegments, sigSegments, tickAtMs } from './chartMath';
import type { ChartEditor } from './useChartEditor';
import NavIcon from '@/components/layout/NavIcon.vue';

/**
 * 轻量试听条：播谱面音源（官方代理或作者上传的 mp3），
 * 同时按音符时刻**放游戏原版的打击音效**（从上游音效包解码，预览时更接近游戏手感）。
 * RAF 把播放时间写进编辑器的 playheadMs —— 画布上的判定线与它同步。
 * 「偏移」是给对不齐的音源用的：有些上传的 mp3 前面有静音/前奏误差。
 */
const props = defineProps<{
    editor: ChartEditor;
    src: string;
    musicId: number;
    difficulty: ChartDifficulty;
    /** 兜底音源：官方音源的直连素材地址（本站代理取不到时再试它一次） */
    fallbackSrc?: string;
}>();
const ed = props.editor;

const audioEl = ref<HTMLAudioElement | null>(null);
const playing = ref(false);
/** play() 正在等待（媒体还没就绪）：按钮上显示一下，免得以为点了没反应 */
const starting = ref(false);
/** 播放失败的原因。**必须显示出来** —— 否则用户看到的就只是「点了播放键没反应」 */
const problem = ref('');
const usingFallback = ref(false);
const rate = ref(1);
const offsetMs = ref(Number(localStorage.getItem('tomori-chart-audio-offset') ?? 0) || 0);
/** 判定线延迟的手动微调（毫秒，正数 = 判定线再往后压） */
const latencyTrimMs = ref(Number(localStorage.getItem('tomori-chart-latency-trim') ?? 0) || 0);
const durationMs = ref(0);
const seOn = ref(localStorage.getItem('tomori-chart-se') !== '0');
const seVolume = ref(Number(localStorage.getItem('tomori-chart-se-volume') ?? 70));
const seReady = ref(false);
/** 节拍器：按谱面的 BPM/拍号每拍"哒"一声，小节头重音 */
const metroOn = ref(localStorage.getItem('tomori-chart-metro') === '1');

let raf = 0;
let lastTickMs = 0;
let lastBeat = -1;

// ---- 打击音（WebAudio）----
let ctx: AudioContext | null = null;
let gain: GainNode | null = null;
const buffers = new Map<string, AudioBuffer>();
const SE_KINDS = ['tap', 'flick', 'flickSide', 'gekiTap', 'gekiFlick', 'gekiFlickSide', 'trace'] as const;
type SeKind = (typeof SE_KINDS)[number];

/**
 * 音符 → 该放哪个打击音。映射**对齐官方播放器**（ournotes-player 里那句
 * `Tn(note, judgement)`，即 live-audio.json 的 noteSe）：
 *
 *  - 单键与滑条首尾(1/20/22/101)放的是**判定音** —— 游戏里手打得好就是 Perfect 音，
 *    谱面站上没有独立的 tap 音效；预览按 Perfect 放。
 *  - 滑条中继(21)、轨迹(60~63/104/105)放 trace（官方把 SlideConnect 也指向 trace）。
 *  - 划键按 `direction` 分左右（官方：非 Normal 取 FlickDirection）。
 *  - op 120(Combo) 等辅助点不出声，与官方一致。
 *
 * 滑条**按住期间循环播放的长条音**不在时间轴里模拟 —— 那需要真正模拟按住/松开，
 * 是「播放器预览」页官方播放器的活（它自己会 loop）。这里只放"每个音符响一声"的打击音。
 */
function seOf(n: RawNote): SeKind | null {
    if (n.judgement === false) return null;
    switch (n.op) {
        case 1:
        case 20:
        case 22:
        case 101:
            return n.critical ? 'gekiTap' : 'tap';
        case 21:
            return 'trace';
        case 40:
        case 41:
        case 42:
        case 102:
            if (n.critical) return 'gekiFlick';
            return n.direction && n.direction !== 'Normal' ? 'flickSide' : 'flick';
        case 60:
        case 61:
        case 62:
        case 63:
        case 104:
        case 105:
            return 'trace';
        default:
            return null; // 轨迹辅助点 / 路径点不出声
    }
}

/** 建 AudioContext。打击音、节拍器要用它，判定线的延迟补偿也靠它 —— 所以一按播放就建，与打击音开关无关 */
function ensureCtx(): AudioContext {
    if (ctx) return ctx;
    const ac = new AudioContext();
    ctx = ac;
    gain = ac.createGain();
    gain.gain.value = seVolume.value / 100;
    gain.connect(ac.destination);
    return ac;
}

/**
 * 音频输出延迟（毫秒）。**判定线必须减掉它**：
 * `el.currentTime` 是"已经提交给声卡"的位置，人耳听到的还要晚一个输出缓冲（设备相关，
 * 几十毫秒量级）。不减的话画面会略快于声音。打击音走 WebAudio，和音乐处在同一个输出
 * 延迟里，所以两者之间本来就是齐的 —— 只有画面需要补偿。
 */
function autoLatencyMs(): number {
    if (!ctx) return 0;
    const ms = (ctx.outputLatency || ctx.baseLatency || 0) * 1000;
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

/** 实际用的补偿 = 浏览器估算值（和 <audio> 那条管线未必完全一致）+ 手动微调 */
function outputLatencyMs(): number {
    const trim = Number.isFinite(latencyTrimMs.value) ? latencyTrimMs.value : 0;
    return Math.max(0, autoLatencyMs() + trim);
}

/** playhead（听到的时刻）→ 媒体时钟（该提交给元素的位置） */
function toMediaMs(heardMs: number): number {
    return heardMs + outputLatencyMs();
}

/** 首次播放时（用户手势里）解码音效包 */
async function ensureSe(): Promise<void> {
    if (seReady.value) return;
    try {
        const ac = ensureCtx();
        // ensureCtx 也放进来: 浏览器拒建 AudioContext(数量上限/隐私模式)时不能连播放一起拖下水
        const res = await http.get<{ sfx: Record<string, string> }>(`/api/charts/sfx/${props.musicId}/${props.difficulty}`);
        // allSettled 而不是 all：素材 CDN 偶发抽风时，一个音效取不到不该把整包拖没
        // （all 只要有一个 reject 就全丢，表现是「所有打击音都没声」）
        await Promise.allSettled(
            SE_KINDS.map(async kind => {
                // 服务端只给素材名（内容寻址），地址由客户端拼成上游直连
                const asset = res.sfx[kind];
                if (!asset) return;
                const buf = await (await fetch(chartSiteAsset(asset))).arrayBuffer();
                buffers.set(kind, await ac.decodeAudioData(buf));
            })
        );
        seReady.value = buffers.size > 0;
    } catch {
        // 音效拿不到不影响试听：静默降级
        seReady.value = false;
    }
}

function playSe(kind: SeKind): void {
    if (!seOn.value || !ctx || !gain) return;
    const buf = buffers.get(kind);
    if (!buf) return;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(gain);
    src.start();
}

/** 一声节拍：小节头用高音（重音），其余拍低音。走独立的音量，不受打击音开关影响 */
function clickBeat(accent: boolean): void {
    if (!ctx) return;
    const vol = (seVolume.value / 100) * (accent ? 0.5 : 0.3);
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = 'square';
    o.frequency.value = accent ? 1568 : 988; // G6 / B5
    const t = ctx.currentTime;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, vol), t + 0.003);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.06);
    o.connect(g);
    g.connect(ctx.destination);
    o.start(t);
    o.stop(t + 0.07);
}

/** 时间 → 第几拍 + 是否小节头（按谱面的拍号段与 BPM 段算） */
function beatAt(ms: number): { beat: number; accent: boolean } {
    const chart = ed.chart.value;
    const sig = sigSegments(chart);
    const bpm = bpmSegments(chart);
    const tick = tickAtMs(ms, bpm);
    let seg = sig[0];
    for (const s of sig) {
        if (s.startTick <= tick) seg = s;
        else break;
    }
    const inMeasure = tick - (seg.startTick + Math.floor((tick - seg.startTick) / seg.ticksPerMeasure) * seg.ticksPerMeasure);
    const beat = Math.floor(tick / 480);
    return { beat, accent: inMeasure < 0.5 };
}

/** 播放推进时，把 (lastTick, now] 之间跨过的判定音符的打击音放出来 */
function fireSes(fromMs: number, toMs: number): void {
    if (!seReady.value || toMs <= fromMs) return;
    const chart = ed.chart.value;
    const played = new Set<string>();
    for (const n of chart.notes) {
        if (n.timeMs <= fromMs) continue;
        if (n.timeMs > toMs) break;
        const kind = seOf(n);
        if (!kind) continue;
        // 同一时刻的同一种音效只放一次（多押不至于叠成一团）
        const key = `${Math.round(n.timeMs)}:${kind}`;
        if (played.has(key)) continue;
        played.add(key);
        playSe(kind);
    }
    // 没判定音符区域的滑动音（滑条中段）不补，保持简单
}

function loop(): void {
    const el = audioEl.value;
    if (!el) return;
    const now = el.currentTime * 1000 + offsetMs.value;
    const delta = now - lastTickMs;
    // 只在正常推进时放打击音/节拍；拖动时间轴(跳变)时只更新指针
    if (delta > 0 && delta < 250) {
        fireSes(lastTickMs, now);
        if (metroOn.value && ctx) {
            const b = beatAt(now);
            if (b.beat !== lastBeat) {
                if (lastBeat >= 0 || delta < 250) clickBeat(b.accent);
                lastBeat = b.beat;
            }
        }
    } else {
        lastBeat = metroOn.value ? beatAt(now).beat : -1;
    }
    lastTickMs = now;
    // 画布上的判定线按**听到的**时刻画（见 outputLatencyMs）；打击音/节拍器仍按媒体时钟放
    ed.playheadMs.value = Math.max(0, now - outputLatencyMs());
    if (!el.paused) raf = requestAnimationFrame(loop);
}

function toggle(): void {
    const el = audioEl.value;
    if (!el) return;
    if (el.paused) void start();
    else el.pause();
}

/**
 * 开始播放。**顺序是这里最要紧的事**：
 *  - `play()` 必须在这个点击手势里**立刻**发出去。以前是先 `ensureSe().then(play)`，
 *    要等音效包的网络请求 + 解码全部完成才 play；慢的时候（或素材站抽风时）就是「点了播放键没反应」，
 *    而且 Safari 这类浏览器还会因为等太久判定"手势已过期"直接拒播。
 *  - 打击音、AudioContext 都在后台并行准备，谁先好谁先响；它们失败也不影响放歌。
 *  - `play()` 的 rejection 会给出真正的失败原因（浏览器拦截/音源失效），一律显示在条上。
 */
async function start(): Promise<void> {
    const el = audioEl.value;
    if (!el) return;
    problem.value = '';
    try {
        ensureCtx(); // 延迟补偿要用它，即使不开打击音也得建；建不出来也不挡播放
    } catch {
        ctx = null;
        gain = null;
    }
    if (seOn.value) void ensureSe();
    starting.value = true;
    try {
        await el.play();
    } catch (e) {
        if (!(await tryFallback())) problem.value = playErrorText(e);
    } finally {
        starting.value = false;
    }
}

/**
 * 换 `fallbackSrc` 再试一次。官方音源平时是**直连素材站**的地址，兜底给的是本站的
 * `/api/charts/audio/upstream/...` 代理 —— 素材站在某些网络下取不到时，代理还能救回来。
 */
async function tryFallback(): Promise<boolean> {
    const el = audioEl.value;
    const alt = props.fallbackSrc;
    if (!el || !alt || usingFallback.value || el.getAttribute('src') === alt) return false;
    usingFallback.value = true;
    el.src = alt;
    el.load();
    try {
        await el.play();
        return true;
    } catch {
        return false;
    }
}

function playErrorText(e: unknown): string {
    const name = e instanceof Error ? e.name : '';
    if (name === 'NotAllowedError') return '浏览器拦截了播放，请再点一次播放键';
    if (name === 'NotSupportedError') return '音源格式不支持或文件已失效（换一首音源试试）';
    if (name === 'AbortError') return '播放被打断，请再点一次';
    const msg = e instanceof Error ? e.message : '';
    return msg ? `播放失败：${msg}` : '播放失败（音源可能取不到）';
}

/** <audio> 自己报的错也要显示：源 404 / 解码失败时 play() 可能一直不 resolve */
function onAudioError(): void {
    const err = audioEl.value?.error;
    if (!err) {
        problem.value = '音源加载失败';
        return;
    }
    problem.value =
        err.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED
            ? '音源取不到（404 或格式不支持）'
            : err.code === MediaError.MEDIA_ERR_NETWORK
              ? '音源下载失败（网络中断）'
              : err.code === MediaError.MEDIA_ERR_DECODE
                ? '音源解码失败（文件可能损坏）'
                : '音源加载被中断';
}

/** 换回主音源重试（兜底音源换过之后） */
function retryAudio(): void {
    const el = audioEl.value;
    if (!el) return;
    usingFallback.value = false;
    problem.value = '';
    if (el.getAttribute('src') !== props.src) {
        el.src = props.src;
        el.load();
    }
    void start();
}

/** 画布上拖判定线 → 音频跟着跳（跳变不放音效）；暂停时也要同步，否则按播放会从旧位置开始 */
watch(
    () => ed.playheadMs.value,
    ms => {
        const el = audioEl.value;
        if (!el) return;
        // playhead 是"听到的"位置，元素要跳到「提交位置」= 听到的 + 输出延迟（见 toMediaMs）
        const mediaMs = toMediaMs(ms);
        const target = Math.max(0, (mediaMs - offsetMs.value) / 1000);
        if (el.paused) {
            if (Number.isFinite(el.duration) && Math.abs(el.currentTime - target) > 0.05) el.currentTime = target;
            lastTickMs = mediaMs;
            return;
        }
        if (Math.abs(el.currentTime - target) > 0.3) {
            el.currentTime = target;
            lastTickMs = mediaMs;
        }
    }
);

const songVolume = ref(Number(localStorage.getItem('tomori-chart-song-volume') ?? 100));
watch(songVolume, v => {
    localStorage.setItem('tomori-chart-song-volume', String(v));
    if (audioEl.value) audioEl.value.volume = clamp01(v / 100);
});

function clamp01(v: number): number {
    return Math.min(1, Math.max(0, Number.isFinite(v) ? v : 1));
}

watch(offsetMs, v => localStorage.setItem('tomori-chart-audio-offset', String(v)));
watch(latencyTrimMs, v => localStorage.setItem('tomori-chart-latency-trim', String(Number.isFinite(v) ? v : 0)));
watch(seOn, v => localStorage.setItem('tomori-chart-se', v ? '1' : '0'));
watch(metroOn, v => {
    localStorage.setItem('tomori-chart-metro', v ? '1' : '0');
    lastBeat = -1;
    if (v) void ensureSe(); // 节拍器也要 AudioContext
});
watch(seVolume, v => {
    localStorage.setItem('tomori-chart-se-volume', String(v));
    if (gain) gain.gain.value = v / 100;
});
watch(rate, r => {
    if (audioEl.value) audioEl.value.playbackRate = r;
});

onMounted(() => {
    const el = audioEl.value;
    if (!el) return;
    el.volume = clamp01(songVolume.value / 100);
    el.addEventListener('loadedmetadata', () => (durationMs.value = el.duration * 1000));
    el.addEventListener('play', () => {
        playing.value = true;
        lastTickMs = el.currentTime * 1000 + offsetMs.value;
        raf = requestAnimationFrame(loop);
    });
    el.addEventListener('pause', () => {
        playing.value = false;
        if (raf) cancelAnimationFrame(raf);
        raf = 0;
    });
});
onBeforeUnmount(() => {
    if (raf) cancelAnimationFrame(raf);
    // 切页签/离开编辑器时把音频停掉，别在后台继续响
    const el = audioEl.value;
    if (el) {
        el.pause();
        el.removeAttribute('src');
        el.load();
    }
    void ctx?.close().catch(() => undefined);
});

/** 编辑器快捷键要能控制播放（空格） */
defineExpose({ toggle });
</script>

<template>
    <div class="audio-bar">
        <audio ref="audioEl" :src="src" preload="metadata" @error="onAudioError" />

        <button
            class="play"
            :class="{ busy: starting }"
            :title="starting ? '正在加载音源…' : playing ? '暂停 (空格)' : '播放 (空格)'"
            :aria-label="playing ? '暂停' : '播放'"
            @click="toggle"
        >
            <span v-if="starting" class="dots">…</span>
            <NavIcon v-else :name="playing ? 'pause' : 'play'" :size="15" />
        </button>

        <span v-if="problem" class="problem xs" :title="problem">
            {{ problem }}
            <button class="retry" @click="retryAudio"><NavIcon name="refresh" :size="11" /> 重试</button>
        </span>

        <span class="mono xs nowrap">{{ (ed.playheadMs.value / 1000).toFixed(2) }}s</span>

        <input
            class="seek"
            type="range"
            min="0"
            :max="Math.max(1000, durationMs || 1)"
            :value="Math.min(ed.playheadMs.value, durationMs || ed.playheadMs.value)"
            @input="ed.playheadMs.value = Number(($event.target as HTMLInputElement).value)"
        />
        <span class="mono xs nowrap mute-2">{{ durationMs ? (durationMs / 1000).toFixed(1) + 's' : '--' }}</span>

        <label class="opt xs" title="试听速度"><select v-model.number="rate" class="mini">
            <option :value="0.5">0.5×</option>
            <option :value="0.75">0.75×</option>
            <option :value="1">1×</option>
        </select></label>

        <label class="opt xs" :title="seReady ? '预览时按音符时刻放游戏原版打击音' : '第一次播放时加载音效包'">
            <input v-model="seOn" type="checkbox" /> 打击音
            <span v-if="seOn" class="se-state" :class="{ ok: seReady }">{{ seReady ? '就绪' : '待播放加载' }}</span>
        </label>
        <label class="opt xs" title="按谱面的 BPM / 拍号每拍一声，小节头重音（第一次播放时初始化音频）">
            <input v-model="metroOn" type="checkbox" /> 节拍器
        </label>
        <label class="opt xs" title="歌曲音量（只影响试听，不影响导出）">
            歌曲 <input v-model.number="songVolume" class="vol" type="range" min="0" max="100" />
        </label>
        <label class="opt xs" title="打击音 / 节拍器音量">
            音效 <input v-model.number="seVolume" class="vol" type="range" min="0" max="100" />
        </label>

        <label class="opt xs" title="音频与谱面的时间偏移（毫秒）：对不齐时微调">
            偏移 <input v-model.number="offsetMs" class="mini num" type="number" step="10" />
        </label>
        <label
            class="opt xs"
            :title="`判定线相对声音的额外补偿（毫秒，正数 = 判定线再往后压）。画面本身按声卡输出延迟自动补偿，浏览器估算值不准时在这里补。当前自动值约 ${Math.round(autoLatencyMs())}ms`"
        >
            画面 <input v-model.number="latencyTrimMs" class="mini num" type="number" step="10" />
        </label>
    </div>
</template>

<style scoped>
.audio-bar {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    padding: var(--space-2) var(--space-3);
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    flex-wrap: wrap;
}
.play {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 26px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--accent);
    background: var(--accent-soft);
    color: var(--accent);
    font-size: 12px;
}
.play.busy { opacity: 0.7; }
.play .dots { line-height: 1; }
/* 播放失败的原因：不能只让按钮"没反应"，得把理由摆在这儿 */
.problem {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    max-width: 340px;
    background: var(--danger-soft);
    border: 1px solid var(--danger);
    border-radius: var(--radius-sm);
    color: var(--danger);
    padding: 2px 6px;
}
.problem .retry {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 2px;
    background: none;
    border: 1px solid currentColor;
    border-radius: var(--radius-sm);
    color: inherit;
    font-size: 11px;
    padding: 0 4px;
}
.seek { flex: 1; min-width: 130px; accent-color: var(--accent); }
.vol { width: 70px; accent-color: var(--accent-2); }
.mini {
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text);
    height: 22px;
    padding: 0 4px;
    font-size: var(--text-xs);
}
.num { width: 64px; }
.opt { display: inline-flex; align-items: center; gap: 4px; color: var(--text-dim); }
.se-state { font-size: 10px; border-radius: var(--radius-sm); padding: 0 4px; background: var(--bg-elev-3); color: var(--text-mute); }
.se-state.ok { color: var(--ok); }
</style>
