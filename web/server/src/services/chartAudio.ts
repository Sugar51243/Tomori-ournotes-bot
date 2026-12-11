import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from '../config';
import { AppError } from '../http/errors';
import { logger, describeError } from '../logger';
import * as chartRepo from '../db/repos/chartRepo';

/**
 * 自制谱的自传音源: 只收 mp3, 存成内容寻址文件。
 *
 * 与头像同一套做法 —— 不信任客户端声明的类型, 按文件头判定; 文件名是内容哈希,
 * 所以同一首歌重复上传只占一份, 而且可以长期 immutable 缓存。
 * 采样率从 MPEG 帧头解析(浏览器 decodeAudioData 会重采样, 拿到的不可信)。
 */

const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
const MIN_DURATION_MS = 10_000;
const MAX_DURATION_MS = 30 * 60 * 1000;
/** 文件名: sha1 + .mp3 */
const AUDIO_NAME_RE = /^[a-f0-9]{40}\.mp3$/;

/** MPEG 版本 → 采样率表(按版本与采样率索引) */
const SAMPLE_RATES: Record<number, number[]> = {
    3: [44100, 48000, 32000], // MPEG1
    2: [22050, 24000, 16000], // MPEG2
    0: [11025, 12000, 8000], // MPEG2.5
};

/** ID3v2 头之后的第一个 MPEG 帧头 */
function findFirstFrame(buf: Buffer): number {
    let offset = 0;
    if (buf.length > 10 && buf.toString('latin1', 0, 3) === 'ID3') {
        // syncsafe: 每字节只用低 7 位
        const size = ((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f);
        offset = 10 + size;
    }
    for (let i = offset; i + 4 <= buf.length && i < offset + 256 * 1024; i++) {
        if (buf[i] !== 0xff) continue;
        const b1 = buf[i + 1];
        if ((b1 & 0xe0) !== 0xe0) continue;
        const versionBits = (b1 >> 3) & 0x03;
        const layerBits = (b1 >> 1) & 0x03;
        const srIndex = (buf[i + 2] >> 2) & 0x03;
        if (versionBits === 1 || layerBits === 0 || srIndex === 3) continue;
        return i;
    }
    return -1;
}

/** 看起来像 mp3 吗(ID3 标签或合法帧头) */
function isMp3(buf: Buffer): boolean {
    if (buf.length >= 3 && buf.toString('latin1', 0, 3) === 'ID3') return true;
    return findFirstFrame(buf) >= 0;
}

function parseSampleRate(buf: Buffer): number | undefined {
    const at = findFirstFrame(buf);
    if (at < 0) return undefined;
    const versionBits = (buf[at + 1] >> 3) & 0x03;
    const srIndex = (buf[at + 2] >> 2) & 0x03;
    return SAMPLE_RATES[versionBits]?.[srIndex];
}

export interface SavedAudio {
    file: string;
    durationMs: number;
    sampleRate: number;
}

/**
 * 存一段上传的 mp3。`durationMs` 由客户端从 <audio> 元数据读出(浏览器算得准),
 * 服务端只做范围校验; 采样率以服务端解析为准。
 */
export async function saveChartAudio(buf: Buffer, durationMs: number): Promise<SavedAudio> {
    if (!buf.length) throw AppError.validation('没有收到音频数据');
    if (buf.length > MAX_AUDIO_BYTES) {
        throw AppError.validation(`音频不能超过 ${MAX_AUDIO_BYTES / 1024 / 1024}MB`);
    }
    if (!isMp3(buf)) throw AppError.validation('只支持 mp3 音频(文件头看起来不是)');
    if (!Number.isFinite(durationMs) || durationMs < MIN_DURATION_MS) {
        throw AppError.validation('音频太短了(至少要 10 秒)');
    }
    if (durationMs > MAX_DURATION_MS) throw AppError.validation('音频太长了(最多 30 分钟)');

    const sampleRate = parseSampleRate(buf);
    if (!sampleRate) throw AppError.validation('读不出这段 mp3 的采样率, 换一个文件试试');

    const name = `${crypto.createHash('sha1').update(buf).digest('hex')}.mp3`;
    const file = chartAudioFilePath(name);
    await fs.mkdir(config.chartAudioDir, { recursive: true });
    try {
        await fs.access(file);
        // 已经有一份一模一样的内容(哈希相同), 不必重写
    } catch {
        await fs.writeFile(file, buf);
    }
    return { file: name, durationMs: Math.round(durationMs), sampleRate };
}

/** 文件名 → 磁盘路径(白名单正则挡路径穿越) */
export function chartAudioFilePath(name: string): string {
    if (!AUDIO_NAME_RE.test(name)) throw AppError.notFound('音频不存在');
    return path.join(config.chartAudioDir, name);
}

/**
 * 孤儿音频清理: 每日一次, 删除**没有任何未删除自制谱引用**且落盘超过 7 天的文件。
 * 内容寻址意味着多份谱面可能共用同一个文件, 所以删谱面时不能顺手删文件。
 */
export function startChartAudioCleanup(): void {
    const run = async () => {
        try {
            const referenced = await chartRepo.listReferencedAudioFiles();
            const names = await fs.readdir(config.chartAudioDir).catch(() => [] as string[]);
            const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
            let removed = 0;
            for (const name of names) {
                if (!AUDIO_NAME_RE.test(name) || referenced.has(name)) continue;
                const file = path.join(config.chartAudioDir, name);
                const stat = await fs.stat(file).catch(() => undefined);
                if (!stat || stat.mtimeMs > cutoff) continue;
                await fs.unlink(file).catch(() => undefined);
                removed++;
            }
            if (removed) logger('chart', `清理了 ${removed} 个没人引用的谱面音频`);
        } catch (e) {
            logger('chart', `谱面音频清理失败: ${describeError(e)}`, 'warn');
        }
    };
    void run();
    const timer = setInterval(() => void run(), 24 * 3600 * 1000);
    timer.unref?.();
}
