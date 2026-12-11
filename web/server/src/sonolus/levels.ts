import { config } from '../config';
import * as chartRepo from '../db/repos/chartRepo';
import { logger } from '../logger';
import { fetchChartSiteFile, getChartManifest, getChartNotes, isChartDifficulty, type ChartDifficulty, type RawChart } from '../upstream/chartSource';
import { getOfficialBackground, getOfficialEffect } from './officialAssets';
import { listSongs, jacketUrl, type SongSummary } from '../upstream/masterData';
import { buildLevelData, type BuiltLevelData } from './levelData';
import { getEngineItem } from './engine';
import { putJson, type Srl } from './srl';
import type { BackgroundItem, EngineItem, LevelItem, Tag, UseItem } from './types';

/**
 * Sonolus 谱面 item：官方谱面与自制谱两个家族。
 *
 * 命名（也是 /sonolus/levels/{name} 的分流依据）：
 *  - `official-<musicId>-<difficulty>`
 *  - `custom-<id>`
 *
 * 列表里**不做转换**：item 的 data/bgm/cover 都指向本服务器的懒加载路由，
 * 客户端点到某张谱时才真正转换（官方谱上千音符，全量转换扛不住）。
 */

export type LevelRef =
    | { kind: 'official'; musicId: number; difficulty: ChartDifficulty; name: string }
    | { kind: 'custom'; id: number; name: string };

const DIFFICULTY_ORDER: ChartDifficulty[] = ['easy', 'normal', 'hard', 'expert'];
/** 难度显示名（与 item 的 tag 用同一套英文标签，见 strings.ts 里的说明：tag 不本地化） */
const DIFFICULTY_LABEL: Record<string, string> = { easy: 'Easy', normal: 'Normal', hard: 'Hard', expert: 'Expert' };

export function parseLevelName(name: string): LevelRef | undefined {
    let m = /^official-(\d+)-(easy|normal|hard|expert)$/.exec(name);
    if (m) return { kind: 'official', musicId: Number(m[1]), difficulty: m[2] as ChartDifficulty, name };
    m = /^custom-(\d+)$/.exec(name);
    if (m) return { kind: 'custom', id: Number(m[1]), name };
    return undefined;
}

export function officialLevelName(musicId: number, difficulty: string): string {
    return `official-${musicId}-${difficulty}`;
}

export function customLevelName(id: number): string {
    return `custom-${id}`;
}

/** 本服务器的路由基址（SRL 用根相对路径，客户端会按服务器地址解析） */
function url(pathname: string): string {
    return `${config.sonolus.publicUrl}${pathname}`;
}

function tag(title: string): Tag {
    return { title };
}

/**
 * item 的 `source` 字段。规范里它是**来源服务器的地址**（"Address of the source server"，
 * 用于收藏同步 / 多人 / 提交成绩），不是给人看的标签 —— 曾经在这里塞「官方谱面」这种中文
 * 标签，客户端按 URI 解析就会失败。没配对外地址（publicUrl 为空）时干脆不发（可选字段）。
 */
function sourceField(): { source?: string } {
    return config.sonolus.publicUrl ? { source: config.sonolus.publicUrl } : {};
}

/**
 * 子 item 引用。规范的 `UseItem<T>` 有两种等价写法：
 *   `{useDefault: true}`          —— 用「本谱面引擎」的默认项（要客户端自己解析一层）
 *   `{useDefault: false, item}`   —— 直接给一份完整 item
 * 这里用后者：引擎 item 就在手上（谱面 item 本来就嵌着它），直接把它那四项摊平过来，
 * 客户端少一个可能出错的解析环节。代价是每条 item 多背一份子 item（约 +3.5KB）。
 */
async function directUse(musicId: number, difficulty: string, locale: string) {
    // 皮肤与打击音效走「引擎默认项」（engine.ts 里已把引擎的默认真换成了官方素材），
    // 谱面写 useDefault 就行，payload 也不用背子 item。
    //
    // 背景：**镜像模式下也走默认项** —— 镜像的是 haneoka.org 的成品背景（游戏里那个舞台背景），
    // 比我们按歌拿曲绘更像游戏。没开镜像时才回退到老的「按歌取曲绘」。
    const bg = !config.sonolus.mirror && isChartDifficulty(difficulty)
        ? await getOfficialBackground(musicId, difficulty, locale)
        : undefined;
    const useBackground: UseItem<BackgroundItem> = bg ? { useDefault: false, item: bg } : { useDefault: true };
    return {
        useSkin: { useDefault: true } as const,
        useBackground,
        useEffect: { useDefault: true } as const,
        useParticle: { useDefault: true } as const,
    };
}

/**
 * 懒加载的子资源：客户端点到才请求。
 *
 * `preview` 规范里是可选，但**真实服务器的每个谱面 item 都带它** —— 谱面页若直接取
 * `preview.url` 而无保护，缺字段就会整页加载失败（引擎 item 规范里没有这个字段，所以
 * 引擎页不受影响）。先复用同一份音源，需要单独做短片段时再换路由。
 */

/**
 * 关卡封面地址。带版本号 `?v=`：封面从 webp 换成 png 之后，客户端手里**对同一个 URL 的旧缓存**
 * （可能是"解码失败"这个结果本身）要作废，否则换了格式它还是显示默认图案。
 * 以后封面来源再变，就把这个号加一。
 */
const COVER_VERSION = 2;
/** 返回线上用的 SRL 形状（types.ts 的 Srl：两个字段都可选，这里只给 url） */
function coverUrl(name: string): LevelItem['cover'] {
    return { url: url(`/sonolus/levels/${name}/cover?v=${COVER_VERSION}`) };
}

function lazySrls(name: string): Pick<LevelItem, 'cover' | 'bgm' | 'data' | 'preview'> {
    const bgm = url(`/sonolus/levels/${name}/bgm`);
    return {
        cover: coverUrl(name),
        bgm: { url: bgm },
        data: { url: url(`/sonolus/levels/${name}/data`) },
        preview: { url: bgm },
    };
}

// ---------------- 官方谱面 ----------------

let songCache: { at: number; songs: SongSummary[] } | undefined;

export async function officialSongs(): Promise<SongSummary[]> {
    const ttl = 10 * 60 * 1000;
    if (songCache && Date.now() - songCache.at < ttl) return songCache.songs;
    const songs = await listSongs(config.defaultServer);
    songCache = { at: Date.now(), songs };
    return songs;
}

export async function officialLevelItem(song: SongSummary, difficultyKey: string, locale = 'en'): Promise<LevelItem | undefined> {
    const engine = await getEngineItem(locale);
    if (!engine) return undefined;
    const diff = song.difficulties.find(d => d.key === difficultyKey);
    if (!diff) return undefined;
    const name = officialLevelName(song.musicId, difficultyKey);
    return {
        name,
        ...sourceField(),
        version: 1,
        rating: diff.level ?? diff.displayLevel ?? 0,
        // 曲名/乐队来自上游数据，本身只有一种写法，线上要的是字符串
        title: song.title,
        artists: song.bandName,
        author: song.bandName || '官方',
        tags: [tag(DIFFICULTY_LABEL[difficultyKey] ?? difficultyKey), tag('Official')],
        engine,
        ...(await directUse(song.musicId, difficultyKey, locale)),
        ...lazySrls(name),
    };
}

export async function listOfficialLevels(limit?: number, locale = 'en'): Promise<LevelItem[]> {
    const out: LevelItem[] = [];
    for (const entry of await officialEntries()) {
        const item = await officialLevelItem(entry.song, entry.difficultyKey, locale);
        if (item) out.push(item);
        if (limit && out.length >= limit) return out;
    }
    return out;
}

/** 官方谱面的「条目」= 歌 × 难度。**不含 item 本体**（那个要拼引擎 item，很贵）。 */
export interface OfficialEntry {
    song: SongSummary;
    difficultyKey: string;
}

/**
 * 全部官方条目（便宜）。
 *
 * 列表页只是"筛 + 翻页"，**没必要把每一首都拼成 item** —— 那是这个接口以前最慢的地方
 * （每次请求现建几百个 item，每个还要塞一整份引擎 item）。现在只筛条目，最后只给
 * 真要发出去的那一页拼 item。
 */
export async function officialEntries(): Promise<OfficialEntry[]> {
    const songs = await officialSongs();
    const out: OfficialEntry[] = [];
    for (const song of songs) {
        for (const d of song.difficulties) {
            if (!DIFFICULTY_ORDER.includes(d.key as ChartDifficulty)) continue;
            out.push({ song, difficultyKey: d.key });
        }
    }
    return out;
}

/**
 * 搜索用的归一化：
 *  - 去掉上游的 ruby 标记（`<r=たねび>焚音打</r>` 这类）；
 *  - 小写、全角转半角（数字/字母）；
 *  - **片假名转平假名** —— 读音（phonetic）存的是平假名，用户敲进来的常是片假名
 *    （「ハルヒカゲ」vs「はるひかげ」），不转就搜不到；
 *  - 去掉空白与常见分隔符 —— 这样「100 001」「春日 影」这类带空格的输入也能中。
 */
function normalizeForSearch(text: string): string {
    return text
        .replace(/<r=[^>]*>/g, '')
        .replace(/<\/r>/g, '')
        .toLowerCase()
        .replace(/[！-～]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0)) // 全角 → 半角
        .replace(/[ァ-ヶ]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0x60)) // 片假名 → 平假名
        .replace(/[\s　_\-–—·・.,'"?!/\\()[\]{}~「」『』【】（）]+/g, '');
}

/**
 * 官方条目匹配：**ID**（musicId）或**任意语言**的曲名/读音/乐队（模糊：忽略大小写、
 * 空白与常见分隔符）。多语言靠 `SongSummary.searchNames` —— 它装着同一首歌的
 * 日/英/繁/简/韩写法加假名读音，所以客户端用哪种语言搜都能中。
 */
export function matchesOfficialEntry(entry: OfficialEntry, keywords: string, difficulty: string): boolean {
    if (difficulty && difficulty !== 'all' && entry.difficultyKey !== difficulty) return false;
    const term = keywords.trim();
    if (!term) return true;
    // 纯数字 → 按 musicId 匹配（支持前缀：输 100 能搜到 100001…）
    const digits = term.replace(/\D/g, '');
    if (digits && /^[\d\s]+$/.test(term)) {
        return String(entry.song.musicId).includes(digits);
    }
    const needle = normalizeForSearch(term);
    if (!needle) return true;
    const haystack = [entry.song.title, entry.song.bandName, ...entry.song.searchNames];
    return haystack.some(name => normalizeForSearch(name).includes(needle));
}

/** 自制谱条目匹配：**ID**（关卡号）、标题、曲名、乐队、作者 */
export function matchesCustomRow(row: { id: number; title: string; songTitle: string; songArtist: string; authorNickname: string; difficulty: string }, keywords: string, difficulty: string): boolean {
    if (difficulty && difficulty !== 'all' && row.difficulty !== difficulty) return false;
    const term = keywords.trim();
    if (!term) return true;
    const digits = term.replace(/\D/g, '');
    if (digits && /^[\d\s]+$/.test(term)) {
        return String(row.id).includes(digits);
    }
    const needle = normalizeForSearch(term);
    if (!needle) return true;
    return [row.title, row.songTitle, row.songArtist, row.authorNickname].some(name => normalizeForSearch(name).includes(needle));
}

// ---------------- 自制谱 ----------------

/** mysql2 有时把 DATETIME 返回成字符串，统一按 DateLike 处理 */
type DateLike = Date | string;

export interface CustomLevelRow {
    id: number;
    title: string;
    songTitle: string;
    /** 自带音源的谱面才有作者填的艺术家 */
    songArtist: string;
    difficulty: string;
    musicId: number;
    noteCount: number;
    authorNickname: string;
    updatedAt: DateLike;
    audioKind: 'upstream' | 'upload';
    /** 作者自己填的难度等级数字；没填就是 null（Sonolus 的 rating 显示 0） */
    displayLevel?: number | null;
}

export async function customLevelItem(row: CustomLevelRow, locale = 'en'): Promise<LevelItem | undefined> {
    const engine = await getEngineItem(locale);
    if (!engine) return undefined;
    const name = customLevelName(row.id);
    /**
     * 音频**一律走 `/sonolus/...`**，由那条路由按 audio_kind 分流（上传的读本地 mp3、官方音源走代理）。
     *
     * 曾经上传音源直接给 `/api/charts/custom/<id>/audio.mp3`：那是整个 payload 里唯一不在
     * `/sonolus` 下的地址，而 https 强制跳转中间件**只豁免 `/sonolus`**（Sonolus 客户端处理不了
     * 307）—— 结果官方音源的谱能放、上传音源的谱音频加载不了。
     * `?v=` 用 updatedAt 破缓存：换了音源 URL 就得变，否则客户端会吃旧的。
     */
    const version = new Date(row.updatedAt as string | number | Date).getTime() || 0;
    const bgmUrl = url(`/sonolus/levels/${name}/bgm?v=${version}`);
    return {
        name,
        ...sourceField(),
        version: 1,
        // 作者填了难度等级就按它显示（Sonolus 拿 rating 当等级数字）；没填还是 0
        rating: row.displayLevel ?? 0,
        title: row.title,
        // 自带音源: 作者填的艺术家优先; 官方曲目: 曲名(成立时得看乐团名)
        artists: row.songArtist || row.songTitle || row.title,
        author: row.authorNickname,
        tags: [tag(DIFFICULTY_LABEL[row.difficulty] ?? row.difficulty), tag('Custom')],
        engine,
        // 背景跟着场景模板那首歌（musicId 在 standalone 时就是模板 id）
        ...(await directUse(row.musicId, row.difficulty, locale)),
        cover: coverUrl(name),
        bgm: { url: bgmUrl },
        data: { url: url(`/sonolus/levels/${name}/data`) },
        // 与 lazySrls 同理：preview 规范里可选，但真实服务器都带
        preview: { url: bgmUrl },
    };
}

/** 单张自制谱的 item（详情路由用；未发布或跑不动返回 undefined） */
export async function customLevelItemById(id: number, locale = 'en'): Promise<LevelItem | undefined> {
    const detail = await chartRepo.getDetail(id);
    if (!detail || detail.row.status !== 'published') return undefined;
    const compat = await customCompat(id, detail.row.updated_at);
    if (!compat.playable) return undefined;
    const row = detail.row;
    return await customLevelItem({
        id: row.id,
        title: row.title,
        songTitle: row.song_title,
        songArtist: row.song_artist,
        difficulty: row.difficulty,
        musicId: row.music_id,
        noteCount: row.note_count,
        authorNickname: detail.authorNickname,
        updatedAt: row.updated_at,
        audioKind: row.audio_kind,
        displayLevel: row.display_level,
    }, locale);
}

/** 一页自制谱（已发布 + 引擎跑得动）；返回 [items, 是否有下一页] */
/**
 * 自制谱分页。
 *
 * 筛选（关键词/难度）**在拼 item 之前**做：先一次取一屏窗口的行、筛完再拼，
 * 拼 item 要跑兼容性检查（要现读谱面并整张转换），能少拼一个是一个。
 * 自制谱总量不大，窗口取大一点也不亏。
 */
export async function listCustomLevels(
    offset: number,
    limit: number,
    locale = 'en',
    filter?: { keywords?: string; difficulty?: string }
): Promise<{ items: LevelItem[]; hasMore: boolean }> {
    // 数据库 API 对 limit 的上限是 100 —— 想要更大的扫描窗口得自己翻页。
    // （以前这里一次性要 200，被数据库那边按 VALIDATION 打回，整个 levels/info 与列表预热都跟着 500。）
    const WINDOW = 200;
    const PAGE = 100;
    const rows: Awaited<ReturnType<typeof chartRepo.listPublished>>['items'] = [];
    let total = 0;
    for (let fetched = 0; fetched < WINDOW; fetched += PAGE) {
        const take = Math.min(PAGE, WINDOW - fetched);
        const page = await chartRepo.listPublished({ sort: 'id', offset: fetched, limit: take });
        rows.push(...page.items);
        total = page.total;
        if (page.items.length < take) break;
    }
    const matched = filter
        ? rows.filter(row => matchesCustomRow({ ...row, audioKind: 'upstream' } as never, filter.keywords ?? '', filter.difficulty ?? ''))
        : rows;
    const page = matched.slice(offset, offset + limit);
    const out: LevelItem[] = [];
    for (const row of page) {
        const report = await customCompat(row.id, row.updatedAt);
        if (!report.playable) continue;
        const item = await customLevelItem({
            id: row.id,
            title: row.title,
            songTitle: row.songTitle,
            songArtist: row.songArtist,
            difficulty: row.difficulty,
            musicId: row.musicId,
            noteCount: row.noteCount,
            authorNickname: row.authorNickname,
            updatedAt: row.updatedAt,
            audioKind: row.audioKind,
            displayLevel: row.displayLevel,
        }, locale);
        if (item) out.push(item);
    }
    return { items: out, hasMore: offset + limit < Math.min(total, matched.length) };
}

// ---------------- 兼容性缓存（上架判定 + 给作者的检查接口共用） ----------------

const compatCache = new Map<number, { updatedAt: number; result: { playable: boolean; issues: BuiltLevelData['issues'] } }>();

/** 自制谱的兼容性报告（按 updated_at 缓存） */
export async function customCompat(id: number, updatedAt: DateLike): Promise<{ playable: boolean; issues: BuiltLevelData['issues'] }> {
    const stamp = new Date(updatedAt).getTime();
    const hit = compatCache.get(id);
    if (hit && hit.updatedAt === stamp) return hit.result;
    const row = await chartRepo.getRow(id);
    if (!row) {
        const result = { playable: false, issues: [{ level: 'error' as const, message: '谱面不存在或已删除' }] };
        compatCache.set(id, { updatedAt: stamp, result });
        return result;
    }
    let result: { playable: boolean; issues: BuiltLevelData['issues'] };
    try {
        const chart = JSON.parse(row.chart_data) as RawChart;
        const built = buildLevelData(chart);
        result = { playable: built.playable, issues: built.issues };
    } catch (e) {
        result = { playable: false, issues: [{ level: 'error', message: `谱面数据解析失败：${e instanceof Error ? e.message : String(e)}` }] };
    }
    compatCache.set(id, { updatedAt: stamp, result });
    return result;
}

// ---------------- LevelData 生成（点到才转） ----------------

const dataCache = new Map<string, { key: string; srl: Srl }>();
const DATA_CACHE_MAX = 300;
/** 同一张谱并发请求时只转一次（首次点开官方谱要拉上游，重复转换纯浪费） */
const inFlight = new Map<string, Promise<Srl>>();

function cachePut(key: string, value: { key: string; srl: Srl }): void {
    dataCache.delete(key);
    dataCache.set(key, value);
    while (dataCache.size > DATA_CACHE_MAX) {
        const oldest = dataCache.keys().next().value;
        if (oldest === undefined) break;
        dataCache.delete(oldest);
    }
}

/** 官方谱面的 level data；key 里带 manifest 更新时间，谱面更新后自动失效 */
export function officialLevelData(musicId: number, difficulty: ChartDifficulty): Promise<Srl> {
    const key = `official:${musicId}:${difficulty}`;
    const running = inFlight.get(key);
    if (running) return running;
    const task = buildOfficialLevelData(musicId, difficulty).finally(() => inFlight.delete(key));
    inFlight.set(key, task);
    return task;
}

async function buildOfficialLevelData(musicId: number, difficulty: ChartDifficulty): Promise<Srl> {
    const chart = await getChartNotes(musicId, difficulty);
    const lastMs = Number((chart as { lastNoteTimeMs?: number }).lastNoteTimeMs ?? 0);
    const fingerprint = `${musicId}-${difficulty}-${chart.notes.length}-${Math.round(lastMs)}`;
    const cacheKey = `official:${musicId}:${difficulty}`;
    const hit = dataCache.get(cacheKey);
    if (hit && hit.key === fingerprint) return hit.srl;
    const srl = putJson(buildLevelData(chart).data);
    cachePut(cacheKey, { key: fingerprint, srl });
    return srl;
}

/** 自制谱的 level data（未通过兼容性检查时抛错，由路由层转 404） */
export function customLevelData(id: number): Promise<Srl> {
    const key = `custom:${id}`;
    const running = inFlight.get(key);
    if (running) return running;
    const task = buildCustomLevelData(id).finally(() => inFlight.delete(key));
    inFlight.set(key, task);
    return task;
}

async function buildCustomLevelData(id: number): Promise<Srl> {
    const row = await chartRepo.getRow(id);
    if (!row || row.status !== 'published') throw new Error('谱面不存在或未发布');
    const compat = await customCompat(id, row.updated_at);
    if (!compat.playable) throw new Error('该谱面含有 Sonolus 引擎表达不了的写法');
    const fingerprint = `custom-${id}-${new Date(row.updated_at).getTime()}`;
    const cacheKey = `custom:${id}`;
    const hit = dataCache.get(cacheKey);
    if (hit && hit.key === fingerprint) return hit.srl;
    const chart = JSON.parse(row.chart_data) as RawChart;
    const built = buildLevelData(chart);
    const srl = putJson(built.data);
    cachePut(cacheKey, { key: fingerprint, srl });
    logger('sonolus', `自制谱 #${id} 转换完成：${built.data.entities.length} 个实体`);
    return srl;
}

/** 官方谱面在哪个服、封面素材名（cover 路由用） */
export async function officialSongOf(musicId: number): Promise<SongSummary | undefined> {
    const songs = await officialSongs();
    return songs.find(s => s.musicId === musicId);
}

export function coverUrlOf(song: SongSummary): string {
    return jacketUrl(config.defaultServer, song.jacket);
}

/**
 * 官方曲绘的 **PNG** 版本（谱面站 bundle 里的那张）。
 *
 * 为什么要换：master 给的封面地址是 **webp**，而 Sonolus 客户端对关卡封面的解码支持有限 ——
 * 同样的地址用 curl 取是 200/186KB，客户端却"加载不出来、显示默认图案"。
 * 对照 haneoka.org 的关卡 item，它们的封面是**绝对地址的 PNG**，这也是一种旁证。
 * 谱面站 bundle 里本来就有同一张曲绘的 PNG（预览用），按曲绘名精确匹配即可。
 */
export async function officialJacketPng(song: SongSummary): Promise<Buffer | undefined> {
    for (const difficulty of DIFFICULTY_ORDER) {
        const manifest = await getChartManifest(song.musicId, difficulty).catch(() => undefined);
        if (!manifest) continue;
        const key = Object.keys(manifest.files ?? {}).find(
            k => k.startsWith('livescene/textures/') && k.includes(song.jacket) && k.endsWith('.png')
        );
        const asset = key ? (manifest.files?.[key] as { asset?: string } | undefined)?.asset : undefined;
        if (!asset) continue;
        const { body } = await fetchChartSiteFile(asset);
        if (body.length) return body;
    }
    return undefined;
}

export { DIFFICULTY_ORDER, DIFFICULTY_LABEL };
