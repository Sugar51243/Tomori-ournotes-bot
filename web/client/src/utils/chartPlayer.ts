import { officialAudioUrl } from '@/api/chart';
import type { ChartDifficulty, SongSummary } from '@/types/chart';
import type { PlayerTrack } from '@/stores/musicPlayer';

/**
 * 谱面区块 → 底部音频播放器的曲目构造。
 * 音频按曲目定位，同一首歌只用清单里一个难度（优先当前难度，否则该服收录的第一个）。
 */
export function audioDifficultyOf(song: SongSummary, preferred?: ChartDifficulty): ChartDifficulty | null {
    if (preferred && song.difficulties.some(d => d.key === preferred)) return preferred;
    return song.difficulties[0]?.key ?? null;
}

export function officialTrackOf(song: SongSummary, preferred?: ChartDifficulty): PlayerTrack | null {
    const difficulty = audioDifficultyOf(song, preferred);
    if (!difficulty) return null;
    return {
        id: `official:${song.musicId}`,
        title: song.title,
        bandName: song.bandName,
        jacketUrl: song.jacketUrl,
        audioUrl: officialAudioUrl(song.musicId, difficulty),
        downloadUrl: officialAudioUrl(song.musicId, difficulty, { download: true }),
    };
}
