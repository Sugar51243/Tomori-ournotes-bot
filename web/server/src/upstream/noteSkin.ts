import { getChartManifest, fetchChartSiteFile, parseChartSiteJson, isChartDifficulty, type ChartDifficulty } from './chartSource';
import { AppError } from '../http/errors';
import { logger, describeError } from '../logger';

/**
 * 官方音符皮肤：从谱面 bundle 的 `livenotes/notes.json` 里取 `noteSkin` 部件，
 * 解析出每个精灵在图集里的位置，连同图集本身的代理地址一起交给前端 ——
 * 编辑器用它把音符画成**游戏里的样子**（tap/划键/滑条各有官方贴图），
 * 而不是几个色块，免得"这个音符到底是啥"看不清。
 *
 * 解析规则与 bot 的 `src/upstream/noteSkin.ts` 一致（那边是 Node 端出图用的）。
 */

export interface SpriteRect {
    x: number;
    y: number;
    width: number;
    height: number;
    /** 九宫格左右边框（纹理像素），宽音符按它横向拉伸 */
    borderLeft: number;
    borderRight: number;
}

export interface NoteSkinPack {
    /** 图集在素材站里的相对路径（assets/<sha>.png）。**地址由客户端拼**（浏览器直连上游） */
    atlasAsset: string;
    /** 图集像素尺寸，前端按整图比例换算 */
    atlasWidth: number;
    atlasHeight: number;
    /** 只带前端要用的精灵 */
    sprites: Record<string, SpriteRect>;
    /** 各类音符的主体精灵名 */
    bodies: {
        tap?: string;
        slide?: string;
        slideEnd?: string;
        slideConnect?: string;
        trace?: string;
        flick?: string;
        flickLeft?: string;
        flickRight?: string;
    };
    /** 划键箭头：按音符宽度选（窄的用短箭头），同游戏 */
    arrows: Record<'Normal' | 'Left' | 'Right', Array<{ maxWidth: number; sprite: string }>>;
    /** 判定线/引导线颜色（取自皮肤定义） */
    guideColor?: string;
    /** 单键中心纹样（TapNoteAsset._centerMarkSprite，宽单键上叠的半透明标记） */
    tapDecoration?: string;
}

interface RawSprite {
    sprite?: string;
    texture?: { texture?: string; width?: number; height?: number };
    textureRect?: SpriteRect;
    border?: { x?: number; y?: number; z?: number; w?: number };
}

interface SpriteDef {
    name: string;
    rect: SpriteRect;
    texture?: string;
    textureWidth?: number;
    textureHeight?: number;
    border: { left: number; right: number };
}

function collectSprites(node: unknown, out: Map<string, SpriteDef>): void {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
        for (const item of node) collectSprites(item, out);
        return;
    }
    const obj = node as RawSprite & Record<string, unknown>;
    if (obj.sprite && obj.textureRect) {
        if (!out.has(obj.sprite)) {
            out.set(obj.sprite, {
                name: obj.sprite,
                rect: obj.textureRect,
                texture: obj.texture?.texture,
                textureWidth: obj.texture?.width,
                textureHeight: obj.texture?.height,
                border: { left: obj.border?.x ?? 0, right: obj.border?.z ?? 0 },
            });
        }
    }
    for (const value of Object.values(obj)) collectSprites(value, out);
}

const BODY_UNITS: Array<[keyof NoteSkinPack['bodies'], string]> = [
    ['tap', 'TapNoteAsset'],
    ['slide', 'SlideNoteAsset'],
    ['slideEnd', 'SlideEndNoteAsset'],
    ['slideConnect', 'SlideConnectNoteAsset'],
    ['trace', 'TraceNoteAsset'],
    ['flick', 'FlickNoteAsset'],
    ['flickLeft', 'LeftFlickNoteAsset'],
    ['flickRight', 'RightFlickNote'],
];

const ARROW_UNITS: Array<[keyof NoteSkinPack['arrows'], string]> = [
    ['Normal', 'FlickNoteAsset'],
    ['Left', 'LeftFlickNoteAsset'],
    ['Right', 'RightFlickNote'],
];

function colorOf(v: unknown): string | undefined {
    const c = v as { r?: number; g?: number; b?: number; a?: number } | undefined;
    if (!c || typeof c.r !== 'number') return undefined;
    const to255 = (x: number) => Math.max(0, Math.min(255, Math.round(x * 255)));
    return `rgba(${to255(c.r)}, ${to255(c.g ?? 0)}, ${to255(c.b ?? 0)}, ${(c.a ?? 1).toFixed(2)})`;
}

const skinCache = new Map<string, { at: number; value: NoteSkinPack | undefined }>();
const SKIN_CACHE_TTL_MS = 30 * 60 * 1000;
const SKIN_MISS_TTL_MS = 60 * 1000;
const SKIN_CACHE_MAX = 128;

/** 取该曲该难度的音符皮肤包；谱面站没带皮肤就返回 undefined */
export async function getNoteSkinPack(musicId: number, difficulty: string): Promise<NoteSkinPack | undefined> {
    if (!isChartDifficulty(difficulty)) return undefined;
    const diff = difficulty as ChartDifficulty;
    const cacheKey = `${musicId}|${diff}`;
    const cached = skinCache.get(cacheKey);
    if (cached && Date.now() - cached.at < (cached.value ? SKIN_CACHE_TTL_MS : SKIN_MISS_TTL_MS)) return cached.value;
    const value = await loadNoteSkinPack(musicId, diff);
    skinCache.delete(cacheKey);
    skinCache.set(cacheKey, { at: Date.now(), value });
    while (skinCache.size > SKIN_CACHE_MAX) {
        const oldest = skinCache.keys().next().value;
        if (oldest === undefined || oldest === cacheKey) break;
        skinCache.delete(oldest);
    }
    return value;
}

async function loadNoteSkinPack(musicId: number, diff: ChartDifficulty): Promise<NoteSkinPack | undefined> {
    const manifest = await getChartManifest(musicId, diff);
    const entry = manifest.files?.['livenotes/notes.json'] as { parts?: Array<[string, string, number?]> } | undefined;
    const skinPart = entry?.parts?.find(([name]) => name === 'noteSkin');
    if (!skinPart) return undefined;

    let json: Record<string, unknown>;
    try {
        const raw = await fetchChartSiteFile(skinPart[1]);
        json = parseChartSiteJson(raw.body) as Record<string, unknown>;
    } catch (e) {
        logger('noteSkin', `皮肤部件解析失败 ${musicId}/${diff}: ${describeError(e)}`, 'warn');
        return undefined;
    }

    const defs = new Map<string, SpriteDef>();
    collectSprites(json, defs);

    // 主体精灵
    const bodies: NoteSkinPack['bodies'] = {};
    for (const [key, unitName] of BODY_UNITS) {
        const unit = json[unitName] as { _mainSprite?: RawSprite } | undefined;
        const name = unit?._mainSprite?.sprite;
        if (name && defs.has(name)) bodies[key] = name;
    }
    // 划键箭头（按宽度升序，同游戏：窄音符用短箭头）
    const arrows: NoteSkinPack['arrows'] = { Normal: [], Left: [], Right: [] };
    for (const [dir, unitName] of ARROW_UNITS) {
        const unit = json[unitName] as { _arrowAssets?: Array<{ _maxWidth?: number; _sprite?: RawSprite }> } | undefined;
        for (const a of unit?._arrowAssets ?? []) {
            const name = a._sprite?.sprite;
            if (name && defs.has(name)) {
                arrows[dir].push({ maxWidth: a._maxWidth ?? Number.MAX_SAFE_INTEGER, sprite: name });
            }
        }
        arrows[dir].sort((x, y) => x.maxWidth - y.maxWidth);
    }

    // 图集：取第一个精灵引用的贴图；清单里对应 `livenotes/<路径>`
    const first = [...defs.values()].find(d => d.texture);
    if (!first?.texture) return undefined;
    const atlasEntry = manifest.files?.[`livenotes/${first.texture}`] as { asset?: string } | undefined;
    if (!atlasEntry?.asset) {
        logger('noteSkin', `皮肤图集不在清单里 ${musicId}/${diff}: ${first.texture}`, 'warn');
        return undefined;
    }

    // 单键中心纹样（TapNoteAsset._centerMarkSprite）：宽单键上叠的官方标记
    const tapUnit = json.TapNoteAsset as { _centerMarkSprite?: RawSprite } | undefined;
    const tapDecoration = tapUnit?._centerMarkSprite?.sprite;

    // 只把用到的精灵发给前端
    const used = new Set<string>([...Object.values(bodies), ...Object.values(arrows).flatMap(list => list.map(a => a.sprite))]);
    if (tapDecoration && defs.has(tapDecoration)) used.add(tapDecoration);
    const sprites: Record<string, SpriteRect> = {};
    for (const name of used) {
        const d = defs.get(name);
        if (!d) continue;
        sprites[name] = { ...d.rect, borderLeft: d.border.left, borderRight: d.border.right };
    }

    return {
        atlasAsset: atlasEntry.asset.replace(/^\/+/, ''),
        atlasWidth: first.textureWidth ?? 2048,
        atlasHeight: first.textureHeight ?? 2048,
        sprites,
        bodies,
        arrows,
        guideColor: colorOf(json.GuideLineColor),
        tapDecoration: tapDecoration && defs.has(tapDecoration) ? tapDecoration : undefined,
    };
}

export { AppError };
