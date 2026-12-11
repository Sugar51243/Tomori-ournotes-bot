import { config } from '../config';
import type { Server } from '../features/types/Server';

/**
 * 上游公共接口的**规范化端点**（bdon.moe rankd 布局）。
 *
 * 全项目只在这里拼上游 URL —— 客户端（events/ranking/announcements/player）不再各写一份。
 * 「规范化」的含义：URL 形状固定为 bdon 的 `/api/v1/{server}/...`；实际请求由
 * `upstream/sources/chain` 按数据源链翻译成对应源的取数方式（haneoka 的 game records 等）。
 *
 * 新增上游端点时按这个顺序接入（详见 bot/doc/upstream.md）：
 *   ① 在这里加一个构造函数（规范化 URL）
 *   ② 在 sources/haneoka.ts 的探针里加 URL → 取数计划/响应转换
 *   ③ 客户端只 import 这里的函数，不拼字符串
 */

/** rankd 游戏数据的根：`{gameApiBase}/api/v1/{server}` */
export function rankdBase(server: Server): string {
    return `${config.gameApiBase}/api/v1/${server}`;
}

/** 公告列表 */
export function announcementsUrl(server: Server): string {
    return `${rankdBase(server)}/announcements`;
}

/** 公告详情 */
export function announcementUrl(server: Server, id: string): string {
    return `${announcementsUrl(server)}/${encodeURIComponent(id)}`;
}

/** 上游当前追踪的活动（活动结束后仍会挂着旧活动，阶段看 eventStatus） */
export function eventCurrentUrl(server: Server): string {
    return `${rankdBase(server)}/events/current`;
}

/** 单活动详情（含各挑战曲的最后取数时间） */
export function eventDetailUrl(server: Server, eventId: number): string {
    return `${rankdBase(server)}/events/${eventId}`;
}

/** 单挑战曲榜（活动期内） */
export function eventChallengeRankingUrl(server: Server, eventId: number, challengeMusicId: number): string {
    return `${eventDetailUrl(server, eventId)}/challenges/${challengeMusicId}/ranking`;
}

/** 单挑战曲榜的最新快照（haneoka 新增的 `.../latest`；与 `ranking` 同形，取数更轻） */
export function eventChallengeLatestUrl(server: Server, eventId: number, challengeMusicId: number): string {
    return `${eventDetailUrl(server, eventId)}/challenges/${challengeMusicId}/latest`;
}

/** 活动总分榜的最新快照（只有开放总分榜的活动有） */
export function eventTotalLatestUrl(server: Server, eventId: number): string {
    return `${eventDetailUrl(server, eventId)}/total/latest`;
}

/** 活动积分榜（只有开放积分榜的活动有） */
export function eventPointBoardUrl(server: Server, eventId: number): string {
    return `${eventDetailUrl(server, eventId)}/latest`;
}

/** 歌曲历史最高分榜 */
export function musicRankingUrl(server: Server, musicId: number): string {
    return `${rankdBase(server)}/music/${musicId}/ranking`;
}

/** moenotes 站点公开玩家档案（规范化形状；haneoka 会翻译成它的 game records 玩家端点） */
export function playerSiteUrl(server: Server, profileId: string): string {
    return `${config.moenotesSiteBase}/api/players/${server}/${encodeURIComponent(profileId)}`;
}
