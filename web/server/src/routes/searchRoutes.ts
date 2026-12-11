import { Router } from 'express';
import { h } from '../http/errorHandler';
import { ok } from '../utils/response';
import { optInt } from '../http/validate';
import { escapeLike, normalizeSearchQuery } from '../utils/text';
import { logger, describeError } from '../logger';
import * as forumRepo from '../db/repos/forumRepo';
import * as userRepo from '../db/repos/userRepo';
import * as friendRepo from '../db/repos/friendRepo';
import * as stationRepo from '../db/repos/stationRepo';
import { attachAccounts } from '../services/friendService';
import { toPostJson, toFriendJson, toRoomJson } from './serialize';

/**
 * 社区快速搜索: 一次查询同时搜帖子、用户、交友名片和车站, 分组返回。
 *
 * 每一路单独容错 —— Mongo 挂了不该让帖子搜索也一起失败。
 * 失败的分组会带上 failed 标记, 前端如实告诉用户"这部分没搜到", 而不是假装没有结果。
 */
export const searchRouter = Router();

interface Group<T> {
    type: string;
    label: string;
    items: T[];
    /** 这一路搜索本身出错了(与"没搜到"是两回事) */
    failed: boolean;
}

async function settle<T>(type: string, label: string, run: () => Promise<T[]>): Promise<Group<T>> {
    try {
        return { type, label, items: await run(), failed: false };
    } catch (e) {
        logger('search', `${label}搜索失败: ${describeError(e)}`, 'warn');
        return { type, label, items: [], failed: true };
    }
}

const SEARCH_TYPES = ['post', 'user', 'friend', 'station'] as const;

/**
 * `types=user,post` 这样的分组过滤。不带这个参数就照旧全搜（社区搜索页仍要一次搜完）。
 * 认不出来的值直接忽略；一个都没认出来时退回"全搜"，免得写成 `types=typo` 反而搜了个空。
 */
function readTypes(raw: unknown): Set<string> {
    const wanted = new Set<string>();
    for (const part of String(raw ?? '').split(',')) {
        const t = part.trim();
        if ((SEARCH_TYPES as readonly string[]).includes(t)) wanted.add(t);
    }
    return wanted.size ? wanted : new Set<string>(SEARCH_TYPES);
}

searchRouter.get(
    '/',
    h(async (req, res) => {
        const q = normalizeSearchQuery((req.query as Record<string, unknown>).q);
        const limit = optInt(req.query as Record<string, unknown>, 'limit', { min: 1, max: 20, def: 5 }) ?? 5;

        if (!q) {
            return ok(res, { query: '', total: 0, groups: [] });
        }

        // SQL 的 LIKE 用反斜杠转义(少了它, 用户输入一个 % 就能让搜索变成全表扫描)。
        // Mongo 正则的转义在 database/ 服务端统一做, 这里传原文 —— 双重转义会把
        // "a.b" 搜成字面量 "a\.b"。
        const like = `%${escapeLike(q)}%`;
        const pattern = q;
        const numeric = /^\d{1,9}$/.test(q) ? Number(q) : undefined;

        // 只要某些分组时（`@` 选人器只关心用户）就别去动另外几路：
        // 交友与车站走的是 Mongo，还各自要额外补齐账号信息，比 SQL 那两路贵得多；
        // 选人器是**每敲一个字**都要查的，白跑三路等于把开销放大三倍。
        // 写法上让"跳过"的那路直接返回空数组（而不是绕开 settle），
        // 分组的类型推断才不会被 unknown 冲掉；空分组照旧会被下面的 filter 去掉。
        const want = readTypes((req.query as Record<string, unknown>).types);
        const runIf = <T,>(on: boolean, run: () => Promise<T[]>): Promise<T[]> => (on ? run() : Promise.resolve([]));

        const [posts, users, friends, stations] = await Promise.all([
            settle('post', '帖子', () => runIf(want.has('post'), () => forumRepo.searchPosts({ like, limit, viewerId: req.user?.id }))),
            settle('user', '用户', () => runIf(want.has('user'), () => userRepo.searchUsers({ like, limit }))),
            settle('friend', '交友名片', () => runIf(want.has('friend'), () => friendRepo.searchFriends(pattern, limit))),
            settle('station', '车站', () => runIf(want.has('station'), () => stationRepo.searchStations(pattern, numeric, limit))),
        ]);

        // 交友名片要补上站点账号信息(头像/昵称); 这一步失败不影响其它分组
        const friendItems = await attachAccounts(friends.items.map(toFriendJson)).catch(() => []);

        const groups = [
            { ...posts, items: posts.items.map(toPostJson) },
            { ...users, items: users.items.map(r => userRepo.toPublicUser(r)) },
            { ...friends, items: friendItems },
            {
                ...stations,
                items: stations.items.map(d =>
                    toRoomJson({
                        number: Number(d.number),
                        rawMessage: d.rawMessage,
                        source: d.source,
                        userId: d.userId,
                        userName: d.userName,
                        time: d.time,
                        avatarUrl: d.avatarUrl,
                    })
                ),
            },
        ].filter(g => g.items.length > 0 || g.failed);

        ok(res, {
            query: q,
            total: groups.reduce((n, g) => n + g.items.length, 0),
            /** 有分组出错时前端要提示"结果可能不完整" */
            partial: groups.some(g => g.failed),
            groups,
        });
    })
);
