import { withServer } from '../types/Server';
import { Song } from '../types/Song';
import { firstOwner } from '../song/songOwner';
import { getAccountData, lookupAccount, WebPlatformError, webPlatformConfigured } from '../../webPlatform/client';
import { webSiteHint } from '../../webPlatform/site';
import { resolvePlayerTarget } from './playerBind';
import type { BindQuery } from './playerBind';
import { drawB25List, B25Row } from '../../render/view/player/b25List';

/**
 * B25（BEST 25 计分榜）。
 *
 * 数据来自网页账号包里导入时算好的 `songs_data.b25`（与网页「B25」同一份结果：
 * 计入值 AP 记谱面等级原值、FC 记原值-1，只统计 FC/AP，取前 25 首）。
 *
 * **B25 的核心数字是 Rating**（= 这 25 首计入值的平均，参考站/网页同口径，排名不看分数）；
 * 游戏自己的 HIGH SCORE RATING（账号包 hr[] 求和）只是对照值，出图右上角单独标。
 * 每行的「分数」是导入记录里该难度的最高分 —— 账号包直接带出分记录（`_highScoreOn*`）时就有，
 * 老包缺这一项的话分数列会是 0（不编造）。
 *
 * **需要该账号包的歌曲公开** —— 隐藏时网页直接 404，绑定本人也一样（见 src/webPlatform/client.ts 的隐私口径）。
 *
 * 曲名/封面按「所选服 → 港澳台 → 日服」的顺序查主数据（与歌曲meta 同一套兜底）。
 */

export interface B25Query extends BindQuery {
    compress?: boolean;
}

/** 网页存的 b25 行: [musicId, difficulty(0-3), 计入值, 谱面显示等级, 分数] */
type RawB25Entry = [number, number, number, number, number];

/** 歌曲未公开时的提示（查公开开关与取明细两处共用） */
function songPrivateText(): string {
    return `该账号的歌曲未公开（到${webSiteHint()}的「我的账号」打开歌曲公开）`;
}

export async function commandB25(query: B25Query): Promise<Array<Buffer | string>> {
    const target = await resolvePlayerTarget(query);
    if (target.status === 'error') return [target.message];
    if (!webPlatformConfigured()) {
        return ['错误: b25 暂不可用（网页平台未对接）'];
    }

    let account;
    let songStatus;
    try {
        const lookup = await lookupAccount(target.playerId, target.server);
        account = lookup.account;
        songStatus = lookup.songStatus;
    } catch (e) {
        if (e instanceof WebPlatformError) {
            if (e.kind === 'not_found') return [`该玩家还没有导入账号包。到${webSiteHint()}的「我的账号」导入后再试`];
            return [`错误: ${e.message}`];
        }
        throw e;
    }

    if (!account.visible.songs) {
        return [songPrivateText()];
    }

    let raw: Record<string, unknown> | null;
    try {
        raw = (await getAccountData(account.id, 'songs')).data;
    } catch (e) {
        if (e instanceof WebPlatformError && e.kind === 'not_found') return [songPrivateText()];
        if (e instanceof WebPlatformError) return [`错误: ${e.message}`];
        throw e;
    }

    const b25 = (raw?.b25 ?? {}) as { top?: RawB25Entry[]; totalRating?: number };
    const top = Array.isArray(b25.top) ? b25.top : [];
    if (!top.length) return [`该账号的 b25 是空的（账号包可能太旧，到${webSiteHint()}的「我的账号」重新导入一次）`];

    // Rating = 入榜计入值的平均。优先用网页 stats 里算好的那份（口径与网页一致）；
    // 老账号摘要里没有它就按明细自己算一遍（同一套定义，不会飘）。
    const stats = account.stats.songs?.b25;
    const counted = top.map(e => Number(e[2]) || 0);
    const ratingAvg = Number.isFinite(Number(stats?.ratingAvg))
        ? Number(stats?.ratingAvg)
        : counted.length
          ? Number((counted.reduce((a, b) => a + b, 0) / counted.length).toFixed(2))
          : 0;

    const rows: B25Row[] = [];
    for (const entry of top) {
        const [musicId, difficulty, counted, level, score] = entry;
        const song = withServer(new Song(Number(musicId)), await firstOwner(Number(musicId), target.server));
        await song.init();
        rows.push({
            musicId: Number(musicId),
            difficulty: Number(difficulty),
            counted: Number(counted),
            level: Number(level),
            score: Number(score),
            song: song.isExist ? song : undefined
        });
    }

    return [await drawB25List(target.server, {
        playerId: target.playerId,
        title: account.label || account.playerName || target.playerId,
        ratingAvg,
        ratingCount: Number(stats?.count ?? counted.length) || counted.length,
        totalRating: Number(b25.totalRating ?? stats?.totalRating ?? 0),
        totalSongs: songStatus?.total,
        rows
    }, query.compress ?? false)];
}
