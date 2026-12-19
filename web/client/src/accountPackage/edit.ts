import type {
    CharacterEntry,
    GameAccountCardsData,
    GameAccountItemsData,
    MemberCardEntry,
    ServerKey,
    SupportCardEntry,
} from '@/types/api';
import { memberLevelCap } from './deck';
import type { AnalyzedAccount, MasterBundle } from './types';

/**
 * 账号包编辑器（手动添加 / 截图识别校对 / haneoka API 校对 / 编辑已有记录）的
 * 共享数据形状与前端校验。
 *
 * 服务端在保存时会用**同一套规则**再严格校验一遍（services/gameAccountEdit.ts）——
 * 这里的一份是为了即时反馈，不是权威。两边的口径（特别是等级上限按什么查）必须一致，
 * 改一边记得改另一边。
 */

/** 编辑器的草稿：比上传体多了玩家信息与公开开关，明细都是可变的元组数组 */
export interface AccountDraft {
    /** 游戏昵称（可空） */
    playerName: string;
    /** 玩家公开 ID（1~15 位数字；可空） */
    playerId: string;
    /** T.G.W CARD 等级 1~21 */
    tgwCardRank: number;
    /** 备注名（只给自己看） */
    label: string;
    server: ServerKey;
    visibility: { cards: boolean; items: boolean; songs: boolean };
    members: MemberCardEntry[];
    supports: SupportCardEntry[];
    characters: CharacterEntry[];
    /** 乐队道具：保持「全量」形态（没解锁的补 0），与存档导入的数据一致 */
    bandItems: Array<[number, number]>;
    /** 一般道具数量。编辑时原样透传（界面上不编辑它）；haneoka API 等来源为空 */
    items: Array<[number, number]>;
}

/**
 * 逐字段的「不太确定」标记（截图识别会打上）。
 *  - low：识别把握不大 / 没识别出来，填的是兜底值；
 *  - conflict：多张截图里同一格读出了不同的值；
 *  - inferred：不是直接识别到的，而是**推定**的（如按等级反推的最低特训次数）。
 * 键形如 `member:12:level` / `support:7:limitBreak`。
 */
export type FieldFlag = 'low' | 'conflict' | 'inferred';
export type DraftFlags = Record<string, FieldFlag>;

/** 新建一条成员卡草稿：等级从 1 起（不猜），特训/觉醒 0、技能 1 */
export function newMemberEntry(cardId: number): MemberCardEntry {
    return [cardId, 1, 0, 0, 1, 1];
}

export function newSupportEntry(cardId: number): SupportCardEntry {
    return [cardId, 1, 0];
}

/** 空草稿。乐队道具按主数据的全量表铺开（全 0 级 = 未解锁） */
export function emptyDraft(bundle: MasterBundle, server: ServerKey): AccountDraft {
    return {
        playerName: '',
        playerId: '',
        tgwCardRank: 1,
        label: '',
        server,
        // 新来源（手动/截图/JSON）没有成绩数据，歌曲默认不公开 —— 避免空记录对外显示成「0 首」
        visibility: { cards: true, items: true, songs: false },
        members: [],
        supports: [],
        characters: [],
        bandItems: bundle.bandItems.map(([id]) => [id, 0] as [number, number]),
        items: [],
    };
}

/** 从「存档包换算结果」得到一份可编辑草稿（导入前想顺手改几笔时用） */
export function draftFromAnalyzed(bundle: MasterBundle, analyzed: AnalyzedAccount): AccountDraft {
    const ownedBand = new Map(analyzed.items.bandItems);
    const knownBandIds = new Set(bundle.bandItems.map(([id]) => id));
    return {
        playerName: analyzed.player.name,
        playerId: '',
        tgwCardRank: analyzed.player.tgwCardRank,
        label: '',
        server: analyzed.player.server,
        visibility: { cards: true, items: true, songs: true },
        members: analyzed.cards.members.map(m => [...m] as MemberCardEntry),
        supports: analyzed.cards.supports.map(s => [...s] as SupportCardEntry),
        characters: analyzed.cards.characters.map(c => [...c] as CharacterEntry),
        // 主数据里的道具按全量表铺开；存档里有、快照里还没有的补在后面（别让数据凭空消失）
        bandItems: [
            ...bundle.bandItems.map(([id]) => [id, ownedBand.get(id) ?? 0] as [number, number]),
            ...analyzed.items.bandItems.filter(([id]) => !knownBandIds.has(id)),
        ],
        items: analyzed.items.items.map(([id, n]) => [id, n]),
    };
}

// ---------------------------------------------------------------- 上限查询（与服务端同口径）

/** 留影卡等级上限（按突破组 + 限界突破次数）；查不到返回 0 */
export function supportLevelCap(bundle: MasterBundle, cardId: number, limitBreak: number): number {
    const card = bundle.scards.find(c => c[0] === cardId);
    if (!card) return 0;
    return bundle.supportRank[String(card[6])]?.[limitBreak]?.[0] ?? 0;
}

/** 角色评级的实际上限（与游戏当前版本一致；主数据阈值表最多到 50） */
export const MAX_CHARACTER_RANK = 50;
/** 乐队道具的实际上限（主数据技能效果表虽有更高行，但游戏内只到 30 级） */
export const BAND_ITEM_LEVEL_CAP = 30;

/** 角色评级上限：固定为 50（与服务端 gameAccountEdit.maxCharacterRank 同口径） */
export function maxCharacterRank(_bundle: MasterBundle): number {
    return MAX_CHARACTER_RANK;
}

/** 乐队道具等级上限：固定为 30（与服务端 gameAccountEdit.bandItemLevelCap 同口径） */
export function bandItemLevelCap(_bundle: MasterBundle, _itemId: number): number {
    return BAND_ITEM_LEVEL_CAP;
}

/** 成员卡等级上限（deck.ts 的同名函数：查不到返 0） */
export function memberCap(bundle: MasterBundle, cardId: number, training: number): number {
    return memberLevelCap(bundle, cardId, training);
}

// ---------------------------------------------------------------- 校验

export interface DraftIssue {
    /** 行级键（`member:12` 等），供编辑器在对应行上标红；空串 = 整体性问题 */
    key: string;
    message: string;
}

/**
 * 前端校验（即时反馈用）。规则与服务端 gameAccountEdit.ts 保持一致：
 * 卡必须在主数据里、同类不重复、等级不超自身（按特训/突破的）上限、区间合法。
 *
 * `skipPlayerId`: 玩家 ID 只对账号包导入的记录开放，其它来源连改都改不了；
 * 历史遗留的误填（编辑不了的值）不该把整份草稿卡成「有问题」。
 */
export function validateDraft(bundle: MasterBundle, draft: AccountDraft, opts: { skipPlayerId?: boolean } = {}): DraftIssue[] {
    const issues: DraftIssue[] = [];
    const known = {
        members: new Set(bundle.mcards.map(c => c[0])),
        supports: new Set(bundle.scards.map(c => c[0])),
        characters: new Set(bundle.chars.map(c => c[0])),
        bandItems: new Set(bundle.bandItems.map(c => c[0])),
        items: new Set(bundle.items.map(c => c[0])),
    };

    const seen = { members: new Set<number>(), supports: new Set<number>(), characters: new Set<number>(), bandItems: new Set<number>() };

    for (const [cardId, level, training, awakening, liveSkill, gekisoSkill] of draft.members) {
        const key = `member:${cardId}`;
        if (!known.members.has(cardId)) {
            issues.push({ key, message: `成员卡 #${cardId} 不在当前服务器的游戏数据里，可能选错了服务器或数据刚更新` });
            continue;
        }
        if (seen.members.has(cardId)) issues.push({ key, message: `成员卡 #${cardId} 出现了多份 —— 同一张卡最多只能有一条` });
        seen.members.add(cardId);
        const cap = memberCap(bundle, cardId, training);
        if (cap > 0 && level > cap) issues.push({ key, message: `成员卡 #${cardId} 的等级最高 ${cap}（特训 ${training} 时），不能填 ${level}` });
        if (level < 1) issues.push({ key, message: `成员卡 #${cardId} 的等级至少是 1` });
        if (training < 0 || training > 4) issues.push({ key, message: `成员卡 #${cardId} 的特训次数必须是 0~4` });
        if (awakening < 0 || awakening > 4) issues.push({ key, message: `成员卡 #${cardId} 的觉醒等级必须是 1~5` });
        if (liveSkill < 1 || liveSkill > 5 || gekisoSkill < 1 || gekisoSkill > 5) {
            issues.push({ key, message: `成员卡 #${cardId} 的技能等级必须是 1~5` });
        }
    }

    for (const [cardId, level, limitBreak] of draft.supports) {
        const key = `support:${cardId}`;
        if (!known.supports.has(cardId)) {
            issues.push({ key, message: `留影卡 #${cardId} 不在当前服务器的游戏数据里，可能选错了服务器或数据刚更新` });
            continue;
        }
        if (seen.supports.has(cardId)) issues.push({ key, message: `留影卡 #${cardId} 出现了多份 —— 同一张卡最多只能有一条` });
        seen.supports.add(cardId);
        const cap = supportLevelCap(bundle, cardId, limitBreak);
        if (cap > 0 && level > cap) issues.push({ key, message: `留影卡 #${cardId} 的等级最高 ${cap}（限界突破 ${limitBreak + 1} 时），不能填 ${level}` });
        if (level < 1) issues.push({ key, message: `留影卡 #${cardId} 的等级至少是 1` });
        if (limitBreak < 0 || limitBreak > 4) issues.push({ key, message: `留影卡 #${cardId} 的限界突破等级必须是 1~5` });
    }

    const maxRank = maxCharacterRank(bundle);
    for (const [charId, rank] of draft.characters) {
        const key = `character:${charId}`;
        if (!known.characters.has(charId)) {
            issues.push({ key, message: `角色 #${charId} 不在当前服务器的游戏数据里` });
            continue;
        }
        if (seen.characters.has(charId)) issues.push({ key, message: `角色 #${charId} 出现了多份` });
        seen.characters.add(charId);
        if (rank < 1 || rank > maxRank) issues.push({ key, message: `角色 #${charId} 的评级必须在 1~${maxRank}` });
    }

    for (const [itemId, level] of draft.bandItems) {
        const key = `bandItem:${itemId}`;
        if (!known.bandItems.has(itemId)) {
            issues.push({ key, message: `乐队道具 #${itemId} 不在当前服务器的游戏数据里` });
            continue;
        }
        if (seen.bandItems.has(itemId)) issues.push({ key, message: `乐队道具 #${itemId} 出现了多份` });
        seen.bandItems.add(itemId);
        const cap = bandItemLevelCap(bundle, itemId);
        if (level < 0 || level > cap) issues.push({ key, message: `乐队道具 #${itemId} 的等级必须在 0~${cap}` });
    }

    if (!opts.skipPlayerId) {
        const playerId = draft.playerId.trim();
        if (playerId && !/^\d{1,15}$/.test(playerId)) {
            issues.push({ key: '', message: '玩家 ID 只能是 1~15 位数字' });
        }
    }
    if (!Number.isInteger(draft.tgwCardRank) || draft.tgwCardRank < 1 || draft.tgwCardRank > 21) {
        issues.push({ key: '', message: 'T.G.W CARD 等级必须是 1~21 的整数' });
    }
    if (draft.playerName.length > 64) {
        issues.push({ key: '', message: '游戏昵称最长 64 个字符' });
    }
    if (draft.label.length > 32) {
        issues.push({ key: '', message: '备注名最长 32 个字符' });
    }

    return issues;
}

/** 明细载荷（保存时随 cards/items 发给服务端） */
export function draftCards(draft: AccountDraft): GameAccountCardsData {
    return { members: draft.members, supports: draft.supports, characters: draft.characters };
}

export function draftItems(draft: AccountDraft): GameAccountItemsData {
    return { items: draft.items, bandItems: draft.bandItems };
}


// ---------------------------------------------------------------- 截图识别结果的合并

/** 用户勾选后「要导入」的一张卡（跨截图收集） */
export interface RecognitionPick {
    kind: 'members' | 'snapshots';
    cardId: number;
    /** 截图里读到的等级；没读出来 = null */
    level: number | null;
}

/**
 * 把截图识别的勾选结果合并成编辑器草稿 + 逐字段标记。
 *
 * 几处刻意的取舍：
 *  - 同一张卡在多张截图里重复出现 → 保留**读出了等级**的那份（读不出与读出的冲突时），
 *    两份读出不同等级 → 取高的并标 conflict（一般是滚动截图边缘的误读）。
 *  - 等级读不出来 → 填 1（最低）并标 low，绝不猜。
 *  - **特训/限界突破按等级反推最低值**（等级不可能超过该特训次数下的上限），标 inferred：
 *    这是下界而非真值（比如 30 级的卡可能其实特训满了），编辑器里请核对。
 *  - 技能等级截图里读不到 → 按 1 并标 low，用编辑器的「批量设值」补。
 */
export function draftFromRecognition(
    bundle: MasterBundle,
    server: ServerKey,
    picks: RecognitionPick[]
): { draft: AccountDraft; flags: DraftFlags } {
    const draft = emptyDraft(bundle, server);
    const flags: DraftFlags = {};
    const memberBest = new Map<number, number | null>();
    const supportBest = new Map<number, number | null>();
    for (const pick of picks) {
        const into = pick.kind === 'members' ? memberBest : supportBest;
        const prev = into.get(pick.cardId);
        if (prev === undefined) {
            into.set(pick.cardId, pick.level);
        } else if (pick.level !== null) {
            if (prev === null) into.set(pick.cardId, pick.level);
            else if (pick.level !== prev) {
                into.set(pick.cardId, Math.max(prev, pick.level));
                flags[`${pick.kind === 'members' ? 'member' : 'support'}:${pick.cardId}:level`] = 'conflict';
            }
        }
    }

    for (const [cardId, rawLevel] of memberBest) {
        const key = `member:${cardId}`;
        const level = rawLevel ?? 1;
        if (rawLevel === null) flags[`${key}:level`] = 'low';
        // 按等级反推最低特训次数（caps 逐档升高，找第一个够用的）
        let training = 0;
        const cap0 = memberCap(bundle, cardId, 0);
        if (cap0 > 0) {
            for (let t = 4; t >= 0; t--) {
                const cap = memberCap(bundle, cardId, t);
                if (cap >= level) training = t;
            }
            // 上面的循环会落到满足条件的最小 t（从高往低扫，最后写入的就是最小的够用档）
            flags[`${key}:training`] = 'inferred';
        }
        draft.members.push([cardId, level, training, 0, 1, 1]);
        flags[`${key}:liveSkill`] = 'low';
        flags[`${key}:gekisoSkill`] = 'low';
    }

    for (const [cardId, rawLevel] of supportBest) {
        const key = `support:${cardId}`;
        const level = rawLevel ?? 1;
        if (rawLevel === null) flags[`${key}:level`] = 'low';
        let limitBreak = 0;
        const cap0 = supportLevelCap(bundle, cardId, 0);
        if (cap0 > 0) {
            for (let lb = 4; lb >= 0; lb--) {
                const cap = supportLevelCap(bundle, cardId, lb);
                if (cap >= level) limitBreak = lb;
            }
            flags[`${key}:limitBreak`] = 'inferred';
        }
        draft.supports.push([cardId, level, limitBreak]);
    }

    return { draft, flags };
}
