import express, { Router } from 'express';
import { h } from '../http/errorHandler';
import { AppError } from '../http/errors';
import { ok } from '../utils/response';
import { optStr, pathId } from '../http/validate';
import { limits, rateLimit } from '../http/rateLimit';
import { assertOwner, assertOwnerOrRole, requireAuth } from '../auth/guard';
import { normalizeServer, type Server } from '../constants';
import { BUNDLE_FORMAT, masterBundle, masterBundleResponse } from '../upstream/masterBundle';
import { haneokaRelease } from '../upstream/haneokaRelease';
import { ALL_DIFFICULTIES, liveScoreKitResponse } from '../upstream/liveScoreKit';
import { fetchDeckFile, resolveDeckRuntime } from '../upstream/deckRuntime';
import { getDeckMasterOverlayResponse } from '../upstream/deckMaster';
import { getDeckChartOverlayResponse, parseScoreIdList } from '../upstream/deckCharts';
import { buildCompressedPayload, sendCompressedPayload, type CompressedPayload } from '../http/precompressed';
import { isDeckLine } from '../upstream/deckLine';
import { callBot } from '../upstream/botClient';
import { computeStats, parseUpload } from '../services/gameAccountService';
import { diffImport } from '../services/gameAccountDiff';
import { parseEditedCards, parseEditedItems, parseEditedPlayerName } from '../services/gameAccountEdit';
import { recognizeImage } from '../services/recognition/recognize';
import { decodePng } from '../sonolus/vendor/png';
import { buildHaneokaInventory } from '../services/haneokaExport';
import { buildStarMoeBoxExport } from '../services/starmoeBoxExport';
import { fetchStarMoeSave, isStarMoeOpenEnabled, starMoeStatus } from '../upstream/starmoeOpen';
import { assertClean } from '../services/sensitiveWords';
import { stripControlChars } from '../utils/text';
import * as repo from '../db/repos/gameAccountRepo';
import { parseJson } from '../db/repos/gameAccountRepo';
import { issueCode } from '../db/repos/bindRepo';
import { findById, updateProfileFields } from '../db/repos/userRepo';
import { isGameAccountCategory } from '../types/gameAccount';
import type { GameAccountCards, GameAccountItems, GameAccountSongs, GameAccountStats } from '../types/gameAccount';
import type { GameAccountRow } from '../types/models';

/**
 * 游戏账号包导入。
 *
 * 解析与主数据换算全部在浏览器里完成, 服务端只做三件事:
 *  1. 发主数据 bundle(客户端拿它把 masterId 换成名字);
 *  2. 校验 + 重算汇总, 然后存结果;
 *  3. 按每条记录的可见性开关决定公开下发什么。
 *
 * 可见性**必须在服务端过滤**: 关掉的类别连明细带计数都不进响应,
 * 不能指望前端"拿到了但不显示"。
 */

export const gameAccountRouter = Router();

/** 每用户最多留几条记录。正常用户是「主号 + 小号」这种量级。 */
const MAX_ACCOUNTS_PER_USER = 10;

/** 明细缺失时的空壳（手动/JSON 导入的记录可以没有歌曲；编辑保存时用它拼回整份 upload） */
const EMPTY_CARDS: GameAccountCards = { members: [], supports: [], characters: [] };
const EMPTY_ITEMS: GameAccountItems = { items: [], bandItems: [] };
const EMPTY_SONGS: GameAccountSongs = { results: [], b25: { top: [], totalRating: 0 } };

// ---------------------------------------------------------------- StarMoe 云存档（开放平台）

/**
 * GET /starmoe-status
 *
 * 公开状态：本站是否配置了 StarMoe 开放平台应用（clientID / Secret）。前端据此决定
 * 要不要显示「StarMoe 云存档」导入入口；clientID 是公开的邀请码，Secret 绝不下发。
 */
gameAccountRouter.get(
    '/starmoe-status',
    rateLimit(limits.gameAccountBundle),
    h(async (_req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        ok(res, starMoeStatus());
    })
);

/**
 * POST /starmoe-save  { server, accountId }
 *
 * 凭服务端保存的开放平台 Secret 读取用户已上传并授权给本站的云存档
 * （`GET /api/open/v1/saves/{saveServer}/{accountID}`，响应体是 gzip 压缩的 `_player` JSON）。
 * 原始存档只在内存里过一遍、解压后直接回给浏览器做本地换算，不落盘不入库；
 * 与本地导入一样，只有换算后的结果才会走 POST / 入库。
 */
gameAccountRouter.post(
    '/starmoe-save',
    requireAuth,
    rateLimit(limits.starmoeSave),
    h(async (req, res) => {
        if (!isStarMoeOpenEnabled()) {
            throw AppError.validation('本站尚未启用 StarMoe 云存档导入（站长需要先配置开放平台应用密钥）。');
        }
        const body = (req.body ?? {}) as Record<string, unknown>;
        const server = normalizeServer(body.server);
        if (!server) throw AppError.validation('服务器取值不正确');
        const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : '';
        if (!accountId) throw AppError.validation('请填写存档的玩家 ID（游戏内公开 ID）');
        const fetched = await fetchStarMoeSave(server, accountId);
        res.setHeader('Cache-Control', 'no-store');
        ok(res, fetched);
    })
);

// ---------------------------------------------------------------- 主数据 bundle

/**
 * GET /master-bundle?server=tw
 *
 * 公开端点。几十 KB 的静态数据(按版本变), 缓存头是 `max-age=0 + ETag` 回源校核。
 * 注意: 这台服务器**没有全局 compression 中间件**, 所以 gzip 是自己做了手动发的 ——
 * 别删掉 Content-Encoding 那几行, 否则整份 JSON 会原样出去。
 */
gameAccountRouter.get(
    '/master-bundle',
    rateLimit(limits.gameAccountBundle),
    h(async (req, res) => {
        // 客户端声明它认识哪个格式版本。对不上就明确报错 ——
        // 让它拿到读不懂的数据只会静默算出错位的结果, 那种问题很难查。
        const fmtRaw = req.query.fmt;
        if (fmtRaw !== undefined && Number(fmtRaw) !== BUNDLE_FORMAT) {
            throw AppError.validation('游戏数据的格式已经更新，请刷新页面后重试');
        }

        const server = normalizeServer(req.query.server) ?? 'tw';
        // 注意拿的是 masterBundleResponse —— 里面已经套好统一信封了。
        // 直接用裸 bundle 的话客户端拆不出 data, 会报一句没有信息量的「请求失败」。
        const bundle = await masterBundleResponse(server);

        const etag = `"${server}:${BUNDLE_FORMAT}:${bundle.version.replace(/[^A-Za-z0-9._-]/g, '_')}"`;
        res.setHeader('ETag', etag);
        // **must-revalidate, 不能给长 max-age**: 浏览器拿到一个长 max-age 的副本后,
        // 在过期前根本不会回源, 连 ETag 都用不上 —— 一旦这边改了回包形状,
        // 客户端会抱着旧副本一直报错到自己过期为止(实测踩过: 一小时)。
        // 回源很便宜(版本没变就是一次 304 空响应), 客户端那边还有 IndexedDB 兜着。
        res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
        res.setHeader('Vary', 'Accept-Encoding');

        if (req.headers['if-none-match'] === etag) {
            res.status(304).end();
            return;
        }

        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        if (/\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))) {
            res.setHeader('Content-Encoding', 'gzip');
            res.send(bundle.gzip);
            return;
        }
        res.send(bundle.json);
    })
);

// ---------------------------------------------------------------- 精确组卡（ournotes-deck WASM）

/**
 * GET /deck-runtime?server=tw
 *
 * 精确组卡引擎的数据运行时：解析上游歌曲数据站的 build.json → replay manifest，得到 deck-data
 * 的代理地址与 SHA-256/大小。每次请求都回源（文件很小），响应 no-store —— 客户端只在当前页面
 * 会话里持有、带 TTL、关页面即失。
 */
gameAccountRouter.get(
    '/deck-runtime',
    rateLimit(limits.deckRuntime),
    h(async (req, res) => {
        const server = normalizeServer(req.query.server) ?? 'tw';
        const descriptor = await resolveDeckRuntime(server);
        res.setHeader('Cache-Control', 'no-store');
        ok(res, descriptor);
    })
);

/** deck 文件压缩结果缓存（按内容 SHA；异步压缩，最多留几份） */
const deckFilePayloadCache = new Map<string, Promise<CompressedPayload>>();
function deckFileCompressed(sha256: string, body: Buffer): Promise<CompressedPayload> {
    const hit = deckFilePayloadCache.get(sha256);
    if (hit) return hit;
    const task = buildCompressedPayload(body, { brotli: body.length <= 2 * 1024 * 1024 });
    deckFilePayloadCache.set(sha256, task);
    task.catch(() => deckFilePayloadCache.delete(sha256));
    while (deckFilePayloadCache.size > 4) {
        const oldest = deckFilePayloadCache.keys().next().value;
        if (oldest === undefined || oldest === sha256) break;
        deckFilePayloadCache.delete(oldest);
    }
    return task;
}

/**
 * GET /deck-file?line=intl&path=...&sha256=...&bytes=...
 *
 * 代理歌曲数据站数据目录内的相对文件（目前只有 deck-data.json）。路径先白名单校验，
 * 再确认拼出来的 URL 仍在该数据线的站点目录内；带了 sha256/bytes 时在服务端就校验一遍
 * （Worker 端还会再校验一次）。响应 no-store。
 */
gameAccountRouter.get(
    '/deck-file',
    rateLimit(limits.deckFile),
    h(async (req, res) => {
        const line = String(req.query.line ?? '');
        if (!isDeckLine(line)) throw AppError.validation('line 只能是 intl 或 jp');
        const path = String(req.query.path ?? '');
        const sha = typeof req.query.sha256 === 'string' && /^[0-9a-f]{64}$/.test(req.query.sha256) ? req.query.sha256 : null;
        const bytesRaw = typeof req.query.bytes === 'string' ? Number(req.query.bytes) : NaN;
        const bytes = Number.isSafeInteger(bytesRaw) && bytesRaw > 0 ? bytesRaw : null;
        const file = await fetchDeckFile(line, path, { sha256: sha, bytes });
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-SHA256', file.sha256);
        const isJson = path.endsWith('.json');
        // deck-data 是 4MB 的 JSON，原样发出去在慢链路上会把 Worker 初始化拖到超时；
        // JSON 文本压完只有约五分之一，浏览器 fetch 会自动解压，字节校验仍对得上。
        if (isJson) {
            const payload = await deckFileCompressed(file.sha256, file.body);
            sendCompressedPayload(req, res, payload);
            return;
        }
        res.setHeader('Content-Type', 'application/octet-stream');
        res.send(file.body);
    })
);

/**
 * GET /deck-master?server=tw
 *
 * 实时主数据 overlay：把当前 bdon 主数据投影成 nnnotes.deck-data/1 的列式主数据表（带上 1.3.1
 * 新增的 Arena / Try / MissionStage 等表），Worker 合并到上游 deck-data 快照上再用。响应 no-store；
 * 序列化与压缩结果按主数据版本在进程内复用（见 upstream/deckMaster.ts）。
 */
gameAccountRouter.get(
    '/deck-master',
    rateLimit(limits.deckMaster),
    h(async (req, res) => {
        const server = normalizeServer(req.query.server) ?? 'tw';
        const payload = await getDeckMasterOverlayResponse(server);
        res.setHeader('Cache-Control', 'no-store');
        sendCompressedPayload(req, res, payload);
    })
);

/**
 * GET /deck-charts?server=tw&ids=scoreId,...
 *
 * 缺失谱面补齐：把上游 chart-site 的 nnnotes.live-score/1 谱面转成 deck-data 的 chart 形状。
 * Worker 只为合并后主数据里有、但 deck-data 快照里没有的 scoreId 请求这里。响应 no-store。
 */
gameAccountRouter.get(
    '/deck-charts',
    rateLimit(limits.deckCharts),
    h(async (req, res) => {
        const server = normalizeServer(req.query.server) ?? 'tw';
        const ids = parseScoreIdList(req.query.ids);
        if (!ids.length) throw AppError.validation('ids 不能为空');
        const payload = await getDeckChartOverlayResponse(server, ids);
        res.setHeader('Cache-Control', 'no-store');
        sendCompressedPayload(req, res, payload);
    })
);

// ---------------------------------------------------------------- 组卡器数据

/**
 * GET /chart-efficiency
 *
 * 谱面效率表（时长/物量/评级门槛/得分模型系数）。**与服务器无关** —— 四个服共用同一份
 * 谱面模拟数据，所以缓存只按 bot 给的那一份来，不吃 server 参数。
 * 数据变动很少，进程内缓存住即可。
 */
interface ChartEfficiencyEntry {
    at: number;
    payload: CompressedPayload;
}
let chartEfficiencyCache: ChartEfficiencyEntry | undefined;
let chartEfficiencyInflight: Promise<ChartEfficiencyEntry> | undefined;
const CHART_EFFICIENCY_TTL_MS = 6 * 60 * 60 * 1000;

gameAccountRouter.get(
    '/chart-efficiency',
    rateLimit(limits.gameAccountBundle),
    h(async (req, res) => {
        if (!chartEfficiencyCache || Date.now() - chartEfficiencyCache.at > CHART_EFFICIENCY_TTL_MS) {
            if (!chartEfficiencyInflight) {
                chartEfficiencyInflight = (async () => {
                    const result = await callBot('chartEfficiency');
                    if (result.kind === 'domainError') throw AppError.upstream(result.message);
                    if (result.kind !== 'json') throw AppError.upstream('谱面效率数据格式不正确');
                    const payload = await buildCompressedPayload(JSON.stringify({ ok: true, data: result.data }));
                    const entry: ChartEfficiencyEntry = { at: Date.now(), payload };
                    chartEfficiencyCache = entry;
                    return entry;
                })().finally(() => {
                    chartEfficiencyInflight = undefined;
                });
            }
            await chartEfficiencyInflight;
        }
        // **明确禁止留存**：这张表有 100KB，给了 max-age 就会被浏览器写进磁盘缓存 ——
        // 那是跨会话的，关掉页面下次打开照样端出旧的，客户端那套「会话内 + TTL」就白做了。
        // 进程内那 6 小时是服务端自己的事（它按上游数据版本失效），不影响这里。
        res.setHeader('Cache-Control', 'no-store');
        sendCompressedPayload(req, res, chartEfficiencyCache!.payload);
    })
);

/**
 * GET /live-score-kit?server=tw&musicIds=100110,100111[&difficulties=0,1,2,3]
 *
 * 挑战live「最大出分」用的**逐键计分套件**：计分规则（master 常量 + 技能/条件/目标目录）
 * + 指定挑战曲 × 难度的裁剪谱面（judged 音符 + 技能发动时刻 + 定数）。
 * `difficulties` 不传 = 四难度全给（该模式逐（歌 × 难度）各求一次最优队）。
 *
 * 规则按服取（master 表按服有版本差异），谱面与服务器无关、由 chartSource 的磁盘缓存兜底。
 * 某张谱面拿不到时它不进 `charts`（前端按「该张不出行」处理），整个请求不失败。
 * **禁止留存**：客户端那套「会话内 + TTL」的口径见 client/src/accountPackage/deckDataCache.ts。
 */
gameAccountRouter.get(
    '/live-score-kit',
    rateLimit(limits.gameAccountBundle),
    h(async (req, res) => {
        const server = normalizeServer(req.query.server) ?? 'tw';
        const musicIds = String(req.query.musicIds ?? '')
            .split(',')
            .map(v => Number(v.trim()))
            .filter(v => Number.isFinite(v) && v > 0);
        if (!musicIds.length) throw AppError.validation('musicIds 不能为空');
        if (musicIds.length > 50) throw AppError.validation('musicIds 一次最多 50 首');
        const difficultiesRaw = String(req.query.difficulties ?? '').trim();
        const difficulties = difficultiesRaw
            ? difficultiesRaw.split(',').map(v => Number(v.trim())).filter(v => Number.isInteger(v) && v >= 0 && v <= 3)
            : [...ALL_DIFFICULTIES];
        if (!difficulties.length) throw AppError.validation('difficulties 里没有合法难度（0=EZ…3=EX）');
        const body = await liveScoreKitResponse(server, difficulties, musicIds);
        // 规则 + 每首谱面约 330KB：没有全局 compression，gzip 得手动发（照 master-bundle 的做法）
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Vary', 'Accept-Encoding');
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        if (/\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))) {
            res.setHeader('Content-Encoding', 'gzip');
            res.send(body.gzip);
            return;
        }
        res.send(body.json);
    })
);

/**
 * GET /event-context?server=jp
 *
 * 当前进行中的活动 + 各得分评级的活动点数与掉落（活动模式的收益要用），
 * 外加组卡器要的两样：活动加成乐队 `bonusBandIds`、活动挑战曲池 `challengeMusicIds`。
 * 没有活动在跑时返回 `{ event: null }` —— 这不是错误，前端据此把活动模式置灰。
 */
/**
 * 活动上下文是组卡页每次进入都要的；bot 那边要解析当前活动与报酬表，
 * 实测一次几百毫秒到几秒。活动切换本来就不频繁，这里只做 30 秒的进程内缓存 +
 * 并发合并（同一个服同时被多人打开时只问 bot 一次）；客户端仍然 no-store。
 */
const EVENT_CONTEXT_TTL_MS = 30_000;
const eventContextCache = new Map<string, { at: number; data: unknown }>();
const eventContextInflight = new Map<string, Promise<unknown>>();

gameAccountRouter.get(
    '/event-context',
    rateLimit(limits.query),
    h(async (req, res) => {
        const server = normalizeServer(req.query.server) ?? 'tw';
        const hit = eventContextCache.get(server);
        let data: unknown;
        if (hit && Date.now() - hit.at < EVENT_CONTEXT_TTL_MS) {
            data = hit.data;
        } else {
            let task = eventContextInflight.get(server);
            if (!task) {
                task = (async () => {
                    const result = await callBot('eventDeckContext', { displayedServerList: server });
                    if (result.kind === 'domainError') throw AppError.upstream(result.message);
                    if (result.kind !== 'json') throw AppError.upstream('活动数据格式不正确');
                    eventContextCache.set(server, { at: Date.now(), data: result.data });
                    return result.data;
                })().finally(() => eventContextInflight.delete(server));
                eventContextInflight.set(server, task);
            }
            data = await task;
        }
        // 这是全站最善变的一份数据（活动一换整份就不同），一律不许留副本
        res.setHeader('Cache-Control', 'no-store');
        ok(res, data);
    })
);

// ---------------------------------------------------------------- 我自己导入的记录

gameAccountRouter.get(
    '/mine',
    requireAuth,
    h(async (req, res) => {
        const [rows, user] = await Promise.all([repo.listByUser(req.user!.id), findById(req.user!.id)]);
        const bound = boundRecordId(rows, user?.profile ? parseProfileSafe(user.profile) : undefined);
        ok(res, { items: rows.map(repo.toSummary), boundId: bound });
    })
);

// ---------------------------------------------------------------- 导入

gameAccountRouter.post(
    '/',
    requireAuth,
    rateLimit(limits.gameAccountImport),
    h(async (req, res) => {
        const userId = req.user!.id;

        const body = (req.body ?? {}) as Record<string, unknown>;
        let upload = parseUpload(body);

        // 手动添加 / 截图识别 / 旧版 haneoka JSON 没有游戏 uid，新建的数据是用户在编辑器里手改的，
        // 必须走与 PATCH 相同的严格校验（未知卡、重复卡、等级上限）。**不能只信客户端的
        // `strict` 标记**——那可以被伪造绕过。存档导入有 uid，继续用宽松钳位，
        // 避免游戏数据版本差导致整包被拒。
        if (upload.player.uid === null || body.strict === true) {
            const { bundle } = await masterBundle(upload.player.server);
            upload = {
                ...upload,
                cards: parseEditedCards(bundle, body.cards),
                items: parseEditedItems(bundle, body.items, null),
                player: { ...upload.player, name: parseEditedPlayerName(upload.player.name) },
            };
        }

        // 备注名是用户自己填的、会公开显示, 所以过一遍敏感词与长度
        const labelRaw = optStr(body, 'label', { max: 32 });
        const label = labelRaw ? stripControlChars(labelRaw).trim() : '';
        if (label) assertClean(label, '备注');

        const existing = await repo.listByUser(userId);
        // 同帐号重导走覆盖, 不占新名额。
        // game_uid 为 NULL 的记录之间没有可判定的同一性（数据库也按 NULL != NULL 处理），
        // 不能拿它当“同一个号”来跳过条数上限。
        const willOverwrite =
            upload.player.uid !== null &&
            existing.some(r => r.game_uid === upload.player.uid && r.server === upload.player.server);
        if (!willOverwrite && existing.length >= MAX_ACCOUNTS_PER_USER) {
            throw AppError.conflict(`最多保留 ${MAX_ACCOUNTS_PER_USER} 个账号的记录，请先删除一些`);
        }

        // 本次导入改了哪些数据：覆盖已有记录时与旧明细逐项比较；新建记录等价于全部新增。
        // 旧行要单独 getRow（列表只带 stats，不含三份明细大字段）。
        const oldSummary = upload.player.uid !== null
            ? existing.find(r => r.game_uid === upload.player.uid && r.server === upload.player.server)
            : undefined;
        const oldRow = oldSummary ? await repo.getRow(oldSummary.id) : undefined;

        // haneoka API 只提供 Box（卡库/养成）与游戏账号资料，没有歌曲成绩和一般道具库存。
        // 如果同一游戏账号之前用存档包导入过（有成绩/道具库存），haneoka API 导入/覆盖时
        // 保留旧成绩与一般道具库存，只更新它能提供的那部分，避免把已有数据清空。
        const fromHaneokaApi = upload.player.packageId === 'haneoka-api';
        if (fromHaneokaApi && oldRow) {
            const oldSongs = parseJson<GameAccountSongs | null>(oldRow.songs_data, null);
            const oldItems = parseJson<GameAccountItems | null>(oldRow.items_data, null);
            if (!upload.songs.results.length && oldSongs && oldSongs.results.length) {
                upload = { ...upload, songs: oldSongs };
            }
            if (!upload.items.items.length && oldItems && oldItems.items.length) {
                upload = { ...upload, items: { ...upload.items, items: oldItems.items } };
            }
        }

        const changes = diffImport(
            {
                cards: oldRow ? parseJson<GameAccountCards | null>(oldRow.cards_data, null) : null,
                items: oldRow ? parseJson<GameAccountItems | null>(oldRow.items_data, null) : null,
                songs: oldRow ? parseJson<GameAccountSongs | null>(oldRow.songs_data, null) : null,
            },
            upload
        );

        const stats = computeStats(upload);
        const { id, created } = await repo.upsert({
            userId,
            gameUid: upload.player.uid,
            server: upload.player.server,
            packageId: upload.player.packageId,
            playerName: upload.player.name,
            masterVersion: upload.player.masterVersion || null,
            ...(upload.player.tgwCardRank !== undefined ? { tgwCardRank: upload.player.tgwCardRank } : {}),
            stats,
            cards: upload.cards,
            items: upload.items,
            songs: upload.songs,
        });

        // 备注名 + 可选的可见性开关。手动添加/截图识别/haneoka API 这些来源没有成绩数据，
        // 客户端会带 `visibility: { songs: false }` 来覆盖掉建表默认的「全公开」——
        // 否则一条空记录会对外显示「0 首有记录」，看起来像成绩被清空了。
        // 存档导入不带 visibility，行为与以前完全一致。
        const smallFields: Parameters<typeof repo.updateVisibility>[1] = {};
        if (label) smallFields.label = label;
        // 新建时带游戏账号 UID 的来源（haneoka API）可以同时填上玩家公开 ID（1~15 位数字）
        if (body.playerId !== undefined) {
            const raw = String(body.playerId ?? '').trim();
            if (raw && !/^\d{1,15}$/.test(raw)) throw AppError.validation('玩家 ID 只能是 1~15 位数字');
            if (raw && upload.player.uid === null) {
                throw AppError.validation('没有游戏账号 UID 的记录填不了玩家 ID');
            }
            smallFields.playerId = raw || null;
        }
        const vis = (body.visibility ?? {}) as Record<string, unknown>;
        if (vis.cards !== undefined) smallFields.showCards = vis.cards === true;
        if (vis.items !== undefined) smallFields.showItems = vis.items === true;
        // haneoka API 覆盖已有记录时保留原来的歌曲公开开关（旧记录可能已有成绩且用户开了公开）
        if (vis.songs !== undefined && !(fromHaneokaApi && oldRow)) smallFields.showSongs = vis.songs === true;
        if (Object.keys(smallFields).length) await repo.updateVisibility(id, smallFields);

        const row = await repo.getRow(id);
        ok(res, { account: row ? repo.toSummary(row) : null, created, changes });
    })
);

// ---------------------------------------------------------------- 绑定

/**
 * POST /:id/bind —— 把这条记录的游戏帐号绑到账号上。
 *
 * 落在 `profile.gameUid` / `profile.gamePackage` / `profile.server`, **不动 `playerId`**:
 * playerId 是用户手填的交友 ID(限 15 位数字), 而游戏帐号是 int64(最多 20 位),
 * 写进去会被 authRoutes 的 slice(0,15) 截断。两者是不同的东西。
 *
 * 「解绑」= 清掉 gameUid/gamePackage —— 用户直接在资料表单里改也等效, 不需要额外接口。
 * 绑定状态是**算出来的**(拿 profile.gameUid 跟每条记录比), 不落一个 is_bound 列:
 * 存一列的话, 用户一手动改资料它就与现实脱节了。
 */
gameAccountRouter.post(
    '/:id/bind',
    requireAuth,
    rateLimit(limits.write),
    h(async (req, res) => {
        const id = pathId(req.params.id, '记录 ID');
        const row = await repo.getRow(id);
        if (!row) throw AppError.notFound('记录不存在');
        // 绑定只认本人: 管理员也不该能把别人的号绑到自己名下
        if (Number(row.user_id) !== req.user!.id) throw AppError.forbidden('只能绑定自己的记录');

        const user = await findById(req.user!.id);
        const current = user?.profile ? parseProfileSafe(user.profile) : {};

        // 顺手把「游戏 ID」（playerId）也填上 —— 那是公开资料里露出的那个字段，也是交友搜索用的。
        // 但它是 **1~15 位数字**的校验，而游戏 uid 理论上能到 19 位，所以只在放得下时才填；
        // 放不下就只留 gameUid（它没有长度限制），不去污染一个会被截断 / 被交友接口拒掉的字段。
        const uid = row.game_uid ?? '';
        const playerId = /^\d{1,15}$/.test(uid) ? uid : (current.playerId as string | undefined);

        await updateProfileFields(req.user!.id, {
            profile: {
                ...current,
                playerId,
                gameUid: row.game_uid ?? undefined,
                gamePackage: row.package_id || undefined,
                server: row.server as Server,
            },
        });

        const rows = await repo.listByUser(req.user!.id);
        ok(res, { items: rows.map(repo.toSummary), boundId: id });
    })
);

gameAccountRouter.post(
    '/unbind',
    requireAuth,
    rateLimit(limits.write),
    h(async (req, res) => {
        const user = await findById(req.user!.id);
        if (!user) throw AppError.notFound('用户不存在');
        const current = parseProfileSafe(user.profile);
        const next = { ...current };
        delete next.gameUid;
        delete next.gamePackage;
        // 「游戏 ID」是用户自己也能填的字段，所以**只清掉明显是绑定写进去的那个值**
        // （等于刚解绑的 gameUid）。用户自己手填过的 id 不动 —— 解绑不该顺手删用户的数据。
        if (current.playerId !== undefined && current.playerId === current.gameUid) {
            delete next.playerId;
        }
        await updateProfileFields(req.user!.id, { profile: next });
        ok(res, { boundId: null });
    })
);

/**
 * POST /:id/bind-code —— 为某个账号包签发 bot 绑定码。
 *
 * 用户在 QQ 里用「绑定 <码>」把它兑换成「QQ ↔ 该账号」的绑定(证明归属, 不携带任何
 * 读取权限 —— bot 侧的展示一律按公开开关来)。要求该账号包先填好自己的**玩家 ID**,
 * 因为 bot 侧就靠它查档、对上号。
 */
gameAccountRouter.post(
    '/:id/bind-code',
    requireAuth,
    rateLimit(limits.write),
    h(async (req, res) => {
        const id = pathId(req.params.id, '记录 ID');
        const row = await repo.getRow(id);
        if (!row) throw AppError.notFound('记录不存在');
        // 绑定码只能由记录本人签发：bot 兑换时还会再核对 user_id，管理员代签也兑不了
        assertOwner(req.user, Number(row.user_id), '导入记录');

        // 绑定码本身不携带读取权限, 但 bot 侧要按「玩家 ID」把记录对到 QQ 上, 而玩家 ID
        // 只允许填在账号包导入的记录上(见 PATCH 里的说明)——所以这里也拦一道。
        if (!row.game_uid) {
            throw AppError.validation(
                '「bot 绑定码」只能签在带有游戏账号身份的记录上（存档包 / haneoka API 来源）——' +
                    '手动添加 / 截图识别没有可核对的游戏账号；请先导入一次账号包或 haneoka API 账号。'
            );
        }
        const playerId = (row.player_id ?? '').trim();
        if (!playerId) {
            throw AppError.validation('请先在这条账号包上填写「玩家 ID」（游戏里的公开 ID），再生成绑定码');
        }
        const { code, expiresAt } = await issueCode(req.user!.id, id);
        ok(res, { code, expiresAt });
    })
);

// ---------------------------------------------------------------- 改可见性 / 备注 / 删除

gameAccountRouter.patch(
    '/:id',
    requireAuth,
    rateLimit(limits.write),
    h(async (req, res) => {
        const id = pathId(req.params.id, '记录 ID');
        const row = await repo.getRow(id);
        if (!row) throw AppError.notFound('记录不存在');
        assertOwnerOrRole(req.user, Number(row.user_id), 'admin_low', '导入记录');

        const body = (req.body ?? {}) as Record<string, unknown>;
        const fields: Parameters<typeof repo.updateVisibility>[1] = {};

        // 三个开关。用 `=== undefined` 判断有没有传, 而不是真假值 —— 关掉就是传 false
        const vis = (body.visibility ?? {}) as Record<string, unknown>;
        if (vis.cards !== undefined) fields.showCards = vis.cards === true;
        if (vis.items !== undefined) fields.showItems = vis.items === true;
        if (vis.songs !== undefined) fields.showSongs = vis.songs === true;

        const labelRaw = optStr(body, 'label', { max: 32 });
        if (labelRaw !== undefined) {
            const label = stripControlChars(labelRaw).trim();
            if (label) assertClean(label, '备注');
            fields.label = label;
        }

        // 改服务器：用来纠正「导入时选错了服」。
        //
        // 之所以能只改一个字段就修好：存下来的卡/道具/歌曲明细全是 **master id + 数值**，
        // 本身与服务器无关 —— 名字、图标、加成率都是渲染时拿 bundle 现查的。
        // 唯一会残留偏差的是 B25 里已经解析好的谱面等级（那是导入时按旧服算的），
        // 所以界面上要提示「B25 建议重新导入」。
        // T.G.W CARD 等级：**存档里读不到**，所以由用户自己填（全量模型的 tgw_card 组件要用）。
        // 1 = 没订阅、没有加成；上限 21 与游戏的档位数一致。
        if (body.tgwCardRank !== undefined) {
            const rank = Number(body.tgwCardRank);
            if (!Number.isInteger(rank) || rank < 1 || rank > 21) {
                throw AppError.validation('T.G.W CARD 等级必须是 1~21 的整数');
            }
            fields.tgwCardRank = rank;
        }

        // 玩家公开 ID(游戏里查档用, 1~15 位数字, 与资料页的 playerId 同规格)。
        // 存档里读不到(aid 是另一套), 由用户按账号填; bot 侧绑定/查档都靠它。空串 = 清除。
        //
        // **只对带游戏账号身份的记录开放**(game_uid 非空 = 存档包 / haneoka API 来源, 有账号可核对)。
        // 手动添加 / 截图识别 / 旧版 haneoka JSON 都没有账号身份, 放任它们填 ID 就等于随便认领一个
        // 玩家的查档记录 —— bot 按玩家 ID 反查时取的是最近更新的那条, 真正的主人会被顶掉。
        // 清空(空串)任何时候都放行: 它只会撤掉认领, 抢不走别人的号。
        if (body.playerId !== undefined) {
            const raw = String(body.playerId ?? '').trim();
            if (raw && !/^\d{1,15}$/.test(raw)) throw AppError.validation('玩家 ID 只能是 1~15 位数字');
            if (raw && !row.game_uid) {
                throw AppError.validation(
                    '手动添加 / 截图识别等没有可核对游戏账号的记录填不了玩家 ID。' +
                        '要用玩家 ID 查档或绑到 QQ，请导入一次账号包或 haneoka API 账号。'
                );
            }
            fields.playerId = raw || null;
        }

        const serverRaw = body.server;
        let serverChanged: Server | undefined;
        if (serverRaw !== undefined) {
            const next = normalizeServer(serverRaw);
            if (!next) throw AppError.validation('服务器取值不正确');
            if (next !== row.server) {
                serverChanged = next;
                fields.server = next;
            }
        }

        // ---- 明细编辑（卡库 / 道具 / 游戏昵称）----
        //
        // 只有请求里真的带了这些字段才加载主数据走严格校验 —— DeckBuilder 每次计算都会
        // 自动 PATCH 一次 tgwCardRank，那条热路径必须保持「零上游依赖」，不然上游一抖
        // 用户的 TGW 就悄悄存不进去了。
        //
        // 与导入路径（宽松钳位）不同：这里是用户手改的数据，非法就整单拒绝并指出哪一行。
        // 只改昵称时 stats 原样写回（列 NOT NULL）；改明细时用库里读回的歌曲重算，
        // 保证 stats 与明细一致、歌曲聚合保持不变。
        const wantsCards = body.cards !== undefined;
        const wantsItems = body.items !== undefined;

        let nextCards: GameAccountCards | undefined;
        let nextItems: GameAccountItems | undefined;
        let nextStats: GameAccountStats | undefined;

        if (wantsCards || wantsItems) {
            const { bundle } = await masterBundle(row.server as Server);
            const storedCards = parseJson<GameAccountCards | null>(row.cards_data, null) ?? EMPTY_CARDS;
            const storedItems = parseJson<GameAccountItems | null>(row.items_data, null);
            nextCards = wantsCards ? parseEditedCards(bundle, body.cards) : storedCards;
            nextItems = wantsItems ? parseEditedItems(bundle, body.items, storedItems) : storedItems ?? EMPTY_ITEMS;
            nextStats = statsFromRow(row, nextCards, nextItems);
        }

        // 昵称没变就不重新过敏感词：旧导入记录里可能存在当时未校验的名字，
        // 不能让“改一张卡”因为这个名字被整单拒绝。真改名时才走严格校验。
        let nextName: string | undefined;
        if (body.playerName !== undefined) {
            const candidate = typeof body.playerName === 'string' ? stripControlChars(body.playerName).trim().slice(0, 64) : null;
            if (candidate === null || candidate !== (row.player_name ?? '')) {
                nextName = parseEditedPlayerName(body.playerName);
            }
        }

        // 改服务器时若有同账号同服的另一条记录, 会被合并进来(merged 非空) —— 客户端要提示用户
        const { merged } = await repo.updateVisibility(id, fields);

        if (nextStats || nextName !== undefined) {
            await repo.updateData(id, {
                stats:
                    nextStats ??
                    parseJson<GameAccountStats | null>(row.stats, null) ??
                    statsFromRow(row, parseJson(row.cards_data, null) ?? EMPTY_CARDS, parseJson(row.items_data, null) ?? EMPTY_ITEMS),
                ...(nextCards !== undefined ? { cards: nextCards } : {}),
                ...(nextItems !== undefined ? { items: nextItems } : {}),
                ...(nextName !== undefined ? { playerName: nextName } : {}),
            });
        }

        // 这条正好是当前绑定的记录时，把绑定里的服务器一起改掉，免得绑定状态对不上
        if (serverChanged) {
            const user = await findById(req.user!.id);
            const current = user?.profile ? parseProfileSafe(user.profile) : {};
            if (current.gameUid && current.gameUid === row.game_uid) {
                await updateProfileFields(req.user!.id, {
                    profile: { ...current, server: serverChanged },
                });
            }
        }

        const updated = await repo.getRow(id);
        ok(res, { account: updated ? repo.toSummary(updated) : null, merged });
    })
);

gameAccountRouter.delete(
    '/:id',
    requireAuth,
    rateLimit(limits.write),
    h(async (req, res) => {
        const id = pathId(req.params.id, '记录 ID');
        const row = await repo.getRow(id);
        if (!row) throw AppError.notFound('记录不存在');
        assertOwnerOrRole(req.user, Number(row.user_id), 'admin_low', '导入记录');

        await repo.softDelete(id);

        // 删的正好是当前绑定的那个帐号时顺手解绑, 否则会留下一串指向已删记录的绑定
        const user = await findById(req.user!.id);
        const current = user?.profile ? parseProfileSafe(user.profile) : {};
        if (current.gameUid && current.gameUid === row.game_uid && current.server === row.server) {
            const next = { ...current };
            delete next.gameUid;
            delete next.gamePackage;
            await updateProfileFields(req.user!.id, { profile: next });
        }
        ok(res, { deleted: true });
    })
);

// ---------------------------------------------------------------- 截图识别

/** 单张截图的体积上限（客户端上传前会用 canvas 压到 ≤2048px 并转 PNG） */
const RECOGNIZE_MAX_BYTES = 12 * 1024 * 1024;
/** 解出来的像素上限：4096² 与 16MP 两个都卡（与 haneoka 的识别服务同一口径） */
const RECOGNIZE_MAX_SIDE = 4096;
const RECOGNIZE_MAX_AREA = 16_000_000;

/**
 * POST /recognize?server=tw&kind=members|snapshots|auto
 *
 * 裸流上传**一张** PNG（客户端先用 canvas 重编码，JPEG/HEIC 在浏览器侧就消化掉了），
 * 服务端跑网格 → 对卡 → 等级读数，返回逐格的观测结果。客户端逐张传、逐张给进度，
 * 与 haneoka 的识别任务流同一形态（那边也是上传识别）。
 *
 * `kind=auto`（客户端默认）：成员/留影两套参照各跑一遍，按「认出来的卡数与匹配分」
 * 择优返回 —— 用户不用自己分辨这批截图是哪个列表。
 *
 * 全流程只读：图片不落盘、不入库；识别结果由客户端校对后才走 POST / 保存。
 */
gameAccountRouter.post(
    '/recognize',
    requireAuth,
    rateLimit(limits.recognition),
    express.raw({ type: () => true, limit: RECOGNIZE_MAX_BYTES }),
    h(async (req, res) => {
        const server = normalizeServer(req.query.server) ?? 'tw';
        const kindRaw = String(req.query.kind ?? 'auto');
        if (kindRaw !== 'members' && kindRaw !== 'snapshots' && kindRaw !== 'auto') {
            throw AppError.validation('kind 必须是 members / snapshots / auto');
        }
        const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        if (!buf.length) throw AppError.validation('没有收到图片数据（请用 PNG 上传）');
        if (buf.length > RECOGNIZE_MAX_BYTES) throw AppError.validation('图片太大了，请压缩后再试');

        let img;
        try {
            img = decodePng(buf);
        } catch {
            throw AppError.validation('图片格式不支持：请用 PNG（浏览器里会自动转好；直传只收 PNG）');
        }
        if (img.width > RECOGNIZE_MAX_SIDE || img.height > RECOGNIZE_MAX_SIDE || img.width * img.height > RECOGNIZE_MAX_AREA) {
            throw AppError.validation('图片尺寸太大了（最长边 4096px、总面积 1600 万像素以内）');
        }

        let result;
        if (kindRaw === 'auto') {
            // 两套参照各跑一遍，择优：认出来的卡数优先，其次匹配分总和；没网格的直接排除
            const quality = (r: Awaited<ReturnType<typeof recognizeImage>>): number => {
                if (!r.grid) return -1;
                const hits = r.observations.filter(o => o.cardId !== null);
                return hits.length + hits.reduce((sum, o) => sum + (o.candidates[0]?.score ?? 0), 0);
            };
            const asMembers = await recognizeImage(img, server, 'members');
            const asSnapshots = await recognizeImage(img, server, 'snapshots');
            result = quality(asSnapshots) > quality(asMembers) ? asSnapshots : asMembers;
        } else {
            result = await recognizeImage(img, server, kindRaw);
        }
        res.setHeader('Cache-Control', 'no-store');
        ok(res, result);
    })
);

// ---------------------------------------------------------------- haneoka 卡库 JSON

/**
 * GET /haneoka-release?server=tw
 *
 * haneoka.org 的「数据版本身份」探测（导出卡库 JSON 时写进 releaseId）。
 * 公开只读、内容就是对方公开响应头，留这个端点是为了不导出也能核对映射
 * （jp→jp，tw/en/kr→intl）。**拿不到不是错误** —— 导出照样能走，省略该字段而已。
 */
gameAccountRouter.get(
    '/haneoka-release',
    rateLimit(limits.gameAccountBundle),
    h(async (req, res) => {
        const server = normalizeServer(req.query.server) ?? 'tw';
        const info = await haneokaRelease(server);
        res.setHeader('Cache-Control', 'no-store');
        ok(res, {
            server,
            region: info.region,
            releaseId: info.releaseId ?? null,
            sourceId: info.sourceId ?? null,
        });
    })
);

/**
 * GET /:id/export/haneoka
 *
 * 把一条记录导出成 haneoka 组队工具可导入的卡库 JSON（格式细节见 services/haneokaExport.ts）。
 * **仅所有者**：导出的是整份卡库（不管三个可见性开关），不能借导出绕过隐私开关。
 * 响应走统一信封，客户端自己拼 Blob 下载 —— 全站没有 Content-Disposition 的先例。
 */
gameAccountRouter.get(
    '/:id/export/haneoka',
    requireAuth,
    rateLimit(limits.query),
    h(async (req, res) => {
        const id = pathId(req.params.id, '记录 ID');
        const row = await repo.getRow(id);
        if (!row) throw AppError.notFound('记录不存在');
        // 导出不受可见性开关限制，所以必须严格限定本人（管理员也不行）
        assertOwner(req.user, Number(row.user_id), '导入记录');

        const cards = parseJson<GameAccountCards | null>(row.cards_data, null);
        const items = parseJson<GameAccountItems | null>(row.items_data, null);
        const rel = await haneokaRelease(row.server as Server);

        // 「全账号角色评级合计」要拿主数据里的角色总数判断覆盖度；主数据拿不到就不给合计
        let knownCharacterCount = 0;
        try {
            const { bundle } = await masterBundle(row.server as Server);
            knownCharacterCount = bundle.chars.length;
        } catch {
            knownCharacterCount = 0;
        }

        const payload = buildHaneokaInventory({
            server: row.server as Server,
            cards,
            items,
            tgwCardRank: Number(row.tgw_card_rank ?? 1),
            releaseId: rel.releaseId,
            knownCharacterCount,
        });

        // 用户数据派生物，任何一层都别留副本
        res.setHeader('Cache-Control', 'no-store');
        ok(res, payload);
    })
);

/**
 * GET /:id/export/starmoe-box
 *
 * 把一条记录导出成 StarMoe Box 的本地备份 JSON（`starmoe-{intl|jp}-{profileId}.json`），
 * StarMoe Box 可以「选择文件」重新导入它。**仅所有者**（与 haneoka 导出一致，不受可见性开关限制）。
 * 需要记录带游戏账号 UID（`_profileId`）—— 手动 / 截图 / haneoka 来源没有 UID，导不了。
 * 返回 `{ fileName, text }`：text 里 int64 的 `_profileId` 是未加引号的原始数字，客户端直接存文件。
 */
gameAccountRouter.get(
    '/:id/export/starmoe-box',
    requireAuth,
    rateLimit(limits.query),
    h(async (req, res) => {
        const id = pathId(req.params.id, '记录 ID');
        const row = await repo.getRow(id);
        if (!row) throw AppError.notFound('记录不存在');
        assertOwner(req.user, Number(row.user_id), '导入记录');

        const { bundle } = await masterBundle(row.server as Server);
        const payload = buildStarMoeBoxExport({
            server: row.server as Server,
            uid: row.game_uid,
            playerName: row.player_name ?? '',
            cards: parseJson<GameAccountCards | null>(row.cards_data, null),
            items: parseJson<GameAccountItems | null>(row.items_data, null),
            songs: parseJson<GameAccountSongs | null>(row.songs_data, null),
            updatedAt: row.updated_at ? new Date(row.updated_at).getTime() : undefined,
            bundle,
        });
        res.setHeader('Cache-Control', 'no-store');
        ok(res, { fileName: payload.fileName, saveServer: payload.saveServer, text: payload.text });
    })
);

// ---------------------------------------------------------------- 明细

/**
 * GET /:id?category=cards
 *
 * 私有记录只有主人能看; 公开记录按开关放行。**关掉的类别一律 404**,
 * 不返回"空对象" —— 空对象等于承认"这条记录有这个类别"。
 */
gameAccountRouter.get(
    '/:id',
    h(async (req, res) => {
        const id = pathId(req.params.id, '记录 ID');
        const row = await repo.getRow(id);
        if (!row) throw AppError.notFound('记录不存在');

        const isOwner = req.user?.id === Number(row.user_id);
        if (!isOwner && row.deleted_at) throw AppError.notFound('记录不存在');

        const categoryRaw = req.query.category;
        if (!isGameAccountCategory(categoryRaw)) throw AppError.validation('category 必须是 cards / items / songs');
        const category = categoryRaw;

        const visible =
            category === 'cards' ? row.show_cards : category === 'items' ? row.show_items : row.show_songs;
        if (!isOwner && Number(visible) !== 1) throw AppError.notFound('该内容未公开');

        const data = await repo.getDetailCategory(id, category);
        // 玩家自己的卡库/道具：可变（重新导入就变了）且是私密数据，别让任何一层缓存留下副本
        res.setHeader('Cache-Control', 'no-store');
        ok(res, { account: repo.toSummary(row), category, data: data ?? null });
    })
);

// ---------------------------------------------------------------- 小工具

/**
 * 用库里的歌曲 + 编辑后的卡库/道具重算汇总（编辑保存用）。
 * 歌曲明细不参与编辑，从行里原样读回，让 computeStats 的歌曲聚合保持稳定。
 */
function statsFromRow(row: GameAccountRow, cards: GameAccountCards, items: GameAccountItems): GameAccountStats {
    return computeStats({
        player: {
            name: row.player_name ?? '',
            uid: row.game_uid,
            packageId: row.package_id ?? '',
            server: row.server as Server,
            masterVersion: row.master_version ?? '',
        },
        cards,
        items,
        songs: parseJson<GameAccountSongs | null>(row.songs_data, null) ?? EMPTY_SONGS,
    });
}

function parseProfileSafe(v: unknown): Record<string, unknown> {
    if (!v) return {};
    if (typeof v === 'string') {
        try {
            return JSON.parse(v) as Record<string, unknown>;
        } catch {
            return {};
        }
    }
    return typeof v === 'object' ? (v as Record<string, unknown>) : {};
}

/** 当前绑定的那条记录 id: 拿用户的 profile.gameUid 跟记录比出来 */
export function boundRecordId(rows: GameAccountRow[], profile: Record<string, unknown> | undefined): number | null {
    const uid = profile?.gameUid;
    if (typeof uid !== 'string' || !uid) return null;
    const server = profile?.server;
    const hit = rows.find(r => r.game_uid === uid && (server === undefined || r.server === server));
    return hit ? Number(hit.id) : null;
}

/** 给 GET /api/profile/:id 用: 某用户所有公开记录的摘要 */
export async function publicSummariesFor(userId: number): Promise<ReturnType<typeof repo.toSummary>[]> {
    const rows = await repo.listByUser(userId);
    return rows.map(repo.toSummary);
}
