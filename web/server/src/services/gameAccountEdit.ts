import { AppError } from '../http/errors';
import { stripControlChars } from '../utils/text';
import { assertClean } from './sensitiveWords';
import type { MasterBundle } from '../upstream/masterBundle';
import type { GameAccountCards, GameAccountItems } from '../types/gameAccount';

/**
 * 账号包**编辑保存**（PATCH 带 cards/items/playerName）的严格校验。
 *
 * 与导入路径（gameAccountService.parseUpload）刻意不同：导入的是「游戏存档换算结果」，
 * 对不上就钳位 + 提示；这里改的是用户手打/识别校对的数据，**非法就拒绝**并指出哪一行 ——
 * 静默钳位会让用户以为保存成功了、实际数值被改掉。
 *
 * 规则要主数据才能判（等级上限按卡查），所以函数都收 bundle 参数；拿不到主数据时
 * 路由层必须直接报「暂时无法校验」，不能放行。
 *
 * 主数据 bundle 的元组布局（见 upstream/masterBundle.ts）：
 *  mcards: [id, assetID, 名, 副标题, characterId, rarity, cardType, 等级组, …]
 *  scards: [id, assetID, 名, rarity, cardType, 等级组, 突破组, …]
 */

/** 与导入路径同一批上限（防滥用兜底，正常账号远达不到） */
const MAX_MEMBERS = 5000;
const MAX_SUPPORTS = 5000;
const MAX_CHARACTERS = 200;
const MAX_ITEMS = 5000;
const MAX_BAND_ITEMS = 1000;

/** 拿不到上限表时的兜底（宁可漏放，不可误伤；真实上限一定在主数据里） */
const FALLBACK_LEVEL_CAP = 100;

function bad(msg: string): never {
    throw AppError.validation(msg);
}

/** 整数校验：数字类型、有限、是整数 */
function int(v: unknown, min: number, max: number, what: string): number {
    const n = typeof v === 'number' ? v : Number.NaN;
    if (!Number.isInteger(n) || n < min || n > max) bad(`${what}必须是 ${min}~${max} 的整数`);
    return n;
}

function tuple(v: unknown, size: number, what: string): unknown[] {
    if (!Array.isArray(v) || v.length < size) bad(`${what}的格式不正确`);
    return v;
}

/** 一列 id 里揪出未知的（主数据里没有的） */
function collectUnknown(ids: number[], known: Set<number>): number[] {
    return [...new Set(ids.filter(id => !known.has(id)))];
}

function assertKnown(unknown: number[], what: string): void {
    if (!unknown.length) return;
    const shown = unknown.slice(0, 10).map(id => `#${id}`).join('、');
    const more = unknown.length > 10 ? ` 等 ${unknown.length} 张` : '';
    bad(`游戏数据里没有这些${what}：${shown}${more}。可能是选错了服务器，或游戏数据刚更新，稍后重试即可`);
}

function assertUnique(ids: number[], what: string): void {
    const seen = new Set<number>();
    for (const id of ids) {
        if (seen.has(id)) bad(`${what} #${id} 出现了多份 —— 同一种最多只能有一条记录`);
        seen.add(id);
    }
}

/** bundle 的元组在类型上是 unknown[]，安全地取数字列 */
function num(v: unknown, fallback = 0): number {
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

interface BundleIndex {
    memberIds: Set<number>;
    /** cardId → rarity（memberLevelCap 的键） */
    memberRarity: Map<number, number>;
    supportIds: Set<number>;
    /** supportId → 突破组（supportRank 的键） */
    supportGroup: Map<number, number>;
    characterIds: Set<number>;
    itemIds: Set<number>;
    bandItemIds: Set<number>;
}

/** 从 bundle 建查询索引（每次编辑构建一次，卡池只有百来张，成本可忽略） */
export function bundleIndex(bundle: MasterBundle): BundleIndex {
    const memberIds = new Set<number>();
    const memberRarity = new Map<number, number>();
    for (const row of bundle.mcards) {
        const t = row as unknown[];
        const id = num(t[0], -1);
        if (id > 0) {
            memberIds.add(id);
            memberRarity.set(id, num(t[5], 0));
        }
    }
    const supportIds = new Set<number>();
    const supportGroup = new Map<number, number>();
    for (const row of bundle.scards) {
        const t = row as unknown[];
        const id = num(t[0], -1);
        if (id > 0) {
            supportIds.add(id);
            supportGroup.set(id, num(t[6], 0));
        }
    }
    const characterIds = new Set<number>();
    for (const row of bundle.chars) {
        const id = num((row as unknown[])[0], -1);
        if (id > 0) characterIds.add(id);
    }
    const itemIds = new Set<number>();
    for (const row of bundle.items) {
        const id = num((row as unknown[])[0], -1);
        if (id > 0) itemIds.add(id);
    }
    const bandItemIds = new Set<number>();
    for (const row of bundle.bandItems) {
        const id = num((row as unknown[])[0], -1);
        if (id > 0) bandItemIds.add(id);
    }
    return { memberIds, memberRarity, supportIds, supportGroup, characterIds, itemIds, bandItemIds };
}

/** 成员卡等级上限（按稀有度 + 特训次数）—— 与客户端 deck.ts 的 memberLevelCap 同口径 */
export function memberLevelCap(bundle: MasterBundle, idx: BundleIndex, cardId: number, training: number): number {
    const rarity = idx.memberRarity.get(cardId);
    const caps = rarity === undefined ? undefined : bundle.memberLevelCap[String(rarity)];
    const cap = Array.isArray(caps) ? caps[training] : undefined;
    return typeof cap === 'number' && cap > 0 ? cap : FALLBACK_LEVEL_CAP;
}

/** 留影卡等级上限（按突破组 + 限界突破次数） */
export function supportLevelCap(bundle: MasterBundle, idx: BundleIndex, cardId: number, limitBreak: number): number {
    const group = idx.supportGroup.get(cardId);
    const rows = group === undefined ? undefined : bundle.supportRank[String(group)];
    const cap = Array.isArray(rows) ? rows[limitBreak]?.[0] : undefined;
    return typeof cap === 'number' && cap > 0 ? cap : FALLBACK_LEVEL_CAP;
}

/** 角色评级上限（主数据的阈值表有几级就是几级，通常是 50） */
export function maxCharacterRank(bundle: MasterBundle): number {
    const n = bundle.charRank?.exp?.length ?? 0;
    return n > 0 ? n : 50;
}

/** 乐队道具等级上限（效果表里有几级就是几级；表缺失时按 50） */
export function bandItemLevelCap(bundle: MasterBundle, itemId: number): number {
    const rows = bundle.bandItemEffects[String(itemId)];
    let max = 0;
    if (Array.isArray(rows)) {
        for (const row of rows) {
            const lv = num((row as unknown[])[0], 0);
            if (lv > max) max = lv;
        }
    }
    return max > 0 ? max : 50;
}

// ---------------------------------------------------------------- 卡片

/** 严格解析成员卡/留影卡/角色三张表（编辑保存用；三张都必须给全） */
export function parseEditedCards(bundle: MasterBundle, raw: unknown): GameAccountCards {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) bad('卡片数据的格式不正确');
    const body = raw as Record<string, unknown>;
    for (const key of ['members', 'supports', 'characters'] as const) {
        if (!Array.isArray(body[key])) bad(`卡片数据缺少 ${key} 列表`);
    }

    const idx = bundleIndex(bundle);

    // ---- 成员卡 [masterId, 等级, 特训, 觉醒, Live技能, 演出技能] ----
    const rawMembers = body.members as unknown[];
    if (rawMembers.length > MAX_MEMBERS) bad(`成员卡最多 ${MAX_MEMBERS} 张`);
    const members: GameAccountCards['members'] = [];
    for (let i = 0; i < rawMembers.length; i++) {
        const t = tuple(rawMembers[i], 6, `第 ${i + 1} 张成员卡`);
        const id = int(t[0], 1, Number.MAX_SAFE_INTEGER, `第 ${i + 1} 张成员卡的卡 id`);
        const level = int(t[1], 1, 999, `成员卡 #${id} 的等级`);
        const training = int(t[2], 0, 4, `成员卡 #${id} 的特训次数`);
        const awakening = int(t[3], 0, 4, `成员卡 #${id} 的觉醒次数`);
        const liveSkill = int(t[4], 1, 5, `成员卡 #${id} 的 Live 技能等级`);
        const gekisoSkill = int(t[5], 1, 5, `成员卡 #${id} 的演出技能等级`);
        members.push([id, level, training, awakening, liveSkill, gekisoSkill]);
    }
    assertKnown(collectUnknown(members.map(m => m[0]), idx.memberIds), '成员卡');
    assertUnique(members.map(m => m[0]), '成员卡');
    for (const [id, level, training] of members) {
        const cap = memberLevelCap(bundle, idx, id, training);
        if (level > cap) bad(`成员卡 #${id} 的等级最高 ${cap}（特训 ${training} 时的上限），不能填 ${level}`);
    }

    // ---- 留影卡 [masterId, 等级, 限界突破] ----
    const rawSupports = body.supports as unknown[];
    if (rawSupports.length > MAX_SUPPORTS) bad(`留影卡最多 ${MAX_SUPPORTS} 张`);
    const supports: GameAccountCards['supports'] = [];
    for (let i = 0; i < rawSupports.length; i++) {
        const t = tuple(rawSupports[i], 3, `第 ${i + 1} 张留影卡`);
        const id = int(t[0], 1, Number.MAX_SAFE_INTEGER, `第 ${i + 1} 张留影卡的卡 id`);
        const level = int(t[1], 1, 999, `留影卡 #${id} 的等级`);
        const limitBreak = int(t[2], 0, 4, `留影卡 #${id} 的限界突破次数`);
        supports.push([id, level, limitBreak]);
    }
    assertKnown(collectUnknown(supports.map(s => s[0]), idx.supportIds), '留影卡');
    assertUnique(supports.map(s => s[0]), '留影卡');
    for (const [id, level, limitBreak] of supports) {
        const cap = supportLevelCap(bundle, idx, id, limitBreak);
        if (level > cap) bad(`留影卡 #${id} 的等级最高 ${cap}（限界突破 ${limitBreak} 时的上限），不能填 ${level}`);
    }

    // ---- 角色 [masterId, 评级] ----
    const rawChars = body.characters as unknown[];
    if (rawChars.length > MAX_CHARACTERS) bad(`角色最多 ${MAX_CHARACTERS} 位`);
    const maxRank = maxCharacterRank(bundle);
    const characters: GameAccountCards['characters'] = [];
    for (let i = 0; i < rawChars.length; i++) {
        const t = tuple(rawChars[i], 2, `第 ${i + 1} 个角色`);
        const id = int(t[0], 1, Number.MAX_SAFE_INTEGER, `第 ${i + 1} 个角色的 id`);
        const rank = int(t[1], 1, maxRank, `角色 #${id} 的评级`);
        characters.push([id, rank]);
    }
    assertKnown(collectUnknown(characters.map(c => c[0]), idx.characterIds), '角色');
    assertUnique(characters.map(c => c[0]), '角色');

    return { members, supports, characters };
}

// ---------------------------------------------------------------- 道具

/**
 * 严格解析道具（编辑保存用）。`items` / `bandItems` 可以只传一个 —— 没传的那半边
 * 保留库里已有的（编辑乐队道具不该把一般道具清零，反之亦然）。
 */
export function parseEditedItems(bundle: MasterBundle, raw: unknown, existing: GameAccountItems | null): GameAccountItems {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) bad('道具数据的格式不正确');
    const body = raw as Record<string, unknown>;
    const idx = bundleIndex(bundle);

    let items: GameAccountItems['items'];
    if (body.items === undefined) {
        if (!existing) bad('道具数据缺少 items 列表');
        items = existing.items;
    } else {
        if (!Array.isArray(body.items)) bad('道具列表的格式不正确');
        if (body.items.length > MAX_ITEMS) bad(`道具最多 ${MAX_ITEMS} 种`);
        items = [];
        const rawItems = body.items as unknown[];
        for (let i = 0; i < rawItems.length; i++) {
            const t = tuple(rawItems[i], 2, `第 ${i + 1} 个道具`);
            const id = int(t[0], 1, Number.MAX_SAFE_INTEGER, `第 ${i + 1} 个道具的 id`);
            const amount = int(t[1], 0, Number.MAX_SAFE_INTEGER, `道具 #${id} 的数量`);
            items.push([id, amount]);
        }
        assertKnown(collectUnknown(items.map(([id]) => id), idx.itemIds), '道具');
        assertUnique(items.map(([id]) => id), '道具');
    }

    let bandItems: GameAccountItems['bandItems'];
    if (body.bandItems === undefined) {
        if (!existing) bad('道具数据缺少 bandItems 列表');
        bandItems = existing.bandItems;
    } else {
        if (!Array.isArray(body.bandItems)) bad('乐队道具列表的格式不正确');
        if (body.bandItems.length > MAX_BAND_ITEMS) bad(`乐队道具最多 ${MAX_BAND_ITEMS} 项`);
        bandItems = [];
        const rawBand = body.bandItems as unknown[];
        for (let i = 0; i < rawBand.length; i++) {
            const t = tuple(rawBand[i], 2, `第 ${i + 1} 项乐队道具`);
            const id = int(t[0], 1, Number.MAX_SAFE_INTEGER, `第 ${i + 1} 项乐队道具的 id`);
            const level = int(t[1], 0, 999, `乐队道具 #${id} 的等级`);
            bandItems.push([id, level]);
        }
        assertKnown(collectUnknown(bandItems.map(([id]) => id), idx.bandItemIds), '乐队道具');
        assertUnique(bandItems.map(([id]) => id), '乐队道具');
        for (const [id, level] of bandItems) {
            const cap = bandItemLevelCap(bundle, id);
            if (level > cap) bad(`乐队道具 #${id} 的等级最高 ${cap}，不能填 ${level}`);
        }
    }

    return { items, bandItems };
}

// ---------------------------------------------------------------- 玩家昵称

/** 严格解析昵称：去控制字符、限长、敏感词。空串 = 清除（允许，界面上显示「未命名」） */
export function parseEditedPlayerName(raw: unknown): string {
    if (typeof raw !== 'string') bad('游戏昵称必须是文本');
    const name = stripControlChars(raw).trim().slice(0, 64);
    if (name) assertClean(name, '游戏昵称');
    return name;
}
