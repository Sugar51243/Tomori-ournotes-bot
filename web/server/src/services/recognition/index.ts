import { keepAliveFetch } from '../../http/keepAliveFetch';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../../config';
import { logger, describeError } from '../../logger';
import { AppError } from '../../http/errors';
import { masterBundle } from '../../upstream/masterBundle';
import type { Server } from '../../constants';
import { decodePng } from '../../sonolus/vendor/png';
import { cropGray, resizeGray, toGray } from './image';

/**
 * 卡面索引：截图识别用来对卡的「参照图」。
 *
 * 标定结论（实机样张 + 账号包真值逐张核对过）：
 *  - 游戏列表里的成员卡cell显示的是 **member_full** 的固定窗口
 *    （整图的 x 37.5%~62.6%、y 7.8%~28.0% —— 脸和上半身）；会员缩略图本身是 full 的
 *    一个 1:1 裁剪（(504,132) 起 384×512），所以两边用的是同一张画。
 *  - 留影卡cell显示的就是**整张 snap_thumbnail**。
 *
 * 索引把每张卡按上面的口径裁出来、缩到很小的灰度图（成员 20×22、留影 32×19），
 * 运行时拿cell里搜索出的「内容框」缩到同尺寸做 NCC —— 一条卡只有几百字节，
 * 且**不做特征**：窗口对齐之后，像素级相关的判别力比任何哈希都强（踩过：
 * 8×10 灰度 + z 分数对卡全是 0.86~0.90，分不出谁是谁）。
 *
 * 每张卡的参照图按 (server, master 版本) 落盘缓存；首次构建要拉全量卡图
 * （成员 full 约 1.2MB/张、留影缩略图 0.2MB/张，整服约 100MB），一次性。
 */

export const RECOGNITION_FORMAT = 3;

/**
 * 成员卡在 **member_thumbnail** 上的窗口（相对坐标）—— 实机样张标定 + 账号包真值核对。
 *
 * 缩略图本身就是游戏给每张卡选好的「半身取景」（按卡片 id 1:1 裁剪自 member_full），
 * 列表里的成员卡格又是它的一个**统一窗口**（实测 9FF2：8 列里 6 列的识别与真值等级完全一致）。
 * 注意别回到 member_full 的绝对窗口：不同卡的构图不一样，full 上的固定窗口只对
 * 恰好构图相似的那张卡成立（踩过：#23 能对到 0.85，别的卡全趴）。
 */
export const MEMBER_WINDOW = { x: 0.15, y: 0.07, w: 0.85, h: 0.7 };
/** 参照图的规范尺寸 */
export const MEMBER_SIG = { w: 20, h: 22 };
export const SUPPORT_SIG = { w: 32, h: 19 };

const FETCH_CONCURRENCY = 4;
const FETCH_TIMEOUT_MS = 30000;

export interface CardRef {
    id: number;
    /** 规范尺寸的灰度参照图（0..255） */
    gray: Uint8Array;
}

export interface SignatureIndex {
    fmt: number;
    server: Server;
    v: string;
    builtAt: number;
    /** 取图/解码失败、没进索引的卡 id */
    missing: number[];
    members: CardRef[];
    supports: CardRef[];
}

interface IndexFile {
    fmt: number;
    server: Server;
    v: string;
    builtAt: number;
    missing: number[];
    m: Array<[number, string]>;
    s: Array<[number, string]>;
}

/** 新素材站的语言目录别名（2026-12-27 起只按语言分目录，不再带区域段） */
function assetLangOf(server: Server): string {
    return server === 'tw' ? 'zh-cn' : server === 'jp' ? 'ja-jp' : server === 'kr' ? 'ko-kr' : 'en-us';
}

function assetUrl(server: Server, rel: string): string {
    return `${config.assetBase}/${assetLangOf(server)}/${rel}`;
}

function versionToken(v: string): string {
    return v.replace(/[^A-Za-z0-9._-]/g, '_');
}

function indexFileOf(server: Server, version: string): string {
    return path.join(config.masterCacheDir, 'recognition', server, `refs-${versionToken(version)}.json`);
}

function packGray(g: { w: number; h: number; data: Float32Array }): Uint8Array {
    const out = new Uint8Array(g.data.length);
    for (let i = 0; i < g.data.length; i++) out[i] = Math.max(0, Math.min(255, Math.round(g.data[i])));
    return out;
}

/** 成员卡参照图：拉 member_thumbnail，取标定窗口（缩略图只有 ~200KB，比 full 轻得多） */
async function memberRef(server: Server, cardId: number): Promise<CardRef | null> {
    try {
        const res = await keepAliveFetch(assetUrl(server, `MemberCard/${cardId}/member_thumbnail/member_thumbnail.png`), {
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (!res.ok) return null;
        const img = decodePng(Buffer.from(await res.arrayBuffer()));
        const gray = toGray(img);
        const win = cropGray(
            gray,
            img.width * MEMBER_WINDOW.x,
            img.height * MEMBER_WINDOW.y,
            img.width * MEMBER_WINDOW.w,
            img.height * MEMBER_WINDOW.h
        );
        return { id: cardId, gray: packGray(resizeGray(win, MEMBER_SIG.w, MEMBER_SIG.h)) };
    } catch {
        return null;
    }
}

/** 留影卡参照图：整张 snap_thumbnail */
async function supportRef(server: Server, assetId: number): Promise<CardRef | null> {
    try {
        const res = await keepAliveFetch(assetUrl(server, `SupportCard/${assetId}/snap_thumbnail/snap_thumbnail.png`), {
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (!res.ok) return null;
        const img = decodePng(Buffer.from(await res.arrayBuffer()));
        return { id: assetId, gray: packGray(resizeGray(toGray(img), SUPPORT_SIG.w, SUPPORT_SIG.h)) };
    } catch {
        return null;
    }
}

async function limitedMap<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
    const out = new Array<R>(items.length);
    let next = 0;
    await Promise.all(
        Array.from({ length: Math.min(limit, items.length) }, async () => {
            for (;;) {
                const i = next++;
                if (i >= items.length) return;
                out[i] = await fn(items[i]);
            }
        })
    );
    return out;
}

async function buildIndex(server: Server): Promise<SignatureIndex> {
    const { version, bundle } = await masterBundle(server);
    // 参照图的 id：成员用卡片 id，留影用 assetID（缩略图按 assetID 取）
    const memberIds = bundle.mcards.map(row => Number((row as unknown[])[0])).filter(id => Number.isInteger(id) && id > 0);
    const supportIds = bundle.scards.map(row => Number((row as unknown[])[1])).filter(id => Number.isInteger(id) && id > 0);

    const started = Date.now();
    const memberRefs = await limitedMap(memberIds, FETCH_CONCURRENCY, id => memberRef(server, id));
    const supportRefs = await limitedMap(supportIds, FETCH_CONCURRENCY, id => supportRef(server, id));

    const members = memberRefs.filter((r): r is CardRef => !!r);
    const supports = supportRefs.filter((r): r is CardRef => !!r);
    // 留影卡的 CardRef.id 是 assetID，这里换回卡片 id（匹配结果要的是卡片 id）
    const assetToCard = new Map(bundle.scards.map(row => [Number((row as unknown[])[1]), Number((row as unknown[])[0])]));
    for (const ref of supports) {
        const cardId = assetToCard.get(ref.id);
        if (cardId) ref.id = cardId;
    }

    const missing = [
        ...memberIds.filter((_, i) => !memberRefs[i]),
        ...supportIds.filter((_, i) => !supportRefs[i]),
    ];

    if (members.length + supports.length < (memberIds.length + supportIds.length) / 2) {
        throw new AppError('UPSTREAM_UNAVAILABLE', '卡面识别数据暂时不可用，请稍后再试');
    }

    const index: SignatureIndex = { fmt: RECOGNITION_FORMAT, server, v: version, builtAt: Date.now(), missing, members, supports };
    logger(
        'recognition',
        `卡面索引(${server}) 已构建: 成员 ${members.length}/${memberIds.length}、留影 ${supports.length}/${supportIds.length}，耗时 ${Date.now() - started}ms`
    );
    return index;
}

const memo = new Map<string, Promise<SignatureIndex>>();

export async function cardSignatureIndex(server: Server): Promise<SignatureIndex> {
    const { version } = await masterBundle(server);
    const key = `${server}:${version}`;
    const hit = memo.get(key);
    if (hit) return hit;

    const task = (async () => {
        const file = indexFileOf(server, version);
        try {
            const raw = await fs.readFile(file, 'utf8');
            const parsed = JSON.parse(raw) as IndexFile;
            if (parsed.fmt === RECOGNITION_FORMAT && Array.isArray(parsed.m) && Array.isArray(parsed.s)) {
                return {
                    fmt: parsed.fmt,
                    server: parsed.server,
                    v: parsed.v,
                    builtAt: parsed.builtAt,
                    missing: parsed.missing ?? [],
                    members: parsed.m.map(([id, b64]) => ({ id, gray: new Uint8Array(Buffer.from(b64, 'base64')) })),
                    supports: parsed.s.map(([id, b64]) => ({ id, gray: new Uint8Array(Buffer.from(b64, 'base64')) })),
                } satisfies SignatureIndex;
            }
        } catch {
            /* 没缓存或格式变了 —— 重建 */
        }
        const built = await buildIndex(server);
        const serialized: IndexFile = {
            fmt: built.fmt,
            server: built.server,
            v: built.v,
            builtAt: built.builtAt,
            missing: built.missing,
            m: built.members.map(r => [r.id, Buffer.from(r.gray).toString('base64')]),
            s: built.supports.map(r => [r.id, Buffer.from(r.gray).toString('base64')]),
        };
        try {
            await fs.mkdir(path.dirname(file), { recursive: true });
            await fs.writeFile(file, JSON.stringify(serialized), 'utf8');
        } catch (e) {
            logger('recognition', `卡面索引落盘失败: ${describeError(e)}`, 'warn');
        }
        return built;
    })().catch(e => {
        memo.delete(key);
        throw e;
    });
    memo.set(key, task);
    return task;
}

export function clearSignatureIndex(): void {
    memo.clear();
}
