import { keepAliveFetch } from '../http/keepAliveFetch';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config';
import { logger, describeError } from '../logger';
import { putAsset, readAsset } from './srl';
import { localize } from './text';
import type { BackgroundItem, EffectItem, EngineItem, LocalizationText, ParticleItem, SkinItem, Srl } from './types';

/**
 * **镜像 haneoka.org 的成品素材**（皮肤 / 打击音 / 粒子 / 背景）。
 *
 * 为什么用镜像而不是自己烘焙：haneoka.org 是这套引擎（`haneoka-gakuen/sonolus-our-notes`）的
 * 官方宿主，它发出来的四个 item 就是**权威素材** —— 我们按名字拼游戏图集的做法能对上音符本体，
 * 但对不上「长条带那 16 格渐变怎么切」「粒子长什么样」这类只有烘焙方知道的细节（为此来回改了好几轮）。
 *
 * 两边的 SRL 都是**内容寻址（sha1）**，所以镜像只是"把字节搬到自己的存储里"：
 * 哈希一致 ⇒ 我们的 `/sonolus/srl/<hash>.<ext>` 与他们的 `/sonolus/repository/<hash>` 是同一份内容，
 * 客户端甚至能命中同一份缓存。
 *
 * 上游 item 的文案是 `##LOCALIZE:{...}` 记号，出线前必须**转成纯字符串**（我们这边踩过：
 * 客户端只认字符串，发记录过去整页解析失败）。取不到上游时返回 undefined，由调用方回退。
 */

/** 上游服务器（可用 WEB_SONOLUS_MIRROR_BASE 换） */
function mirrorBase(): string {
    return config.sonolus.mirrorBase.replace(/\/+$/, '');
}

/** 上游引擎 item 的名字：从它身上读出四个子项分别叫什么（不写死） */
function mirrorEngineName(): string {
    return config.sonolus.mirrorEngine;
}

type ItemKind = 'skins' | 'effects' | 'particles' | 'backgrounds' | 'engines';
export type MirroredItem = SkinItem | EffectItem | ParticleItem | BackgroundItem | EngineItem;

/** 各字段的默认扩展名（决定客户端按什么解码；URL 里带扩展名时以 URL 为准） */
const FIELD_EXT: Record<string, string> = {
    thumbnail: 'png',
    texture: 'png',
    image: 'png',
    data: 'srl',
    audio: 'zip',
    configuration: 'srl',
    playData: 'srl',
    watchData: 'srl',
    previewData: 'srl',
    tutorialData: 'srl',
    rom: 'srl',
};

interface UpstreamSrl {
    hash?: string;
    url?: string;
}

interface UpstreamItem {
    name: string;
    version: number;
    title: LocalizationText | string;
    subtitle: LocalizationText | string;
    author: string;
    tags: string[];
    [field: string]: unknown;
}

const itemCache = new Map<string, Promise<MirroredItem | undefined>>();

/** 把上游的 SRL 引用换成我们自己的（字节照搬，哈希天然一致） */
async function mirrorSrl(field: string, srl: UpstreamSrl): Promise<Srl | undefined> {
    if (!srl?.url) return undefined;
    const url = srl.url.startsWith('http') ? srl.url : `${mirrorBase()}${srl.url}`;
    const extOfUrl = /\.([A-Za-z0-9]{2,5})$/.exec(url)?.[1];
    const ext = (extOfUrl ?? FIELD_EXT[field] ?? 'png').toLowerCase();

    // 我们自己的存储里已经有（同一个 sha1）就直接用，不用下载
    if (srl.hash && readAsset(srl.hash, ext)) return { hash: srl.hash, url: `/sonolus/srl/${srl.hash}.${ext}` };

    const res = await keepAliveFetch(url, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`上游素材 ${field} HTTP ${res.status}`);
    const body = Buffer.from(await res.arrayBuffer());
    const rewritten = putAsset(body, ext);
    if (srl.hash && rewritten.hash !== srl.hash) {
        logger('sonolus', `镜像 ${field} 的哈希与上游不一致（${rewritten.hash.slice(0, 8)} ≠ ${srl.hash.slice(0, 8)}）`, 'warn');
    }
    return { hash: rewritten.hash, url: `/sonolus/srl/${rewritten.hash}.${ext}` };
}

/**
 * 递归镜像一个 item 的所有资源字段。
 *
 * 遇到 `{hash,url}` 就搬字节（换成我们自己的地址）；遇到**嵌着的子 item**
 * （引擎 item 里的 skin/effect/particle/background）就递归 —— 它们各自还带自己的资源。
 * 其它对象（tags 之类）原样带过去。
 */
async function mirrorFields(item: Record<string, unknown>, locale: string): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {
        name: item.name,
        version: item.version,
        // 上游文案是 `##LOCALIZE:{…}` 记号 —— 必须转成纯字符串再出线
        title: localize(toLocalizationText(item.title as LocalizationText | string), locale),
        subtitle: localize(toLocalizationText(item.subtitle as LocalizationText | string), locale),
        author: item.author,
        tags: item.tags ?? [],
    };
    for (const [field, value] of Object.entries(item)) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
        if (out[field] !== undefined) continue; // name/version/title… 已经处理过
        const obj = value as Record<string, unknown>;
        if (typeof obj.url === 'string') {
            const mirrored = await mirrorSrl(field, obj as UpstreamSrl);
            if (mirrored) out[field] = mirrored;
            continue;
        }
        // 嵌着的子 item：递归镜像
        if (typeof obj.name === 'string' && typeof obj.version === 'number') {
            out[field] = await mirrorFields(obj, locale);
            continue;
        }
        out[field] = value;
    }
    return out;
}

/** item 只有几 KB，单次 10 秒足够；拉不动就赶紧走缓存，别让首屏干等 */
const ITEM_TIMEOUT_MS = 10_000;
/** 重试之间的间隔（第 n 次失败后等 n × 这个数） */
const ITEM_RETRY_DELAY_MS = 600;

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/** 同一个 item 只发一次请求：两条调用链问同一个 URL 时别各拉一遍 */
const itemInflight = new Map<string, Promise<UpstreamItem | undefined>>();

/**
 * 取上游的一个 item（磁盘上缓存原始 JSON，方便离线排查与抽风时兜底）。
 *
 * ⚠ 兜底必须覆盖**超时/网络异常**，不只是 HTTP 非 200：上游（haneoka.org）会间歇性抽风，
 * 早先只在非 200 时才读缓存，超时就直接返回 undefined —— 调用方会整份退回**本地原生素材**
 *（皮肤/打击音/粒子/背景全换掉，客户端里看着就像「镜像素材失效」）。
 *
 * ⚠⚠ **超时未必是上游的问题 —— 更常见的是我们自己的事件循环被堵住了**：
 * `AbortSignal.timeout` 的定时器同样要靠事件循环来跑。启动时那几件同步重活（把游戏图集
 * 烘焙成 Sonolus 皮肤，2048×1792 那一步）一堵十几秒，网络明明通畅、fetch 也早就回来了，
 * 回调却排不上队，于是定时器先响 —— 日志里就一句
 * `The operation was aborted due to timeout (23)`。本地实测复现过：主线程空转 12 秒，
 * 一个 10 秒超时的 fetch 必定报这一句，哪怕上游 90ms 就返回了。
 *
 * 所以这里**靠重试兜**：等重活跑完，第二次就成了。请求路径上不重试
 *（首屏不能干等，有缓存就直接用），预热时重试（后台任务等得起，而失败要退回自研素材）。
 */
function fetchUpstreamItem(kind: ItemKind, name: string, attempts = 1): Promise<UpstreamItem | undefined> {
    // 单飞：`getMirroredEngine` 与 `getUpstreamNames` 会各问一次同一个引擎 item，
    // 合成一次既省一趟上游，也把"两次各自超时"的窗口砍掉一半。
    const key = `${kind}/${name}`;
    const pending = itemInflight.get(key);
    if (pending) return pending;
    const task = fetchUpstreamItemOnce(kind, name, attempts).finally(() => itemInflight.delete(key));
    itemInflight.set(key, task);
    return task;
}

async function fetchUpstreamItemOnce(kind: ItemKind, name: string, attempts: number): Promise<UpstreamItem | undefined> {
    const cacheFile = path.join(config.sonolus.mirrorDir, `${kind}_${name}.json`);
    const useCache = async (why: string): Promise<UpstreamItem | undefined> => {
        const cached = await fs.readFile(cacheFile, 'utf8').catch(() => undefined);
        if (!cached) return undefined;
        logger('sonolus', `${why}，改用本地缓存的 ${kind}/${name}`, 'warn');
        try {
            return JSON.parse(cached) as UpstreamItem;
        } catch {
            return undefined;
        }
    };

    let reason = '';
    for (let attempt = 1; attempt <= Math.max(1, attempts); attempt++) {
        let res: Response;
        try {
            res = await keepAliveFetch(`${mirrorBase()}/sonolus/${kind}/${encodeURIComponent(name)}`, {
                signal: AbortSignal.timeout(ITEM_TIMEOUT_MS),
            });
        } catch (e) {
            // 超时/网络抖动：多半是事件循环刚被重活堵过，歇一下再试
            reason = `上游 ${kind}/${name} 拉取失败（${describeError(e)}）`;
            if (attempt < attempts) {
                await sleep(ITEM_RETRY_DELAY_MS * attempt);
                continue;
            }
            return useCache(reason);
        }
        if (!res.ok) {
            reason = `上游 ${kind}/${name} 取不到（HTTP ${res.status}）`;
            // 5xx / 429 是一时的，值得再试；4xx 是问错了，重试没意义
            if (attempt < attempts && (res.status >= 500 || res.status === 429)) {
                await sleep(ITEM_RETRY_DELAY_MS * attempt);
                continue;
            }
            return useCache(reason);
        }
        const body = (await res.json()) as { item?: UpstreamItem } | UpstreamItem;
        const item = (body as { item?: UpstreamItem }).item ?? (body as UpstreamItem);
        void fs
            .mkdir(path.dirname(cacheFile), { recursive: true })
            .then(() => fs.writeFile(cacheFile, JSON.stringify(item)))
            .catch(() => undefined);
        return item;
    }
    return useCache(reason || `上游 ${kind}/${name} 取不到`);
}

/** 上游引擎 item 里四个子项的名字（皮肤/音效/粒子/背景各叫什么） */
let engineItemNames: Promise<{ skin: string; effect: string; particle: string; background: string } | undefined> | undefined;
function getUpstreamNames(): Promise<{ skin: string; effect: string; particle: string; background: string } | undefined> {
    if (!engineItemNames) {
        const pending = (async () => {
            try {
                const item = await fetchUpstreamItem('engines' as ItemKind, mirrorEngineName());
                const bucket = item as unknown as Record<string, { name?: string } | undefined>;
                const pick = (key: string) => bucket?.[key]?.name;
                const names = { skin: pick('skin'), effect: pick('effect'), particle: pick('particle'), background: pick('background') };
                if (!names.skin || !names.effect || !names.particle || !names.background) throw new Error('引擎 item 里缺子项');
                logger('sonolus', `镜像素材：皮肤=${names.skin} 音效=${names.effect} 粒子=${names.particle} 背景=${names.background}`);
                return names as { skin: string; effect: string; particle: string; background: string };
            } catch (e) {
                logger('sonolus', `读上游引擎 item 失败：${describeError(e)}`, 'warn');
                return undefined;
            }
        })().then(result => {
            // 失败不留缓存：上游间歇性抽风，下次请求应该再试
            if (!result) engineItemNames = undefined;
            return result;
        });
        engineItemNames = pending;
    }
    return engineItemNames;
}

async function mirrorItem(kind: ItemKind, name: string, locale: string, attempts = 1): Promise<MirroredItem | undefined> {
    const key = `${kind}:${name}:${locale}`;
    const cached = itemCache.get(key);
    if (cached) return cached;

    const task = (async (): Promise<MirroredItem | undefined> => {
        try {
            const item = await fetchUpstreamItem(kind, name, attempts);
            if (!item) return undefined;
            return (await mirrorFields(item as unknown as Record<string, unknown>, locale)) as unknown as MirroredItem;
        } catch (e) {
            logger('sonolus', `镜像 ${kind}/${name} 失败：${describeError(e)}`, 'warn');
            return undefined;
        }
    })().then(result => {
        // 失败不留缓存：上游是间歇性抽风，下一次请求应该再试，而不是一直用本地素材到重启
        if (!result) itemCache.delete(key);
        return result;
    });
    itemCache.set(key, task);
    return task;
}

/** `##LOCALIZE:{"en":"…","zhs":"…"}` → 多语言记录；本来就是普通字符串就原样包一层 */
function toLocalizationText(text: LocalizationText | string): LocalizationText {
    if (typeof text !== 'string') return text ?? { en: '' };
    const marker = '##LOCALIZE:';
    if (!text.startsWith(marker)) return { en: text };
    try {
        return JSON.parse(text.slice(marker.length)) as LocalizationText;
    } catch {
        return { en: text };
    }
}

/** 皮肤（上游 ourNotesSkin） */
export async function getMirroredSkin(locale: string): Promise<SkinItem | undefined> {
    if (!config.sonolus.mirror) return undefined;
    const names = await getUpstreamNames();
    if (!names) return undefined;
    return (await mirrorItem('skins', names.skin, locale)) as SkinItem | undefined;
}

/** 打击音（上游 ourNotesEffect） */
export async function getMirroredEffect(locale: string): Promise<EffectItem | undefined> {
    if (!config.sonolus.mirror) return undefined;
    const names = await getUpstreamNames();
    if (!names) return undefined;
    return (await mirrorItem('effects', names.effect, locale)) as EffectItem | undefined;
}

/** 粒子（上游 ourNotesParticle）—— 我们自己不做粒子，这是唯一的来源 */
export async function getMirroredParticle(locale: string): Promise<ParticleItem | undefined> {
    if (!config.sonolus.mirror) return undefined;
    const names = await getUpstreamNames();
    if (!names) return undefined;
    return (await mirrorItem('particles', names.particle, locale)) as ParticleItem | undefined;
}

/** 背景（上游引擎的默认背景） */
export async function getMirroredBackground(locale: string): Promise<BackgroundItem | undefined> {
    if (!config.sonolus.mirror) return undefined;
    const names = await getUpstreamNames();
    if (!names) return undefined;
    return (await mirrorItem('backgrounds', names.background, locale)) as BackgroundItem | undefined;
}

/** 预热时的重试次数：3 次 × (10s 超时 + 退避) 足以跨越启动期那段事件循环被堵住的窗口 */
const WARMUP_ATTEMPTS = 3;

/**
 * **启动时把镜像那一整套拉下来**（引擎 + 皮肤/音效/粒子/背景）。
 *
 * 目的有二：一是**别把上游当 CDN 用** —— 平时只在启动时打一次，之后全走本地；
 * 二是**上游挂了也能跑** —— 字节落在 `data/sonolus/assets/`（内容寻址）、item JSON 落在
 * `data/sonolus/mirror/`，两个都在磁盘上，重启后命中缓存就不再需要上游。
 * 失败只记日志：拉不到就用缓存，缓存也没有才回退到自研素材。
 */
export async function warmMirror(locale = 'en'): Promise<void> {
    if (!config.sonolus.mirror) return;
    try {
        // 预热是后台任务，等得起 —— 给重试预算，扛住启动时事件循环被重活堵住的那种超时
        const engine = await getMirroredEngine(locale, WARMUP_ATTEMPTS);
        if (!engine) {
            logger('sonolus', '镜像预热：上游没给引擎 item（将回退到本地引擎包）', 'warn');
            return;
        }
        // 四件子项都在引擎 item 里嵌着，取到它就等于全都下载并落盘了
        logger('sonolus', `镜像预热完成：引擎 ${engine.name} + 皮肤/音效/粒子/背景（字节已落本地缓存）`);
    } catch (e) {
        logger('sonolus', `镜像预热失败：${describeError(e)}`, 'warn');
    }
}

/**
 * **整份引擎 item**（含它嵌着的皮肤/音效/粒子/背景）。
 *
 * 为什么要连引擎产物一起镜像：粒子名两边的契约不同 —— 我们自己构建的是 `main` 分支
 * （声明 1507 个 `Our Notes <profile> <base> W<n> P<n>`），而他们线上跑的是 r163
 * （粒子 item 里 4447 个名字，两种命名只有 7 个重合）。**用我们的引擎配他们的粒子包 = 一个都不响**。
 * 实测两边的 archetype 词表完全一致（我们 40 个他们全有），所以我们的 LevelData 在他们的
 * 引擎上照样跑 —— 直接整套用他们那一版最省事也最自洽。
 */
export async function getMirroredEngine(locale: string, attempts = 1): Promise<EngineItem | undefined> {
    if (!config.sonolus.mirror) return undefined;
    return (await mirrorItem('engines', mirrorEngineName(), locale, attempts)) as EngineItem | undefined;
}
