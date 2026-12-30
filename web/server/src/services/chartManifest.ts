import fs from 'node:fs/promises';
import { config } from '../config';
import {
    getChartManifest,
    fetchChartSiteFile,
    parseChartSiteJson,
    isChartDifficulty,
    type ChartDifficulty,
    type ChartManifest,
} from '../upstream/chartSource';
import { AppError } from '../http/errors';
import { logger } from '../logger';
import { chartAudioFilePath } from './chartAudio';
import { isFlacPath, rewriteFlacEntry } from './chartAudioWav';
import type { ChartRow } from '../types/models';

/**
 * 自制谱的**合成清单**: 播放器要的那份 `chart-site` 清单, 我们把谱面本体换成库里的
 * chart_data, 其它(场景/音符素材/音频/着色器, 约 40MB)全部继续指向上游共享资源 ——
 * 浏览器直接去素材站取(上游带 CORS 与长缓存), 本站只为"自己那几条"资源发字节。
 *
 * 三个必须守住的点:
 *  1. 清单里每条资源的 `size` 必须与**实际发出的字节数**逐字节相等, 播放器会校验;
 *     所以谱面本体是 `res.end(chart_data)` 原样发, 绝不重新序列化。
 *  2. 资源路径写成**绝对地址**: 播放器用 `new URL(路径, 清单URL的上一级)` 解析,
 *     绝对路径不受清单挂在哪个目录影响。**绝不能改成相对路径** —— 清单挂在
 *     `/api/charts/custom/<id>/` 下, 相对路径会被解析到本站而不是素材站。
 *  3. 谱面本体的逻辑键不写死 —— 它在 `live.json` 的 `notes`/`notesMirror` 字段里。
 */

interface FileEntry {
    asset?: string;
    size?: number;
    stored?: number;
    parts?: Array<[string, string, number?, number?]>;
}

export interface CustomManifestResult {
    manifest: string;
    /** 缓存/调试用: 谱面本体在清单里的逻辑键 */
    scoreKey: string;
}

const cache = new Map<string, CustomManifestResult>();

function cacheKey(row: ChartRow): string {
    const at = row.updated_at instanceof Date ? row.updated_at.getTime() : new Date(row.updated_at).getTime();
    return `${row.id}:${at}`;
}

/** 库里的 difficulty 是 VARCHAR, 合成清单前必须确认它是已知难度 */
function difficultyOf(row: ChartRow): ChartDifficulty {
    if (!isChartDifficulty(row.difficulty)) throw AppError.upstream('这份自制谱的难度值不合法');
    return row.difficulty;
}

/** 上游资源改写成素材站的绝对地址(客户端直连); 本站资源传本站绝对路径进来 */
function rewritePath(p: string, prefix: string): string {
    return p.startsWith('/') || /^https?:/i.test(p) ? p : prefix + p.replace(/^\/+/, '');
}

/** 把上游清单的 files 表搬过来，相对路径改写成素材站的绝对地址 */
function copyFiles(source: Record<string, unknown> | undefined, prefix: string): Record<string, FileEntry> {
    const files: Record<string, FileEntry> = {};
    for (const [logical, raw] of Object.entries(source ?? {})) {
        const entry = raw as FileEntry;
        if (entry.parts) {
            // 第 4 元素是 gz 预压缩部件的存储字节数（播放器按它判断要不要解压）—— 必须原样保留
            files[logical] = {
                parts: entry.parts.map(([k, p, s, stored]) =>
                    stored === undefined
                        ? [k, rewritePath(p, prefix), s]
                        : [k, rewritePath(p, prefix), s, stored]
                ),
                ...(entry.stored !== undefined ? { stored: entry.stored } : {}),
                ...(entry.size !== undefined ? { size: entry.size } : {}),
            };
        } else if (entry.asset) {
            files[logical] = {
                asset: rewritePath(entry.asset, prefix),
                ...(entry.size !== undefined ? { size: entry.size } : {}),
                ...(entry.stored !== undefined ? { stored: entry.stored } : {}),
            };
        }
    }
    return files;
}

/**
 * 音效素材是 FLAC，而一部分浏览器解不开它（iOS 的 WebAudio 没有 FLAC 解码器，
 * 安卓上一些老内核也一样）：播放器建会话时会预载全部音效，第一个解不开的就把
 * 整个预览带崩。清单是我们发的，这里把 flac 换成自己转好的 wav（见 chartAudioWav）。
 * 谱面本体/音频/贴图都不受影响（改写只认 `.flac` 结尾的 asset）。
 *
 * 返回 false 表示有哪一条没换成（上游抖动或转码失败）—— 调用方**不要**把这份清单
 * 缓存起来，否则会把"手机解不了的那一版"钉到进程结束。
 */
async function swapFlacFiles(files: Record<string, FileEntry>): Promise<boolean> {
    let complete = true;
    // 并行转码：音效是 8 个独立的 FLAC，串行时冷启动要把 8 次下载+解码一个个等完
    const results = await Promise.all(
        Object.entries(files).map(async ([logical, entry]) => [logical, await rewriteFlacEntry(entry)] as const)
    );
    for (const [logical, next] of results) {
        const entry = files[logical];
        if (next === entry && entry.asset && isFlacPath(entry.asset)) complete = false;
        files[logical] = next;
    }
    return complete;
}

async function readLiveJson(manifest: ChartManifest): Promise<Record<string, unknown>> {
    const entry = manifest.files?.['live.json'] as FileEntry | undefined;
    if (!entry?.asset) throw AppError.upstream('这首歌的谱面清单里没有 live.json');
    const out = await fetchChartSiteFile(entry.asset);
    try {
        return parseChartSiteJson(out.body) as Record<string, unknown>;
    } catch {
        throw AppError.upstream('live.json 解析失败');
    }
}

/** 谱面本体在清单里的逻辑键: 优先 live.json 的 notes, 退化到 `*.notes.json` */
function scoreKeyOf(live: Record<string, unknown>, manifest: ChartManifest): { notes: string; mirror: string | undefined } {
    const mirror = typeof live.notesMirror === 'string' ? live.notesMirror : undefined;
    if (typeof live.notes === 'string') return { notes: live.notes, mirror };
    const guess = Object.keys(manifest.files ?? {}).find(k => k.endsWith('.notes.json'));
    if (guess) return { notes: guess, mirror };
    throw AppError.upstream('这份谱面的清单里没有找到谱面数据');
}

/**
 * 合成清单。上传过音频的谱面会同时改写 `live-audio.json`, 把曲目层换成上传的 mp3。
 */
export async function buildCustomManifest(row: ChartRow): Promise<CustomManifestResult> {
    const key = cacheKey(row);
    const hit = cache.get(key);
    if (hit) return hit;

    const official = await getChartManifest(row.music_id, difficultyOf(row));
    const live = await readLiveJson(official);
    const keys = scoreKeyOf(live, official);

    // 共享素材直接给素材站的地址: 浏览器直连它们的 CDN, 不再借本站中转
    const prefix = `${config.assetBase}/chart-site/`;
    const v = row.updated_at instanceof Date ? row.updated_at.getTime() : new Date(row.updated_at).getTime();
    const files = copyFiles(official.files, prefix);
    const flacDone = await swapFlacFiles(files);

    // 谱面本体: 换成库里的 chart_data(原样字节, size 必须与路由发出的一致)
    const scoreAsset = `/api/charts/custom/${row.id}/score.json?v=${v}`;
    const scoreSize = Buffer.byteLength(row.chart_data, 'utf8');
    files[keys.notes] = { asset: scoreAsset, size: scoreSize };
    // 镜像谱面同样是这份数据 —— 预览时客户端还会把 MirrorChart 关掉, 双保险
    if (keys.mirror && keys.mirror !== keys.notes && files[keys.mirror]) {
        files[keys.mirror] = { asset: scoreAsset, size: scoreSize };
    }

    // 上传音源: 加一条音频资源 + 把 live-audio.json 的曲目层指向它
    let chartInfo = official.chart ?? {};
    if (row.audio_kind === 'upload' && row.audio_file) {
        const audioPath = chartAudioFilePath(row.audio_file);
        const stat = await fs.stat(audioPath).catch(() => undefined);
        if (!stat) throw AppError.upstream('上传的音频文件找不到了, 请在编辑器里重新上传');
        const audioKey = `audio/custom_${row.id}.mp3`;
        files[audioKey] = { asset: `/api/charts/custom/${row.id}/audio.mp3?v=${v}`, size: stat.size };
        files['audio/live-audio.json'] = {
            asset: `/api/charts/custom/${row.id}/live-audio.json?v=${v}`,
            size: Buffer.byteLength(await buildCustomLiveAudio(row), 'utf8'),
        };
        if (row.audio_duration_ms) chartInfo = { ...chartInfo, durationMs: row.audio_duration_ms };
    }

    const manifest = JSON.stringify({
        ...official,
        files,
        chart: { ...chartInfo, title: row.title, notes: row.note_count },
    });
    const result: CustomManifestResult = { manifest, scoreKey: keys.notes };
    // 有音效没转成 wav 就先别缓存（下次请求再试），别把 flac 那版钉住
    if (flacDone) cache.set(key, result);
    // 缓存放着不清理会随编辑次数涨; 超了就从最旧的开始丢(Map 保持插入序)
    while (cache.size > 64) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined || oldest === key) break;
        cache.delete(oldest);
    }
    return result;
}

/**
 * 改写后的 `live-audio.json`: 只动曲目那一个 layer, 其余(音效/voice/timeline)原样。
 * `layers[0].file` 是清单里的逻辑键, 指向我们新增的音频资源。
 */
export async function buildCustomLiveAudio(row: ChartRow): Promise<string> {
    if (row.audio_kind !== 'upload' || !row.audio_file) {
        throw AppError.notFound('这份自制谱没有上传音源');
    }
    const official = await getChartManifest(row.music_id, difficultyOf(row));
    const entry = official.files?.['audio/live-audio.json'] as FileEntry | undefined;
    if (!entry?.asset) throw AppError.upstream('这首歌的音频结构不支持替换');
    const out = await fetchChartSiteFile(entry.asset);
    let liveAudio: Record<string, unknown>;
    try {
        liveAudio = parseChartSiteJson(out.body) as Record<string, unknown>;
    } catch {
        throw AppError.upstream('live-audio.json 解析失败');
    }

    const music = liveAudio.music as { soundId?: number } | undefined;
    const sounds = liveAudio.sounds as Record<string, { lengthMs?: number; layers?: Array<Record<string, unknown>> }> | undefined;
    const sound = music?.soundId !== undefined && sounds ? sounds[String(music.soundId)] : undefined;
    const layer = sound?.layers?.[0];
    if (!sound || !layer) {
        logger('chart', `live-audio 里没有曲目层 (music ${row.music_id}/${row.difficulty})`, 'warn');
        throw AppError.upstream('这首歌的音频结构不支持替换, 只能用官方音源');
    }

    const durationMs = Number(row.audio_duration_ms ?? 0);
    const sampleRate = Number(row.audio_sample_rate ?? 0);
    if (!durationMs || !sampleRate) throw AppError.upstream('上传音源的信息不完整, 请重新上传');

    layer.file = `audio/custom_${row.id}.mp3`;
    layer.sampleRate = sampleRate;
    layer.samples = Math.round((durationMs * sampleRate) / 1000);
    // 上传的 mp3 没有 Wwise 那套东西
    layer.encoderDelay = 0;
    layer.loopFlag = 0;
    sound.lengthMs = durationMs;

    return JSON.stringify(liveAudio);
}

/** 谱面数据变更后清掉合成缓存(updated_at 已参与 key, 这里是显式兜底) */
export function invalidateCustomManifest(id: number): void {
    for (const k of cache.keys()) {
        if (k.startsWith(`${id}:`)) cache.delete(k);
    }
}

// ---------------- 官方谱面的清单（同样的改写） ----------------

const officialCache = new Map<string, string>();

/**
 * 官方谱面的清单，专供**网页播放器预览**（下载谱面 JSON、Sonolus 转换等各走各的路由）。
 *
 * 为什么要经我们的手：
 *  1. 官方清单里全是相对路径（`assets/<sha>.png`），播放器按"清单地址的上一级"解析 ——
 *     挂在我们站上就必须先改成素材站的绝对地址（和自制谱那份同一个道理）。
 *  2. 顺带把音效 flac 换成转好的 wav（见 chartAudioWav）——手机浏览器解不开 flac 时，
 *     官方谱面的预览一样载不进来。
 * 除了 `files` 里的地址，其余字段原样透传。
 */
export async function buildOfficialManifest(musicId: number, difficulty: ChartDifficulty): Promise<string> {
    const key = `${musicId}:${difficulty}`;
    const hit = officialCache.get(key);
    if (hit) return hit;
    const official = await getChartManifest(musicId, difficulty);
    const files = copyFiles(official.files, `${config.assetBase}/chart-site/`);
    const flacDone = await swapFlacFiles(files);
    const manifest = JSON.stringify({ ...official, files });
    // 同上：有 flac 没换成 wav 就不缓存，下次请求再试
    if (flacDone) officialCache.set(key, manifest);
    while (officialCache.size > 64) {
        const oldest = officialCache.keys().next().value;
        if (oldest === undefined || oldest === key) break;
        officialCache.delete(oldest);
    }
    return manifest;
}
