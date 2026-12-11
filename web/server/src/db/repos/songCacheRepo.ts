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

export async function putCachedTitles(server: Server, entries: Array<{ songId: number; title: string }>): Promise<void> {
    if (!entries.length) return;
    await apiCall('songCache', 'putCachedTitles', { server, entries });
}
