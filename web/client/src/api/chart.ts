import { http } from './http';
import { downloadText } from '@/utils/download';
import { chartSiteAsset } from '@/config/asset';
import type {
    ChartDifficulty,
    ChartMeta,
    CustomChartDetail,
    CustomChartPage,
    NoteSkinPack,
    RawChart,
    SongDetail,
    SongSummary,
} from '@/types/chart';
import type { ServerKey } from '@/types/api';

export interface SongPage {
    server: ServerKey;
    items: SongSummary[];
    total: number;
    page: number;
    pageSize: number;
}

export const chartApi = {
    songs: (query: { server?: ServerKey; q?: string; difficulty?: ChartDifficulty; page?: number; pageSize?: number } = {}) =>
        http.get<SongPage>('/api/charts/songs', { query }),

    song: (musicId: number, server?: ServerKey) =>
        http.get<{ server: ServerKey; song: SongDetail }>(`/api/charts/songs/${musicId}`, { query: { server } }),

    /** 官方谱面原数据。谱面播放本身由 ournotes-player 直连上游素材站拉，这个接口用于下载。 */
    officialChart: (musicId: number, difficulty: ChartDifficulty) =>
        http.get<{ musicId: number; difficulty: ChartDifficulty; chart: RawChart }>(
            `/api/charts/official/${musicId}/${difficulty}`
        ),

    officialMeta: (musicId: number, difficulty: ChartDifficulty) =>
        http.get<ChartMeta>(`/api/charts/official/${musicId}/${difficulty}/meta`),

    /** 官方音符皮肤：编辑器据此把音符画成游戏里的样子 */
    skin: (musicId: number, difficulty: ChartDifficulty) =>
        http.get<{ skin: NoteSkinPack }>(`/api/charts/skin/${musicId}/${difficulty}`),
};

// ---------------- 自制谱 ----------------

export interface UploadedAudio {
    file: string;
    durationMs: number;
    sampleRate: number;
}

export interface AudioPatch {
    kind: 'upstream' | 'upload';
    file?: string;
    durationMs?: number;
    sampleRate?: number;
}

export interface UploadedCover {
    /** 内容寻址文件名(sha1.ext)，建谱/换封面时引用它 */
    file: string;
    /** 可直接塞给 <img> 的地址 */
    url: string;
}

/**
 * 从 <audio> 元数据读时长(浏览器算得准)。
 * 采样率不在这里读 —— decodeAudioData 会重采样到 AudioContext 的频率,
 * 真正可信的采样率由服务端从 MPEG 帧头解析。
 */
export function probeAudio(file: File): Promise<number> {
    return new Promise<number>((resolve, reject) => {
        const url = URL.createObjectURL(file);
        const audio = document.createElement('audio');
        audio.preload = 'metadata';
        const done = (fn: () => void) => {
            URL.revokeObjectURL(url);
            fn();
        };
        audio.onloadedmetadata = () =>
            done(() => {
                const ms = Math.round(audio.duration * 1000);
                if (Number.isFinite(ms) && ms > 0) resolve(ms);
                else reject(new Error('读不出这段音频的时长'));
            });
        audio.onerror = () => done(() => reject(new Error('这个文件不是能播放的音频')));
        audio.src = url;
    });
}

/**
 * 官方音源的地址在这里定型为**上游直连**（服务端只给素材名 `asset`）——
 * 曲目音频那两三 MB 不必再经本站中转；服务端解不出素材名（上游抖动）时
 * 保留它给的代理地址兜底，<audio> 与波形加载都能直接用。
 */
function withDirectAudio(chart: CustomChartDetail): CustomChartDetail {
    if (!chart.audio.asset) return chart;
    return { ...chart, audio: { ...chart.audio, url: chartSiteAsset(chart.audio.asset) } };
}

/** 详情的统一出口：所有返回 CustomChartDetail 的接口都过这里（编辑器会把响应回填进 state） */
function detailOf(res: { chart: CustomChartDetail }): { chart: CustomChartDetail } {
    return { chart: withDirectAudio(res.chart) };
}

export const customChartApi = {
    list: (query: { q?: string; difficulty?: ChartDifficulty; musicId?: number; sort?: 'latest' | 'notes'; page?: number; pageSize?: number } = {}) =>
        http.get<CustomChartPage>('/api/charts/custom', { query }),

    mine: (query: { status?: 'all' | 'draft' | 'published'; page?: number; pageSize?: number } = {}) =>
        http.get<CustomChartPage>('/api/charts/custom/mine', { query }),

    detail: (id: number) => http.get<{ chart: CustomChartDetail }>(`/api/charts/custom/${id}`).then(detailOf),

    create: (body: {
        server?: ServerKey;
        /** official 必填（就是那首官方歌）；standalone 可省略 = 用服务端配置的默认场景模板 */
        musicId?: number;
        /** 缺省 official（基于官方曲目）；standalone = 作者自带 mp3 */
        source?: 'official' | 'standalone';
        difficulty: ChartDifficulty;
        title: string;
        /** standalone 必填：作者的曲名 */
        songTitle?: string;
        songArtist?: string;
        /** standalone 必填：先 uploadAudio 拿到的文件名 */
        audio?: AudioPatch;
        /** standalone 可选：先 uploadCover 拿到的文件名 */
        coverFile?: string;
        description?: string;
        chart: RawChart;
    }) => http.post<{ chart: CustomChartDetail }>('/api/charts/custom', body as unknown as Record<string, unknown>).then(detailOf),

    update: (
        id: number,
        body: {
            title?: string;
            /** 只有 standalone 的谱面能改曲名/艺术家 */
            songTitle?: string;
            songArtist?: string;
            /** 难度档位：两种来源都能改，服务端会校验那档的素材存在 */
            difficulty?: ChartDifficulty;
            /** 难度等级数字；传 null 清掉 */
            displayLevel?: number | null;
            /** 改难度时的素材来源服务器（缺省按服务端默认） */
            server?: ServerKey;
            description?: string | null;
            chart?: RawChart;
            audio?: AudioPatch;
            /** 换封面传文件名(先 uploadCover)；传 null 移除 */
            coverFile?: string | null;
            /** 乐观锁: 详情里拿到的 updatedAt, 对不上会 409 */
            expectedUpdatedAt?: number;
        }
    ) => http.put<{ chart: CustomChartDetail }>(`/api/charts/custom/${id}`, body as unknown as Record<string, unknown>).then(detailOf),

    remove: (id: number) => http.del<{ deleted: boolean }>(`/api/charts/custom/${id}`),
    publish: (id: number) => http.post<{ chart: CustomChartDetail }>(`/api/charts/custom/${id}/publish`).then(detailOf),
    unpublish: (id: number) => http.post<{ chart: CustomChartDetail }>(`/api/charts/custom/${id}/unpublish`).then(detailOf),

    /** Sonolus 兼容性（编辑期提示用；不阻断保存/发布） */
    sonolusCheck: (id: number) =>
        http.get<{
            playable: boolean;
            listed: boolean;
            issues: Array<{ level: 'error' | 'warn'; message: string; noteIds?: number[] }>;
        }>(`/api/charts/custom/${id}/sonolus-check`),

    /** musicId 可选：自带音源的谱面没有对应的官方歌，服务端只在给了的时候校验一下 */
    uploadAudio: (
        file: File,
        opts: { musicId?: number; difficulty: ChartDifficulty; durationMs: number; server?: ServerKey },
        signal?: AbortSignal
    ) => http.postRaw<{ audio: UploadedAudio }>('/api/charts/custom/audio', file, 'audio/mpeg', { query: opts, signal }),

    /** 封面上传：传压缩后的 data URL（见 utils/image.ts 的 fileToCoverDataUrl） */
    uploadCover: (dataUrl: string) =>
        http.post<{ cover: UploadedCover }>('/api/charts/custom/cover', { dataUrl }),

    /** 自带音源建谱时默认借用的场景模板（作者不选就用它） */
    sceneTemplate: (difficulty: ChartDifficulty, server?: ServerKey) =>
        http.get<{ template: SongSummary | null }>('/api/charts/scene-template', { query: { difficulty, server } }),

    /** 播放器的清单地址; 带版本号破缓存, 编辑后必须换 URL */
    manifestUrl: (id: number, updatedAt?: number) =>
        `/api/charts/custom/${id}/manifest.json${updatedAt ? `?v=${updatedAt}` : ''}`,
};

/** 把谱面存成本地 .json 文件。不走服务端下载接口，省一次往返 */
export function downloadChartJson(chart: RawChart, filename: string): void {
    downloadText(JSON.stringify(chart, null, 2), filename.endsWith('.json') ? filename : `${filename}.json`);
}

/**
 * 官方曲目音频地址（服务端流式代理，支持 Range 拖动与 ?download=1 附件下载）。
 * difficulty 用来定位该曲在清单里的音频资源（同一首歌各难度音频相同）。
 */
export function officialAudioUrl(
    musicId: number,
    difficulty: ChartDifficulty,
    opts: { download?: boolean } = {}
): string {
    return `/api/charts/audio/upstream/${musicId}/${difficulty}${opts.download ? '?download=1' : ''}`;
}
