import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config';
import { fetchChartSiteFile } from '../upstream/chartSource';
import { logger, describeError } from '../logger';

/**
 * FLAC → WAV 转码（带磁盘缓存）。
 *
 * **为什么要有这层**：游戏的音效素材（`audio/default_xxx/xxx.flac`）全是 FLAC，而
 * 一部分浏览器**解不开 FLAC** —— iOS 上 WebAudio 压根没有 FLAC 解码器，安卓上一些
 * 老 WebView / 国产浏览器内核也一样。播放器建会话时会预载全部音效，第一个解不开的音效
 * 就把整个预览带崩（用户看到的是「载入失败：音频解码问题」或黑屏）。
 *
 * 上游素材我们改不了，但**清单是我们发的**：把 flac 那几条改写成这里的 wav 就行。
 * 音效是内容寻址的（`assets/<sha>.flac`），所以转码结果按 sha 落盘缓存，
 * 多张谱、多个用户共享同一份。
 *
 * 只转 flac：m4a/mp3（曲目）与 png/json/glsl 一律不动。wav 是未压缩 PCM，所有浏览器都解得了，
 * 代价是体积更大（一首歌的音效合计约 8MB，其中三成是 LiveSe 那几条欢呼声）——
 * 一次性下载、浏览器按 immutable 长期缓存，多张谱还共用同一份（内容寻址），可以接受。
 */

/** FLAC 解码器只在真正要转码时加载：它的 wasm 要编译，进程启动不该付这个钱 */
type Decoder = {
    ready: Promise<void>;
    decodeFile(data: Uint8Array): Promise<{ channelData: Float32Array[]; samplesDecoded: number; sampleRate: number }>;
    free(): void;
};

/**
 * 真正的动态 `import()`。
 * 这个解码器是 ESM-only 的包，而本服务编译成 CJS —— **不能**直接写 `import()`：
 * tsc 会把它降级成 `require()`，而 `require(ESM)` 要 Node 20.19+ 才默认开启（README 只要求 20）。
 * 用 Function 构造出来的 import 不受编译影响，20 以上的 Node 都能跑。
 */
const importEsm = new Function('specifier', 'return import(specifier)') as (s: string) => Promise<unknown>;

const SHA_RE = /^[a-f0-9]{32,128}$/;

/** 内存里的进行中请求：同一份素材并发转码只做一次 */
const inflight = new Map<string, Promise<Transcoded | null>>();

export interface Transcoded {
    /** 磁盘上的 wav 文件 */
    file: string;
    size: number;
    /** 清单里该写的地址（根相对，播放器按清单地址解析成绝对地址） */
    url: string;
    sampleRate: number;
    durationMs: number;
}

function wavCacheDir(): string {
    return path.join(config.chartCacheDir, 'wav');
}

function wavCachePath(sha: string): string {
    return path.join(wavCacheDir(), `${sha}.wav`);
}

/** 清单里那条资源是不是 FLAC（本地代理路径或素材站绝对地址都认） */
export function isFlacPath(assetPath: string): boolean {
    return /\.flac(\?.*)?$/i.test(assetPath);
}

/**
 * 从资源地址里取出内容寻址的 sha（扩展名随便，`assets/<sha>.flac`、`<sha>.wav` 都认；
 * 带查询串、带目录、带域名都行）。取不到就是 null —— 调用方保持原样别动。
 */
export function contentShaOf(assetPath: string): string | null {
    const file = assetPath.split('?')[0].split('/').pop() ?? '';
    const sha = file.replace(/\.[a-z0-9]{1,8}$/i, '');
    return SHA_RE.test(sha) ? sha : null;
}

/** 转好的 wav 在清单里的地址 */
export function wavUrlFor(sha: string): string {
    return `/api/charts/wav/${sha}.wav`;
}

/** 16bit PCM 的 WAV。FLAC 解出来是 Float32，写文件前按 [-1,1] 夹一下再量化 */
function encodeWav(channels: Float32Array[], sampleRate: number): Buffer {
    const ch = Math.max(1, channels.length);
    const frames = channels[0]?.length ?? 0;
    const pcm = new Int16Array(frames * ch);
    for (let c = 0; c < ch; c++) {
        const src = channels[c] ?? channels[0];
        for (let i = 0; i < frames; i++) {
            const v = Math.max(-1, Math.min(1, src[i] ?? 0));
            pcm[i * ch + c] = Math.round(v * 32767);
        }
    }
    const dataBytes = pcm.byteLength;
    const head = Buffer.alloc(44);
    head.write('RIFF', 0);
    head.writeUInt32LE(36 + dataBytes, 4);
    head.write('WAVE', 8);
    head.write('fmt ', 12);
    head.writeUInt32LE(16, 16); // fmt 块长度
    head.writeUInt16LE(1, 20); // 1 = PCM
    head.writeUInt16LE(ch, 22);
    head.writeUInt32LE(sampleRate, 24);
    head.writeUInt32LE(sampleRate * ch * 2, 28); // 字节率
    head.writeUInt16LE(ch * 2, 32); // 块对齐
    head.writeUInt16LE(16, 34); // 位深
    head.write('data', 36);
    head.writeUInt32LE(dataBytes, 40);
    return Buffer.concat([head, Buffer.from(pcm.buffer, pcm.byteOffset, dataBytes)]);
}

/**
 * 取某个 flac 的 wav 版本：命中缓存直接回，否则拉上游 flac → 解码 → 写盘。
 * 上游取不到 / 解码失败返回 null（调用方保持原样，别把整张清单带崩）。
 */
export function ensureWavForSha(sha: string): Promise<Transcoded | null> {
    const running = inflight.get(sha);
    if (running) return running;
    const task = transcode(sha)
        .catch(e => {
            logger('chart', `FLAC 转码失败 ${sha}: ${describeError(e)}`, 'warn');
            return null;
        })
        .finally(() => inflight.delete(sha));
    inflight.set(sha, task);
    return task;
}

async function transcode(sha: string): Promise<Transcoded | null> {
    const file = wavCachePath(sha);
    const stat = await fs.stat(file).catch(() => undefined);
    if (stat?.size) {
        return { file, size: stat.size, url: wavUrlFor(sha), sampleRate: 0, durationMs: 0 };
    }

    const { body } = await fetchChartSiteFile(`assets/${sha}.flac`);
    const { FLACDecoder } = (await importEsm('@wasm-audio-decoders/flac')) as {
        FLACDecoder: new () => Decoder;
    };
    const decoder = new FLACDecoder();
    await decoder.ready;
    let decoded: { channelData: Float32Array[]; samplesDecoded: number; sampleRate: number };
    try {
        decoded = await decoder.decodeFile(new Uint8Array(body));
    } finally {
        decoder.free();
    }
    if (!decoded.channelData.length || !decoded.samplesDecoded) return null;

    const wav = encodeWav(decoded.channelData, decoded.sampleRate);
    // 先写临时文件再改名：转码中途挂掉不会留下半截 wav 被后面当成缓存
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(tmp, wav);
    await fs.rename(tmp, file).catch(async () => {
        // Windows 上目标已存在时 rename 会失败：那说明别人刚写好，用他的就行
        await fs.rm(tmp, { force: true });
    });

    logger('chart', `FLAC 转 WAV 完成 ${sha} (${body.length} → ${wav.length} 字节)`);
    return {
        file,
        size: wav.length,
        url: wavUrlFor(sha),
        sampleRate: decoded.sampleRate,
        durationMs: Math.round((decoded.samplesDecoded / decoded.sampleRate) * 1000),
    };
}

/** 把清单里的一条 flac 资源换成 wav；不是 flac / 转码失败就原样返回 */
export async function rewriteFlacEntry<T extends { asset?: string; size?: number; stored?: number }>(entry: T): Promise<T> {
    if (!entry.asset || !isFlacPath(entry.asset)) return entry;
    const sha = contentShaOf(entry.asset);
    if (!sha) return entry;
    const wav = await ensureWavForSha(sha);
    if (!wav) return entry;
    const next: T = { ...entry, asset: wav.url, size: wav.size };
    // wav 是未压缩的：留着 stored（压缩后字节数）播放器会去找 .gz/.br 名字，反而报错
    delete next.stored;
    return next;
}
