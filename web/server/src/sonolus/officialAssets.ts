import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config';
import { logger, describeError } from '../logger';
import { fetchChartSiteFile, getChartManifest, parseChartSiteJson, type ChartDifficulty } from '../upstream/chartSource';
import { defaultItemDir } from './defaults';
import { putAsset, putJson } from './srl';
import { localize } from './text';
import type { BackgroundItem, EffectItem, LocalizationText, SkinItem } from './types';
import { decodePng, encodePng, type RgbaImage } from './vendor/png';
import { createZip } from './vendor/zip';

/**
 * 官方（游戏内）素材 → Sonolus item。
 *
 * 目标引擎是 `haneoka-gakuen/sonolus-our-notes`，它按名字查表、**且带回退链**
 * （`skin.sprites.X.exists` / buckets 的 `fallbackId`），不做格式转换 ——
 * 所以只要把游戏素材按引擎期望的名字填进 item，就能在 Sonolus 里还原游戏观感。
 *
 * 素材来源是谱面站的 bundle（`getChartManifest` + `fetchChartSiteFile`，有内容寻址的磁盘
 * 缓存）。官方**打击音效全站共享一份**（扫过 295 份清单，`default_*.flac` 的 sha 全一致），
 * 所以音效只生成一个 item；背景随歌变，按 musicId 生成。
 *
 * **精灵映射是怎么定的**（不是猜的）：引擎的 `contract/native-note-geometry.json` 给了每个
 * 原生音符部件在**源图里**的尺寸（数值 ×850 = 源图像素 × 7.183…）—— 拿它跟游戏图集里
 * `notes_<族>_side_<变体>` 的实际宽度一对，比例在 11 个端盖上完全一致（7.183±0.002），
 * 于是 (侧, 倾斜) ↔ (变体, 符号) 的对应关系就唯一确定了，见 `nativeNoteSprites()`。
 *
 * 关掉 `WEB_SONOLUS_OFFICIAL_ASSETS` 即完全回到引擎自带那套（pixel/vanilla/none）。
 */

/** 名字一律小写安全字符（Sonolus 里 item name 会进 URL，别出现 `+` 这类） */
export const OFFICIAL_EFFECT = 'sekai-se';
export const OFFICIAL_SKIN = 'sekai-notes';
export function officialBackgroundName(musicId: number): string {
    return `sekai-bg-${musicId}`;
}

/** 判定这是不是一个「生成项」名字 */
export function isOfficialName(name: string): boolean {
    return name.startsWith('sekai-');
}

/**
 * 引擎声明的音效 clip → 游戏的音效文件（清单里的逻辑键）。
 *
 * 对应关系**照抄引擎自己的表**：`shared/src/engine/data/nativeSound.ts` 的
 * `nativeSoundPackClips`（clip 名 → MasterLiveNoteSe 序号）与 `nativeSoundCueSuffixes`
 * （序号 → 文件名后缀）。序号 9/10 共用同一个文件（trace），所以 Tick 与 Trace 同源。
 *
 * 注意 `Our Notes Critical *` 那几个：引擎当前的 `nativeSoundClips` 没有引用它们
 * （强判定直接复用普通 clip），但引擎的**素材包契约**里列了，照着填上不亏。
 */
/**
 * ⚠️ 标准 clip 的名字**必须带 `#`**（`@sonolus/core` 的 `EffectClipName` 值就是
 * `'#PERFECT'` 这样的字面量）—— 写成 `'Perfect'` 引擎认不出来，那个音效就永远不响。
 * `npm run sonolus:check-assets` 会拿引擎产物里的 `effect.clips` 对一遍，能抓到这类错。
 */
const EFFECT_CLIPS: Array<[string, string]> = [
    ['#PERFECT', 'audio/default_perfect/default_perfect.flac'], // 4
    ['#GREAT', 'audio/default_great/default_great.flac'], // 3
    ['#GOOD', 'audio/default_good/default_good.flac'], // 2
    ['#PERFECT_ALTERNATIVE', 'audio/default_flick/default_flick.flac'], // 5（划键）
    ['#GREAT_ALTERNATIVE', 'audio/default_great/default_great.flac'],
    ['#GOOD_ALTERNATIVE', 'audio/default_good/default_good.flac'],
    ['#HOLD', 'audio/default_long/default_long.flac'], // 7
    ['#STAGE', 'audio/default_in_vain/default_in_vain.flac'], // 1（空击）
    ['Our Notes Just', 'audio/just_01/just_01.flac'], // 8（强判定 Just 专用）
    ['Our Notes Tick', 'audio/default_trace/default_trace.flac'], // 9
    ['Our Notes Trace', 'audio/default_trace/default_trace.flac'],
    ['Our Notes Flick Side', 'audio/default_flick_side/default_flick_side.flac'], // 6（左右划）
    ['Our Notes Hold Layer 2', 'audio/default_long/default_long_2.flac'], // 长条的第二层（引擎按 holdGains 混）
];

/** 音效包用哪个歌的清单当来源都行（全站同 sha），用场景模板那首 + 依次试难度 */
function sourceCandidates(): Array<{ musicId: number; difficulty: ChartDifficulty }> {
    const difficulties: ChartDifficulty[] = ['expert', 'hard', 'normal', 'easy'];
    return config.chartSceneTemplateIds.flatMap(musicId => difficulties.map(difficulty => ({ musicId, difficulty })));
}

/** 启动刷新期间为 true：素材抓取强制先打上游（失败再退回本地缓存） */
let forceFetch = false;

const effectCache = new Map<string, EffectItem | undefined>();
const backgroundCache = new Map<string, BackgroundItem | undefined>();

export async function getOfficialEffect(locale: string): Promise<EffectItem | undefined> {
    if (!config.sonolus.officialAssets) return undefined;
    const key = `effect:${locale}`;
    if (effectCache.has(key)) return effectCache.get(key);
    let item: EffectItem | undefined;
    try {
        // 打包好的 zip 与 clip 表**与语言无关**，只生成一次
        const assets = await getEffectAssets();
        item = assets && { ...assets.itemBase, title: localize({ en: 'PJSK hit sounds', zhs: '游戏原版打击音' }, locale) };
    } catch (e) {
        logger('sonolus', `官方打击音效生成失败: ${describeError(e)}`, 'warn');
    }
    effectCache.set(key, item);
    return item;
}

let effectAssetsPromise: Promise<{ itemBase: Omit<EffectItem, 'title'> } | undefined> | undefined;
function getEffectAssets() {
    effectAssetsPromise ??= buildEffectAssets();
    return effectAssetsPromise;
}

async function buildEffectAssets(): Promise<{ itemBase: Omit<EffectItem, 'title'> } | undefined> {
    for (const { musicId, difficulty } of sourceCandidates()) {
        let manifest;
        try {
            manifest = await getChartManifest(musicId, difficulty);
        } catch {
            continue; // 这首歌这个难度没有清单，换下一个
        }
        const files = manifest.files ?? {};
        const entries: Array<{ name: string; data: Buffer }> = [];
        const clips: Array<{ name: string; filename: string }> = [];
        for (const [clipName, logicalKey] of EFFECT_CLIPS) {
            const asset = (files[logicalKey] as { asset?: string } | undefined)?.asset;
            if (!asset) continue;
            const buf = (await fetchChartSiteFile(asset, { force: forceFetch })).body;
            // 取路径最后一段当文件名：`audio/default_long/default_long_2.flac` 与 `…/default_long.flac`
            // 的倒数第二段同名，只取 [1] 会把两个文件撞在一起
            const filename = `${logicalKey.split('/').pop()}`;
            // 同一个文件被多个 clip 引用（比如 *_ALTERNATIVE），zip 里只放一份
            if (!entries.some(e => e.name === filename)) entries.push({ name: filename, data: buf });
            clips.push({ name: clipName, filename });
        }
        if (!clips.length) continue;
        const thumbnail = await effectThumbnail();
        if (!thumbnail) return undefined;
        logger('sonolus', `官方打击音效就绪：${clips.length} 个 clip（来源 ${musicId}_${difficulty}）`);
        return {
            itemBase: {
                name: OFFICIAL_EFFECT,
                version: 5 as const,
                subtitle: localize({ en: 'Project Sekai', zhs: 'Project Sekai' }, 'en'),
                author: localize({ en: 'SEGA / Colorful Palette', zhs: 'SEGA / Colorful Palette' }, 'en'),
                tags: [],
                data: putJson({ clips }),
                audio: putAsset(createZip(entries), 'zip'),
                thumbnail,
            },
        };
    }
    return undefined;
}

/**
 * 引擎期望的精灵名 → 游戏精灵名。**只映射游戏确实有的**：
 * 游戏皮肤里没有强判定（PJSK 是同形状换色）、没有下划箭头、没有引导线贴图，
 * 这些留空即可 —— 引擎的 fallbackId 回退链会落到像素皮肤那部分，不会缺件。
 */
/** [引擎名, 游戏精灵名, 是否需要水平镜像] —— 镜像是照 bot：左划箭头在游戏里是反的 */
/** 引擎的原生音符族 ↔ 游戏图集里的名字前缀（8 族 × 14 个变体） */
const NATIVE_FAMILIES: Array<[engineKind: string, gameFamily: string]> = [
    ['Tap', 'notes_tap_side'],
    ['Slide', 'notes_slide_side'],
    ['End', 'notes_slide_end_side'],
    ['Flick', 'notes_flick_side'],
    ['FlickLeft', 'notes_flick_left_side'],
    ['FlickRight', 'notes_flick_right_side'],
    ['Trace', 'notes_trace_side'],
    ['Node', 'notes_slide_connection_side'],
];

/**
 * 主干（`Main*`）的切法：契约里三个 skin 的八个族都写着主干源图 10px 宽、左右边框各 4px
 * （数值 71.8 与 28.7，除以实测比例 7.183 得 10 和 4），所以三块的比例恒为 0.4 / 0.2 / 0.4。
 */
const MAIN_SLICE: Array<[string, number, number]> = [
    ['Left', 0, 0.4],
    ['Middle', 0.4, 0.6],
    ['Right', 0.6, 1],
];

/** 一条「引擎要的精灵 ← 游戏素材」的映射 */
interface OfficialSpriteRule {
    name: string;
    /** 音符图集里的精灵名（与 `file` 二选一） */
    game?: string;
    /**
     * 或者：清单里的一张**独立贴图**（整张图就是一个精灵）。
     * 值是清单逻辑键的前缀，如 `livescene/textures/out_side_line-`（带 `-` 才不会把
     * `white_line_antialiasing` 和 `white_line_antialiasing_side` 认成同一张）。
     */
    file?: string;
    /** 只取该精灵横向的一段（比例，0..1）—— 主干的三块就是这么切的 */
    sliceX?: [number, number];
    /**
     * 纵向的一小段（比例，0..1）**重采样成一条斜坡**。
     *
     * 这是长条带那 16 格的做法，**关键在"重采样"而不是"切一刀"**：引擎会把每一格拉满整段，
     * 若格子是平色，相邻段之间就是硬色阶（真机上是"一格一格"的样子）；重采样后每格自带
     * 从 `from` 到 `to` 的渐变，段与段之间就接上了。
     */
    gradientCell?: [number, number];
    /** 九宫格的第 (column, row) 块，四边的内缩都是 `inset` 像素（判定区那种"环"要这么切） */
    slice9?: { column: 0 | 1 | 2; row: 0 | 1 | 2; inset: number };
    /** 不用游戏素材，直接生成一张纯色小图（长条带用；见 SLIDE_BAND_FILL 的说明） */
    solid?: [number, number, number, number];
    /** 只取纵向的一段（比例，0..1）—— 需要平的切片时用（目前只有渐变格用得上重采样那条） */
    sliceY?: [number, number];
    /** 亮度倍数（1 = 原样）—— 用来造"按下/失误"那两档 */
    brightness?: number;
    /** 整数倍降采样（只给那些远超实际绘制尺寸的源图用，比如划键箭头） */
    scale?: number;
    /**
     * 把"带透视的梯形"拉直成矩形。
     *
     * 车道底图是**预烘焙了透视**的屏幕空间素材（上窄下宽），所以 play 里引擎会把它放进一个
     * 收敛的四边形里正好对上；但**预览是正交视图**（引擎文档原话："Keep the chart coordinates
     * orthographic"），它把同一张图塞进平直的面板矩形 —— 梯形上方那一截是透明的，
     * 看起来就是"轨道背景没占满"。拉直后两种视图都铺满。
     */
    rectify?: boolean;
    /** 紧凑打包会带进邻居像素时，只保留最大连通块 */
    clean?: boolean;
}

/**
 * 原生音符音符体：8 族 × (端盖 12 + 主干 3)。
 *
 * 端盖的对应关系（**用尺寸验证过**，见文件头注释）：
 *   引擎 `Right t` → 游戏 `_<t>`（t = 0..6，正号那串）
 *   引擎 `Left 0`  → 游戏 `_L`
 *   引擎 `Left t`  → 游戏 `_-<t>`（t = 1..5；**t=6 游戏没有这张**，契约里那一格的宽度就是 0）
 */
function nativeNoteSprites(): OfficialSpriteRule[] {
    const out: OfficialSpriteRule[] = [];
    for (const [kind, family] of NATIVE_FAMILIES) {
        for (let tilt = 0; tilt <= 6; tilt++) {
            out.push({ name: `Our Notes Native ${kind} Right ${tilt}`, game: `${family}_${tilt}` });
        }
        out.push({ name: `Our Notes Native ${kind} Left 0`, game: `${family}_L` });
        for (let tilt = 1; tilt <= 5; tilt++) {
            out.push({ name: `Our Notes Native ${kind} Left ${tilt}`, game: `${family}_-${tilt}` });
        }
        for (const [part, from, to] of MAIN_SLICE) {
            out.push({ name: `Our Notes Native ${kind} Main ${part}`, game: `${family}_0`, sliceX: [from, to] });
        }
    }
    return out;
}

/**
 * 划键箭头。档位顺序照引擎的 `contract/native-arrows.json`（skin001）：
 * 无方向 4 档（S/M/L/LL），左右划各 8 档，档位号 = 数组下标 + 1。
 * 红（普通）与黄（强判定）共用同一份游戏素材 —— 游戏里强判定划键的箭头是同一张图换色，
 * 我们不做调色，形状对、颜色差一档。
 */
const FLICK_ARROWS: Array<[engineDirection: string, gameFamily: string[]]> = [
    ['Up', ['notes_flick_arrow_upper_S', 'notes_flick_arrow_upper_M', 'notes_flick_arrow_upper_L', 'notes_flick_arrow_upper_LL']],
    ['Left', Array.from({ length: 8 }, (_, i) => `notes_flick_arrow_left_0${i + 1}`)],
    ['Right', Array.from({ length: 8 }, (_, i) => `notes_flick_arrow_right_0${i + 1}`)],
];

function flickArrowSprites(): OfficialSpriteRule[] {
    const out: OfficialSpriteRule[] = [];
    for (const [direction, sprites] of FLICK_ARROWS) {
        for (const [index, game] of sprites.entries()) {
            // 箭头素材在紧凑打包里会粘上邻居的像素（金箭头的角上挂着右划箭头的一角），先清一遍；
            // 顺带减半：源的 600×278 画到屏幕上只有一百多像素宽，全分辨率纯属白背。
            // 红/黄两个名字同源，拼图时会自动共用同一块（见 packSprites 的去重）
            out.push({ name: `Our Notes Flick Arrow Red ${direction} ${index + 1}`, game, clean: true, scale: 2 });
            out.push({ name: `Our Notes Flick Arrow Yellow ${direction} ${index + 1}`, game, clean: true, scale: 2 });
        }
    }
    return out;
}

/** 音符上的小装饰（引擎**无保护**地画它们，缺了就少一层细节） */
const DECORATION_SPRITES: OfficialSpriteRule[] = [
    { name: 'Our Notes Tap Decoration', game: 'tap_decoration' },
    { name: 'Our Notes Slide Decoration', game: 'slide_decoration' },
    { name: 'Our Notes Flick Decoration', game: 'flick_decoration' },
    { name: 'Our Notes Flick Left Decoration', game: 'flick_left_decoration' },
    { name: 'Our Notes Flick Right Decoration', game: 'flick_right_decoration' },
];

/**
 * 舞台与车道。这几张**不在音符图集里**，是 `livescene` 下的独立贴图，所以整张图当一个精灵用。
 *
 * 少了它们不是"少一层细节"，而是**整块不画**：轨道白框（`outsideLine`）在
 * play/watch/preview/tutorial 四处都用它，缺了就没框（真机实测就是这个现象）；
 * 车道底色、车道分隔线、判定线、判定区高光同理 —— 引擎一律 `if (sprite.exists)` 才画。
 */
const STAGE_SPRITES: OfficialSpriteRule[] = [
    // 轨道白框（16×15 的白色软边线），engine 的 outsideLineWidth=0.16 就是按它的 16px 推的
    { name: 'Our Notes Outside Line', file: 'livescene/textures/out_side_line-' },
    // 车道底色（1024×822 的深蓝底图，engine 用 laneBase.layout 拉伸）。
    // **拉直**：源图是预烘焙透视的梯形，预览把它塞进正交面板会留空
    { name: 'Our Notes Stage', file: 'livescene/textures/lane_base-', rectify: true },
    // 判定线（纯白小图，拉成一条细线）
    { name: 'Our Notes Judgment Line', file: 'livescene/textures/live_game_white-' },
    // 判定区高光：整张 + **九宫格的九块**。引擎只在九块齐全时才走九宫格，否则退回"整张拉满" ——
    // 而这张源图是个**环**（描边在离边 60px 处、中间透明），整张拉进 12.3×1.7 的长条里会挤成一坨。
    { name: 'Our Notes Lane Tap Area', file: 'livescene/textures/lane_tap_area-' },
    // 车道分隔线（白线，带抗锯齿边）
    { name: 'Our Notes Guideline', file: 'livescene/textures/white_line_antialiasing-' },
    { name: 'Our Notes Guideline Space', file: 'livescene/textures/white_line_antialiasing_side-' },
];

/**
 * 长条（滑条）的带子。**两条路都要**，少一条就是整块不画：
 *  - `SlideConnector`（引导线那种）先用 `Our Notes *Slide Connection*` 的存在性做**闸门**，
 *    三个状态精灵只要缺一个就直接 return；
 *  - `ActiveSlideConnector`（长条本体）的 `nativeLine = true`，改画
 *    `Our Notes Native Line *` 那一组；同样先过上面那道闸门。
 *
 * **发纯色，不发渐变**：引擎把长条切成若干段、每段挑一格拉满，格子之间必然有跳变 ——
 * 拿游戏精灵切片（不管切平的还是重采样成斜坡）都会在带子上留下"一格一格"的色阶。
 * 纯色则完全无跳变（48 格内容一样，拼图时还会合并成一块）。
 * 颜色取自己经验收的那套：旧引擎皮肤把连接带涂成 `rgb(160,180,252) @0.96`，
 * 与 bot 谱面预览的 `NODE_BRIGHT_FILL.SlideConnect` 是同一个值。
 */
const SLIDE_BAND_FILL: [number, number, number, number] = [160, 180, 252, 0.96];

/** 纯色小图（同色的会共用同一个对象，拼图时按内容去重成一块） */
const solidCache = new Map<string, RgbaImage>();
function solidSprite(fill: [number, number, number, number]): RgbaImage {
    const key = fill.join(',');
    const cached = solidCache.get(key);
    if (cached) return cached;
    const [r, g, b, a] = fill;
    const image: RgbaImage = { width: 8, height: 8, data: Buffer.alloc(8 * 8 * 4) };
    for (let i = 0; i < 64; i++) {
        image.data[i * 4] = r;
        image.data[i * 4 + 1] = g;
        image.data[i * 4 + 2] = b;
        image.data[i * 4 + 3] = Math.round(a * 255);
    }
    solidCache.set(key, image);
    return image;
}

const SLIDE_BAND_SPRITES: OfficialSpriteRule[] = [
    // 闸门 + 普通（引导线）带子
    { name: 'Our Notes Slide Connection Green', solid: SLIDE_BAND_FILL },
    { name: 'Our Notes Slide Connection Yellow', solid: SLIDE_BAND_FILL },
    { name: 'Our Notes Slide Connection Green Active', solid: SLIDE_BAND_FILL },
    { name: 'Our Notes Slide Connection Yellow Active', solid: SLIDE_BAND_FILL },
    // 长条本体的带子（按下/失误由引擎那边调透明度，不需要换图）
    { name: 'Our Notes Active Slide Connection Green', solid: SLIDE_BAND_FILL },
    { name: 'Our Notes Active Slide Connection Green Active', solid: SLIDE_BAND_FILL },
    { name: 'Our Notes Active Slide Connection Yellow', solid: SLIDE_BAND_FILL },
    { name: 'Our Notes Active Slide Connection Yellow Active', solid: SLIDE_BAND_FILL },
    // 长条头用的三块：`ActiveSlideConnector` 拿它们的 exists 当开关，齐全才改用
    // 「原生端盖 + 主干」画那条长条覆盖层（那套我们已经有了）
    { name: 'Our Notes Note Green Left', game: 'notes_slide_side_0', sliceX: [0, 0.4] },
    { name: 'Our Notes Note Green Middle', game: 'notes_slide_side_0', sliceX: [0.4, 0.6] },
    { name: 'Our Notes Note Green Right', game: 'notes_slide_side_0', sliceX: [0.6, 1] },
];

/** 长条带的三档状态（引擎按滑条状态选一组，内容一样，纯色免得段间跳色） */
const NATIVE_LINE_STATES = ['Normal', 'Pressed', 'Missed'] as const;

function nativeSlideLineSprites(): OfficialSpriteRule[] {
    const out: OfficialSpriteRule[] = [];
    for (const state of NATIVE_LINE_STATES) {
        for (let cell = 0; cell < 16; cell++) {
            out.push({ name: `Our Notes Native Line ${state} ${cell}`, solid: SLIDE_BAND_FILL });
        }
    }
    return out;
}

/**
 * 判定点/轨迹点的小标记。
 *
 * **必须存在，但内容是透明的** ——
 * `VisibleSlideTickNote.render()` 第一行就是 `if (useFallbackSprite) return`，而那个开关就是
 * `Our Notes Diamond *` 在不在：不发的话**中继点整块不画**（连它自带的身体都没了）。
 * 但发真图也不行：引擎把这个标记画在 `mark` 区里，那是个 **约 14:1 的扁矩形**
 * （`mark.w = 186.8/850`、`mark.h = 13/850`），而游戏给的 `slide_connection_icon` 是 69×69 方图
 * —— 拉进去就是一条横贯长条的色带，一条滑条上几十个中继点连起来正好是"一格一格"。
 * 中继点本来就由游戏原生素材画出来了（kind 7 = Node ✓），这个额外标记留空即可。
 */
const MARKER_SPRITES: OfficialSpriteRule[] = [
    { name: 'Our Notes Diamond Green', solid: [0, 0, 0, 0] },
    { name: 'Our Notes Diamond Yellow', solid: [0, 0, 0, 0] },
    { name: 'Our Notes Trace Diamond Green', solid: [0, 0, 0, 0] },
    { name: 'Our Notes Trace Diamond Yellow', solid: [0, 0, 0, 0] },
    { name: 'Our Notes Trace Diamond Red', solid: [0, 0, 0, 0] },
    // 轨迹点本体（游戏只有一种轨迹色，三种引擎名共用同一张）
    ...[
        'Our Notes Trace Note Green',
        'Our Notes Trace Note Yellow',
        'Our Notes Trace Note Red',
    ].flatMap(prefix => [
        { name: `${prefix} Left`, game: 'notes_trace_side_0', sliceX: [0, 0.4] as [number, number] },
        { name: `${prefix} Middle`, game: 'notes_trace_side_0', sliceX: [0.4, 0.6] as [number, number] },
        { name: `${prefix} Right`, game: 'notes_trace_side_0', sliceX: [0.6, 1] as [number, number] },
    ]),
];

/**
 * 判定区高光那九块。源图是 144×144 的环，描边的可见范围到离边约 60px 为止，
 * 所以九宫格的边取 60：四角留住弧线、上下两条边横向拉满、中间那块本来就是透明的。
 */
const TAP_AREA_INSET = 60;

function tapAreaSprites(): OfficialSpriteRule[] {
    const source = 'livescene/textures/lane_tap_area-';
    // 引擎侧的名字 → 九宫格里的哪一块（0=左/上、1=中、2=右/下）
    const parts: Array<[string, 0 | 1 | 2, 0 | 1 | 2]> = [
        ['Top Left', 0, 0],
        ['Top', 1, 0],
        ['Top Right', 2, 0],
        ['Left', 0, 1],
        ['Center', 1, 1],
        ['Right', 2, 1],
        ['Bottom Left', 0, 2],
        ['Bottom', 1, 2],
        ['Bottom Right', 2, 2],
    ];
    return parts.map(([part, column, row]) => ({
        name: `Our Notes Lane Tap Area ${part}`,
        file: source,
        slice9: { column, row, inset: TAP_AREA_INSET },
    }));
}

function allOfficialSprites(): OfficialSpriteRule[] {
    return [
        ...nativeNoteSprites(),
        ...flickArrowSprites(),
        ...DECORATION_SPRITES,
        ...STAGE_SPRITES,
        ...tapAreaSprites(),
        ...SLIDE_BAND_SPRITES,
        ...nativeSlideLineSprites(),
        ...MARKER_SPRITES,
    ];
}

/** 只保留最大连通块的那几个（紧凑打包带进了邻居像素） */
const MAPPED_MAIN_BLOB_ONLY = new Set(allOfficialSprites().filter(s => s.clean).map(s => s.name));

/** 我们生成的官方皮肤会提供的精灵名（给素材自检脚本用） */
export function officialSkinSpriteNames(): string[] {
    return allOfficialSprites().map(rule => rule.name);
}

/** 我们生成的官方音效包会提供的 clip 名（给素材自检脚本用） */
export function officialEffectClipNames(): string[] {
    return EFFECT_CLIPS.map(([clipName]) => clipName);
}


/** 从图集里裁出一块（RgbaImage 副本） */
function cropImage(source: RgbaImage, r: { x: number; y: number; w: number; h: number }): RgbaImage {
    const data = Buffer.alloc(r.w * r.h * 4);
    for (let row = 0; row < r.h; row++) {
        const from = ((r.y + row) * source.width + r.x) * 4;
        source.data.copy(data, row * r.w * 4, from, from + r.w * 4);
    }
    return { width: r.w, height: r.h, data };
}

/** 只保留最大的一块不透明连通域（8 邻接），其余像素置为全透明 —— 用来去掉紧凑打包带进来的邻居像素 */
function keepMainBlob(img: RgbaImage): RgbaImage {
    const w = img.width;
    const h = img.height;
    const data = Buffer.from(img.data);
    const seen = new Uint8Array(w * h);
    let best: number[] = [];
    for (let start = 0; start < w * h; start++) {
        if (seen[start] || data[start * 4 + 3] === 0) continue;
        const blob: number[] = [];
        const stack = [start];
        seen[start] = 1;
        while (stack.length) {
            const p = stack.pop()!;
            blob.push(p);
            const x = p % w;
            const y = (p - x) / w;
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    const nx = x + dx;
                    const ny = y + dy;
                    if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
                    const q = ny * w + nx;
                    if (seen[q] || data[q * 4 + 3] === 0) continue;
                    seen[q] = 1;
                    stack.push(q);
                }
            }
        }
        if (blob.length > best.length) best = blob;
    }
    const keep = new Uint8Array(w * h);
    for (const p of best) keep[p] = 1;
    for (let p = 0; p < w * h; p++) {
        if (!keep[p]) data[p * 4 + 3] = 0;
    }
    return { width: w, height: h, data };
}

/** SkinData 里一个精灵的 transform：恒等（像素皮肤那批是整图精灵，不需要变换） */
const IDENTITY_TRANSFORM = {
    x1: { x1: 1 },
    y1: { y1: 1 },
    x2: { x2: 1 },
    y2: { y2: 1 },
    x3: { x3: 1 },
    y3: { y3: 1 },
    x4: { x4: 1 },
    y4: { y4: 1 },
};

/**
 * 九宫格变换。
 *
 * **游戏那些音符贴图是细条**（如 `notes_tap_side_0` 只有 10×82），靠九宫格拉伸成任意宽度；
 * 用恒等变换的话 10px 会被整个拉成一条轨道宽 —— 端盖被抻成一坨，音符就"不正确"了。
 *
 * Sonolus 的 transform 是**引擎传入角点的线性组合、没有常数项**，所以只能按**比例**切：
 * 把游戏的 `border`（像素）除以精灵尺寸换成比例，端盖区按比例固定、中段按比例拉伸。
 * 例：10px 宽、左右 border 各 4px → 端盖各 40%，中间 20% 去拉伸。
 */
function nineSliceTransform(s: { w: number; h: number; borderLeft: number; borderRight: number; borderTop: number; borderBottom: number }) {
    const clamp = (v: number) => Math.max(0, Math.min(0.49, v));
    const l = s.w > 0 ? clamp(s.borderLeft / s.w) : 0;
    const r = s.w > 0 ? clamp(s.borderRight / s.w) : 0;
    const t = s.h > 0 ? clamp(s.borderTop / s.h) : 0;
    const b = s.h > 0 ? clamp(s.borderBottom / s.h) : 0;
    if (!l && !r && !t && !b) return IDENTITY_TRANSFORM;
    return {
        x1: { x1: 1 },
        y1: { y1: 1 },
        x2: { x1: 1 - l, x2: l },
        y2: { y1: 1 - t, y2: t },
        x3: { x1: r, x2: 1 - r },
        y3: { y1: b, y2: 1 - b },
        x4: { x2: 1 },
        y4: { y2: 1 },
    };
}

/**
 * 官方音符皮肤：游戏图集的精灵 + 本地像素皮肤的标准精灵**拼成一张贴图**。
 *
 * 为什么要拼：Sonolus 的 SkinItem 只能挂一张 texture，而车道/判定线/舞台这些标准精灵
 * （`#LANE`/`#NOTE_HEAD_*`…）只在像素皮肤那张 128² 图里 —— 不拼的话它们会整片消失。
 * 拼法很简单：游戏图集（2048²）不动，像素图贴在右边（x 偏移 = 2048），标准精灵坐标同步平移。
 */
export async function getOfficialSkin(locale: string): Promise<SkinItem | undefined> {
    if (!config.sonolus.officialAssets) return undefined;
    const key = `skin:${locale}`;
    if (skinCache.has(key)) return skinCache.get(key);
    let item: SkinItem | undefined;
    try {
        // 贴图与精灵表**与语言无关**，只生成一次；换语言只是换标题文案
        const assets = await getSkinAssets();
        item = assets && { ...assets.itemBase, title: localize({ en: 'PJSK note skin', zhs: '游戏原版音符皮肤' }, locale) };
    } catch (e) {
        logger('sonolus', `官方皮肤生成失败: ${describeError(e)}`, 'warn');
    }
    skinCache.set(key, item);
    return item;
}

let skinAssetsPromise: Promise<{ itemBase: Omit<SkinItem, 'title'> } | undefined> | undefined;
function getSkinAssets() {
    skinAssetsPromise ??= buildSkinAssets();
    return skinAssetsPromise;
}

const skinCache = new Map<string, SkinItem | undefined>();

async function buildSkinAssets(): Promise<{ itemBase: Omit<SkinItem, 'title'> } | undefined> {
    // 1) 游戏侧：noteSkin 分片（精灵定义）+ 图集（贴图本体）
    let rects: Map<string, GameSpriteRect> | undefined;
    let atlasBuf: Buffer | undefined;
    /** 清单的 files 表：独立贴图（舞台/车道那几张）要从这里按逻辑键找 */
    let manifestFiles: Record<string, { asset?: string }> | undefined;
    for (const { musicId, difficulty } of sourceCandidates()) {
        let manifest: Awaited<ReturnType<typeof getChartManifest>>;
        try {
            manifest = await getChartManifest(musicId, difficulty);
        } catch {
            continue;
        }
        const entry = manifest.files?.['livenotes/notes.json'] as { parts?: Array<[string, string, number?]> } | undefined;
        const part = entry?.parts?.find(([name]) => name === 'noteSkin');
        if (!part) continue;
        const skin = parseChartSiteJson((await fetchChartSiteFile(part[1], { force: forceFetch })).body) as Record<string, unknown>;
        const found = new Map<string, GameSpriteRect>();
        collectGameSprites(skin, found);
        const texture = findFirstTexture(skin);
        const atlas = texture ? (manifest.files?.[`livenotes/${texture}`] as { asset?: string } | undefined) : undefined;
        if (!atlas?.asset || !found.size) continue;
        atlasBuf = (await fetchChartSiteFile(atlas.asset, { force: forceFetch })).body;
        rects = found;
        manifestFiles = manifest.files as Record<string, { asset?: string }>;
        break;
    }
    if (!atlasBuf || !rects) return undefined;

    // 2) 本地像素皮肤：贴图 + data.json（标准精灵名与坐标都在里面）。
    //    目录走 defaultItemDir —— 本地引擎包的 resources/ 优先，别自己拼路径。
    const pixelDir = defaultItemDir('skins', 'pixel');
    if (!pixelDir) throw new Error('找不到本地像素皮肤目录（引擎包 resources/ 或内置 assets/）');
    const pixelTexture = decodePng(await fs.readFile(path.join(pixelDir, 'texture.png')));
    const pixelData = JSON.parse(await fs.readFile(path.join(pixelDir, 'data.json'), 'utf8')) as {
        width: number;
        height: number;
        sprites: Array<{ name: string; x: number; y: number; w: number; h: number }>;
    };

    // 3) **自己重新排一张贴图**，而不是把像素皮肤贴在游戏图集右边。
    //    贴着走会得到 2176×2048（非 2 的幂）、2.8MB，还白背着游戏图集里我们用不到的绝大部分。
    //    只把「要用的游戏精灵 + 像素皮肤的标准精灵」摆进一张新图：尺寸小得多、是 2 的幂、
    //    坐标完全由我们掌握。这也是"渲染一份可用素材"的意思。
    const atlasImage = decodePng(atlasBuf);
    // 映射表里出现的名字以官方素材为准 —— 同名的像素精灵（划键箭头那些）直接不放进来
    const rules = allOfficialSprites();
    const mappedNames = new Set(rules.map(rule => rule.name));
    // 独立贴图（舞台/车道）：整张图 = 一个精灵
    const fileImages = new Map<string, RgbaImage>();
    for (const rule of rules) {
        if (rule.solid) {
            fileImages.set(rule.name, solidSprite(rule.solid));
            continue;
        }
        if (!rule.file) continue;
        const key = Object.keys(manifestFiles ?? {}).find(k => k.startsWith(rule.file!) && /\.png$/i.test(k));
        const asset = key ? manifestFiles![key]?.asset : undefined;
        if (!asset) {
            logger('sonolus', `官方皮肤：清单里找不到 ${rule.file}*（${rule.name} 会走回退）`, 'warn');
            continue;
        }
        try {
            const image = decodePng((await fetchChartSiteFile(asset, { force: forceFetch })).body);
            fileImages.set(
                rule.name,
                rule.slice9 ? nineSlicePart(image, rule.slice9) : rule.rectify ? rectifyTrapezoid(image) : image
            );
        } catch (e) {
            logger('sonolus', `官方皮肤：${rule.file} 解码失败（${describeError(e)}）`, 'warn');
        }
    }
    const hitCount = rules.filter(rule => (rule.game ? rects!.has(rule.game) : fileImages.has(rule.name))).length;
    const wanted: Array<{ name: string; source: RgbaImage; x: number; y: number; w: number; h: number }> = [
        ...pixelData.sprites
            .filter(s => !mappedNames.has(s.name))
            .map(s => ({ name: s.name, source: pixelTexture, x: s.x, y: s.y, w: s.w, h: s.h })),
        ...[...fileImages].map(([name, image]) => ({ name, source: image, x: 0, y: 0, w: image.width, h: image.height })),
        ...rules.flatMap(rule => {
            if (!rule.game) return [];
            const r = rects!.get(rule.game);
            if (!r) return [];
            // 矩形是 Unity 里的浮点数，先取整再裁（Buffer 不接受小数长度）
            let rect = {
                x: Math.round(r.x),
                y: Math.round(r.y),
                w: Math.max(1, Math.round(r.w)),
                h: Math.max(1, Math.round(r.h)),
            };
            if (rule.clean) {
                // 紧凑打包：矩形角上会带进邻居的像素（箭头边上挂着粉色/蓝色的小块），
                // 先裁出来、只留主连通块再进图
                const clean = keepMainBlob(cropImage(atlasImage, rect));
                const image = rule.scale && rule.scale > 1 ? downscale(clean, rule.scale) : clean;
                return [{ name: rule.name, source: image, x: 0, y: 0, w: image.width, h: image.height }];
            }
            if (rule.sliceX) {
                // 主干：把 10px 的源条按 0.4/0.2/0.4 切成端盖/中段/端盖三块
                const from = Math.round(rect.x + rect.w * rule.sliceX[0]);
                const to = Math.max(from + 1, Math.round(rect.x + rect.w * rule.sliceX[1]));
                rect = { x: from, y: rect.y, w: to - from, h: rect.h };
            }
            if (rule.sliceY) {
                // 需要"平的切片"时用这条：纵向切一刀
                const from = Math.round(rect.y + rect.h * rule.sliceY[0]);
                const to = Math.max(from + 1, Math.round(rect.y + rect.h * rule.sliceY[1]));
                rect = { x: rect.x, y: from, w: rect.w, h: to - from };
            }
            if (rule.gradientCell) {
                // 长条带：把那一小段重采样成一条斜坡（段与段之间才接得上）
                const source = cropImage(atlasImage, rect);
                const cell = gradientCell(source, rule.gradientCell[0], rule.gradientCell[1], 16);
                return [{ name: rule.name, source: cell, x: 0, y: 0, w: cell.width, h: cell.height, brightness: rule.brightness }];
            }
            // 带 padding 的精灵：把紧致内容放进一张"padding 大小"的透明画布再进图 ——
            // 引擎按 padding 后的尺寸摆放（端盖尤其明显），少了这圈透明边就会被拉宽、内移
            if (r.padL || r.padR || r.padT || r.padB) {
                const tight = cropImage(atlasImage, rect);
                const canvas: RgbaImage = {
                    width: Math.round(tight.width + r.padL + r.padR),
                    height: Math.round(tight.height + r.padT + r.padB),
                    data: Buffer.alloc(Math.round(tight.width + r.padL + r.padR) * Math.round(tight.height + r.padT + r.padB) * 4),
                };
                for (let row = 0; row < tight.height; row++) {
                    const from = row * tight.width * 4;
                    const to = ((row + Math.round(r.padT)) * canvas.width + Math.round(r.padL)) * 4;
                    tight.data.copy(canvas.data, to, from, from + tight.width * 4);
                }
                return [{ name: rule.name, source: canvas, x: 0, y: 0, w: canvas.width, h: canvas.height, brightness: rule.brightness }];
            }
            return [
                { name: rule.name, source: atlasImage, x: rect.x, y: rect.y, w: rect.w, h: rect.h, brightness: rule.brightness },
            ];
        }),
    ].map(s => ({ ...s, w: Math.max(1, Math.round(s.w)), h: Math.max(1, Math.round(s.h)), x: Math.round(s.x), y: Math.round(s.y) }));

    const packed = packSprites(wanted);
    const sprites = packed.items.map(it => ({ name: it.name, x: it.px, y: it.py, w: it.w, h: it.h, transform: IDENTITY_TRANSFORM }));

    const missing = rules
        .filter(rule => (rule.game ? !rects!.has(rule.game) : !fileImages.has(rule.name)))
        .map(rule => `${rule.name}(${rule.game ?? rule.file})`);
    if (missing.length) {
        logger('sonolus', `官方皮肤：${missing.length} 个映射在游戏图集里找不到，回退到像素皮肤 —— ${missing.slice(0, 6).join('、')}${missing.length > 6 ? ' …' : ''}`, 'warn');
    }
    logger(
        'sonolus',
        `官方皮肤就绪：${rules.length} 个映射命中 ${hitCount} 个（含 ${fileImages.size} 张独立贴图），贴图 ${packed.image.width}x${packed.image.height}（原始游戏图集 ${atlasImage.width}x${atlasImage.height}）`
    );
    const thumbnail = pixelData.sprites.length ? await defaultThumbnail('skins', 'pixel') : undefined;
    if (!thumbnail) return undefined;
    return {
        itemBase: {
            name: OFFICIAL_SKIN,
            version: 4 as const,
            subtitle: localize({ en: 'Project Sekai', zhs: 'Project Sekai' }, 'en'),
            author: localize({ en: 'SEGA / Colorful Palette', zhs: 'SEGA / Colorful Palette' }, 'en'),
            tags: [],
            // interpolation: **必须 true**。这个标志是整张皮肤共用的：像素皮肤设 false 是正确的
            // （像素画要最近邻），但官方音符贴图是平滑的、还要放大到整条轨道宽，
            // 用最近邻会变成一块块的马赛克。拼进来的像素部件只是车道/网格这类纯色块，
            // 平滑采样看不出来。
            data: putJson({ width: packed.image.width, height: packed.image.height, interpolation: true, sprites }),
            texture: putAsset(encodePng(packed.image), 'png'),
            thumbnail,
        },
    };
}

/**
 * 把要用的精灵摆进一张**新贴图**（货架式装箱：按高排序、逐行摆，行高取该行最高）。
 *
 * 这样做出来的图是 2 的幂、尺寸只够放我们要的东西（游戏图集 2048² 里绝大部分用不到），
 * 而且坐标完全由我们掌握 —— 不用去迁就上游图集的布局。
 */
function packSprites(
    items: Array<{ name: string; source: RgbaImage; x: number; y: number; w: number; h: number; mirror?: boolean; brightness?: number }>
) {
    const PAD = 2;

    /**
     * **同一块像素只摆一次**：多个引擎名字经常指向同一张源图（红/黄划键箭头在游戏里就是同一张图、
     * `Our Notes Note Green *` 与 `Our Notes Native Slide Main *` 是同一切法），
     * 重复摆会白白把贴图撑大一倍 —— 而贴图越小，客户端进关卡越快。
     * Sonolus 的皮肤里允许多个精灵共用一块矩形，所以别名直接指向同一坐标即可。
     */
    const sourceId = new Map<RgbaImage, number>();
    const keyOf = (s: (typeof items)[number]) => {
        let id = sourceId.get(s.source);
        if (id === undefined) sourceId.set(s.source, (id = sourceId.size));
        return `${id}|${s.x},${s.y},${s.w},${s.h}|${s.mirror ? 1 : 0}|${s.brightness ?? 1}`;
    };
    const representative = new Map<string, (typeof items)[number]>();
    for (const item of items) if (!representative.has(keyOf(item))) representative.set(keyOf(item), item);
    const sorted = [...representative.values()].sort((a, b) => b.h - a.h);
    const area = sorted.reduce((n, s) => n + (s.w + PAD) * (s.h + PAD), 0);

    // 宽度从够放下总面积的 2 的幂起步；摆不下（太高）就加宽，最多 4096
    let width = 256;
    while (width * width < area && width < 4096) width *= 2;
    let placed: Array<{
        name: string;
        source: RgbaImage;
        x: number;
        y: number;
        w: number;
        h: number;
        mirror?: boolean;
        brightness?: number;
        px: number;
        py: number;
    }> = [];
    let height = 256;
    for (; width <= 4096; width *= 2) {
        placed = [];
        let x = PAD;
        let y = PAD;
        let shelfH = 0;
        for (const s of sorted) {
            if (x + s.w + PAD > width) {
                x = PAD;
                y += shelfH + PAD;
                shelfH = 0;
            }
            placed.push({ ...s, px: x, py: y });
            x += s.w + PAD;
            shelfH = Math.max(shelfH, s.h);
        }
        // 高度**不求 2 的幂**：多出来的空白会让 PNG 白白大一圈，而 Sonolus 用 CLAMP_TO_EDGE
        // 采样、不做 mipmap，非 2 的幂完全没问题（宽度保留 2 的幂，装箱算法靠它）
        const used = y + shelfH + PAD;
        height = Math.max(256, Math.ceil(used / 64) * 64);
        if (height <= 4096) break;
        height = 4096;
    }

    const image: RgbaImage = { width, height, data: Buffer.alloc(width * height * 4) };
    for (const p of placed) {
        if (!p.mirror) {
            for (let row = 0; row < p.h; row++) {
                const srcFrom = ((p.y + row) * p.source.width + p.x) * 4;
                const dstFrom = ((p.py + row) * width + p.px) * 4;
                p.source.data.copy(image.data, dstFrom, srcFrom, srcFrom + p.w * 4);
                if (p.brightness !== undefined && p.brightness !== 1) applyBrightness(image.data, dstFrom, p.w, p.brightness);
            }
            continue;
        }
        // 水平镜像（左划箭头）：逐像素反着拷，行内左右对调
        for (let row = 0; row < p.h; row++) {
            for (let col = 0; col < p.w; col++) {
                const srcFrom = ((p.y + row) * p.source.width + p.x + (p.w - 1 - col)) * 4;
                p.source.data.copy(image.data, ((p.py + row) * width + p.px + col) * 4, srcFrom, srcFrom + 4);
            }
        }
    }
    // 别名：与代表同像素的其余名字直接复用它的坐标
    const placedByKey = new Map<string, (typeof placed)[number]>();
    for (const p of placed) placedByKey.set(keyOf(p), p);
    const expanded = items.map(item => {
        const p = placedByKey.get(keyOf(item))!;
        return { ...item, px: p.px, py: p.py };
    });
    return { image, items: expanded };
}

/**
 * 把梯形素材拉直成矩形：**逐行**把这一行不透明的横向范围拉开铺满整幅宽度。
 *
 * 只取"够宽"的那些行来纵向重采样（窄到只剩尖顶的行直接丢掉）——
 * 否则顶端那几行只有几个像素，拉满会变成一片糊。
 */
function rectifyTrapezoid(img: RgbaImage): RgbaImage {
    const spans: Array<{ y: number; l: number; r: number }> = [];
    for (let y = 0; y < img.height; y++) {
        let l = -1;
        let r = -1;
        for (let x = 0; x < img.width; x++) {
            if (img.data[(y * img.width + x) * 4 + 3] > 8) {
                if (l < 0) l = x;
                r = x;
            }
        }
        if (l >= 0) spans.push({ y, l, r });
    }
    if (!spans.length) return img;
    const widest = Math.max(...spans.map(s => s.r - s.l + 1));
    const usable = spans.filter(s => s.r - s.l + 1 >= widest * 0.5);
    const out: RgbaImage = { width: img.width, height: img.height, data: Buffer.alloc(img.width * img.height * 4) };
    for (let y = 0; y < out.height; y++) {
        const pick = usable[Math.min(usable.length - 1, Math.round((y / Math.max(1, out.height - 1)) * (usable.length - 1)))];
        const span = pick.r - pick.l;
        for (let x = 0; x < out.width; x++) {
            const srcX = pick.l + Math.round((x / Math.max(1, out.width - 1)) * span);
            const from = (pick.y * img.width + srcX) * 4;
            img.data.copy(out.data, (y * out.width + x) * 4, from, from + 4);
        }
    }
    return out;
}

/** 九宫格的第 (column,row) 块：四边各内缩 `inset` 像素，中间那块是原图正中 */
function nineSlicePart(img: RgbaImage, part: { column: 0 | 1 | 2; row: 0 | 1 | 2; inset: number }): RgbaImage {
    const i = Math.min(part.inset, Math.floor(Math.min(img.width, img.height) / 2) - 1);
    const xs = [0, i, img.width - i];
    const ys = [0, i, img.height - i];
    const x = xs[part.column];
    const y = ys[part.row];
    const w = part.column === 1 ? img.width - 2 * i : i;
    const h = part.row === 1 ? img.height - 2 * i : i;
    return cropImage(img, { x, y, w, h });
}

/**
 * 把源图纵向 `[from, to]` 那一小段**重采样**成一条 `rows` 行的斜坡。
 *
 * 引擎把长条带切成若干段，每段挑一格拉伸铺满 —— 所以格子必须自带"从 from 到 to"的渐变，
 * 段与段之间才接得上；直接切一刀得到的是平色，段间就是硬色阶（真机上的"一格一格"）。
 */
function gradientCell(img: RgbaImage, from: number, to: number, rows: number): RgbaImage {
    const data = Buffer.alloc(img.width * rows * 4);
    for (let row = 0; row < rows; row++) {
        const t = from + (to - from) * (rows === 1 ? 0 : row / (rows - 1));
        const y = Math.max(0, Math.min(img.height - 1, t * (img.height - 1)));
        const y0 = Math.floor(y);
        const y1 = Math.min(img.height - 1, y0 + 1);
        const f = y - y0;
        for (let x = 0; x < img.width; x++) {
            const a = (y0 * img.width + x) * 4;
            const b = (y1 * img.width + x) * 4;
            const o = (row * img.width + x) * 4;
            for (let c = 0; c < 4; c++) data[o + c] = Math.round(img.data[a + c] * (1 - f) + img.data[b + c] * f);
        }
    }
    return { width: img.width, height: rows, data };
}

/** 整数倍降采样（盒式平均）—— 划键箭头的源图动辄 600×278，实际只画到一百多像素宽 */
function downscale(img: RgbaImage, factor: number): RgbaImage {
    if (factor <= 1) return img;
    const width = Math.max(1, Math.floor(img.width / factor));
    const height = Math.max(1, Math.floor(img.height / factor));
    const data = Buffer.alloc(width * height * 4);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            let r = 0, g = 0, b = 0, a = 0, n = 0;
            for (let dy = 0; dy < factor; dy++) {
                for (let dx = 0; dx < factor; dx++) {
                    const o = ((y * factor + dy) * img.width + x * factor + dx) * 4;
                    const alpha = img.data[o + 3] / 255;
                    r += img.data[o] * alpha;
                    g += img.data[o + 1] * alpha;
                    b += img.data[o + 2] * alpha;
                    a += alpha;
                    n++;
                }
            }
            const out = (y * width + x) * 4;
            if (a > 0) {
                data[out] = Math.round(r / a);
                data[out + 1] = Math.round(g / a);
                data[out + 2] = Math.round(b / a);
            }
            data[out + 3] = Math.round((a / n) * 255);
        }
    }
    return { width, height, data };
}

/** 就地调亮度（只动 RGB，保留 alpha）：按下/失误那两档就是这么从同一张源图变出来的 */
function applyBrightness(data: Buffer, offset: number, width: number, factor: number): void {
    for (let i = 0; i < width; i++) {
        const o = offset + i * 4;
        if (data[o + 3] === 0) continue;
        for (let c = 0; c < 3; c++) data[o + c] = Math.max(0, Math.min(255, Math.round(data[o + c] * factor)));
    }
}

/**
 * 图集里的一个精灵：紧致矩形（`textureRect`）+ 它外面那圈 padding（`rect` 减去 `textureRect`）。
 *
 * **padding 不能省**：引擎摆放端盖用的是**带 padding 的尺寸**（`nativeNoteGeometry` 的注释原话
 * 是 "Our packer restores m_Rect padding, so place that padded image around the tight cap centre"），
 * 只发紧致版会让端盖被拉宽约 6% 并内移一像素 —— 表现为音符左右各多出一条硬边线。
 */
interface GameSpriteRect {
    x: number;
    y: number;
    w: number;
    h: number;
    padL: number;
    padR: number;
    padT: number;
    padB: number;
}

/** 递归收集游戏皮肤里所有带 sprite + textureRect 的定义（名字 → 图集矩形 + padding） */
function collectGameSprites(node: unknown, out: Map<string, GameSpriteRect>): void {
    if (Array.isArray(node)) {
        for (const item of node) collectGameSprites(item, out);
        return;
    }
    if (!node || typeof node !== 'object') return;
    const obj = node as Record<string, unknown>;
    const rect = obj.textureRect as { x?: number; y?: number; width?: number; height?: number } | undefined;
    if (typeof obj.sprite === 'string' && rect && typeof rect.width === 'number' && typeof rect.height === 'number') {
        if (!out.has(obj.sprite)) {
            // **Unity 的纹理坐标是左下原点，PNG/Sonolus 是左上 —— 必须翻。**
            // 照 bot 的 OurNotesPreview.flipY()：atlasHeight - (y + h)。
            // 不翻的话每个精灵都会采到图集里完全不相干的一块。
            const texHeight = (obj.texture as { height?: number } | undefined)?.height;
            const y = typeof texHeight === 'number' && texHeight > 0 ? texHeight - ((rect.y ?? 0) + rect.height) : (rect.y ?? 0);
            const padded = obj.rect as { width?: number; height?: number } | undefined;
            const offset = obj.textureRectOffset as { x?: number; y?: number } | undefined;
            const padW = Math.max(0, (padded?.width ?? rect.width) - rect.width);
            const padH = Math.max(0, (padded?.height ?? rect.height) - rect.height);
            const padL = Math.min(padW, Math.max(0, offset?.x ?? padW / 2));
            // textureRectOffset.y 是**从左下角**量的，翻过来要从上边算
            const padB = Math.min(padH, Math.max(0, offset?.y ?? padH / 2));
            out.set(obj.sprite, {
                x: rect.x ?? 0,
                y,
                w: rect.width,
                h: rect.height,
                padL,
                padR: padW - padL,
                padT: padH - padB,
                padB,
            });
        }
    }
    for (const value of Object.values(obj)) collectGameSprites(value, out);
}

/** 找出皮肤引用的图集文件名（形如 textures/sactx-…-skin001-….png） */
function findFirstTexture(node: unknown): string | undefined {
    let found: string | undefined;
    const walk = (n: unknown): void => {
        if (found || !n || typeof n !== 'object') return;
        if (Array.isArray(n)) {
            for (const item of n) walk(item);
            return;
        }
        const obj = n as Record<string, unknown>;
        const texture = obj.texture as { texture?: unknown } | undefined;
        if (texture && typeof texture.texture === 'string') {
            found = texture.texture;
            return;
        }
        for (const value of Object.values(obj)) walk(value);
    };
    walk(node);
    return found;
}

export async function getOfficialBackground(musicId: number, difficulty: ChartDifficulty, locale: string): Promise<BackgroundItem | undefined> {
    if (!config.sonolus.officialAssets) return undefined;
    const key = `bg:${musicId}:${locale}`;
    if (backgroundCache.has(key)) return backgroundCache.get(key);
    let item: BackgroundItem | undefined;
    try {
        item = await buildOfficialBackground(musicId, difficulty, locale);
    } catch (e) {
        logger('sonolus', `官方背景生成失败 music ${musicId}: ${describeError(e)}`, 'warn');
    }
    backgroundCache.set(key, item);
    return item;
}

async function buildOfficialBackground(musicId: number, difficulty: ChartDifficulty, locale: string): Promise<BackgroundItem | undefined> {
    const manifest = await getChartManifest(musicId, difficulty);
    const files = manifest.files ?? {};
    // 用**曲绘**当背景：游戏里舞台背景本来就是曲绘（轻量模式下就是这张 + 特效），
    // 而且它约 240KB —— `lightweight_background` 有 0.5~2.9MB，关卡列表里每条 item 都要在
    // 服务端下载+哈希一遍，6 条就是十来 MB，会把首次响应拖到客户端超时。取不到曲绘再退回大图。
    const pick = (re: RegExp) =>
        Object.entries(files).find(([k]) => re.test(k))?.[1] as { asset?: string } | undefined;
    const entry = pick(/^livescene\/textures\/jkt_.*\.png$/) ?? pick(/^livescene\/textures\/lightweight_background-.*\.png$/);
    if (!entry?.asset) return undefined;
    const image = (await fetchChartSiteFile(entry.asset, { force: forceFetch })).body;
    const thumbnail = await backgroundThumbnail();
    if (!thumbnail) return undefined;
    const title = (manifest as { chart?: { title?: string } }).chart?.title ?? `#${musicId}`;
    return {
        name: officialBackgroundName(musicId),
        version: 2,
        title,
        subtitle: localize({ en: 'Project Sekai stage', zhs: '游戏原版舞台' }, locale),
        author: localize({ en: 'SEGA / Colorful Palette', zhs: 'SEGA / Colorful Palette' }, locale),
        tags: [],
        // data/configuration 的形状照 backgrounds/vanilla：data 描述怎么铺图，configuration 是模糊/遮罩
        data: putJson({ aspectRatio: 16 / 9, fit: 'cover', color: '#000' }),
        configuration: putJson({ blur: 0, mask: '#0000' }),
        image: putAsset(image, 'png'),
        thumbnail,
    };
}

// ---------------- 统一入口 ----------------

/** `/{kind}/info|list` 里能列出来的官方项（背景是每首歌一个，不列，靠谱面直接引用） */
export function listableOfficialNames(kind: 'skins' | 'backgrounds' | 'effects' | 'particles'): string[] {
    if (!config.sonolus.officialAssets) return [];
    if (kind === 'effects') return [OFFICIAL_EFFECT];
    if (kind === 'skins') return [OFFICIAL_SKIN]; // 阶段 3 才有实体；取不到时调用方会回落
    // 官方背景是每首歌一份，几百首全列不现实 —— 列配置里的场景模板那几首，
    // 其余靠谱面 item 直接引用（客户端不必先"看到"才能用）
    if (kind === 'backgrounds') return config.chartSceneTemplateIds.map(officialBackgroundName);
    return [];
}

export async function getOfficialItem(
    kind: 'skins' | 'backgrounds' | 'effects' | 'particles',
    name: string,
    locale: string
): Promise<BackgroundItem | EffectItem | SkinItem | undefined> {
    if (kind === 'skins' && name === OFFICIAL_SKIN) return getOfficialSkin(locale);
    if (kind === 'effects' && name === OFFICIAL_EFFECT) return getOfficialEffect(locale);
    // 背景的名字里带着 musicId（sekai-bg-<musicId>），按名字取也能还原出参数
    const bg = /^sekai-bg-(\d+)$/.exec(name);
    if (kind === 'backgrounds' && bg) {
        for (const { musicId, difficulty } of sourceCandidates().filter(c => c.musicId === Number(bg[1]))) {
            const item = await getOfficialBackground(musicId, difficulty, locale);
            if (item) return item;
        }
    }
    return undefined;
}

/**
 * 启动时集中刷新一次素材集。
 *
 * 上游素材是**内容寻址**的（sha 命名，内容变了路径就变），谱面清单也带 TTL ——
 * 所以进程重启本身就会拿到新的。这里显式再来一遍的用处是：
 *  1. 把「这一版服务用的是哪份素材」打进日志，排查时一眼可见；
 *  2. 万一上游有同名不同内容的情况（清单等非 sha 路径），强制走一次上游能纠回来；
 *  3. 上游取不到时**退回本地缓存**而不是没素材（宁可旧也别缺）。
 */
export async function refreshOfficialAssets(locale = 'en'): Promise<void> {
    if (!config.sonolus.officialAssets) return;
    skinCache.clear();
    effectCache.clear();
    backgroundCache.clear();
    skinAssetsPromise = undefined;
    effectAssetsPromise = undefined;
    forceFetch = true;
    try {
        const [skin, effect] = await Promise.all([getOfficialSkin(locale), getOfficialEffect(locale)]);
        const backgrounds: string[] = [];
        for (const musicId of config.chartSceneTemplateIds) {
            for (const difficulty of ['expert', 'hard', 'normal', 'easy'] as ChartDifficulty[]) {
                if (await getOfficialBackground(musicId, difficulty, locale)) {
                    backgrounds.push(officialBackgroundName(musicId));
                    break;
                }
            }
        }
        logger('sonolus', `素材集刷新完成：皮肤${skin ? '✓' : '✗'} 音效${effect ? '✓' : '✗'} 背景${backgrounds.length ? `✓ (${backgrounds.join(', ')})` : '✗'}`);
    } finally {
        forceFetch = false;
    }
}

// ---------------- 缩略图 ----------------

/** 默认资源的缩略图直接复用（美术占位，之后可用游戏素材自己裁） */
const thumbnailCache = new Map<string, ReturnType<typeof putAsset> | undefined>();

async function defaultThumbnail(kind: 'effects' | 'backgrounds' | 'skins', name: string) {
    const key = `${kind}/${name}`;
    if (thumbnailCache.has(key)) return thumbnailCache.get(key);
    let srl: ReturnType<typeof putAsset> | undefined;
    try {
        const dir = defaultItemDir(kind, name);
        if (!dir) throw new Error('目录不存在');
        srl = putAsset(await fs.readFile(path.join(dir, 'thumbnail.png')), 'png');
    } catch {
        srl = undefined;
    }
    thumbnailCache.set(key, srl);
    return srl;
}

const effectThumbnail = () => defaultThumbnail('effects', '8bit');
const backgroundThumbnail = () => defaultThumbnail('backgrounds', 'vanilla');
