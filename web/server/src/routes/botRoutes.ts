import { timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import { config } from '../config';
import { h } from '../http/errorHandler';
import { AppError } from '../http/errors';
import { ok } from '../utils/response';
import { pathId } from '../http/validate';
import { limits, rateLimit } from '../http/rateLimit';
import { normalizeServer } from '../constants';
import * as repo from '../db/repos/gameAccountRepo';
import { consumeCode } from '../db/repos/bindRepo';
import { isGameAccountCategory } from '../types/gameAccount';

/**
 * 给 bot（QQ 机器人）用的账号包查询与绑定码兑换接口 —— 两个项目**以 HTTP API 交接**，
 * bot 不直连本站的库。
 *
 * 鉴权: 头 `X-Bot-Token` 与 `WEB_BOT_TOKEN` 比对(定时安全)。未配置该环境变量时整段
 * 视为未启用, 一律 404 —— 与「没这条路由」同观感, 不给未启用的部署留探测面。
 *
 * 隐私: **不放行任何隐藏分类**（包括账号本人发起的请求都不存在"本人"概念 ——
 * bot 请求是匿名视角）。show_cards/show_items/show_songs 关掉的类别在这里一视同仁地 404，
 * 与公开端点（routes/gameAccountRoutes.ts 的 GET /:id）同一套判定。
 * 绑定码只证明归属, 不携带读取权限。
 */

export const botRouter = Router();

/** 提交的 token 是否匹配(定时安全比较; 长度不等直接拒绝, 长度本身不是秘密) */
function tokenMatches(provided: string): boolean {
    const expected = config.botApiToken;
    if (!expected || !provided) return false;
    const a = Buffer.from(provided);
    const b = Buffer.from(expected);
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
}

botRouter.use((req, res, next) => {
    if (!config.botApiToken) {
        res.status(404).send({ ok: false, error: { code: 'NOT_FOUND', message: '接口不存在' } });
        return;
    }
    const provided = req.get('x-bot-token') ?? '';
    if (!tokenMatches(provided)) {
        next(new AppError('UNAUTHENTICATED', 'bot 令牌不正确'));
        return;
    }
    next();
});

const botLimit = rateLimit(limits.bot);

/** 通关状态刻度(与 gameAccountService 的推断值一致: 10 完成 / 20 FC / 30 AP) */
const STATUS_CLEARED = 10;
const STATUS_FC = 20;
const STATUS_AP = 30;

export interface SongStatusSummary {
    /** 有记录的歌数(与 stats.songs.total 同口径: 全曲最高分或任一难度有分) */
    total: number;
    /** 任一难度"完成"(状态≥10)的歌数 —— 参考站的刻度为推断值, 出图会注明 */
    lc: number;
    fc: number;
    ap: number;
    /** 分难度(easy/normal/hard/expert)的 有记录/完成/FC/AP(按 歌曲×难度 计) */
    byDifficulty: Array<{ played: number; lc: number; fc: number; ap: number }>;
}

/**
 * 由 songs_data 现算完成状态汇总。只在歌曲**公开**时调用 —— 计数本身也是隐私。
 * 明细形状见 web/client/src/accountPackage/analyze.ts:
 * results = [musicId, highScore, [[diffScore, clearedStatusRaw] x4]]
 */
export function summarizeSongStatus(songsData: Record<string, unknown> | null | undefined): SongStatusSummary {
    const empty: SongStatusSummary = {
        total: 0, lc: 0, fc: 0, ap: 0,
        byDifficulty: [0, 1, 2, 3].map(() => ({ played: 0, lc: 0, fc: 0, ap: 0 }))
    };
    const results = songsData?.results;
    if (!Array.isArray(results)) return empty;

    const out = empty;
    for (const entry of results) {
        if (!Array.isArray(entry) || entry.length < 3) continue;
        const highScore = Number(entry[1]) || 0;
        const per = Array.isArray(entry[2]) ? entry[2] as unknown[] : [];
        let songPlayed = highScore > 0;
        let songLc = false, songFc = false, songAp = false;
        for (let d = 0; d < 4 && d < per.length; d++) {
            const cell = per[d];
            if (!Array.isArray(cell)) continue;
            const score = Number(cell[0]) || 0;
            const status = Number(cell[1]) || 0;
            if (score <= 0 && status <= 0) continue;
            songPlayed = true;
            const bucket = out.byDifficulty[d];
            bucket.played += 1;
            if (status >= STATUS_CLEARED) { bucket.lc += 1; songLc = true; }
            if (status >= STATUS_FC) { bucket.fc += 1; songFc = true; }
            if (status >= STATUS_AP) { bucket.ap += 1; songAp = true; }
        }
        if (!songPlayed) continue;
        out.total += 1;
        if (songLc) out.lc += 1;
        if (songFc) out.fc += 1;
        if (songAp) out.ap += 1;
    }
    return out;
}

// ---------------------------------------------------------------- 账号包查询

/**
 * GET /accounts/lookup?playerId=&server=
 *
 * 按玩家公开 ID(+服) 找账号包 —— bot 的「查玩家/b25/组卡」入口。
 * 返回摘要(含按公开开关过滤后的 stats) + 歌曲完成状态(仅歌曲公开时)。
 */
botRouter.get(
    '/accounts/lookup',
    botLimit,
    h(async (req, res) => {
        const playerId = String(req.query.playerId ?? '').trim();
        if (!/^\d{1,15}$/.test(playerId)) throw AppError.validation('playerId 必须是 1~15 位数字');
        const server = normalizeServer(req.query.server);
        if (!server) throw AppError.validation('server 取值不正确');

        const row = await repo.findByPlayerId(playerId, server);
        if (!row) throw AppError.notFound('没有找到该玩家在网页上导入的账号包');

        const summary = repo.toSummary(row);
        const songStatus = summary.visible.songs
            ? summarizeSongStatus(await repo.getDetailCategory(Number(row.id), 'songs'))
            : undefined;
        ok(res, { account: summary, songStatus });
    })
);

/**
 * GET /accounts/:id/data?category=cards|items|songs
 *
 * 分类明细。隐藏的分类一律 404(无"本人放行" —— bot 请求不携带用户身份)。
 */
botRouter.get(
    '/accounts/:id/data',
    botLimit,
    h(async (req, res) => {
        const id = pathId(req.params.id, '记录 ID');
        const row = await repo.getRow(id);
        if (!row) throw AppError.notFound('记录不存在');

        const categoryRaw = req.query.category;
        if (!isGameAccountCategory(categoryRaw)) throw AppError.validation('category 必须是 cards / items / songs');
        const category = categoryRaw;

        const visible = category === 'cards' ? row.show_cards : category === 'items' ? row.show_items : row.show_songs;
        if (Number(visible) !== 1) throw AppError.notFound('该内容未公开');

        const data = await repo.getDetailCategory(id, category);
        ok(res, { account: repo.toSummary(row), category, data: data ?? null });
    })
);

// ---------------------------------------------------------------- 绑定码兑换

/**
 * POST /bind { code } —— 兑换绑定码 → 账号身份(不返回任何特权令牌)。
 * bot 侧拿它存「QQ ↔ 该账号」的绑定; 之后所有展示仍走公开可见性。
 */
botRouter.post(
    '/bind',
    botLimit,
    h(async (req, res) => {
        const code = String((req.body as Record<string, unknown> | undefined)?.code ?? '').trim().toUpperCase();
        if (!/^[A-Z0-9]{8}$/.test(code)) throw AppError.validation('绑定码格式不正确');

        const result = await consumeCode(code);
        if (result.kind === 'not_found') throw AppError.notFound('绑定码不存在，请检查是否输错');
        if (result.kind === 'used') throw AppError.validation('这个绑定码已经被用过了，请在网页重新生成');
        if (result.kind === 'expired') throw AppError.validation('绑定码已过期，请在网页重新生成');

        const row = await repo.getRow(result.accountId);
        if (!row || Number(row.user_id) !== result.userId) throw AppError.notFound('该账号包已被删除，请重新导入后再生成绑定码');

        ok(res, {
            accountId: Number(row.id),
            playerId: row.player_id ?? '',
            server: row.server,
            playerName: row.player_name,
            label: row.label,
        });
    })
);
