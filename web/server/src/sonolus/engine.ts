import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config';
import { logger } from '../logger';
import { getDefaultItem } from './defaults';
import {
    getMirroredBackground,
    getMirroredEffect,
    getMirroredEngine,
    getMirroredParticle,
    getMirroredSkin,
} from './mirrorAssets';
import { getOfficialEffect, getOfficialSkin } from './officialAssets';
import { putAsset } from './srl';
import { localize, localizeTag } from './text';
import type { EngineItem, LocalizationTag, LocalizationText } from './types';

/**
 * Sonolus 引擎 item 的宿主。
 *
 * 双轨：
 *  1. 本地包优先：`data/sonolus/engine/` 放 engine.json + Engine* 资源
 *     （`npm run sonolus:build-engine` 从 `haneoka-gakuen/sonolus-our-notes` 构建出来）；
 *  2. 否则退回 npm 包 `sonolus-next-rush-engine` 自带的资源（旧引擎，MIT）——
 *     ⚠️ 那套 archetype 词表和现在转换器产出的 LevelData **对不上**，谱面跑不起来，
 *     留着只是让引擎 item 至少有东西可发；真要换回去得连转换器一起换。
 *
 * 引擎的 json 元数据（engine.json）：
 * ```json
 * { "name": "ournotes-native", "title": {"en": "Our Notes"}, "subtitle": {"en": "OUR NOTES"},
 *   "author": {"en": "..."}, "skin": "pixel", "background": "vanilla",
 *   "effect": "none", "particle": "pixel" }
 * ```
 */

interface EngineMeta {
    name?: string;
    title?: LocalizationText;
    subtitle?: LocalizationText;
    author?: LocalizationText;
    description?: LocalizationText;
    tags?: LocalizationTag[];
    skin?: string;
    background?: string;
    effect?: string;
    particle?: string;
}

const ENGINE_FILES = ['EngineConfiguration', 'EnginePlayData', 'EngineWatchData', 'EnginePreviewData', 'EngineTutorialData', 'EngineRom'] as const;
const THUMB_NAMES = ['EngineThumbnail', 'thumbnail.png'];

let cached: EngineItem | undefined;
/** 缓存键带 locale：文本字段在构建时就 localize 成字符串了，不同语言不能共用一份 */
let cachedKey: string | undefined;

function localDir(): string {
    return config.sonolus.engineDir;
}

function npmDistDir(): string | undefined {
    try {
        return path.dirname(require.resolve('sonolus-next-rush-engine/EnginePlayData'));
    } catch {
        return undefined;
    }
}

function readMeta(dir: string | undefined): EngineMeta {
    if (!dir) return {};
    try {
        return JSON.parse(fs.readFileSync(path.join(dir, 'engine.json'), 'utf8')) as EngineMeta;
    } catch {
        return {};
    }
}

/**
 * 引擎目录里每个资源的 (mtime, size)。
 *
 * 缓存键里必须带上它：**换引擎最常见的方式就是往同一个目录覆盖文件**（scripts/use-engine.ts 就是
 * 这么干的），只看 `kind:dir` 的话进程会一直发旧引擎的字节，让人以为"换了没生效"。
 */
function dirStamp(dir: string): string {
    return [...ENGINE_FILES, ...THUMB_NAMES, 'engine.json']
        .map(name => {
            const stat = fs.statSync(path.join(dir, name), { throwIfNoEntry: false });
            return stat ? `${name}:${Math.round(stat.mtimeMs)}:${stat.size}` : `${name}:-`;
        })
        .join('|');
}

function pick(dir: string, names: readonly string[]): string | undefined {
    for (const name of names) {
        const file = path.join(dir, name);
        if (fs.existsSync(file)) return file;
    }
    return undefined;
}

/** 引擎资源来自哪里（本地包 / npm 包），给日志和 engine item 的 source 用 */
export function engineOrigin(): { dir: string; kind: 'local' | 'npm' } | undefined {
    const local = localDir();
    if (fs.existsSync(path.join(local, 'EnginePlayData'))) return { dir: local, kind: 'local' };
    const npm = npmDistDir();
    if (npm && fs.existsSync(path.join(npm, 'EnginePlayData'))) return { dir: npm, kind: 'npm' };
    return undefined;
}

/**
 * 构建（并缓存）引擎 item。
 * 缺资源时返回 undefined —— 调用方应当让 /sonolus/engines/* 明确报错，而不是发一个空壳。
 */
export async function getEngineItem(locale = 'en'): Promise<EngineItem | undefined> {
    // **首选镜像那一套**（haneoka.org 的引擎产物 + 它自己的皮肤/音效/粒子/背景）：
    // 整套是自洽的 —— 尤其是粒子名，两个版本（我们的 main / 他们的 r163）契约不同，
    // 混搭会出现"粒子一个都不响"。实测 archetype 词表两边完全一致，所以我们的 LevelData
    // 在他们那版引擎上照跑。镜像取不到才退回下面本地包那条路。
    const mirrored = await getMirroredEngine(locale);
    if (mirrored) {
        const stamp = `mirror:${mirrored.playData?.hash ?? ''}:${mirrored.skin?.data?.hash ?? ''}:${locale}`;
        if (cached && cachedKey === stamp) return cached;
        cached = mirrored;
        cachedKey = stamp;
        logger('sonolus', `引擎 item 就绪：${mirrored.name}（镜像 haneoka.org）`);
        return mirrored;
    }

    // 本地包：每次都比对来源与文件戳：换引擎（覆盖同一目录）后不用重启就能生效
    const origin = engineOrigin();
    if (!origin) return undefined;
    const stamp = `${origin.kind}:${origin.dir}:${dirStamp(origin.dir)}:${locale}`;
    if (cached && cachedKey === stamp) return cached;
    const meta = readMeta(origin.kind === 'local' ? origin.dir : undefined);

    const fileOf = (names: readonly string[]) => pick(origin.dir, names);
    const configuration = fileOf(['EngineConfiguration']);
    const playData = fileOf(['EnginePlayData']);
    const watchData = fileOf(['EngineWatchData']);
    const previewData = fileOf(['EnginePreviewData']);
    const tutorialData = fileOf(['EngineTutorialData']);
    const rom = fileOf(['EngineRom']);
    const thumbnail = fileOf(THUMB_NAMES);
    if (!configuration || !playData || !watchData || !previewData || !tutorialData || !thumbnail) {
        logger('sonolus', `引擎资源不完整（${origin.kind}: ${origin.dir}）`, 'warn');
        return undefined;
    }

    // 默认子 item。**优先用游戏官方素材**：谱面里写 `useDefault: true` 就是"用引擎默认项"，
    // 引擎的默认项换成官方的，所有谱面（含自制谱）就都是游戏观感了，而 payload 不用背子 item。
    //
    // 三级回退：**镜像 haneoka.org 的成品**（权威，含粒子） → 我们自己按游戏图集拼的 → 引擎自带那套
    // （pixel / vanilla / none / pixel）。任何一级取不到都不该让引擎 item 发不出去。
    // **要嵌完整对象**（见 types.ts 里 EngineItem 的说明）。
    const skin = (await getMirroredSkin(locale)) ?? (await getOfficialSkin(locale)) ?? getDefaultItem('skins', meta.skin ?? 'pixel', locale);
    const background = (await getMirroredBackground(locale)) ?? getDefaultItem('backgrounds', meta.background ?? 'vanilla', locale);
    const effect = (await getMirroredEffect(locale)) ?? (await getOfficialEffect(locale)) ?? getDefaultItem('effects', meta.effect ?? 'none', locale);
    const particle = (await getMirroredParticle(locale)) ?? getDefaultItem('particles', meta.particle ?? 'pixel', locale);
    if (!skin || !background || !effect || !particle) {
        logger('sonolus', `引擎引用的默认资源不全（${meta.skin ?? 'pixel'}/${meta.background ?? 'vanilla'}/${meta.effect ?? 'none'}/${meta.particle ?? 'pixel'}），引擎 item 发不出去`, 'warn');
        return undefined;
    }

    const item: EngineItem = {
        name: meta.name ?? 'ournotes-native',
        // 版本是**字面量**（见 types.ts 的说明）：不是"引擎版本"，写大了客户端直接拒绝整个关卡
        version: 13,
        title: localize(meta.title ?? { en: 'Our Notes' }, locale),
        subtitle: localize(meta.subtitle ?? { en: 'OUR NOTES' }, locale),
        author: localize(meta.author ?? { en: 'Haneoka' }, locale),
        tags: (meta.tags ?? []).map(t => localizeTag(t, locale)),
        skin,
        background,
        effect,
        particle,
        thumbnail: putAsset(fs.readFileSync(thumbnail), 'png'),
        configuration: putAsset(fs.readFileSync(configuration), 'srl'),
        playData: putAsset(fs.readFileSync(playData), 'srl'),
        watchData: putAsset(fs.readFileSync(watchData), 'srl'),
        previewData: putAsset(fs.readFileSync(previewData), 'srl'),
        tutorialData: putAsset(fs.readFileSync(tutorialData), 'srl'),
        ...(rom ? { rom: putAsset(fs.readFileSync(rom), 'srl') } : {}),
    };
    logger('sonolus', `引擎 item 就绪：${item.name}（${origin.kind}）`);
    cached = item;
    cachedKey = stamp;
    return item;
}
