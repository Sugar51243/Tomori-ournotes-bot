import { cardThumbUrl, supportThumbUrl } from './assets';
import { LEADER_SLOT_INDEX } from './deck';
import { difficultyShortLabel, MODE_LABELS } from './labels';
import type { MasterLookups } from './analyze';
import type { EventBoard, EventTable, OptimizeResult } from './optimize';
import type { ServerKey } from '@/types/api';
import { formatDate } from '@/utils/format';

/**
 * 把一次组卡结果画成 PNG（**全在浏览器里画**，不经过服务端）。
 *
 * 目的是「算一次、存下来、以后翻图」：用户可以把图存到手机/相册，重复查询时不用再算一遍
 * （算一次要 2~4 秒，还得先拉账号包与谱面数据）。版面与 bot 侧出图同口径：
 * 每行给 名次 / 曲名 / 歌曲ID / 乐团 / 难度（同评级的难度合并）/ 可达评级，
 * 第二行给**成员卡图 + 留影卡图**（两行按位对齐，第 i 张留影配第 i 张成员），第三行给
 * 局/时 · 单局收益 · 点数/时 · 道具/时 · 相加分。
 *
 * **活动模式一个范围出一张图**（自由live 全曲池 / 自由live 活动乐队 / 挑战live）：
 * 一个范围就有三张表 × 最多 5 行，卡图铺进去之后单张长得没法看，分开了也便于只转发其中一组榜。
 * 每张图自带表头（账号 / 区服 / 时间 / 方案），单发一张也说得清是谁的。普通模式行数少，仍只出
 * 一张。
 *
 * 卡图从上游素材站**直连**（见 config/asset.ts：那边带 `access-control-allow-origin: *`），
 * 声明 `crossOrigin` 之后画进 canvas 不会污染画布；取不到图的卡退回文字占位，不让整张图失败。
 */

export interface ResultImageMeta {
    /** 账号名（记录标签） */
    title: string;
    /** 取卡图要用它拼素材站地址（区服决定 region 与语言目录） */
    server: ServerKey;
    serverLabel: string;
    playerId: string;
    mode: 'normal' | 'free' | 'challenge' | 'challengeScore';
    precisionLabel: string;
    tgwRank: number;
    /** 本次结果实际用的搜索难度（如「难度 HD+EX」）；老调用可以不传 */
    difficultiesLabel?: string;
    eventName?: string;
    /** 判定比率说明（非默认才有；页脚前置一行） */
    judgementLabel?: string;
    /** 消耗档说明（非默认才有：自由 = 火、挑战 = CP） */
    consumeLabel?: string;
    computedAt: number;
}

/** 一张待下载的图：label 已经过文件名清洗，调用方拼上账号与时间即可当文件名 */
export interface ResultImageFile {
    label: string;
    blob: Blob;
}

const WIDTH = 1000;
const MARGIN = 14;
const HEADER_H = 64;
const SECTION_H = 26;
/** 一张歌曲卡片的高度（曲目 / 编队 / 收益 三行） */
const CARD_H = 200;
/** 卡片内两条分隔线相对卡片顶端的偏移：曲目 | 编队 | 收益 */
const CARD_DIV1 = 26.5;
const CARD_DIV2 = 171.5;
/** 收益那一行的基线（相对卡片顶端） */
const CARD_ROW3 = 184;
/** 编队行里成员卡 / 留影卡的顶边（相对卡片顶端） */
const MEMBER_TOP = 32;
const SUPPORT_TOP = 118;
/** 同榜多张表时，每张表头上那行指标名的行高 */
const METRIC_LABEL_H = 18;
/** 「最大出分」的曲目组头（歌名小标题）高度 */
const SONG_GROUP_H = 22;
const FOOTER_LINE = 17;
/** 卡片内各列：标签列 + 内容起点 */
const COL = { label: MARGIN + 46, text: MARGIN + 92 } as const;
/** 编队条的起点（标签「成员卡」「留影卡」画在 COL.text） */
const STRIP_X = COL.text + 52;

/**
 * 卡面格的尺寸。比例**与上游原图一致**，所以 contain 之后正好铺满 —— 不裁也不拉：
 * 成员卡缩略图 384×512（3:4）、留影卡缩略图 512×288（16:9）。改尺寸请保持这两个比例。
 */
const MEMBER_W = 60;
const MEMBER_H = 80;
const SUPPORT_W = 80;
const SUPPORT_H = 45;
/** 一格「成员 + 留影」对的横向步距；两行按位对齐靠它 */
const SLOT_W = 90;

/** 图还没回来时的底色（也是取不到图时的占位块底色） */
const CARD_BG = '#22242a';
const BAND_COLOR = 'rgba(255,255,255,0.10)';

/** 图上只留这些关键的提醒（与 bot 出图同一套口径） */
const ESSENTIAL_NOTE_MARKS = ['暂无谱面', '本次活动没有', '技能基准'];

const METRIC_LABELS: Record<string, string> = {
    pt: '最高点数',
    items: '最高道具量',
    sum: '点数+道具相加最大',
    // 自由live 的第四张表：评级优先（每曲最高可达评级、同级比时长），不按收益排
    rank: '最高可达评级（评级优先 · 同级时长最短）',
    // 「挑战·最大出分」：逐键模拟出分（未计激奏/JUST）
    score: '最大出分（逐键模拟 · 未计激奏与 JUST）',
};

const cjk = (size: number, weight = ''): string =>
    `${weight} ${size}px "Noto Sans CJK SC","Microsoft YaHei","PingFang SC","Hiragino Sans GB",sans-serif`;

function fit(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
    if (ctx.measureText(text).width <= maxWidth) return text;
    let out = text;
    while (out.length > 1 && ctx.measureText(`${out}…`).width > maxWidth) out = out.slice(0, -1);
    return `${out}…`;
}

/** 文件名里不能出现的字符（按 Windows 最严的一套）与分隔用的间隔号统一换成 '-' */
function fileSafe(text: string): string {
    return text
        .replace(/[\\/:*?"<>|]/g, '-')
        .replace(/[·\s]+/g, '-')
        .replace(/-{2,}/g, '-')
        .replace(/^-+|-+$/g, '');
}

// ---------------------------------------------------------------- 卡面图

/**
 * 画布能直接画的位图。用 `ImageBitmap` 而不是只认 `<img>`：
 * 前者由 blob 解码而来，**同源**，既不污染画布，也不受下面说的那套缓存模式影响。
 */
type Drawable = HTMLImageElement | ImageBitmap;
type ImageMap = Map<string, Drawable | null>;

/** 一次最多同时拉几张图：几十张卡一起请求会把浏览器的连接池和上游都堵住 */
const IMAGE_CONCURRENCY = 8;
/** 单张图的兜底超时：上游偶尔挂住，不能让「导出」按钮一直转下去 */
const IMAGE_TIMEOUT_MS = 8000;

/** 成员卡缩略图用的是**卡片 id**（不是 assetID） */
function memberImageUrl(server: ServerKey, cardId: number): string {
    return cardThumbUrl(server, cardId);
}

/** 留影卡缩略图用的是**assetID**（取自账号包），拿 cardId 去拼会直接 404 */
function supportImageUrl(server: ServerKey, lookups: MasterLookups | null, cardId: number): string {
    return supportThumbUrl(server, lookups?.supportAssetId(cardId) ?? 0);
}

/**
 * 位图的原始尺寸。
 *
 * 用 `'naturalWidth' in img` 认而不是 `instanceof HTMLImageElement`：
 * 后者把判断绑死在浏览器的构造函数上，脱离浏览器（比如 node 侧的出图校验脚本）就直接抛。
 */
function sizeOf(img: Drawable): { w: number; h: number } {
    return 'naturalWidth' in img ? { w: img.naturalWidth, h: img.naturalHeight } : { w: img.width, h: img.height };
}

/**
 * 老路子：`<img>` + crossOrigin。
 *
 * 浏览器里它其实**救不了场**（见 loadOne 的说明，那条缓存项一样会让它失败），
 * 留着是给**非浏览器环境**用的：node 里没有 `createImageBitmap`，
 * 出图校验脚本靠的就是这条路（那边是用 @napi-rs/canvas 顶的 Image）。
 */
function loadViaElement(url: string): Promise<Drawable | null> {
    return new Promise(resolve => {
        const img = new Image();
        let settled = false;
        let timer = 0;
        const done = (value: Drawable | null): void => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            resolve(value);
        };
        // 跨域图要声明 anonymous 才不会污染画布（否则最后 toBlob 抛安全错误）
        img.crossOrigin = 'anonymous';
        timer = window.setTimeout(() => done(null), IMAGE_TIMEOUT_MS);
        img.onload = () => done(img);
        img.onerror = () => done(null);
        img.src = url;
    });
}

async function fetchBitmap(target: string): Promise<Drawable | null> {
    try {
        const res = await fetch(target, { mode: 'cors', credentials: 'omit' });
        if (!res.ok) return null;
        return await createImageBitmap(await res.blob());
    } catch {
        return null;
    }
}

/**
 * 取一张卡图。
 *
 * **别用 `<img crossOrigin>`，要走 `fetch` + `createImageBitmap`**，原因是浏览器的一套缓存行为：
 *
 * 1. 页面上的卡图是用**普通 `<img>`**（不带 crossorigin）加载的 —— 那种请求**不带 Origin**，
 *    上游（旧素材站；新 storage-next 已带 CORS）也就不回 `access-control-allow-origin`，于是浏览器把它按
 *    **非 CORS** 存进 HTTP 缓存；而它带着 `Cache-Control: max-age=31536000`，**一存就是一年**。
 * 2. 之后任何**带 CORS 模式**的要图方式（`<img crossOrigin>` 或 fetch cors）**命中那条缓存项**
 *    时都会判定为不合规 → 报 "No 'Access-Control-Allow-Origin' header is present" →
 *    而浏览器**不会因此去重新拉一张合規的**。整批图就这么一起失败，导出里全变成文字占位。
 *    （线上实测就是这个：页面上看得见图，导出的 PNG 全是名字。注意用 curl 带 Origin 去测
 *    上游是**测不出来**的 —— 它确实会回 `*`，问题出在浏览器缓存里那份旧副本上。）
 *
 * 所以：fetch 拿回来的 blob 是同源的、解码出的位图也同源，画进 canvas 不污染画布；
 * 而且**第一次失败就用带查询串的地址再取一次** —— 换个键等于绕开那条不合规的缓存项
 * （实测上游对多余的查询串照常回 200 与同样的字节，缓存也照命中）。
 */
async function loadOne(url: string): Promise<Drawable | null> {
    const direct = await fetchBitmap(url);
    if (direct) return direct;

    const bust = `${url}${url.includes('?') ? '&' : '?'}cb=${Date.now()}`;
    const fresh = await fetchBitmap(bust);
    if (fresh) return fresh;

    return loadViaElement(url);
}

/**
 * 把要用的卡图全部取回来。
 *
 * 渲染循环是同步的（canvas 绘制没法在中间等网络），所以必须**先取完再画**；
 * 同一张卡在多行里会反复出现，按 URL 去重只拉一次。
 */
async function loadImages(urls: string[]): Promise<ImageMap> {
    const list = [...new Set(urls)].filter(Boolean);
    const out: ImageMap = new Map();
    let cursor = 0;
    const worker = async (): Promise<void> => {
        for (;;) {
            const i = cursor++;
            if (i >= list.length) return;
            out.set(list[i], await loadOne(list[i]));
        }
    };
    await Promise.all(Array.from({ length: Math.min(IMAGE_CONCURRENCY, list.length) }, worker));
    return out;
}

/** 一套编队要用的全部卡图 URL */
function deckImageUrls(server: ServerKey, lookups: MasterLookups | null, deck: DeckCards): string[] {
    if (!lookups) return [];
    return [
        ...deck.members.map(m => memberImageUrl(server, m.cardId)),
        ...deck.supports.map(s => supportImageUrl(server, lookups, s.cardId)),
    ];
}

interface DeckCards {
    members: Array<{ cardId: number }>;
    supports: Array<{ cardId: number }>;
}

// ---------------------------------------------------------------- 绘制

/** 等比缩到能放进格子里为止再居中 —— 只缩不拉，比例永远不变（宁可留白也不变形） */
function drawImageFit(
    ctx: CanvasRenderingContext2D,
    img: Drawable,
    x: number,
    y: number,
    boxW: number,
    boxH: number
): void {
    const { w: iw, h: ih } = sizeOf(img);
    const ratio = iw > 0 && ih > 0 ? iw / ih : boxW / boxH;
    let w = boxW;
    let h = w / ratio;
    if (h > boxH) {
        h = boxH;
        w = h * ratio;
    }
    ctx.drawImage(img, x + (boxW - w) / 2, y + (boxH - h) / 2, w, h);
}

/**
 * 画一格卡面：先铺底色再等比放图；取不到图时把卡名写进格子里兜底
 * （宁可字小，也好过剩下一个黑块认不出是哪张卡）。
 */
function drawCardSlot(
    ctx: CanvasRenderingContext2D,
    img: Drawable | null,
    fallbackName: string,
    x: number,
    y: number,
    w: number,
    h: number,
    leader = false
): void {
    ctx.fillStyle = CARD_BG;
    ctx.fillRect(x, y, w, h);
    if (img) {
        drawImageFit(ctx, img, x, y, w, h);
    } else {
        ctx.save();
        ctx.beginPath();
        ctx.rect(x, y, w, h);
        ctx.clip();
        ctx.font = cjk(8);
        ctx.fillStyle = '#c9d2de';
        ctx.textAlign = 'center';
        ctx.fillText(fit(ctx, fallbackName, w - 6), x + w / 2, y + h / 2);
        ctx.restore();
        ctx.textAlign = 'left';
    }
    if (leader) {
        // **3 号位**（队长位）那张套金框（与 bot 出图同款标记；见 deck.ts 的 LEADER_SLOT_INDEX）
        ctx.strokeStyle = '#ffd76e';
        ctx.lineWidth = 2;
        ctx.strokeRect(x + 1, y + 1, w - 2, h - 2);
    }
}

/**
 * 画一条编队：成员卡在上、留影卡在下，两行**按位对齐**（第 i 张留影配第 i 张成员卡）。
 * 只负责画 —— 图必须提前取好（渲染循环是同步的，不能在里面等网络）。
 * 返回编队条占用的宽度。
 */
function drawDeckStrip(
    ctx: CanvasRenderingContext2D,
    server: ServerKey,
    lookups: MasterLookups | null,
    images: ImageMap,
    deck: DeckCards,
    memberTop: number,
    supportTop: number
): number {
    ctx.font = cjk(11);
    ctx.fillStyle = '#8a93a0';
    ctx.textAlign = 'left';
    ctx.fillText('成员卡', COL.text, memberTop + MEMBER_H / 2);
    ctx.fillText('留影卡', COL.text, supportTop + SUPPORT_H / 2);

    deck.members.forEach((m, i) => {
        const slotX = STRIP_X + i * SLOT_W + (SLOT_W - MEMBER_W) / 2;
        drawCardSlot(
            ctx,
            images.get(memberImageUrl(server, m.cardId)) ?? null,
            lookups?.cardName(m.cardId) || `#${m.cardId}`,
            slotX,
            memberTop,
            MEMBER_W,
            MEMBER_H,
            i === LEADER_SLOT_INDEX
        );
    });
    deck.supports.forEach((s, i) => {
        const slotX = STRIP_X + i * SLOT_W + (SLOT_W - SUPPORT_W) / 2;
        drawCardSlot(
            ctx,
            images.get(supportImageUrl(server, lookups, s.cardId)) ?? null,
            lookups?.supportName(s.cardId) || `#${s.cardId}`,
            slotX,
            supportTop,
            SUPPORT_W,
            SUPPORT_H
        );
    });

    return deck.members.length * SLOT_W;
}

function drawBackground(ctx: CanvasRenderingContext2D, canvas: HTMLCanvasElement): void {
    const bg = ctx.createLinearGradient(0, 0, 0, canvas.height);
    bg.addColorStop(0, '#20242c');
    bg.addColorStop(1, '#141619');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, WIDTH, canvas.height);
    ctx.fillStyle = '#e8b84b';
    ctx.fillRect(0, 0, WIDTH, 4);
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
}

/** 每张图都自带表头：分开存、单独转发之后也说得清这是谁的哪次结果 */
function drawHeader(ctx: CanvasRenderingContext2D, meta: ResultImageMeta, isEvent: boolean): void {
    ctx.fillStyle = '#FFFFFF';
    ctx.font = cjk(20, 'bold');
    const title =
        meta.mode === 'challengeScore'
            ? `组卡 · 最大出分${meta.eventName ? ` · ${meta.eventName}` : ''}`
            : isEvent
              ? `组卡 · 活动收益${meta.eventName ? ` · ${meta.eventName}` : ''}`
              : '组卡 · 最高综合力';
    ctx.fillText(fit(ctx, title, WIDTH - MARGIN * 2), MARGIN, 26);
    ctx.font = cjk(12);
    ctx.fillStyle = '#9aa4b2';
    const stamp = formatDate(meta.computedAt);
    const line =
        `${meta.title} · ${meta.serverLabel} · ID ${meta.playerId} · ${MODE_LABELS[meta.mode]} · ${meta.precisionLabel}` +
        `${meta.difficultiesLabel ? ` · ${meta.difficultiesLabel}` : ''} · T.G.W ${meta.tgwRank} · ${stamp}`;
    ctx.fillText(fit(ctx, line, WIDTH - MARGIN * 2), MARGIN, 49);
}

/** 画一条范围标题（左标题 + 右基准），返回下一行的 y */
function drawSectionBand(ctx: CanvasRenderingContext2D, y: number, text: string, sub: string): number {
    ctx.fillStyle = '#2b3140';
    ctx.fillRect(MARGIN, y, WIDTH - MARGIN * 2, SECTION_H - 6);
    ctx.fillStyle = '#ffd76e';
    ctx.font = cjk(13, 'bold');
    ctx.textAlign = 'left';
    ctx.fillText(fit(ctx, text, WIDTH - MARGIN * 2 - 20 - ctx.measureText(sub).width), MARGIN + 8, y + (SECTION_H - 6) / 2);
    ctx.fillStyle = '#9aa4b2';
    ctx.font = cjk(11);
    ctx.textAlign = 'right';
    ctx.fillText(sub, WIDTH - MARGIN - 8, y + (SECTION_H - 6) / 2);
    ctx.textAlign = 'left';
    return y + SECTION_H;
}

/**
 * 说明与页脚：图上只留**必要**的提醒（缺挑战曲这类「为什么少了一块」），
 * 其余口径与实现细节不进图 —— 要看细节回网页组卡器下方的「说明」。
 */
function drawFooter(ctx: CanvasRenderingContext2D, y: number, notes: string[], line?: string): void {
    ctx.font = cjk(11);
    ctx.fillStyle = '#8a93a0';
    ctx.textAlign = 'left';
    y += 6;
    for (const note of notes) {
        ctx.fillText(fit(ctx, note, WIDTH - MARGIN * 2), MARGIN, y + 8);
        y += FOOTER_LINE;
    }
    ctx.fillText(
        fit(ctx, line ?? '启发式推荐（技能基准随搜索方案）· 点数/道具/时已含活动加成 · 相加分仅同组内可比', WIDTH - MARGIN * 2),
        MARGIN,
        y + 12
    );
}

/** 该图上要带的提醒（全局口径，每张图都带一份） */
function essentialNotes(result: OptimizeResult): string[] {
    return result.notes.filter(n => ESSENTIAL_NOTE_MARKS.some(mark => n.includes(mark)));
}

/**
 * 判定 / 消耗的说明行（**非默认才进图**，由调用方决定传不传）。
 * 图是脱离网页转发的，非默认口径必须在图上说清楚，不然一串数字没法解释。
 */
function paramNotes(meta: ResultImageMeta): string[] {
    const text = [meta.judgementLabel, meta.consumeLabel].filter((s): s is string => !!s).join(' · ');
    return text ? [text] : [];
}

/** 页脚 + 底边距占掉的高度 */
function footerHeight(notes: string[]): number {
    return 6 + notes.length * FOOTER_LINE + 30;
}

function toBlob(canvas: HTMLCanvasElement): Promise<Blob> {
    return new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error('导出 PNG 失败'))), 'image/png');
    });
}

function boardRows(board: EventBoard): number {
    return board.tables.reduce((n, t) => n + t.rows.length, 0);
}

/** 「最大出分」表按曲分组的组数（组头 = 歌名，占一行高度）—— 高度计算与绘制共用这一口径 */
function songGroupCount(board: EventBoard): number {
    const table = board.tables.find(t => t.metric === 'score');
    if (!table) return 0;
    let groups = 0;
    for (let i = 0; i < table.rows.length; i++) if (i === 0 || table.rows[i].musicId !== table.rows[i - 1].musicId) groups++;
    return groups;
}

/**
 * 这张表要不要画「最高点数 / 最高道具量 / 相加最大」那行小标题。
 * 只有同榜不止一张**非空**表时才需要，否则就是在说废话（也就是高度与绘制的唯一口径）。
 */
function showsMetricLabel(board: EventBoard, table: EventTable): boolean {
    return table.rows.length > 0 && board.tables.filter(t => t.rows.length > 0).length > 1;
}

// ---------------------------------------------------------------- 活动模式：一个范围一张图

/**
 * 画**一个范围**的榜（活动模式：界面上一个范围一个按钮，点哪个画哪个）。
 * 卡图只拉这个范围用得上的那些，所以比一次画全部快。
 */
export async function renderBoardImage(
    meta: ResultImageMeta,
    result: OptimizeResult,
    board: EventBoard,
    lookups: MasterLookups | null
): Promise<ResultImageFile> {
    // 「最大出分」那张榜：页脚先说清口径（它出的不是收益，是逐键模拟的分数）
    const isMaxScore = board.tables.some(t => t.metric === 'score');
    const difficultyText = meta.difficultiesLabel ?? 'EZ~EX 四难度';
    // 非默认口径（判定 / 消耗）前置一行；footerHeight 按行数算高度，版式不用改
    const notes = [
        ...paramNotes(meta),
        ...(isMaxScore
            ? [
                  `最大出分按官方谱面逐键模拟（激奏 off / 100% PERFECT / 满血 / 强制全量模型），${difficultyText} 分开算；仅供参考，未计激奏与 JUST 判定，游戏内实际分数会更高`,
              ]
            : []),
        ...essentialNotes(result),
    ];
    const images = await loadImages(board.tables.flatMap(t => t.rows).flatMap(row => deckImageUrls(meta.server, lookups, row.deck)));

    const labelH = board.tables.reduce((n, t) => n + (showsMetricLabel(board, t) ? METRIC_LABEL_H : 0), 0);
    const boardH = SECTION_H + labelH + boardRows(board) * CARD_H + songGroupCount(board) * SONG_GROUP_H + 14;
    const canvas = document.createElement('canvas');
    canvas.width = WIDTH;
    canvas.height = HEADER_H + MARGIN + boardH + footerHeight(notes);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('浏览器不支持 canvas');

    drawBackground(ctx, canvas);
    drawHeader(ctx, meta, true);

    let y = HEADER_H + MARGIN;
    y = drawSectionBand(
        ctx,
        y,
        board.title,
        isMaxScore
            ? `逐键模拟（激奏 off / 100% PERFECT / 满血）· ${difficultyText} 分开算`
            : // 单局口径下这两个基准也是「/次」的，标一下免得读成每小时
              `相加分基准${board.basis === 'play' ? '（单局）' : ''} 点数 ${Math.round(board.ptMax).toLocaleString()} / 道具 ${Math.round(board.itemsMax).toLocaleString()}`
    );

    for (const table of board.tables) {
        if (showsMetricLabel(board, table)) {
            ctx.font = cjk(11, 'bold');
            ctx.fillStyle = '#c9d2de';
            ctx.fillText(METRIC_LABELS[table.metric] ?? table.metric, MARGIN + 8, y + 8);
            y += METRIC_LABEL_H;
        }
        // 「最大出分」：按曲分组 —— 组头画歌名（副标题），组内行号 = 1.EX / 2.HD / 3.NM / 4.EZ
        const grouped = isMaxScore && table.metric === 'score';
        let lastSong = -1;
        let groupIndex = 0;
        table.rows.forEach((row, i) => {
            if (grouped && row.musicId !== lastSong) {
                lastSong = row.musicId;
                groupIndex = 0;
                ctx.font = cjk(12, 'bold');
                ctx.fillStyle = '#c9d2de';
                ctx.fillText(fit(ctx, lookups?.songTitle(row.musicId) || `曲目 ${row.musicId}`, 320), COL.label, y + 15);
                ctx.font = cjk(11);
                ctx.fillStyle = '#8a93a0';
                ctx.fillText(`#${row.musicId}`, COL.label + 330, y + 15);
                ctx.fillStyle = '#9aa4b2';
                ctx.fillText(fit(ctx, lookups?.songBand(row.musicId) ?? '', 150), COL.label + 400, y + 15);
                y += SONG_GROUP_H;
            }
            if (grouped) groupIndex++;
            // 每首歌一张卡片：曲目 / 编队 / 收益 三行各自成格，与 bot 出图同版式
            const top = y + 2;
            const blockW = WIDTH - MARGIN * 2;
            ctx.fillStyle = 'rgba(0,0,0,0.30)';
            ctx.fillRect(MARGIN, top, blockW, CARD_H - 6);
            ctx.strokeStyle = 'rgba(255,255,255,0.14)';
            ctx.lineWidth = 1;
            ctx.strokeRect(MARGIN + 0.5, top + 0.5, blockW - 1, CARD_H - 7);
            ctx.strokeStyle = BAND_COLOR;
            ctx.beginPath();
            ctx.moveTo(MARGIN + 1, top + CARD_DIV1);
            ctx.lineTo(MARGIN + blockW - 1, top + CARD_DIV1);
            ctx.moveTo(MARGIN + 1, top + CARD_DIV2);
            ctx.lineTo(MARGIN + blockW - 1, top + CARD_DIV2);
            ctx.stroke();

            // 行1 曲目（「最大出分」分组时：行首 = 组内序号 + 难度，歌名已由组头给出）
            const y1 = top + 14;
            const variants = row.difficultyVariants?.length ? row.difficultyVariants : [row.difficulty];
            if (grouped) {
                ctx.font = cjk(11);
                ctx.fillStyle = '#8a93a0';
                ctx.fillText(`${groupIndex}. ${difficultyShortLabel(row.difficulty)}`, COL.label, y1);
                ctx.font = cjk(13);
                ctx.fillStyle = '#FFFFFF';
                ctx.fillText(`${variants.map(difficultyShortLabel).join('/')} ${row.displayLevel}`, COL.text, y1);
                ctx.font = cjk(13);
                ctx.fillStyle = row.rankNumber >= 6 ? '#ffd76e' : '#e6e6e6';
                ctx.fillText(`评级 ${row.rankLabel}`, COL.text + 160, y1);
                ctx.font = cjk(11);
                ctx.fillStyle = '#8a93a0';
                ctx.fillText(`需综合力 ${row.requiredPower > 0 ? Math.round(row.requiredPower).toLocaleString() : '—'}`, COL.text + 280, y1);
                const secs = Math.round(row.musicMs / 1000);
                ctx.fillStyle = '#c9d2de';
                ctx.fillText(`${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`, COL.text + 430, y1);
            } else {
                ctx.font = cjk(11);
                ctx.fillStyle = '#8a93a0';
                ctx.fillText(table.rows.length > 1 ? `曲目 ${i + 1}` : '曲目', COL.label, y1);
                ctx.font = cjk(13);
                ctx.fillStyle = '#FFFFFF';
                ctx.fillText(fit(ctx, lookups?.songTitle(row.musicId) || `曲目 ${row.musicId}`, 330), COL.text, y1);
                ctx.font = cjk(11);
                ctx.fillStyle = '#8a93a0';
                ctx.fillText(`#${row.musicId}`, COL.text + 340, y1);
                ctx.fillStyle = '#9aa4b2';
                ctx.fillText(fit(ctx, lookups?.songBand(row.musicId) ?? '', 150), COL.text + 410, y1);
                const secs = Math.round(row.musicMs / 1000);
                ctx.fillStyle = '#c9d2de';
                ctx.fillText(`${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`, COL.text + 570, y1);
                ctx.fillStyle = '#e6e6e6';
                ctx.fillText(`${variants.map(difficultyShortLabel).join('/')} ${row.displayLevel}`, COL.text + 610, y1);
                ctx.font = cjk(13);
                ctx.fillStyle = row.rankNumber >= 6 ? '#ffd76e' : '#e6e6e6';
                ctx.fillText(`评级 ${row.rankLabel}`, COL.text + 700, y1);
                ctx.font = cjk(11);
                ctx.fillStyle = '#8a93a0';
                ctx.fillText(`需综合力 ${row.requiredPower > 0 ? Math.round(row.requiredPower).toLocaleString() : '—'}`, COL.text + 780, y1);
            }

            // 行2 编队：成员卡图在上、留影卡图在下（原图比例，等比缩放不拉伸）
            const memberTop = top + MEMBER_TOP;
            const supportTop = top + SUPPORT_TOP;
            const stripW = drawDeckStrip(ctx, meta.server, lookups, images, row.deck, memberTop, supportTop);
            const infoX = STRIP_X + stripW + 16;
            ctx.font = cjk(12, 'bold');
            ctx.fillStyle = '#e6e6e6';
            ctx.fillText(fit(ctx, `队伍综合力 ${row.deck.power.total.toLocaleString()}（金框 = 队长）`, WIDTH - MARGIN - 8 - infoX), infoX, memberTop + 22);
            ctx.font = cjk(11);
            ctx.fillStyle = '#7ec8ff';
            ctx.fillText(`活动点加成 +${((row.deck.bonus?.eventPt ?? 0) / 100).toFixed(1)}%`, infoX, memberTop + 50);
            ctx.fillText(`交换所加成 +${((row.deck.bonus?.shopPt ?? 0) / 100).toFixed(1)}%`, infoX, memberTop + 78);

            // 行3 收益
            const y3 = top + CARD_ROW3;
            // 单局收益已由算法乘加成并下取整，直接用
            const ptPerPlay = row.pointsPerPlay;
            const itemsPerPlay = row.itemsPerPlay;
            ctx.font = cjk(11);
            ctx.fillStyle = '#8a93a0';
            // 「最大出分」那张表的第三行不是收益，是模拟出分（收益那几格对本模式没有意义）
            ctx.fillText(table.metric === 'score' ? '出分' : '收益', COL.label, y3);
            const stat = (label: string, value: string, color: string, x: number): void => {
                ctx.font = cjk(11);
                ctx.fillStyle = '#9aa4b2';
                ctx.fillText(label, x, y3);
                ctx.fillStyle = color;
                ctx.fillText(value, x + ctx.measureText(label).width + 6, y3);
            };
            if (table.metric === 'score') {
                stat('模拟出分', `${row.score.toLocaleString()} 分`, '#ffd76e', COL.text);
                stat('队伍综合力', Math.round(row.power).toLocaleString(), '#7ec8ff', COL.text + 220);
                stat('评级', row.rankLabel, '#e6e6e6', COL.text + 430);
                // 技能触发顺序对照：行上这套 = 最优顺序（队长 = 3 号位）；最低分给出顺序的影响幅度
                if (row.orderScores) {
                    stat('顺序最低', row.orderScores.worst.toLocaleString(), '#e6e6e6', COL.text + 560);
                } else {
                    stat('局/时', row.playsPerHour.toFixed(1), '#e6e6e6', COL.text + 560);
                }
            } else {
                stat('局/时', row.playsPerHour.toFixed(1), '#e6e6e6', COL.text);
                stat('单局收益', `${ptPerPlay.toLocaleString()} pt + ${itemsPerPlay.toLocaleString()} 道具`, '#e6e6e6', COL.text + 120);
                // 单局口径：主指标画「/次」（用上面两个单局值），局/时与单局收益那两格不动
                if (board.basis === 'play') {
                    stat('点数/次', ptPerPlay.toLocaleString(), '#7ec8ff', COL.text + 400);
                    stat('道具/次', itemsPerPlay.toLocaleString(), '#8de0a8', COL.text + 560);
                } else {
                    stat('点数/时', Math.round(row.pointsPerHour).toLocaleString(), '#7ec8ff', COL.text + 400);
                    stat('道具/时', Math.round(row.itemsPerHour).toLocaleString(), '#8de0a8', COL.text + 560);
                }
                stat('相加分', row.sumScore.toFixed(2), '#ffd76e', COL.text + 720);
            }
            y += CARD_H;
        });
    }
    y += 14;

    // 「最大出分」那张榜的说明行换成本模式的口径（收益那几句对它没有意义）
    drawFooter(
        ctx,
        y,
        notes,
        isMaxScore
            ? '启发式推荐（成员池前沿 + 支配剪枝；卡序按出分联合优化）· 分未计激奏与判定（JUST）'
            : undefined
    );
    return { label: fileSafe(board.title) || '榜单', blob: await toBlob(canvas) };
}

// ---------------------------------------------------------------- 普通模式：仍是一张图

async function renderNormalImage(meta: ResultImageMeta, result: OptimizeResult, lookups: MasterLookups | null): Promise<ResultImageFile> {
    // 普通模式只有判定这一项参数（没有消耗档），非默认时同样前置一行
    const notes = [...paramNotes(meta), ...essentialNotes(result)];
    const deck = result.decks[0];
    const images = deck ? await loadImages(deckImageUrls(meta.server, lookups, deck)) : new Map<string, Drawable | null>();

    /** 编队那一段的高度：成员卡 + 留影卡两行 + 上下留白 */
    const deckH = deck ? MEMBER_H + 6 + SUPPORT_H + 20 : 0;
    const listH = 20 + result.songs.length * 26;
    const canvas = document.createElement('canvas');
    canvas.width = WIDTH;
    canvas.height = HEADER_H + MARGIN + SECTION_H + deckH + listH + footerHeight(notes);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('浏览器不支持 canvas');

    drawBackground(ctx, canvas);
    drawHeader(ctx, meta, false);

    let y = HEADER_H + MARGIN;
    y = drawSectionBand(ctx, y, '最高综合力队伍', deck ? `综合力 ${deck.power.total.toLocaleString()}` : '');
    if (deck) {
        const memberTop = y + 6;
        const supportTop = memberTop + MEMBER_H + 6;
        drawDeckStrip(ctx, meta.server, lookups, images, deck, memberTop, supportTop);
        y = supportTop + SUPPORT_H + 14;
    }

    ctx.font = cjk(11);
    ctx.fillStyle = '#8a93a0';
    ctx.fillText('名次   曲目 · 歌曲ID · 乐团', MARGIN + 8, y + 8);
    ctx.fillText('难度', MARGIN + 560, y + 8);
    ctx.fillText('评级 / 局时', MARGIN + 700, y + 8);
    y += 20;
    result.songs.forEach((group, i) => {
        const top = y;
        ctx.fillStyle = i % 2 ? 'rgba(0,0,0,0.22)' : 'rgba(255,255,255,0.05)';
        ctx.fillRect(MARGIN, top, WIDTH - MARGIN * 2, 26 - 4);
        const mid = top + 11;
        ctx.font = cjk(12, 'bold');
        ctx.fillStyle = '#b9c2cf';
        ctx.fillText(String(i + 1), MARGIN + 8, mid);
        ctx.font = cjk(12);
        ctx.fillStyle = '#FFFFFF';
        ctx.fillText(fit(ctx, lookups?.songTitle(group.musicId) || `曲目 ${group.musicId}`, 300), MARGIN + 34, mid);
        ctx.font = cjk(11);
        ctx.fillStyle = '#8a93a0';
        ctx.fillText(`#${group.musicId}`, MARGIN + 340, mid);
        ctx.fillStyle = '#9aa4b2';
        ctx.fillText(fit(ctx, lookups?.songBand(group.musicId) ?? '', 150), MARGIN + 404, mid);
        ctx.fillStyle = '#e6e6e6';
        ctx.fillText(group.picks.map(p => `${difficultyShortLabel(p.difficulty)}${p.displayLevel}`).join('/'), MARGIN + 560, mid);
        ctx.fillStyle = '#ffd76e';
        ctx.fillText(`评级 ${group.lead.rankLabel} · ${group.lead.playsPerHour.toFixed(1)} 局/时`, MARGIN + 700, mid);
        y += 26;
    });

    drawFooter(ctx, y, notes);
    return { label: '最高综合力', blob: await toBlob(canvas) };
}

/**
 * 画普通模式的整张结果（队伍 + 歌曲排行）。
 *
 * 活动模式一个榜都没出时（「组不了队」这类）也走这里：只出一张说明图，
 * 提醒都在这张上，不至于点导出什么也拿不到。
 *
 * 卡图要先从上游拉回来，所以这个函数是异步的、会发网络请求；拉不到不报错，退回文字占位。
 */
export async function renderResultImage(
    meta: ResultImageMeta,
    result: OptimizeResult,
    lookups: MasterLookups | null
): Promise<ResultImageFile> {
    return renderNormalImage(meta, result, lookups);
}
