import { RowDataPacket } from 'mysql2/promise';
import { queryOne, withTransaction } from '../mysql';

/**
 * 华容道关卡读写(与论坛帖子一一对应)。
 *
 * 帖子本体仍走 web_forum_posts: 评论/点赞/软删/列表统计都沿用论坛那一套;
 * 这里只保存关卡数据与 post_id 的绑定。查询都 JOIN 帖子并要求 status = 1 ——
 * 帖子被删后关卡自动不可玩, 旧链接不会复活。
 *
 * 行 -> 视图模型的字段翻译留在 web 侧。
 */

const SELECT_COLUMNS = `l.id, l.author_id AS authorId, l.title, l.description, l.size, l.board,
    l.image_url AS imageUrl, l.post_id AS postId, l.created_at AS createdAt,
    u.nickname AS authorNickname, u.avatar_url AS authorAvatar, u.role AS authorRole`;

const FROM_PLAYABLE = `FROM web_puzzle_levels l
    JOIN web_forum_posts p ON p.id = l.post_id AND p.status = 1
    JOIN web_users u ON u.id = l.author_id`;

export async function getById(id: number): Promise<RowDataPacket | undefined> {
    return queryOne(`SELECT ${SELECT_COLUMNS} ${FROM_PLAYABLE} WHERE l.id = ? AND l.deleted_at IS NULL`, [id]);
}

export async function getByPostId(postId: number): Promise<RowDataPacket | undefined> {
    return queryOne(`SELECT ${SELECT_COLUMNS} ${FROM_PLAYABLE} WHERE l.post_id = ? AND l.deleted_at IS NULL`, [postId]);
}

export interface CreatePuzzleInput {
    authorId: number;
    boardId: number;
    postTitle: string;
    /** 帖子正文模板; 里面的 `{{levelId}}` 会在拿到关卡 ID 后替换成真实链接 */
    postContent: string;
    title: string;
    description: string;
    size: number;
    /** JSON 数组字符串 */
    board: string;
    imageUrl: string | null;
}

/**
 * 发布关卡: 同一个事务里建关卡行 + 论坛帖 + 回填 post_id。
 * 任何一步失败都整体回滚, 不会留下没有帖子的孤儿关卡或没有关卡的帖子。
 */
export async function createWithPost(input: CreatePuzzleInput): Promise<{ id: number; postId: number }> {
    return withTransaction(async conn => {
        const [insLevel] = await conn.query(
            `INSERT INTO web_puzzle_levels (author_id, title, description, size, board, image_url, post_id)
             VALUES (?, ?, ?, ?, ?, ?, NULL)`,
            [input.authorId, input.title, input.description, input.size, input.board, input.imageUrl]
        );
        const levelId = (insLevel as { insertId: number }).insertId;

        const content = input.postContent.replaceAll('{{levelId}}', String(levelId));
        const [insPost] = await conn.query(
            `INSERT INTO web_forum_posts (board_id, author_id, title, content, last_activity_at)
             VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP(3))`,
            [input.boardId, input.authorId, input.postTitle, content]
        );
        const postId = (insPost as { insertId: number }).insertId;

        await conn.query('UPDATE web_puzzle_levels SET post_id = ? WHERE id = ?', [postId, levelId]);
        return { id: levelId, postId };
    });
}
