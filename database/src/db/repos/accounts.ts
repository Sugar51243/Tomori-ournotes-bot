import { RowDataPacket } from 'mysql2/promise';
import { query, queryOne, execute, withTransaction } from '../mysql';
import { AppError } from '../../http/errors';
import type { Server } from '../../constants';

/**
 * 账号包导入记录的读写(SQL 原样搬自 web/server/src/db/repos/gameAccountRepo.ts)。
 * 与 charts 同一套脾气:
 *  - 删除是软删(deleted_at), 所有查询都带 `deleted_at IS NULL`;
 *  - **列表不拉明细**(cards_data/items_data/songs_data 加起来可能几百 KB),
 *    列表只读 stats; 明细只在 getRow 里取。
 */

/** 明细字段名 ↔ 类别 */
const DETAIL_COLUMN = {
    cards: 'cards_data',
    items: 'items_data',
    songs: 'songs_data',
} as const;

export type AccountCategory = keyof typeof DETAIL_COLUMN;

/** 列表用的列(不含明细大字段) */
const SUMMARY_COLUMNS = `id, user_id, game_uid, server, package_id, player_name, label, player_id,
    show_cards, show_items, show_songs, tgw_card_rank, master_version, schema_ver, stats, created_at, updated_at, deleted_at`;

export async function listByUser(userId: number): Promise<RowDataPacket[]> {
    return query(
        `SELECT ${SUMMARY_COLUMNS} FROM web_game_accounts
         WHERE user_id = ? AND deleted_at IS NULL
         ORDER BY updated_at DESC, id DESC`,
        [userId]
    );
}

export async function getRow(id: number): Promise<RowDataPacket | undefined> {
    return queryOne('SELECT * FROM web_game_accounts WHERE id = ? AND deleted_at IS NULL', [id]);
}

/** 只取某一个类别的明细列(公开下发时服务端按可见性挑列, 避免把隐藏的类别一起读出来) */
export async function getDetailCategory(id: number, category: AccountCategory): Promise<unknown> {
    const column = DETAIL_COLUMN[category];
    const row = await queryOne<Record<string, unknown>>(
        `SELECT ${column} AS data FROM web_game_accounts WHERE id = ? AND deleted_at IS NULL`,
        [id]
    );
    return row === undefined ? { found: false } : { found: true, data: row.data ?? null };
}

/**
 * 按玩家公开 ID(+服)找账号包(bot 侧用)。
 * 同一玩家 ID 理论上可能被多个用户各导了一份, 取**最近更新**的一条。
 */
export async function findByPlayerId(playerId: string, server: Server): Promise<RowDataPacket | undefined> {
    return queryOne(
        `SELECT ${SUMMARY_COLUMNS} FROM web_game_accounts
         WHERE player_id = ? AND server = ? AND deleted_at IS NULL
         ORDER BY updated_at DESC, id DESC LIMIT 1`,
        [playerId, server]
    );
}

export async function countByUser(userId: number): Promise<number> {
    const rows = await query<Array<{ n: number }>>(
        'SELECT COUNT(*) AS n FROM web_game_accounts WHERE user_id = ? AND deleted_at IS NULL',
        [userId]
    );
    return Number(rows[0]?.n ?? 0);
}

export interface UpsertInput {
    userId: number;
    gameUid: string | null;
    server: Server;
    packageId: string;
    playerName: string;
    masterVersion: string | null;
    /** 不传 = 保留现有值（新行用默认值 1） */
    tgwCardRank?: number;
    stats: unknown;
    cards: unknown;
    items: unknown;
    songs: unknown;
}

/** 写入一条导入记录(同一 user+game_uid+server 覆盖; 同时复活被软删的行)。 */
export async function upsert(input: UpsertInput): Promise<{ id: number; created: boolean }> {
    const args = [
        input.userId,
        input.gameUid,
        input.server,
        input.packageId,
        input.playerName,
        input.masterVersion,
        // 插入时 NULL → 默认 1；覆盖时 NULL → 保留已有值（见下面的 COALESCE）
        input.tgwCardRank ?? null,
        JSON.stringify(input.stats),
        JSON.stringify(input.cards),
        JSON.stringify(input.items),
        JSON.stringify(input.songs),
        input.tgwCardRank ?? null,
    ];

    // game_uid 为 NULL 时唯一键不生效(MySQL 里 NULL != NULL), 所以「无 UID 的包」
    // 每次导入都会新增一行 —— 这是有意的: 它们之间没有可判定的同一性。
    //
    // `id = LAST_INSERT_ID(id)` 是 MySQL 的固定写法: 命中重复键时把 insertId 掰成
    // 已存在那一行的 id, 于是插入和更新都能从同一个地方拿到 id。
    const res = await execute(
        `INSERT INTO web_game_accounts
             (user_id, game_uid, server, package_id, player_name, master_version,
              tgw_card_rank, stats, cards_data, items_data, songs_data)
         VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, 1), ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
             id             = LAST_INSERT_ID(id),
             package_id     = VALUES(package_id),
             player_name    = VALUES(player_name),
             master_version = VALUES(master_version),
             tgw_card_rank  = COALESCE(?, tgw_card_rank),
             stats          = VALUES(stats),
             cards_data     = VALUES(cards_data),
             items_data     = VALUES(items_data),
             songs_data     = VALUES(songs_data),
             deleted_at     = NULL`,
        args
    );

    // ON DUPLICATE KEY UPDATE 下 affectedRows: 1 = 新插入, 2 = 覆盖了已有行
    return { id: Number(res.insertId), created: res.affectedRows === 1 };
}

/** 改服务器时被并入的另一条记录(供调用方提示用户) */
export interface MergeInfo {
    /** 被并入的那条记录的备注名(没备注就是空串) */
    label: string;
    /** 被并入的那条记录原本在哪个服 */
    server: Server;
}

/**
 * 改可见性开关 / 备注名 / 服务器。
 *
 * 不带 server 时就是一条 UPDATE(DeckBuilder 每次计算都会打这条热路径, 不加料)。
 *
 * **带 server 时要先合并**: 唯一键是 (user_id, game_uid, server), 而同一个 game_uid
 * 只可能属于一个服 —— 目标 (user_id, game_uid, 新服) 若已被另一条记录占着, 那条与
 * 这条其实是同一个账号。以正在改的这条为准: 另一条直接删掉, 本条还空着的设置
 * (备注 / 玩家 ID / TGW / 可见性) 从它继承过来。少这一步, UPDATE 会撞唯一键、
 * 报成「数据库不可用」—— 用户遇到的「那条记录改不回原来的服」就是这么来的。
 *
 * 注意占位的也可能是**已软删**的行: 软删只是不展示, 不释放唯一键(当初就是为了让
 * 重导入能复活它)。所以这里也一并清掉 —— 用户既然把它删了, 再把它指回来就是弃用。
 */
export async function updateVisibility(
    id: number,
    fields: { showCards?: boolean; showItems?: boolean; showSongs?: boolean; label?: string; server?: Server; tgwCardRank?: number; playerId?: string | null }
): Promise<{ merged: MergeInfo | null }> {
    const sets: string[] = [];
    const args: unknown[] = [];
    if (fields.showCards !== undefined) {
        sets.push('show_cards = ?');
        args.push(fields.showCards ? 1 : 0);
    }
    if (fields.showItems !== undefined) {
        sets.push('show_items = ?');
        args.push(fields.showItems ? 1 : 0);
    }
    if (fields.showSongs !== undefined) {
        sets.push('show_songs = ?');
        args.push(fields.showSongs ? 1 : 0);
    }
    if (fields.label !== undefined) {
        sets.push('label = ?');
        args.push(fields.label);
    }
    if (fields.server !== undefined) {
        sets.push('server = ?');
        args.push(fields.server);
    }
    if (fields.tgwCardRank !== undefined) {
        sets.push('tgw_card_rank = ?');
        args.push(fields.tgwCardRank);
    }
    if (fields.playerId !== undefined) {
        sets.push('player_id = ?');
        args.push(fields.playerId);
    }
    if (!sets.length) return { merged: null };

    if (fields.server === undefined) {
        await execute(`UPDATE web_game_accounts SET ${sets.join(', ')} WHERE id = ?`, [...args, id]);
        return { merged: null };
    }

    // ---------------- 改服务器: 与占着目标键的那条合并 ----------------
    const target = fields.server;
    try {
        return await withTransaction(async conn => {
            const [ownRows] = await conn.query<RowDataPacket[]>(
                `SELECT user_id, game_uid, label, player_id, tgw_card_rank, show_cards, show_items, show_songs
                 FROM web_game_accounts WHERE id = ? FOR UPDATE`,
                [id]
            );
            const own = ownRows[0];
            // game_uid 为 NULL 的行不参与唯一键(NULL != NULL), 不可能撞; 不存在的 id 让 UPDATE 自己空转
            if (!own || own.game_uid === null) {
                await conn.query(`UPDATE web_game_accounts SET ${sets.join(', ')} WHERE id = ?`, [...args, id]);
                return { merged: null };
            }

            const [occupants] = await conn.query<RowDataPacket[]>(
                `SELECT id, server, label, player_id, tgw_card_rank, show_cards, show_items, show_songs
                 FROM web_game_accounts
                 WHERE user_id = ? AND game_uid = ? AND server = ? AND id <> ?
                 ORDER BY id LIMIT 1 FOR UPDATE`,
                [own.user_id, own.game_uid, target, id]
            );
            const occupant = occupants[0];
            if (!occupant) {
                await conn.query(`UPDATE web_game_accounts SET ${sets.join(', ')} WHERE id = ?`, [...args, id]);
                return { merged: null };
            }

            // 本条没设置过的字段才继承; 可见性是隐私开关, 只往保守方向并(任一条关掉就是关掉)
            const inherit: Array<[set: string, value: unknown]> = [];
            if (fields.label === undefined && !own.label && occupant.label) inherit.push(['label = ?', occupant.label]);
            if (fields.playerId === undefined && !own.player_id && occupant.player_id) inherit.push(['player_id = ?', occupant.player_id]);
            // TGW 的「空」是 1(没订阅/没填), 对方填过更高的就带过来
            if (fields.tgwCardRank === undefined && Number(own.tgw_card_rank ?? 1) <= 1 && Number(occupant.tgw_card_rank ?? 1) > 1) {
                inherit.push(['tgw_card_rank = ?', Number(occupant.tgw_card_rank)]);
            }
            const visFlags = [
                ['show_cards', 'showCards'],
                ['show_items', 'showItems'],
                ['show_songs', 'showSongs'],
            ] as const;
            for (const [column, key] of visFlags) {
                if (fields[key] === undefined && own[column] && !occupant[column]) inherit.push([`${column} = ?`, 0]);
            }

            await conn.query('DELETE FROM web_game_accounts WHERE id = ?', [occupant.id]);
            const allSets = [...sets, ...inherit.map(([set]) => set)];
            await conn.query(`UPDATE web_game_accounts SET ${allSets.join(', ')} WHERE id = ?`, [
                ...args,
                ...inherit.map(([, value]) => value),
                id,
            ]);
            return { merged: { label: String(occupant.label ?? ''), server: occupant.server as Server } };
        });
    } catch (e) {
        // 兜底(并发: 事务之间又插进来一条同键记录)。这是数据冲突, 不是数据库不可用
        if ((e as { code?: string }).code === 'ER_DUP_ENTRY') {
            throw AppError.conflict('该账号在目标服务器上已有另一条记录，请刷新页面后重试');
        }
        throw e;
    }
}

/**
 * 覆盖明细与汇总（用户在网页编辑器里手改卡库/道具用）。
 *
 * 与 updateVisibility 分开是有意的：那边是 DeckBuilder 每次计算都会打的小字段热路径，
 * 这里是「整块 JSON 重写」。只写显式传入的列 —— songs_data 与三个可见性开关一概不动，
 * 免得编辑卡库顺手把成绩或隐私开关带没了。updated_at 有 ON UPDATE，自动翻新，
 * 客户端按 updatedAt 做的缓存（deckDataCache 的 record/<id>/<updatedAt>）随之失效。
 */
export async function updateData(
    id: number,
    input: { stats: unknown; cards?: unknown; items?: unknown; playerName?: string }
): Promise<void> {
    const sets: string[] = ['stats = ?'];
    const args: unknown[] = [JSON.stringify(input.stats)];
    if (input.cards !== undefined) {
        sets.push('cards_data = ?');
        args.push(input.cards === null ? null : JSON.stringify(input.cards));
    }
    if (input.items !== undefined) {
        sets.push('items_data = ?');
        args.push(input.items === null ? null : JSON.stringify(input.items));
    }
    if (input.playerName !== undefined) {
        sets.push('player_name = ?');
        args.push(input.playerName);
    }
    args.push(id);
    await execute(`UPDATE web_game_accounts SET ${sets.join(', ')} WHERE id = ?`, args);
}

export async function softDelete(id: number): Promise<boolean> {
    const res = await execute('UPDATE web_game_accounts SET deleted_at = CURRENT_TIMESTAMP(3) WHERE id = ? AND deleted_at IS NULL', [id]);
    return res.affectedRows > 0;
}
