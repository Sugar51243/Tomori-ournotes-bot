import { Router } from 'express';
import { h } from '../http/errorHandler';
import { ok } from '../utils/response';
import { optStr, pathId, reqInt, reqStr } from '../http/validate';
import { requireAuth } from '../auth/guard';
import { rateLimit, limits } from '../http/rateLimit';
import { AppError } from '../http/errors';
import { stripControlChars } from '../utils/text';
import { assertClean } from '../services/sensitiveWords';
import {
    buildPuzzleForumContent,
    normalizePuzzleImageUrl,
    PUZZLE_MAX_SIZE,
    PUZZLE_MIN_SIZE,
    validatePuzzleBoard,
} from '../services/puzzleLevel';
import * as puzzleRepo from '../db/repos/puzzleRepo';
import type { PuzzleLevelItem } from '../db/repos/puzzleRepo';
import * as forum from '../db/repos/forumRepo';
import * as notifications from '../db/repos/notificationRepo';

/**
 * 华容道关卡与论坛的联动接口。
 *  - 读: 游客可看(按关卡 ID 或帖子 ID 查)
 *  - 写: 发布关卡要登录, 会在论坛「华容道」板块生成一篇对应帖子
 */
export const puzzleRouter = Router();

function ms(v: Date | string | null | undefined): number | undefined {
    if (!v) return undefined;
    return v instanceof Date ? v.getTime() : new Date(v).getTime();
}

function parseBoardString(raw: string): number[] {
    try {
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return parsed.map(v => Number(v));
    } catch {
        return [];
    }
}

function toPuzzleJson(row: PuzzleLevelItem) {
    return {
        id: row.id,
        title: row.title,
        description: row.description,
        size: row.size,
        board: parseBoardString(row.board),
        imageUrl: row.imageUrl ?? undefined,
        postId: row.postId,
        author: {
            id: row.authorId,
            nickname: row.authorNickname,
            avatarUrl: row.authorAvatar ?? undefined,
            role: row.authorRole,
        },
        createdAt: ms(row.createdAt),
    };
}

puzzleRouter.get(
    '/by-post/:postId',
    h(async (req, res) => {
        const postId = pathId(req.params.postId, '帖子 ID');
        const row = await puzzleRepo.getByPostId(postId);
        ok(res, { level: row ? toPuzzleJson(row) : null });
    })
);

puzzleRouter.get(
    '/:id',
    h(async (req, res) => {
        const id = pathId(req.params.id, '关卡 ID');
        const row = await puzzleRepo.getById(id);
        if (!row) throw AppError.notFound('关卡不存在，或对应的帖子已被删除');
        ok(res, { level: toPuzzleJson(row) });
    })
);

puzzleRouter.post(
    '/',
    requireAuth,
    rateLimit(limits.puzzlePublish),
    h(async (req, res) => {
        const user = req.user!;
        const title = stripControlChars(reqStr(req.body, 'title', { max: 60, alias: '关卡标题' }));
        const description = stripControlChars(optStr(req.body, 'description', { max: 1000 }) ?? '');
        const size = reqInt(req.body, 'size', { min: PUZZLE_MIN_SIZE, max: PUZZLE_MAX_SIZE, alias: '关卡尺寸' });
        const board = validatePuzzleBoard(req.body?.board, size);
        const imageUrl = normalizePuzzleImageUrl(req.body?.imageUrl);

        assertClean(title, '关卡标题');
        if (description) assertClean(description, '关卡简介');

        const boardRow = await forum.getBoardBySlug('puzzle');
        if (!boardRow || boardRow.is_hidden) throw AppError.notFound('华容道板块暂未开放，无法发布');
        if (boardRow.is_locked) throw AppError.forbidden('华容道板块当前已锁定，无法发布');

        const forumContent = buildPuzzleForumContent({ title, size, description, imageUrl });
        const created = await puzzleRepo.createWithPost({
            authorId: user.id,
            boardId: Number(boardRow.id),
            postTitle: forumContent.title,
            postContent: forumContent.content,
            title,
            description,
            size,
            board: JSON.stringify(board),
            imageUrl,
        });

        // 简介里 @ 到的人要收到通知(与论坛发帖同一口径: 不阻塞、失败不影响发布)
        if (description) {
            void notifications
                .notifyForumActivity({
                    actorId: user.id,
                    postId: created.postId,
                    commentId: 0,
                    content: description,
                    replyToUserId: null,
                })
                .catch(() => undefined);
        }

        const row = await puzzleRepo.getById(created.id);
        if (!row) throw AppError.notFound('关卡发布失败，请稍后再试');
        ok(res, { level: toPuzzleJson(row), postId: created.postId }, 201);
    })
);
