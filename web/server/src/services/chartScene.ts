import { config } from '../config';
import { AppError } from '../http/errors';
import { getSong, listSongs, type SongSummary } from '../upstream/masterData';
import type { ChartDifficulty } from '../upstream/chartSource';
import type { Server } from '../constants';

/**
 * 「自带音源」谱面的场景模板解析。
 *
 * 网页播放清单 (`services/chartManifest.ts`) 是从官方 bundle 派生的: 场景、角色、音效、
 * 素材都跟着某首官方歌走, 只有音符与音源能被替换。所以不绑定官方曲目的谱面**也必须**
 * 指一首官方歌 —— 但它只是「场景模板」, 不再决定曲名与音源。
 *
 * 硬约束: 清单是按 (musicId, difficulty) 取的, 模板必须含所选难度。
 * 与其拿别的难度的清单去顶替(玩家看到的时间轴会和难度元数据对不上), 不如换一首模板。
 */
export async function resolveSceneTemplate(server: Server, difficulty: ChartDifficulty): Promise<SongSummary | undefined> {
    for (const musicId of config.chartSceneTemplateIds) {
        const song = await getSong(server, musicId);
        if (song && hasDifficulty(song, difficulty)) return song;
    }
    // 配置的模板在这个服没有/缺这个难度: 退而取该服第一首含该难度的歌
    const songs = await listSongs(server);
    return songs.find(s => hasDifficulty(s, difficulty));
}

/** 给调用方用: 解析不到就抛, 错误信息能直接显示给作者 */
export async function requireSceneTemplate(server: Server, difficulty: ChartDifficulty): Promise<SongSummary> {
    const song = await resolveSceneTemplate(server, difficulty);
    if (!song) throw AppError.validation('暂时找不到可用的预览场景模板，请稍后再试');
    return song;
}

export function hasDifficulty(song: SongSummary, difficulty: ChartDifficulty): boolean {
    return song.difficulties.some(d => d.key === difficulty);
}
