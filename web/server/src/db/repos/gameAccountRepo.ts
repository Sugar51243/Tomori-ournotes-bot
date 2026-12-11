import type { GameAccountRow } from '../../types/models';
import type { GameAccountCategory, GameAccountStats, GameAccountSummary } from '../../types/gameAccount';
import type { Server } from '../../constants';
import { apiCall } from '../apiClient';

/**
 * 账号包导入记录的读写 —— SQL 已搬去 database/ 项目, 这里只发语义化请求 + 做
 * JSON 列解析与摘要翻译。与 chartRepo 同一套脾气:
 *  - 删除是软删(deleted_at), 所有查询都带 `deleted_at IS NULL`;
 *  - **列表不拉明细**, 列表只读 stats; 明细只在 getRow 里取。
 */

/** 一行的 JSON 列在传输后可能是对象也可能是字符串, 两种都接住 */
export function parseJson<T>(v: unknown, fallback: T): T {
    if (v === null || v === undefined) return fallback;
    if (typeof v === 'string') {
        try {
            return JSON.parse(v) as T;
        } catch {
            return fallback;
        }
    }
    return v as T;
}

export function toSummary(row: GameAccountRow): GameAccountSummary {
    const stats = parseJson<GameAccountStats | null>(row.stats, null);
    const visible: Record<GameAccountCategory, boolean> = {
        cards: Number(row.show_cards) === 1,
        items: Number(row.show_items) === 1,
        songs: Number(row.show_songs) === 1,
    };
    // 隐藏的类别连汇总都不下发 —— 否则计数本身就把隐私漏了
    const visibleStats: Partial<GameAccountStats> = {};
    if (stats) {
        if (visible.cards) visibleStats.cards = stats.cards;
        if (visible.items) visibleStats.items = stats.items;
        if (visible.songs) visibleStats.songs = stats.songs;
    }
    return {
        id: Number(row.id),
        label: row.label,
        playerName: row.player_name,
        gameUid: row.game_uid,
        playerId: row.player_id ?? undefined,
        server: row.server as Server,
        packageId: row.package_id,
        masterVersion: row.master_version,
        tgwCardRank: Number(row.tgw_card_rank ?? 1),
        updatedAt: row.updated_at ? new Date(row.updated_at).getTime() : 0,
        visible,
        stats: visibleStats,
    };
}

export async function listByUser(userId: number): Promise<GameAccountRow[]> {
    return apiCall<GameAccountRow[]>('accounts', 'listByUser', { userId });
}

export async function getRow(id: number): Promise<GameAccountRow | undefined> {
    return (await apiCall<GameAccountRow | null>('accounts', 'getRow', { id })) ?? undefined;
}

/** 只取某一个类别的明细 —— 公开下发时服务端按可见性挑列, 避免把隐藏的类别一起读出来 */
export async function getDetailCategory(
    id: number,
    category: GameAccountCategory
): Promise<Record<string, unknown> | null | undefined> {
    const res = await apiCall<{ found: boolean; data?: unknown }>('accounts', 'getDetailCategory', { id, category });
    if (!res.found) return undefined;
    return parseJson<Record<string, unknown> | null>(res.data, null);
}

/**
 * 按玩家公开 ID(+服)找账号包(bot 侧用)。
 * 同一玩家 ID 理论上可能被多个用户各导了一份, 取**最近更新**的一条。
 */
export async function findByPlayerId(playerId: string, server: Server): Promise<GameAccountRow | undefined> {
    return (await apiCall<GameAccountRow | null>('accounts', 'findByPlayerId', { playerId, server })) ?? undefined;
}

export async function countByUser(userId: number): Promise<number> {
    return apiCall<number>('accounts', 'countByUser', { userId });
}

export interface UpsertInput {
    userId: number;
    gameUid: string | null;
    server: Server;
    packageId: string;
    playerName: string;
    masterVersion: string | null;
    /** 不传 = 保留现有值（新行用数据库默认值 1） */
    tgwCardRank?: number;
    stats: GameAccountStats;
    cards: unknown;
    items: unknown;
    songs: unknown;
}

/** 写入一条导入记录(同一 user+game_uid+server 覆盖; 同时复活被软删的行)。 */
export async function upsert(input: UpsertInput): Promise<{ id: number; created: boolean }> {
    return apiCall<{ id: number; created: boolean }>('accounts', 'upsert', { ...input });
}

/** 改服务器时被合并掉的那条记录(与 database 的 MergeInfo 同形) */
export interface AccountMergeInfo {
    /** 被并入的那条记录的备注名(没备注就是空串) */
    label: string;
    /** 被并入的那条记录原本在哪个服 */
    server: Server;
}

/**
 * 改可见性开关 / 备注名 / 服务器。
 *
 * 带 `server` 时是「合并」语义: 同一个游戏账号只可能在一个服上, 所以同账号同服的
 * 另一条记录(含已软删的)会和这条并成一条 —— 由正在改的这条胜出, 见 database 侧
 * accounts.updateVisibility。返回的 merged 非空时要告诉用户另一条被并掉了。
 */
export async function updateVisibility(
    id: number,
    fields: { showCards?: boolean; showItems?: boolean; showSongs?: boolean; label?: string; server?: Server; tgwCardRank?: number; playerId?: string | null }
): Promise<{ merged: AccountMergeInfo | null }> {
    const payload: Record<string, unknown> = { id };
    for (const [k, v] of Object.entries(fields)) if (v !== undefined) payload[k] = v;
    if (Object.keys(payload).length === 1) return { merged: null };
    const res = await apiCall<{ ok: true; merged?: AccountMergeInfo | null }>('accounts', 'updateVisibility', payload);
    return { merged: res.merged ?? null };
}

export async function softDelete(id: number): Promise<boolean> {
    const { deleted } = await apiCall<{ deleted: boolean }>('accounts', 'softDelete', { id });
    return deleted;
}

/**
 * 覆盖明细与汇总（编辑器保存用）。只写显式传入的列 —— songs_data 与可见性开关绝不碰。
 * 与 updateVisibility 分开：那是 DeckBuilder 每次计算都会打的小字段热路径。
 */
export async function updateData(
    id: number,
    input: { stats: GameAccountStats; cards?: unknown; items?: unknown; playerName?: string }
): Promise<void> {
    const payload: Record<string, unknown> = { id, stats: input.stats };
    if (input.cards !== undefined) payload.cards = input.cards;
    if (input.items !== undefined) payload.items = input.items;
    if (input.playerName !== undefined) payload.playerName = input.playerName;
    await apiCall('accounts', 'updateData', payload);
}
