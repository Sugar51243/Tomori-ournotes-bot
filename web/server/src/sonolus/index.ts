import { keepAliveFetch } from '../http/keepAliveFetch';
import { Router, type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { config } from '../config';
import { limits, rateLimit } from '../http/rateLimit';
import { logger, describeError } from '../logger';
import { chartCoverFilePath, chartCoverMime } from '../services/chartCover';
import { chartAudioFilePath } from '../services/chartAudio';
import * as chartRepo from '../db/repos/chartRepo';
import { fetchChartAudio, type ChartDifficulty } from '../upstream/chartSource';
import { getDefaultItem, listDefaultNames, warmDefaultAssets, type DefaultKind } from './defaults';
import { warmMirror } from './mirrorAssets';
import { engineOrigin, getEngineItem } from './engine';
import { getOfficialItem, listableOfficialNames, refreshOfficialAssets } from './officialAssets';
import {
    DIFFICULTY_LABEL,
    DIFFICULTY_ORDER,
    coverUrlOf,
    customCompat,
    customLevelData,
    customLevelItemById,
    listCustomLevels,
    listOfficialLevels,
    matchesCustomRow,
    matchesOfficialEntry,
    officialEntries,
    officialJacketPng,
    officialLevelData,
    officialLevelItem,
    officialSongOf,
    officialLevelName,
    parseLevelName,
} from './levels';
import { contentTypeOf, putAsset, readAsset } from './srl';
import { serverDescription, serverTitle, ui } from './strings';
import { localeOf } from './text';
import type { ItemDetails, ItemInfo, ItemList, LevelItem, SearchForm, ServerInfo, ServerOption } from './types';

/**
 * Sonolus 服务器（谱面 + 引擎）。
 *
 * 挂载在**根路径** `/sonolus`（不是 /api）：Sonolus 客户端按固定路径拉取，
 * 响应体也是它自己的 schema，不套本站的 {ok,data} 信封。
 *
 * 客户端版本差异：列表接口同时接受 GET(query) 与 POST(JSON body) 两种形态
 * （老客户端用 GET query，新规范是 POST JSON），下面的 `listParams()` 统一合并。
 */

const PAGE_MAX = 100;

/** 合并 query / body 两种列表请求形态 */
function listParams(req: Request): { page: number; cursor: number; type: string; keywords: string; family: string; difficulty: string } {
    const src = { ...(req.query as Record<string, unknown>), ...((req.body ?? {}) as Record<string, unknown>) };
    const num = (v: unknown, def = 0) => {
        const n = Number(v);
        return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : def;
    };
    const str = (v: unknown) => (typeof v === 'string' ? v : '');
    // cursor 是 offset 的字符串形式（pageCount=-1 的游标模式）
    const cursor = str(src.cursor) ? num(src.cursor) : 0;
    return {
        page: num(src.page),
        cursor,
        type: str(src.type) || 'quick',
        keywords: str(src.keywords) || str(src.query) || '',
        family: str(src.family) || 'all',
        difficulty: str(src.difficulty) || '',
    };
}

function offsetOf(params: { page: number; cursor: number }, size: number): number {
    return params.cursor > 0 ? params.cursor : params.page * size;
}

/**
 * 【临时 · 排查用，问题定位后连同 data/sonolus-debug.txt 一起删掉】
 * 把 `web/server/data/sonolus-debug.txt` 的内容改成下面某个词（读盘即时生效，**不用重启**），
 * /sonolus/levels/info 就会返回裁剪过的 payload，用来二分客户端到底卡在哪一段：
 *   minimal    → 只返回 {sections: []}
 *   nosections → 保留 title/searches，sections 为空
 *   noitems    → 分区都在，但每个分区不装 item
 *   nosearch   → 去掉 searches（和首页一样没有表单）
 *   notitle    → 去掉顶层 title
 * 空文件或文件不存在 = 正常返回。
 */
function debugVariant(): string {
    try {
        // 只留可打印 ASCII 再小写: 用 PowerShell 的 `echo x > file` 写出来是 UTF-16,
        // 直接按 utf8 读会夹一堆 NUL, 过滤掉才认得出来
        return fs
            .readFileSync(path.resolve(__dirname, '..', '..', 'data', 'sonolus-debug.txt'), 'utf8')
            .replace(/[^\x20-\x7e]/g, '')
            .trim()
            .toLowerCase();
    } catch {
        return '';
    }
}

function trimDebug(info: ItemInfo<LevelItem>, variant: string): unknown {
    const sections = info.sections;
    switch (variant) {
        case 'minimal':
            return { sections: [] };
        case 'nosections':
            return { ...info, sections: [] };
        case 'noitems':
            return { ...info, sections: sections.map(s => ({ ...s, items: [] })) };
        case 'nosearch':
            return { ...info, searches: [] };
        case 'notitle':
            return { sections, searches: info.searches };
        // 每分区只留 1 条（配合减少的歌曲数，把 payload 压到最小量级）
        case 'few':
            return { ...info, sections: sections.map(s => ({ ...s, items: s.items.slice(0, 1) })) };
        // 极简：每分区 1 条 + 去掉 searches/title + item 去掉可选字段
        case 'lean':
            return {
                sections: sections.map(s => ({
                    title: s.title,
                    itemType: s.itemType,
                    items: s.items.slice(0, 1).map(it => {
                        const { preview, ...required } = it;
                        void preview;
                        return required;
                    }),
                })),
            };
        default:
            return info;
    }
}

/** 客户端要的语言（`?localization=`；POST 列表请求可能放在 body 里）。文本出线前全靠它选一条。 */
/**
 * 首页按钮带来的 `infoType`。
 *
 * 客户端点 `{type:'level', infoType:'official'}` 这样的按钮时，请求是
 * `GET /sonolus/levels/info?type=official` —— 规范这个查询参数**就叫 `type`**
 * （wiki: "`infoType` when navigated from ServerInfoItemButton"）。
 * 注意别和列表页的 `type`（搜索表单类型 quick/advanced）混淆：那个走的是 `/list` 的 body。
 */
function infoTypeOf(req: Request): string {
    const src = { ...(req.query as Record<string, unknown>), ...((req.body ?? {}) as Record<string, unknown>) };
    return typeof src.type === 'string' ? src.type : '';
}

function localeOfReq(req: Request): string {
    const body = (req.body ?? {}) as Record<string, unknown>;
    return localeOf(req.query.localization ?? body.localization);
}

function searchForms(locale: string): SearchForm[] {
    // 选项形状照规范：`query` 是回传的键、`name` 才是显示文案（见 types.ts 的 ServerOption 说明）。
    // 少一个必填字段（def/limit/shortcuts）客户端就会整页解析失败。
    const keywordOption = (): ServerOption => ({
        query: 'keywords',
        name: ui('keywords', locale),
        required: false,
        type: 'text',
        def: '',
        placeholder: 'keyword',
        limit: 0,
        shortcuts: [],
    });
    return [
        { type: 'quick', title: ui('search', locale), requireConfirmation: false, options: [keywordOption()] },
        {
            type: 'advanced',
            title: ui('advanced', locale),
            requireConfirmation: false,
            options: [
                keywordOption(),
                {
                    query: 'family',
                    name: ui('category', locale),
                    required: false,
                    type: 'select',
                    def: 'all',
                    values: [
                        { name: 'all', title: ui('all', locale) },
                        { name: 'official', title: ui('official', locale) },
                        { name: 'custom', title: ui('custom', locale) },
                    ],
                },
                {
                    query: 'difficulty',
                    name: ui('difficulty', locale),
                    required: false,
                    type: 'select',
                    // def 必须是 values 里的一项：客户端建表单时按 values 找默认项，找不到就整页失败
                    // （之前 def 是空串而 values 里没有空串 —— 这就是 searchForms 让 item 页加载不出来的原因）
                    def: 'all',
                    values: [
                        { name: 'all', title: ui('all', locale) },
                        ...DIFFICULTY_ORDER.map(key => ({ name: key, title: DIFFICULTY_LABEL[key] ?? key })),
                    ],
                },
            ],
        },
    ];
}

export function createSonolusRouter(): Router {
    /**
     * 解析 `Range: bytes=a-b`（只认单段，够客户端拖进度条用）。
     * 解析不出来就返回 undefined —— 调用方据此决定是发整段还是 416。
     */
    function parseRangeHeader(header: string | undefined, size: number): { start: number; end: number } | undefined {
        const match = /^bytes=(\d*)-(\d*)$/.exec((header ?? '').trim());
        if (!match) return undefined;
        const [, from, to] = match;
        if (from === '' && to === '') return undefined;
        if (from === '') {
            // `bytes=-N`：最后 N 字节
            const length = Number(to);
            if (!Number.isFinite(length) || length <= 0) return undefined;
            return { start: Math.max(0, size - length), end: size - 1 };
        }
        const start = Number(from);
        const end = to === '' ? size - 1 : Math.min(size - 1, Number(to));
        if (!Number.isFinite(start) || start > end || start >= size) return undefined;
        return { start, end };
    }

    const router = Router();

    // 诊断日志：/sonolus 的请求在全局日志里原本是隐形的（app.ts 只记 /api 开头和慢请求），
    // 客户端报「无法载入服务器资讯」时完全看不出它到底请求了哪个路径。端点请求记 info 级，
    // 高频的资源下载（srl / 谱面数据 / 封面 / 音频）压到 debug，免得正常游玩时刷屏。
    const QUIET_PATH = /\/(srl|data|cover|bgm)(\/|$)/;
    router.use((req, res, next) => {
        const started = Date.now();
        res.on('finish', () => {
            const ms = Date.now() - started;
            const client = req.get('sonolus-version');
            const level = res.statusCode >= 400 ? 'warn' : QUIET_PATH.test(req.path) ? 'debug' : 'info';
            logger('sonolus', `${req.method} ${req.originalUrl} → ${res.statusCode} ${ms}ms${client ? ` client=${client}` : ''}`, level);
        });
        next();
    });

    // 兼容：规范上地址栏填站点根地址，但把带 /sonolus 的完整地址整个粘进去很常见 ——
    // 客户端再拼一次前缀就成了 /sonolus/sonolus/*。这里把重复的那一段剥掉，两种填法都能用。
    // 只剥一层（且必须是完整的一段），避免把真正的错误路径也吞掉。
    router.use((req, _res, next) => {
        const rest = req.url.slice('/sonolus'.length);
        if (req.url.startsWith('/sonolus') && (rest === '' || rest.startsWith('/') || rest.startsWith('?'))) {
            req.url = rest === '' ? '/' : rest.startsWith('?') ? `/${rest}` : rest;
        }
        next();
    });

    // Sonolus 是跨域拉取的公开接口（客户端不走浏览器同源策略，但预检要放行）
    router.use((req, res, next) => {
        // 默认不发（规范说可选）。需要时用 WEB_SONOLUS_VERSION_HEADER 打开，见 config 里的说明。
        if (config.sonolus.versionHeader) res.setHeader('Sonolus-Version', config.sonolus.versionHeader);
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Headers', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
        if (req.method === 'OPTIONS') {
            res.status(204).end();
            return;
        }
        next();
    });

    const engineReady = () => !!engineOrigin();

    // ---------------- 服务器信息 ----------------
    // 规范端点是「地址 + /sonolus/info」。这里额外接住 `/` 与 POST：不同客户端会先探一下
    // 地址本身，新规范的部分端点也改用了 POST JSON。多几个入口不影响规范行为。
    const serverInfo = (req: Request, res: Response) => {
        const locale = localeOfReq(req);
        res.json({
            title: serverTitle(locale),
            description: serverDescription(locale),
            buttons: [
                // **官方谱面 / 自制谱面分成两个入口**：客户端点带 `infoType` 的按钮时会请求
                // `GET /sonolus/levels/info?type=<infoType>`（规范里这个查询参数就叫 `type`，
                // 是 wiki 说的 "`infoType` when navigated from ServerInfoItemButton"），
                // 我们据此只回对应的那一个分区（见下面的 infoTypeOf 用法）。
                { type: 'level', title: ui('officialLevels', locale), infoType: 'official' },
                { type: 'level', title: ui('customLevels', locale), infoType: 'custom' },
                // 资源库入口：皮肤 / 背景 / 打击音效三页（各自有 /{kind}/info|list 路由）。
                // 之前只有「谱面」和「引擎」，这些页面在客户端里根本点不进去。
                { type: 'skin', title: ui('skins', locale) },
                { type: 'background', title: ui('backgrounds', locale) },
                { type: 'effect', title: ui('effects', locale) },
                ...(engineReady() ? [{ type: 'engine' as const, title: ui('engine', locale) }] : []),
            ],
            configuration: { options: [] },
        } satisfies ServerInfo);
    };
    router.get('/', serverInfo);
    router.get('/info', serverInfo);
    router.post('/info', serverInfo);

    // ---------------- 谱面 ----------------
    const officialLevelCount = async () => (await listOfficialLevels(undefined, 'en')).length;

    router.get('/levels/info', rateLimit(limits.sonolusList), async (req, res) => {
        const locale = localeOfReq(req);
        try {
            // 每分区 6 条：每个 item 都嵌着一整份引擎 item（约 3.5KB），12 条就 45KB ——
            // 客户端打开这页只需要一屏预览，没必要扛这么大（列表页才是翻页取全量）
            // 从首页哪个按钮进来的：`type=official` / `type=custom` 只回那一个分区
            // （不带参数时两个都给，保持兼容）。
            const infoType = infoTypeOf(req);
            const wantOfficial = infoType !== 'custom';
            const wantCustom = infoType !== 'official';
            const official = wantOfficial ? await listOfficialLevels(6, locale) : [];
            const custom = wantCustom ? (await listCustomLevels(0, 6, locale)).items : [];
            const info: ItemInfo<LevelItem> = {
                title: infoType === 'custom' ? ui('customLevels', locale) : infoType === 'official' ? ui('officialLevels', locale) : ui('levels', locale),
                searches: searchForms(locale),
                sections: [
                    ...(wantOfficial ? [{ title: ui('official', locale), itemType: 'level' as const, items: official }] : []),
                    ...(wantCustom ? [{ title: ui('custom', locale), itemType: 'level' as const, items: custom }] : []),
                ],
            };
            const variant = debugVariant(); // 【临时】见 debugVariant 的说明
            if (variant) logger('sonolus', `levels/info 调试变体裁剪: ${variant}`);
            res.json(trimDebug(info, variant));
        } catch (e) {
            logger('sonolus', `levels/info 失败: ${describeError(e)}`, 'error');
            res.status(500).json({ error: 'Internal Server Error' });
        }
    });

    const levelList = async (req: Request, res: Response) => {
        const params = listParams(req);
        const locale = localeOfReq(req);
        const size = config.sonolus.pageSize;
        const offset = offsetOf(params, size);
        try {
            // 官方：**先只筛条目**（歌×难度，便宜），最后只给这一页拼 item。
            // 以前是每次请求都把几百首全拼成 item（每个还要塞一整份引擎 item）——
            // 这是这个接口最慢的地方，翻一页要半秒。
            const entries = params.family === 'custom'
                ? []
                : (await officialEntries()).filter(e => matchesOfficialEntry(e, params.keywords, params.difficulty));

            // 官方在前、自制在后；游标 = 已跳过的条数
            const items: LevelItem[] = [];
            if (params.family !== 'custom' && offset < entries.length) {
                for (const entry of entries.slice(offset, offset + size)) {
                    const item = await officialLevelItem(entry.song, entry.difficultyKey, locale);
                    if (item) items.push(item);
                }
            }
            let hasMore = params.family !== 'custom' && offset + size < entries.length;
            if (params.family !== 'official' && items.length < size) {
                // 自制谱分页：跳过已经翻过的官方区间（列表顺序：所有官方 → 自制）
                const customOffset = params.family === 'custom' ? offset : Math.max(0, offset - entries.length);
                const page = await listCustomLevels(customOffset, size - items.length, locale, {
                    keywords: params.keywords,
                    difficulty: params.difficulty,
                });
                items.push(...page.items);
                hasMore = hasMore || page.hasMore;
            }

            const list: ItemList<LevelItem> = {
                pageCount: -1, // 游标模式：客户端会带着 cursor 继续拉
                ...(hasMore ? { cursor: String(offset + size) } : {}),
                items,
                searches: searchForms(locale),
            };
            res.json(list);
        } catch (e) {
            logger('sonolus', `levels/list 失败: ${describeError(e)}`, 'error');
            res.status(500).json({ error: 'Internal Server Error' });
        }
    };
    router.get('/levels/list', rateLimit(limits.sonolusList), levelList);
    router.post('/levels/list', rateLimit(limits.sonolusList), levelList);

    router.get('/levels/:name', rateLimit(limits.sonolusList), async (req, res) => {
        const ref = parseLevelName(String(req.params.name));
        if (!ref) {
            res.status(404).json({ error: 'Not Found' });
            return;
        }
        try {
            const locale = localeOfReq(req);
            let item: LevelItem | undefined;
            if (ref.kind === 'official') {
                const song = await officialSongOf(ref.musicId);
                item = song ? await officialLevelItem(song, ref.difficulty, locale) : undefined;
            } else {
                item = await customLevelItemById(ref.id, locale);
            }
            if (!item) {
                res.status(404).json({ error: 'Not Found' });
                return;
            }
            const details: ItemDetails<LevelItem> = {
                item,
                actions: [],
                hasCommunity: false,
                leaderboards: [],
                sections: [],
            };
            res.json(details);
        } catch (e) {
            logger('sonolus', `levels/${req.params.name} 失败: ${describeError(e)}`, 'error');
            res.status(500).json({ error: 'Internal Server Error' });
        }
    });

    // ---- 谱面资源：level data / 封面 / 音频 ----

    router.get('/levels/:name/data', rateLimit(limits.sonolusConvert), async (req, res) => {
        const ref = parseLevelName(String(req.params.name));
        if (!ref) {
            res.status(404).json({ error: 'Not Found' });
            return;
        }
        try {
            const srl =
                ref.kind === 'official'
                    ? await officialLevelData(ref.musicId, ref.difficulty)
                    : await customLevelData(ref.id);
            const buf = readAsset(srl.hash, 'srl');
            if (!buf) {
                res.status(404).json({ error: 'Not Found' });
                return;
            }
            res.setHeader('Content-Type', contentTypeOf('srl'));
            res.setHeader('ETag', `"${srl.hash}"`);
            res.setHeader('Cache-Control', 'public, max-age=86400');
            res.end(buf);
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            logger('sonolus', `level data 生成失败 ${req.params.name}: ${msg}`, 'warn');
            res.status(404).json({ error: msg });
        }
    });

    /**
     * 官方封面取回来存一份内容寻址的（素材名 → 哈希），之后直接命中。
     *
     * **不能 302 跳上游 CDN**：引擎页的图是我们直接发的（200 + 字节）能正常显示，
     * 而关卡封面一直用 302 跳转 —— 客户端不一定会跟随重定向，这正是「关卡页加载失败」
     * 最可疑的地方（item 本身已经逐字段对齐规范，却怎么看都没问题）。
     */
    const coverAssets = new Map<string, { hash: string; ext: string; mime: string }>();

    async function ensureCoverAsset(song: Parameters<typeof coverUrlOf>[0]): Promise<{ hash: string; ext: string; mime: string } | undefined> {
        const hit = coverAssets.get(song.jacket);
        if (hit) return hit;

        // **先取 PNG**（谱面站 bundle 里那张）：master 给的 CDN 地址是 webp，
        // 客户端的封面解码未必吃 → 表现为"缩图不显示、回落到默认图案"。见 officialJacketPng 的说明。
        const png = await officialJacketPng(song).catch(() => undefined);
        if (png) {
            const { hash } = putAsset(png, 'png');
            const entry = { hash, ext: 'png', mime: 'image/png' };
            coverAssets.set(song.jacket, entry);
            return entry;
        }

        const url = coverUrlOf(song);
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), config.bdon.timeoutMs);
        try {
            const upstream = await keepAliveFetch(url, { signal: ac.signal });
            if (!upstream.ok) {
                logger('sonolus', `取官方封面失败 ${url}: HTTP ${upstream.status}`, 'warn');
                return undefined;
            }
            const buf = Buffer.from(await upstream.arrayBuffer());
            const ext = url.endsWith('.png') ? 'png' : url.endsWith('.jpg') || url.endsWith('.jpeg') ? 'jpg' : 'webp';
            const mime = upstream.headers.get('content-type') ?? `image/${ext}`;
            const { hash } = putAsset(buf, ext);
            const entry = { hash, ext, mime };
            coverAssets.set(song.jacket, entry);
            return entry;
        } catch (e) {
            logger('sonolus', `取官方封面异常 ${url}: ${describeError(e)}`, 'warn');
            return undefined;
        } finally {
            clearTimeout(timer);
        }
    }

    router.get('/levels/:name/cover', async (req, res) => {
        const ref = parseLevelName(String(req.params.name));
        if (!ref) {
            res.status(404).end();
            return;
        }
        try {
            let musicId: number | undefined;
            if (ref.kind === 'official') musicId = ref.musicId;
            else {
                const row = await chartRepo.getRow(ref.id);
                // 作者自己传的封面优先: 直接发图, 不再跳官方 CDN
                const own = row?.cover_file ? chartCoverFilePath(row.cover_file) : undefined;
                if (row?.cover_file && own && fs.existsSync(own)) {
                    res.setHeader('Content-Type', chartCoverMime(row.cover_file));
                    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
                    await pipeline(fs.createReadStream(own), res).catch(() => (res.headersSent ? res.destroy() : res.status(502).end()));
                    return;
                }
                musicId = row?.music_id;
            }
            const song = musicId ? await officialSongOf(musicId) : undefined;
            if (!song) {
                res.status(404).end();
                return;
            }
            // 直接发图，不做 302（见 ensureCoverAsset 的说明）
            const asset = await ensureCoverAsset(song);
            const buf = asset ? readAsset(asset.hash, asset.ext) : undefined;
            if (!asset || !buf) {
                res.status(404).end();
                return;
            }
            res.setHeader('Content-Type', asset.mime);
            res.setHeader('ETag', `"${asset.hash}"`);
            res.setHeader('Cache-Control', 'public, max-age=604800');
            res.end(buf);
        } catch (e) {
            logger('sonolus', `cover 失败 ${req.params.name}: ${describeError(e)}`, 'warn');
            res.status(404).end();
        }
    });

    router.get('/levels/:name/bgm', async (req, res) => {
        const ref = parseLevelName(String(req.params.name));
        if (!ref) {
            res.status(404).end();
            return;
        }
        try {
            let musicId: number;
            let difficulty: ChartDifficulty;
            let uploaded: string | null = null;
            if (ref.kind === 'official') {
                musicId = ref.musicId;
                difficulty = ref.difficulty;
            } else {
                const row = await chartRepo.getRow(ref.id);
                if (!row) {
                    res.status(404).end();
                    return;
                }
                musicId = row.music_id;
                difficulty = row.difficulty as ChartDifficulty;
                if (row.audio_kind === 'upload') uploaded = row.audio_file ?? null;
            }
            // **整首带磁盘缓存**：同一首歌第二次打开直接读本地（不再打上游），
            // Range 也从本地 Buffer 里切 —— 客户端拖进度条是零延迟。
            // 以前是"每次都转发上游 + 8 秒超时掐流"，手机上就是"音乐加载极慢"。
            //
            // 自带音源的谱：读作者上传的那份 mp3（原字节、不转码）——
            // 上传音源也必须从这条 `/sonolus/...` 路由出去，才有 https 跳转豁免
            // （客户端处理不了 307）与 Sonolus 的 CORS，见 levels.ts 的 bgmUrl 注释。
            const audio = uploaded
                ? await fs.promises
                      .readFile(chartAudioFilePath(uploaded))
                      .then(body => ({ body, mime: 'audio/mpeg' }))
                      .catch(() => null)
                : await fetchChartAudio(musicId, difficulty);
            if (!audio) {
                res.status(404).end();
                return;
            }
            const total = audio.body.length;
            res.setHeader('Content-Type', audio.mime);
            res.setHeader('Accept-Ranges', 'bytes');
            res.setHeader('Cache-Control', 'public, max-age=604800');

            const wanted = parseRangeHeader(req.get('range'), total);
            if (req.get('range') && !wanted) {
                res.status(416).setHeader('Content-Range', `bytes */${total}`);
                res.end();
                return;
            }
            if (!wanted) {
                res.setHeader('Content-Length', String(total));
                res.end(audio.body);
                return;
            }
            res.status(206);
            res.setHeader('Content-Range', `bytes ${wanted.start}-${wanted.end}/${total}`);
            res.setHeader('Content-Length', String(wanted.end - wanted.start + 1));
            res.end(audio.body.subarray(wanted.start, wanted.end + 1));
        } catch (e) {
            logger('sonolus', `bgm 失败 ${req.params.name}: ${describeError(e)}`, 'warn');
            res.status(404).end();
        }
    });

    // ---------------- 引擎 ----------------
    const engineInfo = async (req: Request, res: Response) => {
        const locale = localeOfReq(req);
        const engine = await getEngineItem(locale);
        if (!engine) {
            res.status(404).json({ error: 'Server has no engine configured' });
            return;
        }
        const info: ItemInfo<typeof engine> = {
            title: ui('engines', locale),
            sections: [{ title: ui('engine', locale), itemType: 'engine', items: [engine] }],
        };
        res.json(info);
    };
    router.get('/engines/info', engineInfo);

    const engineList = async (req: Request, res: Response) => {
        const engine = await getEngineItem(localeOfReq(req));
        const list: ItemList<NonNullable<typeof engine>> = {
            pageCount: 1,
            items: engine ? [engine] : [],
            searches: [],
        };
        res.json(list);
    };
    router.get('/engines/list', engineList);

    router.get('/engines/:name', async (req, res) => {
        const engine = await getEngineItem(localeOfReq(req));
        if (!engine || engine.name !== req.params.name) {
            res.status(404).json({ error: 'Not Found' });
            return;
        }
        const details: ItemDetails<typeof engine> = {
            item: engine,
            actions: [],
            hasCommunity: false,
            leaderboards: [],
            sections: [],
        };
        res.json(details);
    });

    // ---------------- 默认资源（皮肤/背景/特效/粒子）+ 官方素材 ----------------
    const KINDS: DefaultKind[] = ['skins', 'backgrounds', 'effects', 'particles'];

    /** 列表 = 磁盘上的默认资源 + 可列出的官方生成项（每首歌一份的背景不列，靠谱面直接引用） */
    const listItems = async (kind: DefaultKind, locale: string): Promise<unknown[]> => {
        const base = listDefaultNames(kind).map(n => getDefaultItem(kind, n, locale));
        const official = await Promise.all(listableOfficialNames(kind).map(n => getOfficialItem(kind, n, locale)));
        return [...base, ...official].filter(Boolean);
    };

    for (const kind of KINDS) {
        const type = kind.slice(0, -1); // skins -> skin
        router.get(`/${kind}/info`, async (req, res) => {
            const locale = localeOfReq(req);
            const items = await listItems(kind, locale);
            res.json({
                title: kind, // 分类名沿用 kind（skins/backgrounds/…），客户端本来就按英文分类展示
                sections: [{ title: kind, itemType: type, items }],
            } satisfies ItemInfo<unknown>);
        });
        const listHandler = async (req: Request, res: Response) => {
            const items = await listItems(kind, localeOfReq(req));
            res.json({ pageCount: 1, items, searches: [] } satisfies ItemList<unknown>);
        };
        router.get(`/${kind}/list`, listHandler);
        router.get(`/${kind}/:name`, async (req, res) => {
            const name = String(req.params.name);
            const locale = localeOfReq(req);
            // 官方生成项（sekai-*）先按名字取；取不到再回落到磁盘上的默认资源
            const item = (await getOfficialItem(kind, name, locale)) ?? getDefaultItem(kind, name, locale);
            if (!item) {
                res.status(404).json({ error: 'Not Found' });
                return;
            }
            res.json({ item, actions: [], hasCommunity: false, leaderboards: [], sections: [] } satisfies ItemDetails<unknown>);
        });
    }

    // ---------------- 其它 item 类型：声明为空，避免客户端报错 ----------------
    for (const type of ['playlists', 'posts', 'replays', 'rooms', 'users']) {
        router.get(`/${type}/info`, (_req, res) => {
            res.json({ sections: [] });
        });
        router.get(`/${type}/list`, (_req, res) => {
            res.json({ pageCount: 0, items: [], searches: [] });
        });
        router.get(`/${type}/:name`, (_req, res) => {
            res.status(404).json({ error: 'Not Found' });
        });
    }

    // ---------------- SRL 资源 ----------------
    router.get('/srl/:file', (req, res) => {
        const m = /^([a-f0-9]{40})\.([A-Za-z0-9]{1,16})$/.exec(String(req.params.file));
        if (!m) {
            res.status(404).end();
            return;
        }
        const [, hash, ext] = m;
        const buf = readAsset(hash, ext);
        if (!buf) {
            res.status(404).end();
            return;
        }
        res.setHeader('Content-Type', contentTypeOf(ext));
        res.setHeader('ETag', `"${hash}"`);
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        const isAudio = ext === 'mp3' || ext === 'm4a';
        if (isAudio) {
            res.setHeader('Accept-Ranges', 'bytes');
            const range = req.get('range');
            const rm = range ? /^bytes=(\d*)-(\d*)$/.exec(range) : null;
            if (rm) {
                const start = rm[1] ? Number(rm[1]) : 0;
                const end = rm[2] ? Math.min(Number(rm[2]), buf.length - 1) : buf.length - 1;
                if (Number.isFinite(start) && start <= end) {
                    res.status(206);
                    res.setHeader('Content-Range', `bytes ${start}-${end}/${buf.length}`);
                    res.setHeader('Content-Length', String(end - start + 1));
                    res.end(buf.subarray(start, end + 1));
                    return;
                }
            }
        }
        res.end(buf);
    });

    router.use((_req, res) => res.status(404).json({ error: 'Not Found' }));

    // 启动预热：默认资源的 SRL 先算出来（客户端第一次拉就不用现场压缩）
    try {
        warmDefaultAssets();
    } catch (e) {
        logger('sonolus', `默认资源预热失败: ${describeError(e)}`, 'warn');
    }
    // 列表也要预热：客户端打开「关卡」页会一次要 12 张官方谱 + 12 张自制谱，冷启动时要
    // 现读并哈希引擎文件、现拉曲库、现转换自制谱（实测 3.1 秒）—— 客户端可能等不到就报错。
    // 放后台跑，不挡启动；上游慢/不可用也只是预热失败，第一次请求照旧现场算。
    void (async () => {
        try {
            // **先把镜像那一整套拉下来**（引擎 + 皮肤/音效/粒子/背景）：这样上游只在启动时被
            // 打一次，之后全走本地；上游挂了也能靠磁盘缓存继续跑（见 mirrorAssets.warmMirror）。
            await warmMirror('en');
            // 每次启动**刷新**一次素材集（强制打上游、失败退回缓存），再生成共享项
            await refreshOfficialAssets('en');
            await Promise.all([listOfficialLevels(12, 'en'), listCustomLevels(0, 12, 'en')]);
            logger('sonolus', '列表预热完成');
        } catch (e) {
            logger('sonolus', `列表预热失败（不影响服务，第一次请求会现场算）: ${describeError(e)}`, 'warn');
        }
    })();
    logger('sonolus', `已挂载：引擎=${engineOrigin()?.kind ?? '缺失'}，谱面分页 ${config.sonolus.pageSize}/页`);

    return router;
}

export { officialLevelName };
