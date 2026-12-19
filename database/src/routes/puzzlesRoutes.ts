import { reqStr, optStr, rawStr, reqInt } from '../http/validate';
import type { OpTable } from './opRouter';
import * as repo from '../db/repos/puzzles';

/** 华容道关卡模块(语义化操作; 校验与展示文案在 web 侧) */
export const puzzlesOps: OpTable = {
    createWithPost: async p =>
        repo.createWithPost({
            authorId: reqInt(p, 'authorId', { min: 1 }),
            boardId: reqInt(p, 'boardId', { min: 1 }),
            postTitle: rawStr(p, 'postTitle', { max: 120 }),
            postContent: rawStr(p, 'postContent'),
            title: rawStr(p, 'title', { max: 60 }),
            description: optStr(p, 'description', { max: 1000 }) ?? '',
            size: reqInt(p, 'size', { min: 3, max: 9 }),
            board: reqStr(p, 'board', { max: 512 }),
            imageUrl: optStr(p, 'imageUrl', { max: 512 }) ?? null,
        }),

    getById: async p => repo.getById(reqInt(p, 'id', { min: 1 })) ?? null,

    getByPostId: async p => repo.getByPostId(reqInt(p, 'postId', { min: 1 })) ?? null,
};
