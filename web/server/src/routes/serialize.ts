import type { PostListItem, CommentItem } from '../db/repos/forumRepo';
import type { ChartListItem } from '../db/repos/chartRepo';
import type { NoticeRow, FriendDoc, ChartRow } from '../types/models';
import type { NotificationRow } from '../db/repos/notificationRepo';
import { isWebIdentity, type Role } from '../constants';
import { chartCoverUrl } from '../services/chartCover';
import { findChartAudio, isChartDifficulty } from '../upstream/chartSource';

/**
 * 出参统一在这里转一遍。
 * 主要做两件事: DATETIME → 毫秒时间戳(前端不用猜时区), 以及**砍掉不该外泄的字段**。
 */

function ms(v: Date | string | null | undefined): number | undefined {
    if (!v) return undefined;
    return v instanceof Date ? v.getTime() : new Date(v).getTime();
}

export function toPostJson(p: PostListItem) {
    return {
        id: p.id,
        boardId: p.boardId,
        boardSlug: p.boardSlug,
        boardName: p.boardName,
        author: {
            id: p.authorId,
            nickname: p.authorNickname,
            avatarUrl: p.authorAvatar ?? undefined,
            role: p.authorRole,
        },
        title: p.title,
        excerpt: p.excerpt,
        pinned: p.isPinned,
        locked: p.isLocked,
        viewCount: p.viewCount,
        likeCount: p.likeCount,
        commentCount: p.commentCount,
        liked: p.liked,
        createdAt: ms(p.createdAt),
        lastActivityAt: ms(p.lastActivityAt),
    };
}

export function toPostDetailJson(p: PostListItem & { content: string }) {
    return { ...toPostJson(p), content: p.content };
}

export function toCommentJson(c: CommentItem) {
    return {
        id: c.id,
        postId: c.postId,
        parentId: c.parentId ?? undefined,
        author: {
            id: c.authorId,
            nickname: c.authorNickname,
            avatarUrl: c.authorAvatar ?? undefined,
            role: c.authorRole,
        },
        content: c.content,
        likeCount: c.likeCount,
        liked: c.liked,
        createdAt: ms(c.createdAt),
    };
}

export function toNoticeJson(n: NoticeRow, opts: { withContent: boolean }) {
    return {
        id: Number(n.id),
        title: n.title,
        ...(opts.withContent ? { content: n.content } : {}),
        authorId: n.author_id === null ? undefined : Number(n.author_id),
        published: n.status === 1,
        pinned: !!n.is_pinned,
        publishedAt: ms(n.published_at),
        createdAt: ms(n.created_at),
        updatedAt: ms(n.updated_at),
    };
}

/**
 * 通知（收件人视角）。触发者用与帖子/评论同一套 `author` 形状，前端能直接塞进 UserAvatar。
 *
 * `postDeleted` / `commentDeleted` 是给界面用的：被软删之后别再给一个点进去 404 的链接，
 * 文案上也要说一声（列表里仍旧保留这条，见 notifications 仓库里关于过滤条件的说明）。
 * 触发者与帖子是 LEFT JOIN 来的，所以这里必须容忍 null。
 */
export function toNotificationJson(n: NotificationRow) {
    return {
        id: Number(n.id),
        kind: n.kind,
        read: !!n.isRead,
        postId: Number(n.postId),
        commentId: Number(n.commentId),
        postTitle: n.postTitle ?? '（帖子已删除）',
        postDeleted: n.postStatus !== 1,
        commentDeleted: n.commentId > 0 && n.commentStatus !== 1,
        actor: {
            id: Number(n.actorId ?? 0),
            nickname: n.actorNickname ?? '已注销用户',
            avatarUrl: n.actorAvatar ?? undefined,
            role: (n.actorRole ?? 'user') as Role,
        },
        createdAt: ms(n.createdAt),
    };
}

export function toBoardJson(b: { id: number; slug: string; name: string; description: string; is_locked: number }, stats?: { posts: number; lastAt?: Date }) {
    return {
        id: Number(b.id),
        slug: b.slug,
        name: b.name,
        description: b.description,
        locked: !!b.is_locked,
        postCount: stats?.posts ?? 0,
        lastActivityAt: ms(stats?.lastAt),
    };
}

// ---------------- 自制谱 ----------------

/**
 * 音源: 上传的走自己的 Range 路由; 官方音源多给一个**素材名**(assets/<sha>.m4a),
 * 客户端拿它拼成素材站直连地址 —— 曲目音频不必再经本站中转。
 *
 * `url` 是兜底(也是旧客户端的唯一去处): 解不出素材名(上游抖动/没有清单缓存)时,
 * 前端仍然有一条能播的代理地址, 详情接口也不会因此 500。
 */
async function audioOf(row: ChartRow): Promise<{ kind: string; url: string; asset?: string }> {
    if (row.audio_kind === 'upload') {
        return { kind: 'upload', url: `/api/charts/custom/${row.id}/audio.mp3` };
    }
    const url = `/api/charts/audio/upstream/${row.music_id}/${row.difficulty}`;
    try {
        if (!isChartDifficulty(row.difficulty)) return { kind: 'upstream', url };
        const audio = await findChartAudio(row.music_id, row.difficulty);
        return audio ? { kind: 'upstream', url, asset: audio.path } : { kind: 'upstream', url };
    } catch {
        return { kind: 'upstream', url };
    }
}

export function toChartSummaryJson(c: ChartListItem) {
    return {
        id: c.id,
        musicId: c.musicId,
        difficulty: c.difficulty,
        title: c.title,
        songTitle: c.songTitle,
        songArtist: c.songArtist || undefined,
        origin: c.origin,
        coverUrl: c.coverFile ? chartCoverUrl(c.coverFile) : undefined,
        description: c.description || undefined,
        noteCount: c.noteCount,
        status: c.status,
        postId: c.postId ?? undefined,
        author: {
            id: c.authorId,
            nickname: c.authorNickname,
            avatarUrl: c.authorAvatar ?? undefined,
            role: c.authorRole,
        },
        audioKind: c.audioKind,
        createdAt: ms(c.createdAt),
        updatedAt: ms(c.updatedAt),
    };
}

/**
 * 详情。`withChart` 时才带上谱面本体 —— 列表接口不该拖着几百 KB 的 JSON 走。
 * 谱面原样解析返回, 编辑器直接拿着编辑。
 *
 * **是 async**: 官方音源要顺手解出素材名(见 audioOf)。名字起得跟同步版不一样,
 * 就是为了让漏写 `await` 的调用点**编译不过** —— `ok()` 不校验泛型, 漏 await
 * 会把 Promise 序列化成 `chart: {}`, 静默发出个空壳。
 */
export async function buildChartDetailJson(
    row: ChartRow,
    author: { id: number; nickname: string; avatarUrl: string | null; role: string },
    opts: { withChart: boolean }
) {
    let chart: unknown;
    if (opts.withChart) {
        try {
            chart = JSON.parse(row.chart_data);
        } catch {
            chart = undefined;
        }
    }
    return {
        id: Number(row.id),
        musicId: Number(row.music_id),
        difficulty: row.difficulty,
        /** 作者自己填的难度等级数字（像官谱的 Lv.25）；没填就不发 */
        displayLevel: row.display_level === null || row.display_level === undefined ? undefined : Number(row.display_level),
        title: row.title,
        songTitle: row.song_title,
        songArtist: row.song_artist || undefined,
        origin: row.origin,
        coverUrl: row.cover_file ? chartCoverUrl(row.cover_file) : undefined,
        description: row.description ?? undefined,
        noteCount: Number(row.note_count),
        status: row.status,
        postId: row.post_id === null ? undefined : Number(row.post_id),
        author: {
            id: author.id,
            nickname: author.nickname,
            avatarUrl: author.avatarUrl ?? undefined,
            role: author.role,
        },
        audio: {
            ...(await audioOf(row)),
            durationMs: row.audio_duration_ms ?? undefined,
            sampleRate: row.audio_sample_rate ?? undefined,
        },
        chart,
        createdAt: ms(row.created_at),
        updatedAt: ms(row.updated_at),
    };
}

/** 车站房间: 与 bot 的 RoomView 同形, 另加一个 origin 标记来源 */
export function toRoomJson(d: {
    number: number;
    rawMessage: string;
    source: string;
    userId: string;
    userName: string;
    time: number;
    avatarUrl?: string;
}) {
    return {
        number: d.number,
        rawMessage: d.rawMessage,
        source: d.source,
        userId: d.userId,
        userName: d.userName,
        time: d.time,
        avatarUrl: d.avatarUrl,
        /** web = 网页用户提交的; qq = QQ 机器人那边提交的 */
        origin: isWebIdentity(d.userId) ? ('web' as const) : ('qq' as const),
    };
}

/** 交友名片对外的形状; attachAccounts 会在这个基础上补 account 字段 */
export interface Friend {
    userId: string;
    userName: string;
    avatarUrl?: string;
    playerId: string;
    server: string;
    updatedAt?: number;
    origin: 'web' | 'qq';
    account?: { id: number; nickname: string; avatarUrl?: string };
}

/** 交友名片: 同样标出来源, 前端可以把网页用户和 QQ 用户区分显示 */
export function toFriendJson(d: FriendDoc): Friend {
    return {
        userId: d.userId,
        userName: d.userName,
        avatarUrl: d.avatarUrl,
        playerId: d.playerId,
        server: d.server,
        updatedAt: ms(d.updatedAt),
        origin: isWebIdentity(d.userId) ? ('web' as const) : ('qq' as const),
    };
}
