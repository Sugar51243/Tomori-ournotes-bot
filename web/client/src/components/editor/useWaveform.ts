import { ref, shallowRef } from 'vue';

/**
 * 音频波形（峰值包络）。把整段音频解码后降采样成固定桶数的最大值数组 ——
 * 编辑器拿它当背景画波形，对着鼓点/人声摆音符比听准得多。
 * 上传的 mp3 与官方音源都能解（同一个 <audio> 地址）。
 */

export interface Waveform {
    peaks: Float32Array;
    durationMs: number;
}

const BUCKETS = 4000;

export function useWaveform() {
    const data = shallowRef<Waveform | null>(null);
    const loading = ref(false);
    const error = ref<string | null>(null);
    let loadingSrc: string | null = null;

    async function load(src: string): Promise<void> {
        if (!src || loadingSrc === src || data.value) return;
        loadingSrc = src;
        loading.value = true;
        error.value = null;
        let ctx: AudioContext | null = null;
        try {
            const bytes = await (await fetch(src)).arrayBuffer();
            ctx = new AudioContext();
            const audio = await ctx.decodeAudioData(bytes);
            const ch = audio.getChannelData(0);
            const per = Math.max(1, Math.floor(ch.length / BUCKETS));
            const peaks = new Float32Array(BUCKETS);
            for (let i = 0; i < BUCKETS; i++) {
                let max = 0;
                const start = i * per;
                // 每 8 个采样取一个：够用且快
                for (let j = 0; j < per; j += 8) {
                    const v = Math.abs(ch[start + j] ?? 0);
                    if (v > max) max = v;
                }
                peaks[i] = max;
            }
            data.value = { peaks, durationMs: audio.duration * 1000 };
        } catch (e) {
            error.value = e instanceof Error ? e.message : '波形解码失败';
            data.value = null;
        } finally {
            loading.value = false;
            void ctx?.close().catch(() => undefined);
        }
    }

    return { data, loading, error, load };
}
