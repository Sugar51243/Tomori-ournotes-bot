import type { GameAccountCardsData, GameAccountItemsData, ServerKey } from '@/types/api';
import type { MasterBundle } from './types';

/**
 * 把本站保存的账号记录（等级 + 养成次数）换算成 ournotes-deck 的 `ournotes.account/1`。
 *
 * 引擎读的是游戏原始存档字段（累计经验 `_exp`、1 起数的养成次数 `_awakeCount` / `_rank`），
 * 而本站记录保存的是等级与 0 起数的养成次数。换算口径：
 *  - 等级 → 该等级所需的最低累计经验（主数据等级阈值表，见 masterBundle 的 memberCardLevels /
 *    supportCardLevels / charRank.exp）；同一份主数据（bdon metadata，按服当前版本）把两侧对齐。
 *  - 养成次数 0..4 → 游戏存档的 1..5（特训 `_awakeCount`、觉醒 `_rank`、留影限界突破 `_rank`）。
 *  - 回忆（`_memory`）不在本站账号包里保存：三条回忆列表都声明 `partial` 并给空列表 ——
 *    当前主数据的回忆表是空的，引擎不会因此报缺；将来出现回忆表数据时引擎会如实报告缺失。
 *  - VIP：T.G.W CARD 等级（记录里由用户自填，1~21）作为 `declared._vip._rank` 声明。
 *
 * 生成的是原始 JSON 文本（Worker 需要文本，不经二次解析）。所有数值都是小整数，不涉及 2^53 精度问题。
 */

export interface ExactAccountBuildInput {
    datasetId: string;
    server: ServerKey;
    recordId: number;
    updatedAt: number;
    tgwCardRank: number;
    cards: GameAccountCardsData;
    items: GameAccountItemsData;
    bundle: MasterBundle;
}

export interface ExactAccountBuildResult {
    accountJson: string;
    notes: string[];
}

const MAX_TRAINING = 4;
const MAX_LIMIT_BREAK = 4;

function clampInt(v: number, lo: number, hi: number): number {
    const n = Math.trunc(Number(v));
    if (!Number.isFinite(n)) return lo;
    return Math.min(hi, Math.max(lo, n));
}

/** 等级 → 该等级所需的最低累计经验（阈值数组索引 level-1），越界钳到有效范围。 */
export function expForLevelSafe(thresholds: number[] | undefined, level: number): number | null {
    if (!thresholds || !thresholds.length) return null;
    const idx = clampInt(level, 1, thresholds.length) - 1;
    return Math.trunc(thresholds[idx] ?? 0);
}

export function buildExactAccountJson(input: ExactAccountBuildInput): ExactAccountBuildResult {
    const { bundle, cards, items } = input;
    const notes: string[] = [];

    const memberGroup = new Map<number, string>();
    for (const row of bundle.mcards as unknown[][]) {
        if (!Array.isArray(row)) continue;
        const id = Number(row[0]);
        if (Number.isFinite(id) && id > 0) memberGroup.set(id, String(row[7]));
    }
    const supportGroup = new Map<number, string>();
    for (const row of bundle.scards as unknown[][]) {
        if (!Array.isArray(row)) continue;
        const id = Number(row[0]);
        if (Number.isFinite(id) && id > 0) supportGroup.set(id, String(row[5]));
    }
    const knownCharacterIds = new Set<number>((bundle.chars as unknown[][]).map(row => Number(row[0])));
    const knownBandItemIds = new Set<number>((bundle.bandItems as unknown[][]).map(row => Number(row[0])));

    let missingExp = 0;
    let unknownMembers = 0;
    let unknownSupports = 0;
    let unknownCharacters = 0;
    let duplicateMembers = 0;
    let duplicateSupports = 0;

    // ---- 成员卡 ----
    const memberRows: string[] = [];
    const seenMembers = new Set<number>();
    for (const entry of cards.members) {
        const [rawId, rawLevel, rawTraining, rawAwakening, rawLiveSkill, rawGekisoSkill] = entry;
        const id = Math.trunc(Number(rawId));
        if (!Number.isFinite(id) || id <= 0) continue;
        if (seenMembers.has(id)) {
            duplicateMembers++;
            continue;
        }
        seenMembers.add(id);
        const group = memberGroup.get(id);
        if (group === undefined) {
            unknownMembers++;
            continue;
        }
        const exp = expForLevelSafe(bundle.memberCardLevels[group], Number(rawLevel));
        if (exp === null) missingExp++;
        const row = {
            _masterId: id,
            _exp: exp ?? 0,
            _awakeCount: clampInt(Number(rawTraining), 0, MAX_TRAINING) + 1,
            _rank: clampInt(Number(rawAwakening), 0, MAX_TRAINING) + 1,
            _liveSkillLevel: clampInt(Number(rawLiveSkill), 1, 5),
            _performanceSkillLevel: clampInt(Number(rawGekisoSkill), 1, 5),
        };
        memberRows.push(JSON.stringify(row));
    }

    // ---- 留影卡 ----
    const supportRows: string[] = [];
    const seenSupports = new Set<number>();
    for (const entry of cards.supports) {
        const [rawId, rawLevel, rawLimitBreak] = entry;
        const id = Math.trunc(Number(rawId));
        if (!Number.isFinite(id) || id <= 0) continue;
        if (seenSupports.has(id)) {
            duplicateSupports++;
            continue;
        }
        seenSupports.add(id);
        const group = supportGroup.get(id);
        if (group === undefined) {
            unknownSupports++;
            continue;
        }
        const exp = expForLevelSafe(bundle.supportCardLevels[group], Number(rawLevel));
        if (exp === null) missingExp++;
        const row = {
            _masterId: id,
            _exp: exp ?? 0,
            _rank: clampInt(Number(rawLimitBreak), 0, MAX_LIMIT_BREAK) + 1,
        };
        supportRows.push(JSON.stringify(row));
    }

    // ---- 角色等级（rank → exp 阈值）----
    const characterRows: string[] = [];
    const seenCharacters = new Set<number>();
    for (const entry of cards.characters) {
        const [rawId, rawRank] = entry;
        const id = Math.trunc(Number(rawId));
        if (!Number.isFinite(id) || id <= 0) continue;
        if (seenCharacters.has(id)) continue;
        seenCharacters.add(id);
        if (!knownCharacterIds.has(id)) {
            unknownCharacters++;
            continue;
        }
        const exp = expForLevelSafe(bundle.charRank?.exp, Number(rawRank));
        if (exp === null) missingExp++;
        characterRows.push(JSON.stringify({ _masterId: id, _exp: exp ?? 0 }));
    }

    // ---- 乐队道具（缺的按 0 级补齐；0 级在游戏语义里 = 未解锁）----
    const bandLevels = new Map<number, number>();
    let supplementBandItems = false;
    for (const [rawId, rawLevel] of items.bandItems) {
        const id = Math.trunc(Number(rawId));
        if (!Number.isFinite(id) || id <= 0) continue;
        if (!knownBandItemIds.has(id)) continue;
        bandLevels.set(id, Math.max(0, Math.trunc(Number(rawLevel) || 0)));
    }
    for (const id of knownBandItemIds) {
        if (!bandLevels.has(id)) {
            bandLevels.set(id, 0);
            supplementBandItems = true;
        }
    }
    const bandRows = [...bandLevels.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([id, level]) => JSON.stringify({ _masterId: id, _level: level }));

    if (unknownMembers) notes.push(`有 ${unknownMembers} 张成员卡不在当前主数据里，已跳过（请确认记录选对了服务器或重新导入最新账号包）`);
    if (unknownSupports) notes.push(`有 ${unknownSupports} 张留影卡不在当前主数据里，已跳过`);
    if (unknownCharacters) notes.push(`有 ${unknownCharacters} 个角色不在当前主数据里，已跳过`);
    if (duplicateMembers || duplicateSupports) {
        notes.push(`记录里有重复的卡（成员 ${duplicateMembers} / 留影 ${duplicateSupports}），已各保留第一条`);
    }
    if (missingExp) notes.push(`有 ${missingExp} 张卡/角色缺少等级阈值数据，经验按 0 级处理`);
    if (supplementBandItems) notes.push('记录里缺少的乐队道具已按 0 级（未解锁）补齐');

    const assumptions: Array<{ path: string; reason: string }> = [
        {
            path: '_player._memberCards',
            reason: '本站记录保存的是等级；_exp 由当前主数据等级阈值表换算（该等级所需的最低累计经验）',
        },
        {
            path: '_player._supportCards',
            reason: '本站记录保存的是等级；_exp 由当前主数据等级阈值表换算',
        },
        {
            path: '_player._characters',
            reason: '角色 rank 按 MasterCharacterRank 的 _exp 阈值换算',
        },
    ];
    if (supplementBandItems) {
        assumptions.push({ path: '_player._bandItems', reason: '记录里缺少的乐队道具按 0 级（未解锁）补齐' });
    }

    const vipRank = clampInt(input.tgwCardRank || 1, 1, 21);
    const line = input.server === 'jp' ? 'jp' : 'intl';
    const memory = { _musicGroups: [], _members: [], _supports: [] };
    const player = {
        _memberCards: memberRows.map(r => JSON.parse(r) as unknown),
        _supportCards: supportRows.map(r => JSON.parse(r) as unknown),
        _characters: characterRows.map(r => JSON.parse(r) as unknown),
        _bandItems: bandRows.map(r => JSON.parse(r) as unknown),
        _memory: memory,
    };

    const document = {
        format: 'ournotes.account/1',
        datasetId: input.datasetId,
        server: line,
        revision: `site-account:${input.recordId}:${input.updatedAt}`,
        coverage: {
            '_player._memberCards': 'complete',
            '_player._supportCards': 'complete',
            '_player._characters': 'complete',
            '_player._bandItems': 'complete',
            '_player._memory._musicGroups': 'partial',
            '_player._memory._members': 'partial',
            '_player._memory._supports': 'partial',
        },
        assumptions,
        declared: { _vip: { _rank: vipRank } },
        account: { _player: player },
    };
    return { accountJson: JSON.stringify(document), notes };
}
