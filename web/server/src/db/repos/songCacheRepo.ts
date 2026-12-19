import type { Server } from '../../constants';
import { apiCall } from '../apiClient';

/**
 * 曲名缓存 —— SQL 已搬去 database/ 项目。榜线页的图例要显示曲名, 而 bot 唯一能
 * 返回曲名的 JSON 端点是 /songChartData(它顺带会拉整份谱面, 不算轻),
 * 所以拉一次就落表, 30 天内不再问。
 */

export async function getCachedTitle(songId: number, server: Server): Promise<string | undefined> {
    const { title } = await apiCall<{ title: string | null }>('songCache', 'getCachedTitle', { songId, server });
    return title ?? undefined;
}

/** 一次取多首的缓存曲名（找不回的就不在返回的 Map 里；按每次最多 100 个分批） */
export async function getCachedTitles(songIds: number[], server: Server): Promise<Map<number, string>> {
    const out = new Map<number, string>();
    for (let i = 0; i < songIds.length; i += 100) {
        const chunk = songIds.slice(i, i + 100);
        if (!chunk.length) continue;
        const rows = await apiCall<Array<{ songId: number; title: string }>>('songCache', 'getCachedTitles', {
            songIds: chunk,
            server,
        });
        for (const r of rows) {
            if (r?.title) out.set(Number(r.songId), r.title);
        }
    }
    return out;
}

export async function putCachedTitles(server: Server, entries: Array<{ songId: number; title: string }>): Promise<void> {
    if (!entries.length) return;
    await apiCall('songCache', 'putCachedTitles', { server, entries });
}
