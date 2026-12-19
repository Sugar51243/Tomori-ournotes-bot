import { computed, ref } from 'vue';
import { defineStore } from 'pinia';
import { getCachedAudioUrl, preloadAudio } from '@/utils/audioCache';

/**
 * 谱面区块的曲目音频播放器（全局单例）。
 *
 * 只管「仅播放音频」：谱面预览（ChartStage）优先 —— 预览一旦开始播放，
 * 这里会立即暂停曲目，并在预览播放期间拒绝启动曲目音频（见 setPreviewPlaying）。
 * 播放清单、循环模式（顺序/列表循环/单曲循环/随机）都在这个 store 里。
 */

export interface PlayerTrack {
    /** 唯一键（同一首歌只占一条）：official:<musicId> / custom:<id> */
    id: string;
    title: string;
    bandName: string;
    jacketUrl?: string;
    /** 流式播放地址（支持 Range） */
    audioUrl: string;
    /** ?download=1 附件下载地址 */
    downloadUrl: string;
    /** 附带说明（如「自制谱 · 自带音源」） */
    sourceLabel?: string;
}

export type LoopMode = 'all' | 'one' | 'off' | 'shuffle';

export const LOOP_MODES: LoopMode[] = ['all', 'one', 'off', 'shuffle'];

export const LOOP_MODE_LABEL: Record<LoopMode, string> = {
    all: '列表循环',
    one: '单曲循环',
    off: '顺序播放',
    shuffle: '随机播放',
};

const LOOP_KEY = 'tomori-player-loop';
const VOLUME_KEY = 'tomori-player-volume';
const MUTE_KEY = 'tomori-player-muted';
const PREVIEW_BLOCK_MSG = '谱面预览播放中：谱面预览优先，请先暂停谱面预览再播放曲目';

function readLoopMode(): LoopMode {
    try {
        const v = localStorage.getItem(LOOP_KEY);
        if (v === 'all' || v === 'one' || v === 'off' || v === 'shuffle') return v;
    } catch {
        /* 隐私模式 */
    }
    return 'all';
}

function readVolume(): number {
    try {
        const raw = localStorage.getItem(VOLUME_KEY);
        const n = raw === null ? NaN : Number(raw);
        if (Number.isFinite(n) && n >= 0 && n <= 1) return n;
    } catch {
        /* ignore */
    }
    return 0.8;
}

function readMuted(): boolean {
    try {
        return localStorage.getItem(MUTE_KEY) === '1';
    } catch {
        return false;
    }
}

function persist(key: string, value: string): void {
    try {
        localStorage.setItem(key, value);
    } catch {
        /* ignore */
    }
}

export const useMusicPlayerStore = defineStore('musicPlayer', () => {
    const tracks = ref<PlayerTrack[]>([]);
    const currentIndex = ref(-1);
    const playing = ref(false);
    const loading = ref(false);
    const currentTime = ref(0);
    const duration = ref(0);
    const loopMode = ref<LoopMode>(readLoopMode());
    const volume = ref(readVolume());
    const muted = ref(readMuted());
    const error = ref<string | null>(null);
    /** 谱面预览是否正在播放（由 ChartStage 上报，预览优先） */
    const previewPlaying = ref(false);

    /** 懒创建的唯一 audio 元素（离开组件也在放） */
    let audio: HTMLAudioElement | null = null;
    /** 当前 audio.src 对应的 track.id：避免同一首被重复设置 src 打断播放 */
    let loadedId: string | null = null;
    /** 当前 audio.src 用的具体地址（缓存的 blob URL 或原始流式地址） */
    let loadedSrc: string | null = null;
    let playToken = 0;

    function ensureAudio(): HTMLAudioElement | null {
        if (audio) return audio;
        if (typeof Audio === 'undefined') return null;
        const el = new Audio();
        el.preload = 'metadata';
        el.volume = volume.value;
        el.muted = muted.value;

        el.addEventListener('play', () => {
            playing.value = true;
            loading.value = false;
        });
        el.addEventListener('playing', () => {
            playing.value = true;
            loading.value = false;
        });
        el.addEventListener('pause', () => {
            playing.value = false;
            loading.value = false;
        });
        el.addEventListener('waiting', () => {
            if (!el.paused) loading.value = true;
        });
        el.addEventListener('canplay', () => {
            loading.value = false;
        });
        el.addEventListener('loadedmetadata', () => {
            duration.value = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0;
            loading.value = false;
        });
        el.addEventListener('durationchange', () => {
            duration.value = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0;
        });
        el.addEventListener('timeupdate', () => {
            currentTime.value = Number.isFinite(el.currentTime) ? el.currentTime : 0;
        });
        el.addEventListener('ended', () => {
            playing.value = false;
            loading.value = false;
            handleEnded();
        });
        el.addEventListener('error', () => {
            if (!loadedId) return; // 清空 src 时的假错误
            loading.value = false;
            playing.value = false;
            const code = el.error?.code;
            error.value =
                code === 4
                    ? '这首歌的音频暂时取不到或格式不受支持'
                    : code === 3
                      ? '音频解码失败，当前浏览器可能不支持该音频格式'
                      : code === 2
                        ? '网络中断，音频加载失败'
                        : '音频加载失败';
            // 允许再次点播放时重新加载源（而不是拿着失败的 src 反复 play）
            loadedId = null;
            loadedSrc = null;
        });

        audio = el;
        return el;
    }

    const currentTrack = computed<PlayerTrack | null>(
        () => tracks.value[currentIndex.value] ?? null
    );
    const hasTracks = computed(() => tracks.value.length > 0);

    /** 当前曲目领跑多少秒缓冲之后，才开始在后台准备下一首（先保住当前播放流畅） */
    const PREFETCH_BUFFER_AHEAD_S = 12;

    /** 当前播放位置之后已缓冲的秒数 */
    function bufferedAhead(el: HTMLAudioElement): number {
        const t = el.currentTime;
        for (let i = 0; i < el.buffered.length; i++) {
            if (el.buffered.start(i) <= t && el.buffered.end(i) >= t) {
                return el.buffered.end(i) - t;
            }
        }
        return 0;
    }

    /** 按当前循环模式，唯一下一首会播放的曲目（随机/单曲循环/顺序到末尾时为 null） */
    function nextTrackForPrefetch(): PlayerTrack | null {
        const len = tracks.value.length;
        const idx = currentIndex.value;
        if (len <= 1 || idx < 0) return null;
        const mode = loopMode.value;
        if (mode === 'shuffle' || mode === 'one') return null;
        let nextIdx = idx + 1;
        if (nextIdx >= len) {
            if (mode !== 'all') return null;
            nextIdx = 0;
        }
        const next = tracks.value[nextIdx];
        if (!next || next.id === currentTrack.value?.id) return null;
        return next;
    }

    /** 预取计划（当前曲目 id + 目标 url），防止同一目标被重复安排 */
    let prefetchPlan: string | null = null;
    let prefetchCleanup: (() => void) | null = null;
    let prefetchAbort: AbortController | null = null;

    function cancelPrefetch(): void {
        if (prefetchCleanup) {
            prefetchCleanup();
            prefetchCleanup = null;
        }
        if (prefetchAbort) {
            prefetchAbort.abort();
            prefetchAbort = null;
        }
        prefetchPlan = null;
    }

    /**
     * 提前把「下一首」（曲 2）整首缓存到浏览器内存（见 utils/audioCache），切歌时直接本地播放。
     *
     * 前提是**曲 1 优先**：当前曲目还在流式缓冲时，只有播放位置前面已经缓冲了
     * PREFETCH_BUFFER_AHEAD_S 秒，才用低优先级在后台拉下一首；当前曲目自身走本地
     * Blob（没有网络竞争）时则立刻开始。切歌 / 暂停会取消旧的预取。
     */
    function schedulePrefetch(): void {
        const track = currentTrack.value;
        const el = audio;
        const next = track && el && !previewPlaying.value ? nextTrackForPrefetch() : null;
        if (!track || !el || !next || getCachedAudioUrl(next.audioUrl)) {
            cancelPrefetch();
            return;
        }
        const plan = `${track.id}\u0000${next.audioUrl}`;
        if (prefetchPlan === plan) return;
        cancelPrefetch();
        prefetchPlan = plan;

        const begin = (): void => {
            if (prefetchAbort) return;
            prefetchCleanup?.();
            prefetchCleanup = null;
            const controller = new AbortController();
            prefetchAbort = controller;
            void preloadAudio(next.audioUrl, { priority: 'low', signal: controller.signal })
                .catch(() => {
                    if (prefetchPlan === plan) prefetchPlan = null;
                })
                .finally(() => {
                    if (prefetchAbort === controller) prefetchAbort = null;
                });
        };

        // 当前曲目是本地 Blob：没有网络带宽竞争，直接开始准备下一首
        if (loadedSrc?.startsWith('blob:')) {
            begin();
            return;
        }

        const tryStart = (): void => {
            if (prefetchPlan !== plan) return;
            if (currentTrack.value?.id !== track.id) return;
            if (el.paused || el.ended || previewPlaying.value) return;
            if (getCachedAudioUrl(next.audioUrl)) {
                cancelPrefetch();
                return;
            }
            if (bufferedAhead(el) < PREFETCH_BUFFER_AHEAD_S) return;
            begin();
        };
        const events = ['progress', 'canplaythrough', 'timeupdate'] as const;
        for (const ev of events) el.addEventListener(ev, tryStart);
        prefetchCleanup = () => {
            for (const ev of events) el.removeEventListener(ev, tryStart);
        };
        tryStart();
    }

    function setSource(track: PlayerTrack | null): void {
        const el = ensureAudio();
        if (!el) return;
        if (!track) {
            cancelPrefetch();
            loadedId = null;
            loadedSrc = null;
            el.pause();
            el.removeAttribute('src');
            el.load();
            currentTime.value = 0;
            duration.value = 0;
            return;
        }
        if (loadedId === track.id) return;
        cancelPrefetch();
        if (!el.paused) el.pause();
        // 已经提前缓存好的直接用本地 Blob URL（切歌/拖动都不再等网络），否则走流式
        const src = getCachedAudioUrl(track.audioUrl) ?? track.audioUrl;
        loadedId = track.id;
        loadedSrc = src;
        error.value = null;
        currentTime.value = 0;
        duration.value = 0;
        loading.value = !previewPlaying.value;
        el.preload = 'auto';
        el.src = src;
        el.load();
    }

    function resetAudio(): void {
        playToken++;
        cancelPrefetch();
        const el = audio;
        if (el) {
            el.pause();
            el.removeAttribute('src');
            el.load();
        }
        loadedId = null;
        loadedSrc = null;
        playing.value = false;
        loading.value = false;
        currentTime.value = 0;
        duration.value = 0;
        error.value = null;
    }

    async function startPlayback(): Promise<void> {
        if (previewPlaying.value) {
            error.value = PREVIEW_BLOCK_MSG;
            loading.value = false;
            return;
        }
        const track = currentTrack.value;
        const el = ensureAudio();
        if (!track || !el) return;
        setSource(track);
        if (!el.paused) {
            // 已经在放（比如对当前曲目又点了播放）：别把 loading 卡在 true
            playing.value = true;
            loading.value = false;
            error.value = null;
            schedulePrefetch();
            return;
        }
        const token = ++playToken;
        loading.value = true;
        error.value = null;
        if (el.ended || (el.duration > 0 && el.currentTime >= el.duration - 0.02)) {
            el.currentTime = 0;
        }
        try {
            await el.play();
            if (token !== playToken) return;
            // 当前曲目开始播放后再安排下一首的预取（且等当前缓冲领先足够多）
            schedulePrefetch();
        } catch (e) {
            if (token !== playToken) return;
            loading.value = false;
            if ((e as Error)?.name === 'AbortError') return;
            error.value = '播放失败：浏览器可能拦截了播放，请再点一次播放';
        }
    }

    /** 立即播放某首（已在清单里就切到那首，不在就先加入） */
    function playTrack(track: PlayerTrack): void {
        let idx = tracks.value.findIndex(t => t.id === track.id);
        if (idx < 0) {
            tracks.value.push({ ...track });
            idx = tracks.value.length - 1;
        }
        currentIndex.value = idx;
        setSource(tracks.value[idx]);
        void startPlayback();
    }

    /** 加入播放清单（不打断当前播放）。已存在返回 false */
    function enqueue(track: PlayerTrack): boolean {
        if (tracks.value.some(t => t.id === track.id)) return false;
        tracks.value.push({ ...track });
        if (currentIndex.value < 0) {
            currentIndex.value = tracks.value.length - 1;
            setSource(tracks.value[currentIndex.value]);
        } else if (playing.value) {
            schedulePrefetch();
        }
        return true;
    }

    function playAt(index: number): void {
        const track = tracks.value[index];
        if (!track) return;
        currentIndex.value = index;
        setSource(track);
        void startPlayback();
    }

    function togglePlay(): void {
        if (!tracks.value.length) return;
        if (currentIndex.value < 0) currentIndex.value = 0;
        const el = ensureAudio();
        if (!el) return;
        if (!el.paused) {
            el.pause();
            cancelPrefetch();
            return;
        }
        void startPlayback();
    }

    function pause(): void {
        playToken++;
        cancelPrefetch();
        const el = ensureAudio();
        if (el && !el.paused) el.pause();
        playing.value = false;
        loading.value = false;
    }

    function randomIndex(): number {
        const len = tracks.value.length;
        if (len <= 1) return 0;
        let idx = currentIndex.value;
        for (let i = 0; i < 8 && idx === currentIndex.value; i++) {
            idx = Math.floor(Math.random() * len);
        }
        return idx === currentIndex.value ? (currentIndex.value + 1) % len : idx;
    }

    function next(): void {
        if (!tracks.value.length) return;
        if (loopMode.value === 'shuffle') {
            playAt(randomIndex());
            return;
        }
        playAt((currentIndex.value + 1) % tracks.value.length);
    }

    function prev(): void {
        if (!tracks.value.length) return;
        const el = ensureAudio();
        if (el && el.currentTime > 3 && !el.paused) {
            el.currentTime = 0;
            currentTime.value = 0;
            return;
        }
        if (loopMode.value === 'shuffle') {
            playAt(randomIndex());
            return;
        }
        playAt((currentIndex.value - 1 + tracks.value.length) % tracks.value.length);
    }

    function handleEnded(): void {
        if (!tracks.value.length || currentIndex.value < 0) return;
        const mode = loopMode.value;
        if (mode === 'one') {
            const el = ensureAudio();
            if (el) {
                el.currentTime = 0;
                void startPlayback();
            }
            return;
        }
        if (mode === 'shuffle') {
            playAt(randomIndex());
            return;
        }
        const nextIdx = currentIndex.value + 1;
        if (nextIdx < tracks.value.length) {
            playAt(nextIdx);
            return;
        }
        if (mode === 'all') {
            playAt(0);
            return;
        }
        // 顺序播放：最后一首放完停在结尾
        currentTime.value = duration.value;
    }

    function seek(seconds: number): void {
        const el = ensureAudio();
        if (!el || !Number.isFinite(seconds)) return;
        const max = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : duration.value;
        const t = Math.max(0, Math.min(seconds, max || seconds));
        try {
            el.currentTime = t;
            currentTime.value = t;
        } catch {
            /* 元数据还没加载 */
        }
    }

    function setVolume(v: number): void {
        const vol = Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
        volume.value = vol;
        const el = ensureAudio();
        if (el) {
            el.volume = vol;
            if (vol > 0 && el.muted) {
                el.muted = false;
                muted.value = false;
                persist(MUTE_KEY, '0');
            }
        }
        persist(VOLUME_KEY, String(vol));
    }

    function toggleMute(): void {
        const el = ensureAudio();
        if (!el) return;
        el.muted = !el.muted;
        muted.value = el.muted;
        persist(MUTE_KEY, muted.value ? '1' : '0');
    }

    function cycleLoopMode(): void {
        const i = LOOP_MODES.indexOf(loopMode.value);
        loopMode.value = LOOP_MODES[(i + 1) % LOOP_MODES.length];
        persist(LOOP_KEY, loopMode.value);
        if (playing.value) schedulePrefetch();
    }

    function removeTrack(index: number): void {
        if (index < 0 || index >= tracks.value.length) return;
        const wasCurrent = index === currentIndex.value;
        const wasPlaying = playing.value;
        tracks.value.splice(index, 1);
        if (!tracks.value.length) {
            currentIndex.value = -1;
            resetAudio();
            return;
        }
        if (!wasCurrent) {
            if (index < currentIndex.value) currentIndex.value -= 1;
            if (wasPlaying) schedulePrefetch();
            return;
        }
        const nextIdx = Math.min(index, tracks.value.length - 1);
        currentIndex.value = nextIdx;
        setSource(tracks.value[nextIdx]);
        if (wasPlaying && !previewPlaying.value) void startPlayback();
    }

    function clear(): void {
        tracks.value = [];
        currentIndex.value = -1;
        resetAudio();
    }

    /**
     * 谱面预览（ChartStage）上报播放状态。
     * 预览开始播放 → 立刻暂停曲目并拒绝后续曲目起播（谱面预览优先）。
     */
    function setPreviewPlaying(active: boolean): void {
        if (previewPlaying.value === active) return;
        previewPlaying.value = active;
        if (active) {
            playToken++;
            cancelPrefetch();
            if (audio && !audio.paused) audio.pause();
            playing.value = false;
            loading.value = false;
        } else if (error.value === PREVIEW_BLOCK_MSG) {
            error.value = null;
        }
    }

    return {
        tracks,
        currentIndex,
        currentTrack,
        hasTracks,
        playing,
        loading,
        currentTime,
        duration,
        loopMode,
        volume,
        muted,
        error,
        previewPlaying,
        playTrack,
        enqueue,
        playAt,
        togglePlay,
        pause,
        next,
        prev,
        seek,
        setVolume,
        toggleMute,
        cycleLoopMode,
        removeTrack,
        clear,
        setPreviewPlaying,
    };
});
