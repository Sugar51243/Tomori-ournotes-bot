<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import type { ChartDifficulty } from '@/types/chart';
import { chartManifestUrl } from '@/config/asset';
import NavIcon from '@/components/layout/NavIcon.vue';
import ChartQuickSettings from './ChartQuickSettings.vue';
import type { PlayerLike } from './playerTypes';
import { loadSavedSettings } from './liveSettingsStore';
import { useMusicPlayerStore } from '@/stores/musicPlayer';

/**
 * 谱面播放台 —— 直接驱动**官方的 `ournotes-player`**。
 *
 * 我们之前自己用 canvas 画的下落式模拟器，比例怎么调都和游戏对不上（透视、音符尺寸、
 * 特效都不是同一套）。这个播放器就是游戏自己的渲染器：WebGL2 跑游戏编译出来的 GLSL，
 * 音效走 WebAudio，画面与游戏一致。
 *
 * **按官方许可的浏览器嵌入例外使用**：加载的是 npm 包里 `dist/` 的**未修改**产物
 * （放在 `public/vendor/ournotes-player/`，由页面以独立模块加载，不经打包器改写），
 * 且只在浏览器里运行 —— 满足例外条款，本站自己的代码不因此受 AGPL 约束。
 * 许可原文随包一并放在同一目录下。
 *
 * 播放器需要整份 chart-site 资源（一张谱约 40 MB，大头是各谱共享的场景/音符/特效）。
 * 这些素材**由浏览器直连上游 CDN**（清单地址见 config/asset.ts）：上游对素材带 CORS 与
 * 长缓存，不经本站中转，少一跳也省服务器带宽。自制谱的清单则由服务端合成后给过来
 * （`src`），里面只有谱面本体/上传音源指向本站，共享素材同样是上游绝对地址。
 */

const props = withDefaults(
    defineProps<{
        /** 官方谱面：给 musicId + difficulty，src 会自动拼官方的清单地址 */
        musicId?: number;
        difficulty?: ChartDifficulty;
        /** 自制谱：直接给合成清单地址（优先于 musicId/difficulty） */
        src?: string;
        /** 清单内容变了必须换一个值（如 updatedAt），否则不会重载 */
        cacheKey?: string | number;
        /** 关闭打击音/音乐（默认都开） */
        muted?: boolean;
    }>(),
    { muted: false }
);

const hostEl = ref<HTMLElement | null>(null);
/** 播放器实例；类型来自运行时加载的模块，这里只当作外部对象用 */
const player = shallowRef<PlayerLike | null>(null);
/** 底部曲目音频播放器：谱面预览优先，预览一开始播放就暂停曲目音频 */
const bgm = useMusicPlayerStore();

const loading = ref(true);
const ready = ref(false);
const error = ref<string | null>(null);
const playing = ref(false);
/** 是否按过播放：没按过时在舞台上方显示一句提示，免得黑屏让人以为坏了 */
const started = ref(false);
const currentMs = ref(0);
const durationMs = ref(0);
const speed = ref(1);
const musicOn = ref(true);
const seOn = ref(false);
const progress = ref({ loaded: 0, total: 0 });
/** 「复制错误信息」刚复制完 */
const copied = ref(false);
/** 不致命的小提示（播放被拦、上下文丢失…）：不盖住舞台，只在控制条下面说一句 */
const notice = ref('');
/** 解不开音频时，这里写清楚"是哪条资源"（播放器自己只给一句没头没尾的 DOMException） */
const decodeDetail = ref('');
/** 解码失败已经自动重来过一次了（同一份清单不重来第二次，免得死循环） */
let autoRetried = false;
let autoRetryTimer: ReturnType<typeof setTimeout> | 0 = 0;
/** 组件已卸载：异步的收尾（翻文件名、安排重试）别再往状态里写 */
let disposed = false;

type PlayerModule = {
    ChartPlayer: {
        create(
            host: Element,
            options: Record<string, unknown>
        ): Promise<PlayerLike>;
    };
};

/**
 * 从 public 目录按原样加载播放器（不走打包器，保持"未修改的产物"）。
 *
 * 注意不能用 `import(/* @vite-ignore *\/ url)`：Vite 开发服务器会把 public 目录里的
 * 文件当成源码模块来解析（报 "This file is in /public and will be copied as-is…" 500），
 * 只有原生 `import()` 才会让浏览器直接从静态目录取。
 */
async function loadPlayerModule(): Promise<PlayerModule> {
    const url = '/vendor/ournotes-player/ournotes-player.element.min.js';
    const nativeImport = new Function('u', 'return import(u)') as (u: string) => Promise<PlayerModule>;
    return nativeImport(url);
}

/** 优先用外部给的 src（自制谱合成清单），否则按官方谱面拼上游地址 */
const manifestSrc = computed(() => {
    if (props.src) return props.src;
    if (props.musicId && props.difficulty) {
        return chartManifestUrl(props.musicId, props.difficulty);
    }
    return '';
});

/**
 * 任何形状的错误都取出一句人话。
 * 播放器事件里给的未必是 Error（可能是 ErrorEvent / 字符串 / 带 message 的对象），
 * 直接 `instanceof Error` 判断会让真正的错因变成一句没用的「播放器出错了」。
 */
function describeError(e: unknown): string {
    if (e instanceof Error) return e.name && e.name !== 'Error' ? `${e.name}: ${e.message}` : e.message;
    if (typeof e === 'string') return e;
    if (e && typeof e === 'object') {
        const o = e as { message?: unknown; error?: unknown; type?: unknown };
        if (typeof o.message === 'string' && o.message) return o.message;
        if (o.error !== undefined && o.error !== e) return describeError(o.error);
        try {
            const json = JSON.stringify(e);
            if (json && json !== '{}') return json;
        } catch {
            /* 循环引用之类：落到下面 */
        }
        // 只剩下 DOM 事件外壳（CustomEvent/ErrorEvent）时，至少把事件名说清楚
        return typeof o.type === 'string' ? `播放器事件 ${o.type}` : '未知错误';
    }
    return String(e ?? '未知错误');
}

/**
 * WebGL2 预检。播放器**必须**有 WebGL2（它跑游戏编译的 GLES3 着色器），
 * 老手机/内置浏览器的常见表现就是「报错或黑屏」—— 与其先拉 40MB 素材再失败，
 * 不如在这里直接说清楚，并把「怎么办」一并给出来。
 */
function webgl2Problem(): string | null {
    try {
        const probe = document.createElement('canvas');
        const gl = probe.getContext('webgl2');
        if (gl) {
            // 探针用完就还回去：移动端同时活的 WebGL 上下文数量有限
            gl.getExtension('WEBGL_lose_context')?.loseContext();
            return null;
        }
    } catch {
        /* 下面的提示对"抛异常"和"拿不到上下文"是一回事 */
    }
    return '这台设备／浏览器没有 WebGL2，播放器渲染不了画面。请用最新版 Chrome / Safari 打开；';
}

/** 初始化期间攒下的全局异常（动态 import 失败、模块内部的异步报错都会落到这里） */
let captured: string[] = [];
function captureError(e: unknown): void {
    const text = describeError(e);
    if (text && !captured.includes(text)) captured.push(text);
}
function onWindowError(ev: ErrorEvent): void {
    captureError(ev.error ?? ev.message);
}
function onUnhandledRejection(ev: PromiseRejectionEvent): void {
    captureError(ev.reason);
}
function watchGlobalErrors(on: boolean): void {
    if (on) {
        window.addEventListener('error', onWindowError);
        window.addEventListener('unhandledrejection', onUnhandledRejection);
        captured = [];
    } else {
        window.removeEventListener('error', onWindowError);
        window.removeEventListener('unhandledrejection', onUnhandledRejection);
    }
}

/**
 * 音频解码失败的现场。
 *
 * 播放器解不开音频时只把 `decodeAudioData` 的异常原样抛出来 —— 就一句
 * 「EncodingError: Unable to decode audio data」，**不说哪个文件、不说多少字节**。
 * 手机上报上来基本无从查起：解不开的是音效还是曲目？文件根本没下来，还是这台设备的
 * 浏览器压根不支持这种编码？
 *
 * 所以播放器活着的时候**临时**包一层 `decodeAudioData`，把失败的现场记下来
 * （字节数 / 头几个字节 / AudioContext 状态），等错误冒到上面来再对着清单翻成"哪条资源"。
 * 只记不改：原函数照常调用、异常照常抛出，不在页面上留行为上的任何改动；
 * 播放器销毁时（teardown）就还原。
 */
interface DecodeFailure {
    bytes: number;
    /** 头 4 字节：`RIFF` = wav、`fLaC`、mp4 的箱头（`ftyp` 前面的长度字段）… */
    head: string;
    state: string;
    sampleRate: number;
}

let decodeFailures: DecodeFailure[] = [];
let restoreDecode: (() => void) | null = null;

/** 头 4 字节的可读形式：能打印的就原样（RIFF / fLaC），否则给十六进制 */
function headText(bytes: number, head: Uint8Array): string {
    if (bytes === 0) return '';
    const ascii = String.fromCharCode(...head);
    return /^[\x20-\x7e]{4}$/.test(ascii) ? ascii : [...head].map(b => b.toString(16).padStart(2, '0')).join('');
}

function watchDecodeFailures(on: boolean): void {
    if (!on) {
        restoreDecode?.();
        restoreDecode = null;
        return;
    }
    if (restoreDecode) return;
    decodeFailures = [];
    type DecodeFn = (this: AudioContext, data: ArrayBuffer, ...rest: unknown[]) => unknown;
    const proto = AudioContext.prototype as unknown as { decodeAudioData: DecodeFn };
    const orig = proto.decodeAudioData;
    proto.decodeAudioData = function (this: AudioContext, data: ArrayBuffer, ...rest: unknown[]) {
        // **必须在调进去之前**把现场抄下来：decodeAudioData 一进去就把这块 buffer 摘走
        // （detached），之后再读 byteLength 就是 0 了
        let bytes = 0;
        let head = '';
        try {
            head = headText(data.byteLength, new Uint8Array(data.slice(0, 4)));
            bytes = data.byteLength;
        } catch {
            /* 传进来的不是 ArrayBuffer 之类的怪输入：记不下就只报个"解码失败" */
        }
        const record = () => {
            if (!decodeFailures.some(f => f.bytes === bytes && f.head === head)) {
                decodeFailures.push({ bytes, head, state: this.state, sampleRate: this.sampleRate });
            }
        };
        // 回调式（data, success, error）与 Promise 式都认：失败都要记一笔
        if (typeof rest[1] === 'function') {
            const errCb = rest[1] as (e: unknown) => void;
            return orig.call(this, data, rest[0], (e: unknown) => {
                record();
                errCb(e);
            });
        }
        return (orig.call(this, data) as Promise<AudioBuffer>).catch((e: unknown) => {
            record();
            throw e;
        });
    };
    restoreDecode = () => {
        proto.decodeAudioData = orig;
    };
}

/** 清单里和这个字节数对得上的音频资源。清单是本站在发的 JSON，浏览器刚刚已经拉过一份，几乎不花时间 */
async function audioKeysOfSize(bytes: number): Promise<string[]> {
    if (!bytes || !manifestSrc.value) return [];
    try {
        const res = await fetch(manifestSrc.value, { headers: { accept: 'application/json' } });
        if (!res.ok) return [];
        const json = (await res.json()) as { files?: Record<string, { size?: number }> };
        return Object.entries(json.files ?? {})
            .filter(([key, entry]) => key.startsWith('audio/') && entry.size === bytes)
            .map(([key]) => key);
    } catch {
        return [];
    }
}

/** 解码失败的现场 → 一句能照着查的说明（要显示出来：否则用户和我们看到的都只是一句 DOMException） */
async function describeDecodeFailure(failure: DecodeFailure): Promise<string> {
    const keys = await audioKeysOfSize(failure.bytes);
    const what = keys.length
        ? keys.length > 1
            ? `以下之一：${keys.join('、')}`
            : keys[0]
        : '清单里没有对得上的资源';
    const head = failure.head ? `，文件头 ${failure.head}` : '';
    return `解不开的是 ${what}（${failure.bytes} 字节${head}；AudioContext ${failure.sampleRate}Hz/${failure.state}）`;
}

/** 设备的硬件概况：解码失败多半和内存/内核有关，报告里带上省得来回问 */
function deviceInfo(): string {
    const nav = navigator as Navigator & { deviceMemory?: number };
    return [
        nav.deviceMemory ? `约 ${nav.deviceMemory}GB 内存` : '',
        nav.hardwareConcurrency ? `${nav.hardwareConcurrency} 核` : '',
    ]
        .filter(Boolean)
        .join(' / ');
}

/**
 * 「解不开音频」这一类错误。名字（EncodingError）在各国语言下不变，消息文本会本地化，
 * 所以两边都认一眼。
 */
function isDecodeError(text: string): boolean {
    return /EncodingError|decode audio data|无法解码|解码失败/i.test(text);
}

/** 加载失败的说明：错误本身 + 期间捕获的全局异常 + 一句能照着做的建议 */
function loadErrorText(e: unknown): string {
    const head = describeError(e);
    const extra = captured.filter(c => c && c !== head);
    return extra.length ? `${head}（${extra.slice(0, 2).join('；')}）` : head;
}

/** 复制错误详情：手机上没法开控制台，靠这个把现场发出来 */
async function copyErrorInfo(): Promise<void> {
    const text = [
        `错误：${error.value ?? ''}`,
        `清单：${manifestSrc.value}`,
        `链接：${location.href}`,
        `浏览器：${navigator.userAgent}`,
        deviceInfo() ? `设备：${deviceInfo()}` : '',
        decodeDetail.value ? `音频：${decodeDetail.value}` : '',
        captured.length ? `异常：${captured.join(' | ')}` : '',
    ]
        .filter(Boolean)
        .join('\n');
    try {
        await navigator.clipboard.writeText(text);
        copied.value = true;
        setTimeout(() => (copied.value = false), 2000);
    } catch {
        // 剪贴板不可用（非 https / 无权限）时退化成 select 提示
        window.prompt('复制下面的错误信息：', text);
    }
}

async function init(): Promise<void> {
    const host = hostEl.value;
    if (!host) return;
    const src = manifestSrc.value;
    if (!src) {
        loading.value = false;
        error.value = '没有可播放的谱面';
        return;
    }

    if (autoRetryTimer) {
        clearTimeout(autoRetryTimer);
        autoRetryTimer = 0;
    }
    disposed = false; // 组件可能被 keep-alive 复用：重新挂了就是新的一轮
    loading.value = true;
    ready.value = false;
    error.value = null;
    decodeDetail.value = '';
    progress.value = { loaded: 0, total: 0 };

    const noGl = webgl2Problem();
    if (noGl) {
        loading.value = false;
        error.value = noGl;
        return;
    }

    watchGlobalErrors(true);
    watchDecodeFailures(true);
    try {
        const mod = await loadPlayerModule();
        const instance = await mod.ChartPlayer.create(host, {
            src,
            // 用自己的控制条，所以关掉播放器自带的
            controls: false,
            autoplay: false,
            lang: 'zh-CN',
            music: !props.muted,
            se: !props.muted,
            // 上次调好的显示设置（音符速度、各类不透明度…）在建会话时就带上：
            // 这些选项的 apply 是 boot，一开始就给进去最稳妥。
            // 自制谱强制关掉镜像：我们只替换了正谱那一份数据，镜像还是官方的。
            settings: props.src ? { ...loadSavedSettings(), MirrorChart: false } : loadSavedSettings(),
            on: {
                // 注意：ready 可能在 create() 返回**之前**同步触发（资源已缓存时），
                // 所以这里绝不能引用下面的 instance 变量（会踩 TDZ，整个播放器起不来）。
                // 时长在 create() 返回后统一补上。
                ready: () => {
                    ready.value = true;
                    loading.value = false;
                    watchGlobalErrors(false);
                },
                progress: (e: CustomEvent<{ loaded: number; total: number }>) => {
                    progress.value = { loaded: e.detail.loaded, total: e.detail.total };
                },
                timeupdate: (e: CustomEvent<{ time: number }>) => {
                    currentMs.value = e.detail.time;
                },
                play: () => {
                    playing.value = true;
                    bgm.setPreviewPlaying(true);
                },
                pause: () => {
                    playing.value = false;
                    bgm.setPreviewPlaying(false);
                },
                ended: () => {
                    playing.value = false;
                    bgm.setPreviewPlaying(false);
                },
                error: (e: CustomEvent<{ error: unknown }>) => {
                    error.value = loadErrorText(e.detail?.error ?? e);
                    loading.value = false;
                    bgm.setPreviewPlaying(false);
                    watchGlobalErrors(false);
                    void onLoadError();
                },
            },
        });
        player.value = instance;
        durationMs.value = instance.duration;
        // 上下文丢失要一直盯着（上面 ready 时已经把全局异常捕获关了，这条不是一回事）
        host.addEventListener('webglcontextlost', onContextLost, true);
    } catch (e) {
        loading.value = false;
        error.value = loadErrorText(e);
        watchGlobalErrors(false);
        void onLoadError();
    }
}

/**
 * 加载失败之后的两件事：把「解不开音频」的现场翻成人话，以及**自动重来一次**。
 *
 * 为什么值得自动重来：手机上这类失败常常是一次性的（内存吃紧、解码器被别的 App 占了、
 * 切后台回来）—— 用户看到的只是「载入失败」，再点一次播放器就好了。同一份清单只重来一次，
 * 重来还失败就停下来把原因摆出来，让人自己决定。
 */
async function onLoadError(): Promise<void> {
    const head = error.value ?? '';
    const failure = decodeFailures[0];
    if (failure && isDecodeError(head)) {
        const detail = await describeDecodeFailure(failure);
        // 这一句 await 期间可能已经换了一份清单 / 组件已卸载：别把旧现场写到新状态上
        if (disposed) return;
        decodeDetail.value = detail;
        // 补进首行：用户「复制错误信息」发出来的报告自己就带着线索
        if (error.value === head) error.value = `${head}（${detail}）`;
    }
    if (!decodeFailures.length || autoRetried || disposed) return;
    autoRetried = true;
    notice.value = '音频解码失败，正在自动重试一次…';
    autoRetryTimer = setTimeout(() => void retry(), 1200);
}

async function togglePlay(): Promise<void> {
    const p = player.value;
    if (!p) return;
    started.value = true;
    notice.value = '';
    try {
        if (playing.value) {
            await p.pause();
            bgm.setPreviewPlaying(false);
        } else {
            // 谱面预览优先：在真正起播前先暂停底部播放器的曲目音频
            bgm.setPreviewPlaying(true);
            await p.play();
        }
    } catch (e) {
        // 播放被拒（多为浏览器自动播放策略）：说出来，别让按钮看起来"点了没反应"
        notice.value = `播放失败：${describeError(e)}`;
        bgm.setPreviewPlaying(playing.value);
    }
}

/** 出错后重建播放器（资源可能只是暂时取不到） */
async function retry(): Promise<void> {
    await teardown();
    await init();
}

async function onSeek(e: Event): Promise<void> {
    const ms = Number((e.target as HTMLInputElement).value);
    currentMs.value = ms;
    await player.value?.seek(ms);
}

watch(speed, s => {
    if (player.value) player.value.speed = s;
});
watch(
    () => props.muted,
    m => {
        if (!player.value) return;
        player.value.music = !m;
        player.value.se = !m;
    }
);
watch(musicOn, v => {
    if (player.value) player.value.music = v;
});
watch(seOn, v => {
    if (player.value) player.value.se = v;
});

/**
 * WebGL 上下文丢失。手机上很常见（后台切换、显存吃紧、GPU 驱动重置），
 * 播放器这时画不出任何东西 —— 表现为"黑屏"。侦听要用捕获：这个事件不冒泡。
 */
function onContextLost(ev: Event): void {
    ev.preventDefault();
    notice.value = '画面的 WebGL 上下文丢了（手机切后台/显存不足时常见），点「重试」重建播放器。';
}

async function teardown(): Promise<void> {
    const p = player.value;
    player.value = null;
    ready.value = false;
    playing.value = false;
    bgm.setPreviewPlaying(false);
    started.value = false;
    currentMs.value = 0;
    notice.value = '';
    if (autoRetryTimer) {
        clearTimeout(autoRetryTimer);
        autoRetryTimer = 0;
    }
    watchGlobalErrors(false);
    watchDecodeFailures(false);
    hostEl.value?.removeEventListener('webglcontextlost', onContextLost, true);
    if (p) await p.dispose().catch(() => undefined);
}

// 换谱面/换难度/清单版本变了：整个播放器重建（资源包不一样）
watch(
    () => [manifestSrc.value, props.cacheKey],
    async () => {
        await teardown();
        // 换了谱面就是新的一轮：自动重试的额度重新给
        autoRetried = false;
        await init();
    }
);

onMounted(() => void init());
onBeforeUnmount(() => {
    disposed = true;
    void teardown();
});

/** 编辑器要拿播放器实例做同步(跳转/取时长), 这里放出去 */
defineExpose({ player, ready, durationMs, currentMs, seek: (ms: number) => player.value?.seek(ms) });

const pct = (n: number) => (n / 1000).toFixed(1);
const loadPct = () => (progress.value.total > 0 ? Math.round((progress.value.loaded / progress.value.total) * 100) : 0);
</script>

<template>
    <div class="stage-wrap">
        <div class="stage">
            <div ref="hostEl" class="stage-host" :class="{ dim: loading || !!error }" />

            <!-- 覆盖层绝对定位在舞台内部：以前用负 margin 压上去，会把下面的控制条一起拽进舞台里 -->
            <div v-if="loading" class="overlay">
                <div class="ring" aria-hidden="true" />
                <p class="msg">
                    正在加载谱面资源
                    <template v-if="progress.total > 0">（{{ loadPct() }}%）</template>
                </p>
                <p class="hint xs">
                    首次打开一首曲要拉约 40 MB 的场景/音符/特效资源，之后各曲共享、直接走缓存
                </p>
            </div>

            <div v-else-if="error" class="overlay">
                <NavIcon name="warning" :size="24" />
                <p class="msg">{{ error }}</p>
                <!-- 解不开音频和"资源取不到"是两回事：给的话也得是另一套（换浏览器/设备才管用） -->
                <p v-if="decodeDetail" class="hint xs">
                    这台设备的浏览器解不开谱面里的某个音频（安卓上老一些的内核、Edge 上偶发）——
                    和网络无关。可以先点「重试」；还是不行就换 Chrome 或别的手机/电脑打开，谱面本身没有坏。
                </p>
                <p v-else class="hint xs">谱面资源取不到时无法播放；可以点下面的「重试」，或先检查网络</p>
                <div class="acts">
                    <button class="retry" @click="retry"><NavIcon name="refresh" :size="13" /> 重试</button>
                    <button class="retry" @click="copyErrorInfo"><NavIcon name="copy" :size="13" /> {{ copied ? '已复制' : '复制错误信息' }}</button>
                </div>
            </div>

            <div v-else-if="!playing && !started" class="overlay idle">
                <p class="msg">按下面的「播放」开始</p>
            </div>
        </div>

        <div class="controls">
            <button class="ctrl primary" :disabled="!ready" @click="togglePlay">
                <NavIcon :name="playing ? 'pause' : 'play'" :size="16" />
                {{ playing ? '暂停' : '播放' }}
            </button>

            <input
                class="seek"
                type="range"
                min="0"
                :max="Math.max(1, durationMs)"
                :value="currentMs"
                :disabled="!ready"
                @input="onSeek"
            />
            <span class="time mono xs">{{ pct(currentMs) }} / {{ pct(durationMs) }}s</span>

            <select v-model.number="speed" class="mini" aria-label="播放速度" :disabled="!ready">
                <option :value="0.5">0.5×</option>
                <option :value="0.75">0.75×</option>
                <option :value="1">1×</option>
                <option :value="1.5">1.5×</option>
                <option :value="2">2×</option>
            </select>

            <label class="opt" title="背景音乐"><input v-model="musicOn" type="checkbox" :disabled="!ready" /> 音乐</label>
            <label class="opt" title="打击音效"><input v-model="seOn" type="checkbox" :disabled="!ready" /> 打击音</label>
        </div>

        <p v-if="notice" class="notice xs">
            {{ notice }}
            <button class="link" @click="retry"><NavIcon name="refresh" :size="12" /> 重建播放器</button>
        </p>

        <!-- 显示设置：官方谱面与自制谱共用同一个组件，选项由播放器动态给出 -->
        <ChartQuickSettings :player="player" :ready="ready" />

        <p class="credit xs">
            画面由 <a href="https://github.com/empty-sekai/ournotes-player" target="_blank" rel="noopener noreferrer">ournotes-player</a>
            （AGPL-3.0，浏览器嵌入例外）用游戏自身的着色器渲染
        </p>
    </div>
</template>

<style scoped>
.stage-wrap { display: flex; flex-direction: column; gap: var(--space-2); }

.stage {
    position: relative;
    width: 100%;
    aspect-ratio: 16 / 9;
    /* 老浏览器不认 aspect-ratio（iOS 15 / 老 Chromium 内核）时高度会塌成 0 —— 舞台就成了
       "黑屏"：播放器在 0×0 的容器里建画布，什么都画不出来。这里给个兜底高度。 */
    min-height: 200px;
    background: #000;
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    overflow: hidden;
}
@supports not (aspect-ratio: 16 / 9) {
    .stage { height: 56vw; }
}
.stage-host { position: absolute; inset: 0; }
.stage-host.dim { opacity: 0.4; }
.stage-host :deep(canvas) { width: 100%; height: 100%; display: block; }

/*
 * 覆盖层压在**永远是黑色**的舞台上方，所以这里的颜色不能跟主题走 ——
 * 浅色主题下用深灰文字会直接看不见（"黑屏"的元凶）。
 */
.overlay {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--space-2);
    padding: var(--space-5);
    text-align: center;
    color: #e6e8f2;
    text-shadow: 0 1px 2px rgba(0, 0, 0, 0.6);
    pointer-events: none; /* 别挡住播放器本身的鼠标操作 */
}
.overlay .retry { pointer-events: auto; }
.overlay .msg { font-size: var(--text-sm); color: #eef0f8; }
.overlay .hint { max-width: 46ch; line-height: 1.6; color: #b9bfd4; }
.overlay svg { color: #ffb454; }

.ring {
    width: 28px;
    height: 28px;
    border: 2.5px solid rgba(255, 255, 255, 0.25);
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }

.controls { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-3); }
.ctrl {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    color: var(--text);
    padding: 5px var(--space-3);
    font-size: var(--text-sm);
}
.ctrl.primary { border-color: var(--accent); color: var(--accent); font-weight: 600; }
.ctrl:disabled { opacity: 0.5; cursor: not-allowed; }

.seek { flex: 1; min-width: 140px; accent-color: var(--accent); }
.time { white-space: nowrap; }
.mini {
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text);
    height: 28px;
    padding: 0 var(--space-2);
    font-size: var(--text-xs);
}
.opt { display: inline-flex; align-items: center; gap: 4px; font-size: var(--text-xs); color: var(--text-dim); cursor: pointer; }
/* 提示压在画面上：加一层薄暗底，亮场景下也读得清 */
.overlay.idle .msg {
    font-weight: 600;
    background: rgba(0, 0, 0, 0.45);
    border-radius: var(--radius-pill);
    padding: 4px 14px;
}

.retry {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    background: rgba(255, 255, 255, 0.12);
    border: 1px solid rgba(255, 255, 255, 0.35);
    border-radius: var(--radius);
    color: #eef0f8;
    padding: 4px 14px;
    font-size: var(--text-sm);
}
.retry:hover { background: rgba(255, 255, 255, 0.2); }
.acts { display: flex; gap: var(--space-2); }
.acts .retry { pointer-events: auto; }

/* 不致命的小提示：压在控制条下方，别盖住画面 */
.notice {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    background: var(--warn-soft);
    border: 1px solid var(--warn);
    border-radius: var(--radius-sm);
    color: var(--warn);
    padding: 4px 8px;
}
.notice .link { display: inline-flex; align-items: center; gap: 3px; background: none; border: 0; color: inherit; text-decoration: underline; font-size: inherit; }

.credit { color: var(--text-mute); text-align: right; }
.credit a { color: var(--text-mute); text-decoration: underline; }
.credit a:hover { color: var(--accent-2); }
</style>
