import express, { Router, type Request } from 'express';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import fsPromises from 'node:fs/promises';
import { h } from '../http/errorHandler';
import { ok } from '../utils/response';
import { optInt, optStr, pathId, pagination, reqInt, reqStr } from '../http/validate';
import { AppError } from '../http/errors';
import { assertOwnerOrRole, requireAuth } from '../auth/guard';
import { limits, rateLimit } from '../http/rateLimit';
import { normalizeServer, roleAtLeast, SERVER_LIST, type Server } from '../constants';
import { config } from '../config';
import { escapeLike, normalizeSearchQuery, stripControlChars } from '../utils/text';
import { assertClean } from '../services/sensitiveWords';
import { assertChartSize, buildForumContent, normalizeChart } from '../services/chartService';
import { chartAudioFilePath, saveChartAudio } from '../services/chartAudio';
import { chartCoverExists, chartCoverFilePath, chartCoverMime, saveChartCover } from '../services/chartCover';
import { hasDifficulty, resolveSceneTemplate } from '../services/chartScene';
import { buildCustomLiveAudio, buildCustomManifest, buildOfficialManifest, invalidateCustomManifest } from '../services/chartManifest';
import { contentShaOf, ensureWavForSha } from '../services/chartAudioWav';
import { customCompat } from '../sonolus/levels';
import * as chartRepo from '../db/repos/chartRepo';
import * as forum from '../db/repos/forumRepo';
import { writeAudit } from '../db/repos/auditRepo';
import { buildChartDetailJson, toChartSummaryJson } from './serialize';
import type { ChartRow } from '../types/models';
import { listSongs, getSong, jacketUrl, DIFFICULTY_KEYS } from '../upstream/masterData';
import {
    getChartNotes,
    getChartMeta,
    getChartManifest,
    fetchChartSiteFile,
    fetchUpstreamAudio,
    isChartDifficulty,
    CHART_DIFFICULTIES,
    type ChartDifficulty,
} from '../upstream/chartSource';
import { getCachedTitle, putCachedTitles } from '../db/repos/songCacheRepo';
import { getNoteSkinPack } from '../upstream/noteSkin';

/**
 * 谱面相关的接口。
 *
 * 前半段是**只读**的官方数据：歌曲列表 / 歌曲详情 / 官方谱面原数据 / 上游音频；
 * 后半段是自制谱：草稿增删改查、发布（联动论坛）、以及给播放器的合成清单与音频。
 *
 * 谱面一律**原数据格式透传**，不做任何转换 —— 与存储、与对外 API 完全一致。
 */
export const chartRouter = Router();

function serverOf(raw: unknown) {
    const server = normalizeServer(raw);
    if (!server) throw AppError.validation(`服务器只能是 ${SERVER_LIST.join(' / ')}`);
    return server;
}

function difficultyOf(raw: unknown): ChartDifficulty {
    if (!isChartDifficulty(raw)) {
        throw AppError.validation(`难度只能是 ${CHART_DIFFICULTIES.join(' / ')}`);
    }
    return raw;
}

/** 下载音频时按 MIME 选扩展名（上游曲目音频多为 m4a） */
function audioExtOfMime(mime: string): string {
    const m = mime.toLowerCase();
    if (m.includes('mpeg')) return 'mp3';
    if (m.includes('mp4')) return 'm4a';
    if (m.includes('aac')) return 'aac';
    if (m.includes('ogg')) return 'ogg';
    if (m.includes('wav')) return 'wav';
    if (m.includes('flac')) return 'flac';
    return 'm4a';
}

function safeFilename(name: string, fallback: string): string {
    const cleaned = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim();
    return cleaned || fallback;
}

/** Content-Disposition: ASCII 兜底 + RFC 5987 UTF-8 文件名（中文曲名不乱码） */
function attachmentHeader(filename: string): string {
    const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

/** 歌曲列表：搜索、分页。给谱面区块的列表页与选曲下拉框用 */
chartRouter.get(
    '/songs',
    h(async (req, res) => {
        const q = req.query as Record<string, unknown>;
        const server = serverOf(q.server);
        const keyword = typeof q.q === 'string' ? q.q.trim().slice(0, 40).toLowerCase() : '';
        const difficulty = typeof q.difficulty === 'string' && q.difficulty ? difficultyOf(q.difficulty) : undefined;

        let songs = await listSongs(server);
        if (keyword) {
            songs = songs.filter(s => s.title.toLowerCase().includes(keyword) || s.bandName.toLowerCase().includes(keyword));
        }
        if (difficulty) {
            const key = difficulty;
            // 只列该难度已收录的歌
            songs = songs.filter(s => s.difficulties.some(d => d.key === key));
        }

        const { page, pageSize, limit, offset } = pagination(q, { defaultSize: 24, maxSize: 60 });
        ok(res, {
            server,
            items: songs.slice(offset, offset + limit).map(s => toSongJson(s, server)),
            total: songs.length,
            page,
            pageSize,
        });
    })
);

/** 歌曲详情：各难度等级、FC 数；时长与 BPM 要拉谱面清单，缺了不算错 */
chartRouter.get(
    '/songs/:musicId',
    h(async (req, res) => {
        const server = serverOf(req.query.server);
        const musicId = pathId(req.params.musicId, '歌曲 ID');
        const song = await getSong(server, musicId);
        if (!song) throw AppError.notFound('这首歌不存在，或者该服还没有收录');

        // 时长取该服已收录的最低难度清单（低难度一定存在），失败就不带
        let durationMs: number | undefined;
        const first = song.difficulties[0];
        if (first) {
            const meta = await getChartMeta(musicId, first.key as ChartDifficulty).catch(() => undefined);
            durationMs = meta?.durationMs;
        }

        ok(res, { server, song: { ...toSongJson(song, server), durationMs } });
    })
);

/**
 * 官方谱面**原数据**。直接透传上游结构 ——
 * 谱面区块的试玩、以及「据此创作自制谱」的导入，用的都是这一份。
 */
chartRouter.get(
    '/official/:musicId/:difficulty',
    h(async (req, res) => {
        const musicId = pathId(req.params.musicId, '歌曲 ID');
        const difficulty = difficultyOf(req.params.difficulty);
        const chart = await getChartNotes(musicId, difficulty);

        // 曲名顺手缓存一下：榜线图例那边也在用这张表
        void cacheSongTitle(req.query.server, musicId);

        res.setHeader('Cache-Control', 'private, max-age=300');
        ok(res, { musicId, difficulty, chart });
    })
);

/** 官方谱面的元信息（时长/音符数/等级），详情页不必把整份谱面拉下来 */
chartRouter.get(
    '/official/:musicId/:difficulty/meta',
    h(async (req, res) => {
        const musicId = pathId(req.params.musicId, '歌曲 ID');
        const difficulty = difficultyOf(req.params.difficulty);
        ok(res, { musicId, difficulty, ...(await getChartMeta(musicId, difficulty)) });
    })
);

/**
 * 上游音频代理。**Range 原样透传** —— 编辑器要拖进度条，
 * 没有 206 就得每次把整首（2~3 MB）重下一遍。
 *
 * 客户端的官方音源已改为直连素材站（详情接口会给素材名），这条只作兜底：
 * 服务端解不出素材名时（上游抖动/没有清单缓存）`serialize` 仍会给出这个地址。
 */
chartRouter.get(
    '/audio/upstream/:musicId/:difficulty',
    h(async (req, res) => {
        const musicId = pathId(req.params.musicId, '歌曲 ID');
        const difficulty = difficultyOf(req.params.difficulty);
        const range = req.get('range');
        // ?download=1：整首下载（忽略 Range），并带上附件文件名
        const download = req.query.download === '1' || req.query.download === 'true';

        const result = await fetchUpstreamAudio(musicId, difficulty, download ? undefined : range);
        if (!result) throw AppError.notFound('这首歌没有可用的音频');

        const { upstream } = result;
        res.status(upstream.status);
        res.setHeader('Content-Type', upstream.headers.get('content-type') ?? result.mime);
        res.setHeader('Accept-Ranges', 'bytes');
        for (const header of ['content-length', 'content-range']) {
            const v = upstream.headers.get(header);
            if (v) res.setHeader(header, v);
        }
        res.setHeader('Cache-Control', 'public, max-age=604800');
        if (download) {
            let title = `song-${musicId}`;
            try {
                const manifest = await getChartManifest(musicId, difficulty);
                if (typeof manifest.chart?.title === 'string' && manifest.chart.title.trim()) {
                    title = manifest.chart.title.trim();
                }
            } catch {
                /* 拿不到曲名就用 musicId 兜底 */
            }
            const filename = `${safeFilename(title, `song-${musicId}`)}_${difficulty}.${audioExtOfMime(result.mime)}`;
            res.setHeader('Content-Disposition', attachmentHeader(filename));
        }

        if (!upstream.body) throw AppError.upstream('音频流不可用');
        // 流式转发：网页播放器拖进度条时不用等整首下完。
        // 用 pipeline 而非裸 .pipe()：上游中断时裸 pipe 的 'error' 没有监听器 = 未捕获异常 → 进程退出
        await pipeline(Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]), res).catch(() => (res.headersSent ? res.destroy() : res.status(502).end()));
    })
);

/**
 * chart-site 代理：**旧客户端的兜底**，新代码不要再走这里。
 *
 * 新客户端把上游基址写在自己身上（client/src/config/asset.ts），清单与素材都直连
 * 素材站 —— 上游带 CORS，不必再借本站转发。这两条路由留着只是为了让**已经加载了
 * 旧版 JS 的页面**点播放时不至于 404，以及上游抖动时还有一条走磁盘缓存的路。
 * 两张路由分别对应清单与内容寻址资源，文件名都用白名单正则卡死
 * （不接受路径分隔符、点开头的相对路径）。
 */
const SITE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

chartRouter.get(
    '/site/:musicId/:difficulty/charts/:file',
    h(async (req, res) => {
        const musicId = pathId(req.params.musicId, '歌曲 ID');
        const difficulty = difficultyOf(req.params.difficulty);
        const file = String(req.params.file);
        // 清单名由我们自己拼，不接受用户指定别的文件
        if (!SITE_SEGMENT.test(file) || file !== `${musicId}_${difficulty}.json`) {
            throw AppError.notFound('清单名不匹配');
        }
        const out = await fetchChartSiteFile(`charts/${file}`);
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'public, max-age=60');
        res.send(out.body);
    })
);

chartRouter.get(
    '/site/:musicId/:difficulty/assets/:file',
    h(async (req, res) => {
        const file = String(req.params.file);
        // 资源是内容寻址的：必须是「sha + 扩展名」（gz 预压缩资源形如 <sha>.json.gz，允许两段扩展名）
        if (!/^[a-f0-9]{32,128}(\.[A-Za-z0-9]{1,8}){0,2}$/.test(file)) {
            throw AppError.notFound('资源名不合法');
        }
        const out = await fetchChartSiteFile(`assets/${file}`);
        res.setHeader('Content-Type', out.contentType);
        res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
        res.end(out.body);
    })
);

/**
 * 官方谱面的**网页播放器清单**：内容与上游一致，只是把相对路径改成素材站的绝对地址、
 * 把音效 flac 换成转好的 wav（见 services/chartManifest 与 services/chartAudioWav）。
 *
 * 这是"官方谱面在手机上也放得起来"的那一环：清单挂在我们站上，播放器才不会把
 * `assets/...` 解析到本站来，音效也不会因为浏览器不支持 FLAC 而整个载入失败。
 */
chartRouter.get(
    '/manifest/:musicId/:difficulty.json',
    h(async (req, res) => {
        const musicId = pathId(req.params.musicId, '歌曲 ID');
        const difficulty = difficultyOf(String(req.params.difficulty).replace(/\.json$/, ''));
        const manifest = await buildOfficialManifest(musicId, difficulty);
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        // 上游出新谱面版本时清单会变；这里自己有内存缓存，给个短缓存让浏览器也别反复取
        res.setHeader('Cache-Control', 'public, max-age=300');
        res.send(manifest);
    })
);

/**
 * FLAC 音效的 WAV 版（内容寻址：`<sha>.wav` 对应素材站的 `assets/<sha>.flac`）。
 * 网页播放器解不开 FLAC 的设备靠它拿音效；转码结果落盘缓存，多张谱共享一份。
 */
chartRouter.get(
    '/wav/:file',
    h(async (req, res) => {
        const file = String(req.params.file);
        const sha = contentShaOf(file);
        if (!sha) throw AppError.notFound('资源名不合法');
        const wav = await ensureWavForSha(sha);
        if (!wav) throw AppError.upstream('这段音效转码失败');
        res.setHeader('Content-Type', 'audio/wav');
        // 内容寻址：同一 sha 的字节永远一样
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        res.setHeader('Content-Length', String(wav.size));
        await pipeline(fs.createReadStream(wav.file), res).catch(() => (res.headersSent ? res.destroy() : res.status(502).end()));
    })
);

/**
 * 官方音符皮肤包：编辑器拿它把音符画成游戏里的样子。
 * 图集走现成的 site 代理（内容寻址、长缓存），这里只解析精灵坐标。
 */
chartRouter.get(
    '/skin/:musicId/:difficulty',
    h(async (req, res) => {
        const musicId = pathId(req.params.musicId, '歌曲 ID');
        const difficulty = difficultyOf(req.params.difficulty);
        const pack = await getNoteSkinPack(musicId, difficulty);
        if (!pack) throw AppError.notFound('这首歌的谱面没有带音符皮肤');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        ok(res, { skin: pack });
    })
);

/**
 * 打击音效包：编辑器预览时按音符类型放对应的打击音。
 * 音效是**所有歌曲共用**的内容寻址资源(哈希相同)，这里只给素材站里的相对路径，
 * 由客户端拼成上游直连地址（`fetch` 解码，跨域靠上游的 CORS）。
 */
const SFX_KEYS: Array<[string, string]> = [
    // 单键在游戏里放的是**判定音**（手打得好就是 Perfect）—— 谱面站的音效包里根本没有
    // default_tap 这个文件（对照 live-audio.json 的 noteSe.typeNames：只有 GekisouTap，
    // 没有 Tap）。原来映射到不存在的 default_tap，导致编辑器预览里单键全程无声。
    ['tap', 'audio/default_perfect/default_perfect.flac'],
    ['flick', 'audio/default_flick/default_flick.flac'],
    // 划键按方向分：左右划用 *_side 那一套（官方播放器：direction 非 Normal 时取 FlickDirection）
    ['flickSide', 'audio/default_flick_side/default_flick_side.flac'],
    ['gekiTap', 'audio/default_geki_tap/default_geki_tap.flac'],
    ['gekiFlick', 'audio/default_geki_flick/default_geki_flick.flac'],
    ['gekiFlickSide', 'audio/default_geki_flick_side/default_geki_flick_side.flac'],
    ['trace', 'audio/default_trace/default_trace.flac'],
    // 兼容旧前端：前后端版本错开时（只部署了服务端），老映射还在按 long/gekiLong 取音效，
    // 少了这两个 key 长连音符会直接哑掉。新版前端不请求它们，只是多两条字段。
    ['long', 'audio/default_long/default_long.flac'],
    ['gekiLong', 'audio/default_geki_long/default_geki_long.flac'],
];

chartRouter.get(
    '/sfx/:musicId/:difficulty',
    h(async (req, res) => {
        const musicId = pathId(req.params.musicId, '歌曲 ID');
        const difficulty = difficultyOf(req.params.difficulty);
        const manifest = await getChartManifest(musicId, difficulty);
        const pack: Record<string, string> = {};
        for (const [name, key] of SFX_KEYS) {
            const entry = manifest.files?.[key] as { asset?: string } | undefined;
            if (entry?.asset) pack[name] = entry.asset.replace(/^\/+/, '');
        }
        res.setHeader('Cache-Control', 'public, max-age=3600');
        ok(res, { sfx: pack });
    })
);

// ---------------- 自制谱: 草稿 / 发布 / 播放 ----------------

/** 可见性: 已发布人人可看; 草稿仅作者与管理员(对别人一律按不存在处理) */
function assertCanView(user: { id: number; role: string } | undefined, row: ChartRow, what = '这份自制谱'): void {
    if (row.status === 'published') return;
    if (user && (Number(user.id) === Number(row.author_id) || roleAtLeast(user.role as never, 'admin_low'))) return;
    throw AppError.notFound(`${what}不存在或已被下架`);
}

/** 取一份可以给播放器用的谱面(发布的对所有人, 草稿只给作者/管理员预览) */
async function loadPlayableChart(req: Request, id: number): Promise<ChartRow> {
    const row = await chartRepo.getRow(id);
    if (!row) throw AppError.notFound('这份自制谱不存在或已被删除');
    assertCanView(req.user, row);
    return row;
}

function updatedMs(row: ChartRow): number {
    return row.updated_at instanceof Date ? row.updated_at.getTime() : new Date(row.updated_at).getTime();
}

/** 公开列表 */
chartRouter.get(
    '/custom',
    h(async (req, res) => {
        const q = req.query as Record<string, unknown>;
        const { page, pageSize, limit, offset } = pagination(q, { defaultSize: 24, maxSize: 60 });
        const keyword = normalizeSearchQuery(q.q, 40);
        const difficulty = typeof q.difficulty === 'string' && q.difficulty ? difficultyOf(q.difficulty) : undefined;
        const musicId = q.musicId === undefined || q.musicId === '' ? undefined : pathId(String(q.musicId), '歌曲 ID');
        const { items, total } = await chartRepo.listPublished({
            like: keyword ? `%${escapeLike(keyword)}%` : undefined,
            difficulty,
            musicId,
            sort: chartRepo.normalizeSort(q.sort),
            offset,
            limit,
        });
        ok(res, { items: items.map(toChartSummaryJson), total, page, pageSize });
    })
);

/** 我的草稿箱(含已发布, 便于管理) */
chartRouter.get(
    '/custom/mine',
    requireAuth,
    h(async (req, res) => {
        const q = req.query as Record<string, unknown>;
        const { page, pageSize, limit, offset } = pagination(q, { defaultSize: 24, maxSize: 60 });
        const status = q.status === 'draft' || q.status === 'published' ? q.status : undefined;
        const { items, total } = await chartRepo.listByAuthor({ authorId: req.user!.id, status, offset, limit });
        ok(res, { items: items.map(toChartSummaryJson), total, page, pageSize, status: status ?? 'all' });
    })
);

/**
 * 新建草稿。两种来源(`source` 字段, 缺省 official):
 *
 *  - `official`: 基于一首官方曲目 —— 音频、曲名、场景全跟着它走, 行为与从前完全一致;
 *  - `standalone`: 作者自带的曲目。曲名/艺术家/音源都是作者的, `musicId` 只当**场景模板** ——
 *    网页播放清单要从官方 bundle 取场景/角色/音效素材 (services/chartManifest.ts), 所以仍然
 *    得指一首官方歌, 但它不再决定曲名与音源。音频必须已上传, 否则会播出模板歌的官方音源。
 *
 * 底稿可以是空白(只保留时间轴与素材模板)也可以是从模板谱面导入的整份,
 * 客户端传什么就是什么 —— 服务端只做形状校验与派生字段归一化。
 */
chartRouter.post(
    '/custom',
    requireAuth,
    rateLimit(limits.chartSave),
    h(async (req, res) => {
        const user = req.user!;
        const server = normalizeServer(req.body?.server) ?? 'jp';
        const difficulty = difficultyOf(req.body?.difficulty);
        const title = stripControlChars(reqStr(req.body, 'title', { max: 120, alias: '标题' }));
        const description = optStr(req.body, 'description', { max: 2000, alias: '简介' });
        assertClean(title, '标题');
        if (description) assertClean(description, '简介');

        const rawSource = req.body?.source;
        if (rawSource !== undefined && rawSource !== 'official' && rawSource !== 'standalone') {
            throw AppError.validation('来源只能是 official 或 standalone');
        }
        const standalone = rawSource === 'standalone';

        const { chart, noteCount } = normalizeChart(req.body?.chart);
        const chartJson = JSON.stringify(chart);
        assertChartSize(chartJson);

        let musicId: number;
        let songTitle: string;
        let songArtist = '';
        let audioKind: 'upstream' | 'upload' = 'upstream';
        let audioFile: string | null = null;
        let audioDurationMs: number | null = null;
        let audioSampleRate: number | null = null;
        let coverFile: string | null = null;

        if (standalone) {
            // 场景模板: 显式指定就直接用(但仍须含该难度), 否则按配置解析
            const wanted = optInt(req.body, 'musicId', { min: 1, alias: '场景模板 ID' });
            const template = wanted ? await getSong(server, wanted) : await resolveSceneTemplate(server, difficulty);
            if (!template) throw AppError.notFound('这首歌不存在，或者该服还没有收录');
            if (!hasDifficulty(template, difficulty)) throw AppError.validation('这首歌没有这个难度的素材，换一首场景模板');
            musicId = template.musicId;

            songTitle = stripControlChars(reqStr(req.body, 'songTitle', { max: 200, alias: '曲名' }));
            assertClean(songTitle, '曲名');
            songArtist = stripControlChars(optStr(req.body, 'songArtist', { max: 120, alias: '艺术家' }) ?? '');
            if (songArtist) assertClean(songArtist, '艺术家');

            const audio = await parseAudioPatch(req.body?.audio);
            if (!audio || audio.audioKind !== 'upload') throw AppError.validation('自带音源建谱需要先上传 mp3');
            audioKind = 'upload';
            audioFile = audio.audioFile ?? null;
            audioDurationMs = audio.audioDurationMs ?? null;
            audioSampleRate = audio.audioSampleRate ?? null;

            coverFile = await parseCoverRef(req.body?.coverFile);
        } else {
            const officialId = reqInt(req.body, 'musicId', { min: 1, alias: '歌曲 ID' });
            const song = await getSong(server, officialId);
            if (!song) throw AppError.notFound('这首歌不存在，或者该服还没有收录');
            if (!hasDifficulty(song, difficulty)) throw AppError.validation('这首歌没有这个难度的官方谱面，换个难度试试');
            musicId = officialId;
            songTitle = song.title;
        }

        const id = await chartRepo.create({
            authorId: user.id,
            musicId,
            difficulty,
            title,
            songTitle,
            songArtist,
            description: description ?? null,
            chartData: chartJson,
            noteCount,
            origin: standalone ? 'standalone' : 'official',
            audioKind,
            audioFile,
            audioDurationMs,
            audioSampleRate,
            coverFile,
        });
        const detail = await chartRepo.getDetail(id);
        ok(res, { chart: await buildChartDetailJson(detail!.row, authorOf(user.id, detail!), { withChart: true }) }, 201);
    })
);

/**
 * 上传 mp3 音源。走 raw body(客户端直传二进制), 不信任声明的类型, 服务端按文件头判定。
 * 内容寻址、与谱面 id 无关, 所以**先传后引用**, 建谱时再把文件名交给 /custom。
 * musicId 已放宽为可选: 从前它只用来做一次「这首歌存在吗」的校验, 而自带音源的谱面
 * 本来就没有对应的官方歌 —— 传了就校验, 不传就跳过。
 */
chartRouter.post(
    '/custom/audio',
    requireAuth,
    rateLimit(limits.chartUpload),
    express.raw({ type: () => true, limit: '20mb' }),
    h(async (req, res) => {
        if (!config.chartAudioUpload) throw AppError.forbidden('本站已关闭音频上传，请使用官方音源');
        const q = req.query as Record<string, unknown>;
        const musicId = optInt(q, 'musicId', { min: 1, alias: '歌曲 ID' });
        const difficulty = difficultyOf(q.difficulty);
        const durationMs = reqInt(q, 'durationMs', { min: 1000, alias: '音频时长' });
        const server = normalizeServer(q.server) ?? 'jp';
        if (musicId !== undefined) {
            const song = await getSong(server, musicId);
            if (!song) throw AppError.notFound('这首歌不存在，或者该服还没有收录');
        }

        const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const saved = await saveChartAudio(buf, durationMs);
        ok(res, { audio: { file: saved.file, durationMs: saved.durationMs, sampleRate: saved.sampleRate } });
    })
);

/**
 * 上传封面(自带音源的谱面用)。与音频同构: 前端 canvas 压到 512px 再传 data URL,
 * 服务端按文件头判定真实类型。同样内容寻址、先传后引用。
 */
chartRouter.post(
    '/custom/cover',
    requireAuth,
    rateLimit(limits.chartCover),
    h(async (req, res) => {
        const cover = await saveChartCover(req.body?.dataUrl);
        ok(res, { cover }, 201);
    })
);

/** 封面本体。公开资源(与头像同性质): 名字是内容哈希, 不可枚举, 草稿封面也能被预览 */
chartRouter.get(
    '/covers/:name',
    h(async (req, res) => {
        const name = String(req.params.name);
        const file = chartCoverFilePath(name);
        if (!file || !fs.existsSync(file)) throw AppError.notFound('封面不存在');
        res.setHeader('Content-Type', chartCoverMime(name));
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        await pipeline(fs.createReadStream(file), res).catch(() => (res.headersSent ? res.destroy() : res.status(502).end()));
    })
);

/** 默认场景模板(自带音源建谱页展示用): 不传模板 id 时服务端会解析出哪一首 */
chartRouter.get(
    '/scene-template',
    h(async (req, res) => {
        const q = req.query as Record<string, unknown>;
        const server = normalizeServer(q.server) ?? 'jp';
        const difficulty = difficultyOf(q.difficulty);
        const song = await resolveSceneTemplate(server, difficulty);
        ok(res, { template: song ? toSongJson(song, server) : null });
    })
);

/** 详情(带谱面本体, 编辑器用) */
chartRouter.get(
    '/custom/:id',
    h(async (req, res) => {
        const id = pathId(req.params.id, '自制谱 ID');
        const detail = await chartRepo.getDetail(id);
        if (!detail) throw AppError.notFound('这份自制谱不存在或已被删除');
        assertCanView(req.user, detail.row);
        ok(res, { chart: await buildChartDetailJson(detail.row, authorOf(Number(detail.row.author_id), detail), { withChart: true }) });
    })
);

/**
 * Sonolus 兼容性检查：这张自制谱能不能进 Sonolus 服务器。
 * 编辑器的校验面板用它给作者提示（**不阻断**保存/发布；网页播放器不受影响）。
 */
chartRouter.get(
    '/custom/:id/sonolus-check',
    h(async (req, res) => {
        const id = pathId(req.params.id, '自制谱 ID');
        const row = await chartRepo.getRow(id);
        if (!row) throw AppError.notFound('这份自制谱不存在或已被删除');
        assertCanView(req.user, row);
        const result = await customCompat(id, row.updated_at);
        ok(res, {
            playable: result.playable,
            listed: result.playable && row.status === 'published',
            issues: result.issues,
        });
    })
);

/** 保存(显式保存与自动保存都走这里)。带 expectedUpdatedAt 做乐观锁, 撞车给 409 */
chartRouter.put(
    '/custom/:id',
    requireAuth,
    rateLimit(limits.chartSave),
    h(async (req, res) => {
        const user = req.user!;
        const id = pathId(req.params.id, '自制谱 ID');
        const row = await chartRepo.getRow(id);
        if (!row) throw AppError.notFound('这份自制谱不存在或已被删除');
        if (Number(row.author_id) !== user.id) throw AppError.forbidden('只能编辑自己的自制谱');

        const expected = optInt(req.body, 'expectedUpdatedAt', { min: 0 });
        if (expected !== undefined && Math.abs(expected - updatedMs(row)) > 2) {
            throw AppError.conflict('这份自制谱在别处被改过了，请刷新后再编辑');
        }

        const fields: Parameters<typeof chartRepo.update>[1] = {};
        if (req.body?.title !== undefined) {
            const title = stripControlChars(reqStr(req.body, 'title', { max: 120, alias: '标题' }));
            assertClean(title, '标题');
            fields.title = title;
        }
        if (req.body?.description !== undefined) {
            const description = optStr(req.body, 'description', { max: 2000, alias: '简介' });
            if (description) assertClean(description, '简介');
            fields.description = description ?? null;
        }
        if (req.body?.chart !== undefined) {
            const { chart, noteCount } = normalizeChart(req.body.chart);
            const chartJson = JSON.stringify(chart);
            assertChartSize(chartJson);
            fields.chartData = chartJson;
            fields.noteCount = noteCount;
        }
        // 曲名/艺术家只有「自带音源」的谱面能改 —— 基于官方曲目的谱面, 曲名就是那首歌的名字
        if (row.origin === 'standalone' && req.body?.songTitle !== undefined) {
            const songTitle = stripControlChars(reqStr(req.body, 'songTitle', { max: 200, alias: '曲名' }));
            assertClean(songTitle, '曲名');
            fields.songTitle = songTitle;
        }
        if (row.origin === 'standalone' && req.body?.songArtist !== undefined) {
            const songArtist = stripControlChars(optStr(req.body, 'songArtist', { max: 120, alias: '艺术家' }) ?? '');
            if (songArtist) assertClean(songArtist, '艺术家');
            fields.songArtist = songArtist;
        }
        // 难度档位：两种来源都能改，但改成哪一档就得哪一档的素材存在（首歌/场景模板在那档有数据）
        if (req.body?.difficulty !== undefined) {
            const next = difficultyOf(req.body.difficulty);
            if (next !== row.difficulty) {
                const server = normalizeServer(req.body?.server) ?? 'jp';
                const song = await getSong(server, Number(row.music_id));
                if (!song) throw AppError.notFound('这首歌不存在，或者该服还没有收录');
                if (!hasDifficulty(song, next)) {
                    throw AppError.validation(
                        row.origin === 'standalone'
                            ? '场景模板这首歌没有这个难度的素材，换个难度或者换一首场景模板'
                            : '这首歌没有这个难度的官方谱面，换个难度试试'
                    );
                }
                fields.difficulty = next;
            }
        }
        // 难度等级数字（像官谱的 Lv.25）：传 null 就清掉
        if (req.body?.displayLevel !== undefined) {
            fields.displayLevel =
                req.body.displayLevel === null ? null : (optInt(req.body, 'displayLevel', { min: 0, max: 99, alias: '难度等级' }) ?? null);
        }
        if (req.body?.coverFile !== undefined) {
            fields.coverFile = await parseCoverRef(req.body.coverFile);
        }
        const audio = await parseAudioPatch(req.body?.audio);
        if (audio) {
            // 自带音源的谱面切回官方音源会播出**场景模板那首歌** —— 那不是作者的曲目, 明确挡掉
            if (row.origin === 'standalone' && audio.audioKind === 'upstream') {
                throw AppError.validation('自带音源的谱面不能用官方音源（那会变成场景模板那首歌）');
            }
            Object.assign(fields, audio);
        }

        await chartRepo.update(id, fields);
        invalidateCustomManifest(id);

        const fresh = await chartRepo.getDetail(id);
        // 已发布的谱面改了标题/简介/曲名/艺术家, 论坛帖子跟着更新(帖子不在或被锁就静默跳过)
        if (
            fresh &&
            fresh.row.status === 'published' &&
            fresh.row.post_id &&
            (fields.title !== undefined ||
                fields.description !== undefined ||
                fields.songTitle !== undefined ||
                fields.songArtist !== undefined ||
                fields.difficulty !== undefined)
        ) {
            const content = buildForumContent({
                id,
                title: fresh.row.title,
                songTitle: fresh.row.song_title,
                songArtist: fresh.row.song_artist,
                difficulty: fresh.row.difficulty,
                noteCount: fresh.row.note_count,
                description: fresh.row.description,
            });
            void forum.updatePost(Number(fresh.row.post_id), { title: content.title, content: content.content }).catch(() => undefined);
        }
        ok(res, { chart: await buildChartDetailJson(fresh!.row, authorOf(Number(fresh!.row.author_id), fresh!), { withChart: true }) });
    })
);

/** 删除(软删)。作者自己删, 管理员删要留审计 */
chartRouter.delete(
    '/custom/:id',
    requireAuth,
    h(async (req, res) => {
        const user = req.user!;
        const id = pathId(req.params.id, '自制谱 ID');
        const row = await chartRepo.getRow(id);
        if (!row) throw AppError.notFound('这份自制谱不存在或已被删除');
        assertOwnerOrRole(user, Number(row.author_id), 'admin_low', '自制谱');
        await chartRepo.softDelete(id);
        invalidateCustomManifest(id);
        if (Number(row.author_id) !== user.id) {
            writeAudit({
                actorId: user.id,
                actorRole: user.role,
                action: 'chart.delete',
                targetType: 'chart',
                targetId: id,
                detail: { title: row.title, authorId: Number(row.author_id) },
                ip: req.ip,
            });
        }
        ok(res, { deleted: true });
    })
);

/** 发布: 置为 published, 并在论坛「自制谱」板块生成/更新一篇帖子 */
chartRouter.post(
    '/custom/:id/publish',
    requireAuth,
    rateLimit(limits.chartPublish),
    h(async (req, res) => {
        const user = req.user!;
        const id = pathId(req.params.id, '自制谱 ID');
        const row = await chartRepo.getRow(id);
        if (!row) throw AppError.notFound('这份自制谱不存在或已被删除');
        if (Number(row.author_id) !== user.id) throw AppError.forbidden('只能发布自己的自制谱');
        if (row.status === 'published') throw AppError.conflict('这份自制谱已经发布过了');
        // 空谱可以存草稿, 但不能发布出去(别人点进来会是一片空白)
        if (Number(row.note_count) < 1) throw AppError.validation('这份谱面还没有音符，先加几个再发布吧');
        // 上传的音源要是丢了就别发出去 —— 玩家点开会一直转圈
        if (row.audio_kind === 'upload' && row.audio_file) {
            const file = chartAudioFilePath(row.audio_file);
            const stat = await fsPromises.stat(file).catch(() => undefined);
            if (!stat) throw AppError.validation('上传的音频文件找不到了，请在编辑器里重新上传后再发布');
        }

        const board = await forum.getBoardBySlug('selfmade');
        if (!board || board.is_hidden) throw AppError.notFound('自制谱板块暂未开放，无法发布');
        if (board.is_locked) throw AppError.forbidden('自制谱板块当前已锁定，无法发布');

        const content = buildForumContent({
            id,
            title: row.title,
            songTitle: row.song_title,
            songArtist: row.song_artist,
            difficulty: row.difficulty,
            noteCount: Number(row.note_count),
            description: row.description,
        });
        await chartRepo.publishWithPost({
            id,
            authorId: user.id,
            boardId: Number(board.id),
            title: content.title,
            content: content.content,
        });
        invalidateCustomManifest(id);
        const fresh = await chartRepo.getDetail(id);
        ok(res, { chart: await buildChartDetailJson(fresh!.row, authorOf(Number(fresh!.row.author_id), fresh!), { withChart: false }) });
    })
);

/** 下架: 回到草稿状态, 论坛帖子留作墓碑 */
chartRouter.post(
    '/custom/:id/unpublish',
    requireAuth,
    h(async (req, res) => {
        const user = req.user!;
        const id = pathId(req.params.id, '自制谱 ID');
        const row = await chartRepo.getRow(id);
        if (!row) throw AppError.notFound('这份自制谱不存在或已被删除');
        assertOwnerOrRole(user, Number(row.author_id), 'admin_low', '自制谱');
        if (row.status !== 'published') throw AppError.conflict('这份自制谱现在不是发布状态');
        await chartRepo.setStatus(id, 'draft');
        invalidateCustomManifest(id);
        const fresh = await chartRepo.getDetail(id);
        ok(res, { chart: await buildChartDetailJson(fresh!.row, authorOf(Number(fresh!.row.author_id), fresh!), { withChart: false }) });
    })
);

/** 合成清单: 播放器直接拿它当 src */
chartRouter.get(
    '/custom/:id/manifest.json',
    h(async (req, res) => {
        const id = pathId(req.params.id, '自制谱 ID');
        const row = await loadPlayableChart(req, id);
        const { manifest } = await buildCustomManifest(row);
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.send(manifest);
    })
);

/** 谱面本体: 原样字节。清单里的 size 就是按这份字节数算的, 绝不能重新序列化 */
chartRouter.get(
    '/custom/:id/score.json',
    h(async (req, res) => {
        const id = pathId(req.params.id, '自制谱 ID');
        const row = await loadPlayableChart(req, id);
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.send(row.chart_data);
    })
);

/** 改写过的 live-audio.json(只有上传音源的谱面才有) */
chartRouter.get(
    '/custom/:id/live-audio.json',
    h(async (req, res) => {
        const id = pathId(req.params.id, '自制谱 ID');
        const row = await loadPlayableChart(req, id);
        const text = await buildCustomLiveAudio(row);
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.send(text);
    })
);

/** 上传音频本体, 支持 Range 拖动进度条 */
chartRouter.get(
    '/custom/:id/audio.mp3',
    h(async (req, res) => {
        const id = pathId(req.params.id, '自制谱 ID');
        const row = await loadPlayableChart(req, id);
        if (row.audio_kind !== 'upload' || !row.audio_file) throw AppError.notFound('这份自制谱没有上传音源');
        const file = chartAudioFilePath(row.audio_file);
        const stat = await fsPromises.stat(file).catch(() => undefined);
        if (!stat) throw AppError.notFound('音频文件不存在，请联系作者重新上传');

        res.setHeader('Content-Type', 'audio/mpeg');
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');

        const download = req.query.download === '1' || req.query.download === 'true';
        if (download) {
            const filename = `${safeFilename(String(row.title || ''), `chart-${id}`)}.mp3`;
            res.setHeader('Content-Disposition', attachmentHeader(filename));
        }
        const range = download ? null : /^bytes=(\d*)-(\d*)$/.exec(req.get('range')?.trim() ?? '');
        if (range) {
            const start = range[1] ? Number(range[1]) : Math.max(0, stat.size - Number(range[2]));
            const end = range[1] && range[2] ? Math.min(Number(range[2]), stat.size - 1) : stat.size - 1;
            if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= stat.size) {
                res.status(416).setHeader('Content-Range', `bytes */${stat.size}`);
                res.end();
                return;
            }
            res.status(206);
            res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
            res.setHeader('Content-Length', String(end - start + 1));
            await pipeline(fs.createReadStream(file, { start, end }), res).catch(() => (res.headersSent ? res.destroy() : res.status(502).end()));
            return;
        }
        res.setHeader('Content-Length', String(stat.size));
        await pipeline(fs.createReadStream(file), res).catch(() => (res.headersSent ? res.destroy() : res.status(502).end()));
    })
);

/** 详情行 + 作者信息 → serialize 要的形状 */
function authorOf(
    id: number,
    detail: { authorNickname: string; authorAvatar: string | null; authorRole: string }
): { id: number; nickname: string; avatarUrl: string | null; role: string } {
    return { id, nickname: detail.authorNickname, avatarUrl: detail.authorAvatar, role: detail.authorRole };
}

/** 音源切换的入参校验: upstream 或 upload(必须是刚上传成功的 sha1.mp3) */
async function parseAudioPatch(raw: unknown): Promise<Partial<Parameters<typeof chartRepo.update>[1]> | undefined> {
    if (raw === undefined) return undefined;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw AppError.validation('音源参数不合法');
    const a = raw as Record<string, unknown>;
    if (a.kind === 'upstream') {
        return { audioKind: 'upstream', audioFile: null, audioDurationMs: null, audioSampleRate: null };
    }
    if (a.kind === 'upload') {
        if (!config.chartAudioUpload) throw AppError.forbidden('本站已关闭音频上传，请使用官方音源');
        const file = reqStr(a, 'file', { max: 80, alias: '音频文件名' });
        const durationMs = reqInt(a, 'durationMs', { min: 1000, alias: '音频时长' });
        const sampleRate = reqInt(a, 'sampleRate', { min: 8000, max: 192000, alias: '采样率' });
        const path = chartAudioFilePath(file);
        const stat = await fsPromises.stat(path).catch(() => undefined);
        if (!stat) throw AppError.validation('音频还没上传成功，请重新上传');
        return { audioKind: 'upload', audioFile: file, audioDurationMs: durationMs, audioSampleRate: sampleRate };
    }
    throw AppError.validation('音源类型只能是 upstream 或 upload');
}

/** 封面的入参校验: 必须是刚上传成功的内容寻址文件名(白名单正则 + 磁盘存在) */
async function parseCoverRef(raw: unknown): Promise<string | null> {
    if (raw === undefined || raw === null) return null;
    if (typeof raw !== 'string' || raw.length > 80) throw AppError.validation('封面参数不合法');
    if (!(await chartCoverExists(raw))) throw AppError.validation('封面还没上传成功，请重新上传');
    return raw;
}

// ---------------- 序列化 ----------------

interface SongLike {
    musicId: number;
    title: string;
    bandName: string;
    bandId: number;
    jacket: string;
    difficulties: Array<{ id: number; key: string; level: number; displayLevel: number; fullComboCount: number }>;
}

function toSongJson(s: SongLike, server: Server) {
    return {
        musicId: s.musicId,
        title: s.title,
        bandName: s.bandName,
        bandId: s.bandId,
        // 封面直接给可用的图片地址，前端不用自己拼（素材按服/语言分目录）
        jacketUrl: s.jacket ? jacketUrl(server, s.jacket) : undefined,
        jacket: s.jacket,
        difficulties: s.difficulties,
    };
}

/** 本进程已经确认过的曲名缓存键，避免每看一次谱面都多打一次数据库 API */
const titleCacheChecked = new Set<string>();

/** 把曲名写进通用缓存（榜线图例共用）；失败无所谓 */
async function cacheSongTitle(serverRaw: unknown, musicId: number): Promise<void> {
    const server = normalizeServer(serverRaw) ?? 'jp';
    const key = `${server}:${musicId}`;
    if (titleCacheChecked.has(key)) return;
    try {
        if (await getCachedTitle(musicId, server)) {
            titleCacheChecked.add(key);
            return;
        }
        const song = await getSong(server, musicId);
        if (song) {
            await putCachedTitles(server, [{ songId: musicId, title: song.title }]);
            titleCacheChecked.add(key);
            if (titleCacheChecked.size > 4096) titleCacheChecked.clear();
        }
    } catch {
        /* 缓存而已，失败不影响响应 */
    }
}

export { DIFFICULTY_KEYS };
