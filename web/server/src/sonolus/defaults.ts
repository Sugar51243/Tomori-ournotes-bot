import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config';
import { logger } from '../logger';
import { putAsset, putJson, readAsset, srlUrl, type Srl } from './srl';
import { localize, localizeTag } from './text';
import type { BackgroundItem, EffectItem, LocalizationTag, LocalizationText, ParticleItem, SkinItem } from './types';

/**
 * 默认皮肤 / 背景 / 特效 / 粒子。
 *
 * 引擎 item 里要按名字引用这些子 item（skin/background/effect/particle 字段），
 * 客户端会再来本服务器取 —— 所以必须自己托管。
 * 资源来自上游 sonolus-next-rush-engine 仓库 `resources/`（MIT，NonSpicyBurrito），
 * 已随代码放在 `web/server/assets/sonolus-defaults/`。
 */

export type DefaultKind = 'skins' | 'backgrounds' | 'effects' | 'particles';
export type DefaultItem = SkinItem | BackgroundItem | EffectItem | ParticleItem;

interface ItemMeta {
    version?: number;
    title?: LocalizationText;
    subtitle?: LocalizationText;
    author?: LocalizationText;
    tags?: LocalizationTag[];
}

const cache = new Map<string, DefaultItem>();
const IMAGE_EXT = ['png', 'webp', 'jpg', 'jpeg'];

function rootDir(): string {
    // src/sonolus 与 dist/sonolus 都在 server/ 下一层，../.. = server/
    return path.resolve(__dirname, '..', '..', 'assets', 'sonolus-defaults');
}

/** 本地引擎包自带的资源目录（scripts/build-engine.ts 会把仓库 resources/ 放进来），优先于内置的那套 */
function localRootDir(): string {
    return path.join(config.sonolus.engineDir, 'resources');
}

/** 先找本地引擎包，再退回随代码内置的默认资源 */
// （官方素材生成器也要用它 —— 别自己拼路径：部署机上通常只有引擎包那份是齐的）
function resolveDir(kind: DefaultKind, name: string): string | undefined {
    const local = path.join(localRootDir(), kind, name);
    if (fs.existsSync(local)) return local;
    const builtin = path.join(rootDir(), kind, name);
    return fs.existsSync(builtin) ? builtin : undefined;
}

function readJson(file: string): Record<string, unknown> | undefined {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    } catch {
        return undefined;
    }
}

function findFile(dir: string, names: string[]): string | undefined {
    for (const name of names) {
        const file = path.join(dir, name);
        if (fs.existsSync(file)) return file;
    }
    return undefined;
}

/** 一个二进制资源（图片/音频包）→ SRL */
function assetSrl(dir: string, candidates: string[]): Srl | undefined {
    const file = findFile(dir, candidates);
    if (!file) return undefined;
    const ext = path.extname(file).slice(1).toLowerCase();
    return putAsset(fs.readFileSync(file), IMAGE_EXT.includes(ext) ? ext : ext);
}

/**
 * 读取（并缓存）一个默认 item。`useGuideLayer` 之类的引擎差异不在这里，
 * 这里只负责把上游 resources/ 的结构翻成 Sonolus item。
 * 重载让调用方按 kind 拿到具体类型 —— 引擎 item 要把它们**原样嵌入**，类型对不上就发错形状。
 */
export function getDefaultItem(kind: 'skins', name: string, locale?: string): SkinItem | undefined;
export function getDefaultItem(kind: 'backgrounds', name: string, locale?: string): BackgroundItem | undefined;
export function getDefaultItem(kind: 'effects', name: string, locale?: string): EffectItem | undefined;
export function getDefaultItem(kind: 'particles', name: string, locale?: string): ParticleItem | undefined;
/** 动态 kind（按类型分发的路由等）落回联合类型 */
export function getDefaultItem(kind: DefaultKind, name: string, locale?: string): DefaultItem | undefined;
export function getDefaultItem(kind: DefaultKind, name: string, locale = 'en'): DefaultItem | undefined {
    if (!/^[a-z0-9-]{1,32}$/i.test(name)) return undefined;
    // 缓存键带 locale：文本字段构建时就 localize 成字符串了（见 text.ts）
    const key = `${kind}/${name}/${locale}`;
    const hit = cache.get(key);
    if (hit) return hit;

    const dir = resolveDir(kind, name);
    if (!dir) return undefined;
    const meta = (readJson(path.join(dir, 'item.json')) ?? {}) as ItemMeta;
    const dataFile = path.join(dir, 'data.json');
    if (!fs.existsSync(dataFile)) return undefined;
    const data = readJson(dataFile);
    if (!data) return undefined;

    const thumbnail = assetSrl(dir, ['thumbnail.png', 'thumbnail.webp']);
    if (!thumbnail) return undefined;
    const common = {
        name,
        title: localize(meta.title ?? name, locale),
        subtitle: localize(meta.subtitle ?? '', locale),
        author: localize(meta.author ?? '', locale),
        tags: (meta.tags ?? []).map(t => localizeTag(t, locale)),
        thumbnail,
        data: putJson(data),
    };

    let item: DefaultItem | undefined;
    switch (kind) {
        case 'skins': {
            const texture = assetSrl(dir, ['texture.png', 'texture.webp']);
            if (texture) item = { ...common, version: 4, texture } as SkinItem;
            break;
        }
        case 'backgrounds': {
            const image = assetSrl(dir, ['image.png', 'image.webp', 'image.jpg']);
            const configuration = readJson(path.join(dir, 'configuration.json'));
            if (image && configuration) item = { ...common, version: 2, image, configuration: putJson(configuration) } as BackgroundItem;
            break;
        }
        case 'effects': {
            const audio = assetSrl(dir, ['audio.zip']);
            if (audio) item = { ...common, version: 5, audio } as EffectItem;
            break;
        }
        case 'particles': {
            const texture = assetSrl(dir, ['texture.png', 'texture.webp']);
            if (texture) item = { ...common, version: 3, texture } as ParticleItem;
            break;
        }
    }
    if (!item) return undefined;
    cache.set(key, item);
    return item;
}

/** 目录下有哪些默认 item（按类型） */
export function listDefaultNames(kind: DefaultKind): string[] {
    const names = new Set<string>();
    for (const base of [localRootDir(), rootDir()]) {
        try {
            for (const d of fs.readdirSync(path.join(base, kind), { withFileTypes: true })) {
                if (d.isDirectory()) names.add(d.name);
            }
        } catch {
            /* 目录不存在就跳过 */
        }
    }
    return [...names].sort();
}

/** 默认资源里所有 SRL（给 /sonolus/srl/:file 路由找回用；同时在启动时把磁盘缓存铺好） */
export function warmDefaultAssets(): void {
    for (const kind of ['skins', 'backgrounds', 'effects', 'particles'] as DefaultKind[]) {
        for (const name of listDefaultNames(kind)) {
            const item = getDefaultItem(kind, name);
            if (!item) logger('sonolus', `默认资源 ${kind}/${name} 读取失败`, 'warn');
        }
    }
    void config; // 配置项在 srl.ts 里用，这里保持 import 一致性
}

export { readAsset, srlUrl };

/**
 * 某个默认资源的目录（**本地引擎包优先，再退回内置资源**）。
 * 生成官方素材时要读像素皮肤的 texture.png / data.json，必须走同一套解析 ——
 * 自己拼 `assets/sonolus-defaults/...` 的路径会在只有引擎包资源可用的机器上 ENOENT。
 */
export function defaultItemDir(kind: DefaultKind, name: string): string | undefined {
    return resolveDir(kind, name);
}
