import { gzipSync } from 'node:zlib';
import type { Server } from '../constants';
import { logger } from '../logger';
import { listSongs, loadMasterTable, masterVersion, textResolver } from './masterData';

/**
 * 账号包导入用的「主数据 bundle」。
 *
 * 网页端要在**浏览器里**把账号包里的 masterId 换算成卡名 / 道具名 / 曲名与谱面等级，
 * 所以得先给它一份查表用的数据。这份 bundle 就是这个查表数据 —— 只含**展示用**字段，
 * 不含任何计算用的中间量，也不含玩家数据。
 *
 * 取数完全复用 masterData.ts 的磁盘缓存与版本回退，这里只负责「挑字段 + 压缩」。
 *
 * ⚠️ 上游各表的字段命名**不统一**：多数表是 `_nameTextID` / `_bandID`，
 * 而 MasterItem / MasterBandItem 是 `_nameTextId` / `_bandId`(小写 d)。
 * normalizeTable 只剥前导下划线，不改大小写，所以下面每一处取值都按表分别写。
 */

/**
 * bundle 的格式版本。字段布局有破坏性改动时 +1，客户端据此丢弃旧缓存。
 *
 * v1 → v2：为组卡器补上卡力公式要的逐等级/特训/觉醒 rate、等级上限、乐队道具效果、
 *          活动加成条件；歌曲补上封面资产名（图片化列表要用）。
 * v2 → v3：补齐「全量模型」要的队长技能、类型链接 / 类型加成 / 偏好曲的基础率、
 *          T.G.W 加成、歌曲音乐类型、技能目标的 tag 选择器。
 * v3 → v4：技能基准改造（方案1~3 的「全量=各卡 live 技能」口径）：成员卡补 liveSkillID、
 *          新增 liveSkillRatios（live 技能逐等级的「无条件」得分档）。
 * v4 → v5：新增 liveSkillShapes（live 技能**形态**；与 liveSkillRatios 取同一行）。
 *          2026-10-13 起「挑战·最大出分」改成**逐键模拟**、不再做技能档匹配 —— 该字段暂时没有消费方，
 *          保留是因为它是上游技能的完整形态快照（bot 侧本来也不读）。
 * v5 → v6：留影卡元组尾部补上卡名（descriptionTextID / SupportSubtitle_*）文本下标；
 *          之前 index 2 的 nameTextID 其实是角色名（成员卡 index 3 的 subtitleTextID 才是卡名）。
 */
export const BUNDLE_FORMAT = 6;

/** 得分类技能效果：2000 = 普通加分；2004 = PERFECT 以上加分（均按全 Just 口径计入） */
const SCORE_EFFECT_TYPES = new Set([2000, 2004]);

/** 三维参数向量 [performance, technic, visual]，单位与上游一致（10000 = 100%） */
export type RateTriple = [number, number, number];

/** live 技能的形态（v5）：与 music-data `deck.kinds` 的对应列一一对齐；当前无消费方，仅作形态快照 */
export interface LiveSkillShape {
    effectType: number;
    activationTimeSecond: number;
    skillConditionGroup: number;
    skillReleaseConditionGroup: number;
    skillTargetIds: number[];
    effectLimitCount: number;
    effectExecuteLimitCount: number;
    effectExecuteLimitResetConditionGroup: number;
}

export interface MasterBundle {
    fmt: number;
    server: Server;
    /** 上游数据版本号 —— 客户端的缓存失效依据 */
    v: string;
    builtAt: number;
    /** 文本池：所有名字只存一份，其余地方存下标；-1 表示无 */
    t: string[];
    /**
     * 歌曲 [musicId, 曲名idx, 乐队名idx, 乐队id, [四难度等级], [四难度显示等级],
     *       封面资产名idx, musicType, [bestMusicTagIDs]]
     * 后两项只在全量模型里用（类型加成看 musicType，偏好曲看标签交集）。
     */
    songs: unknown[];
    /**
     * 成员卡
     * [id, assetID, 角色名idx, 卡名idx（副标题）, characterId, rarity, cardType, 等级组,
     *  特训组, 觉醒组, perfMax, techMax, visMax, [bestMusicTagIDs], leaderSkillID, liveSkillID]
     */
    mcards: unknown[];
    /** 留影卡 [id, assetID, 角色名idx, rarity, cardType, 等级组, 突破组, perfMax, techMax, visMax, [characterIDs], 卡名idx] */
    scards: unknown[];
    /** 角色 [id, 名idx, bandId] */
    chars: unknown[];
    /** 乐队 [id, 名idx] */
    bands: unknown[];
    /**
     * 等级表压成「累计 exp 阈值数组」：索引 i 对应 level i+1，值是升到该级所需 exp。
     * 客户端二分/计数即可：level = 阈值 ≤ exp 的个数，钳到 [1, 数组长度]。
     * 按「一行一等级」下发的话这两张表有 750 行，压完只剩 750 个数字。
     */
    memberCardLevels: Record<string, number[]>;
    supportCardLevels: Record<string, number[]>;
    /** 角色等级表：{exp: 阈值数组, bonus: 每级加成×10000}，索引 i 对应 rank i+1 */
    charRank: { exp: number[]; bonus: number[] };
    /** 角色总等级加成 [[totalRank, bonus], …]，取 totalRank ≤ 实际值里最大的一档 */
    charTotalRank: Array<[number, number]>;
    /** 道具 [id, 名idx, 图片路径idx, 上限] */
    items: unknown[];
    /** 乐队道具 [id, 名idx, bandId] —— 全部行都下发，客户端据此给未升级的补 0 级 */
    bandItems: unknown[];
    /**
     * 卡力用的逐级 rate（10000 = 100%），索引 i 对应 level i+1。
     * 与上面的 exp 阈值分开存：那边是「exp → 等级」，这边是「等级 → 加成」。
     */
    memberLevelRates: Record<string, RateTriple[]>;
    /** 成员卡特训加成：组 → [特训次数 0..4 的 rate] */
    memberAwakeRates: Record<string, RateTriple[]>;
    /** 成员卡觉醒加成：组 → [觉醒次数 0..4 的 rate] */
    memberRankRates: Record<string, RateTriple[]>;
    /** 等级上限：rarity → [特训次数 0..4 的上限等级] */
    memberLevelCap: Record<string, number[]>;
    /** 留影卡逐级 rate：组 → [level → rate] */
    supportLevelRates: Record<string, RateTriple[]>;
    /** 留影卡突破：组 → [突破次数 0..4 的 [上限等级, 支援技能1, 支援技能2, 激奏技能1, 激奏技能2, 类型链接加成率]] */
    supportRank: Record<string, Array<[number, number, number, number, number, number]>>;
    /**
     * 乐队道具效果：bandItemId → [[等级, 效果值, …目标id], …]。
     * 效果值单位 10000 = 100%。全部是 skillEffectType 1000（三维同加）。
     * 目标 id 直接塞在行里，省得客户端再拼一次 key。
     */
    bandItemEffects: Record<string, number[][]>;

    // ---- 全量模型（v3）----
    /** 技能目标表：skillTargetId → [bandId, characterId, cardType, tagId]（0 = 该选择器不生效） */
    skillTargets: Record<string, [number, number, number, number]>;
    /**
     * 队长技能效果：[leaderSkillId, level, skillEffectType, effectValue, …目标id]。
     * 同一 (技能, 等级) 可以有多行（按目标分别登记）。
     */
    leaderSkillEffects: number[][];
    /** 成员卡觉醒组：组 → [觉醒次数 0..4 的 [队长技能等级, 音乐类型加成率, 音乐标签加成率]] */
    memberRankExtras: Record<string, Array<[number, number, number]>>;
    /** T.G.W CARD 加成：[[vipRank, 加成率], …]（vipBonusType = 7）。1 级没有加成 */
    tgwRates: Array<[number, number]>;
    /** 类型链接 / 类型加成 / 偏好曲的**基础**加成率（MasterParameter 里的三个配置项） */
    rateBases: { typeBase: number; tagBase: number; linkBase: number };
    /**
     * live 技能的无条件得分比率：liveSkillID → [等级 1..maxLevel 的无条件得分档, …]，单位 10000 = 100%。
     * 「无条件」= 不挂任何条件的效果行；整组都带条件时（如【LIFE】两段式）取模板基础档
     * （effects[0]，即 id 最小的那行）。全量档的技能基准按「成员卡的 liveSkillID + 该卡技能等级」查它。
     */
    liveSkillRatios: Record<string, number[]>;
    /**
     * live 技能的**形态**（v5）：liveSkillID → 该技能得分类行的形态
     *（选行口径与 liveSkillRatios 一致：先无条件、再按行 id 最小）。
     * 2026-10-13 起「最大出分」改为逐键模拟、不再做技能档匹配，当前没有消费方；
     * 保留是因为它是 `MasterLiveSkillEffect` 与 music-data `deck.kinds` 可比的完整列快照。
     */
    liveSkillShapes: Record<string, LiveSkillShape>;
    /**
     * 活动加成条件（MasterEventEffect 全量）。
     * [eventId, resourceType(2成员/3留影), characterId, bandId, cardType, tagId,
     *  memberCardId, supportCardId, bonusType(0活动点/1交换所/2参数), rank1..5 的值]
     */
    eventEffects: unknown[];
}

function str(v: unknown): string {
    return typeof v === 'string' ? v : '';
}

function num(v: unknown, fallback = -1): number {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
}

function arr(v: unknown): unknown[] {
    return Array.isArray(v) ? v : [];
}

/**
 * 把「一行一等级」的等级表压成每组一个 exp 阈值数组。
 *
 * 上游偶尔会缺某一级，缺的时候沿用上一级的 exp —— 这样数组天然单调不减，
 * 客户端用「数一数有多少个阈值 ≤ exp」就得到等级，不需要二分找边界。
 */
function packLevels(rows: Record<string, unknown>[], groupKey: string): Record<string, number[]> {
    const byGroup = new Map<string, Map<number, number>>();
    for (const row of rows) {
        const group = num(row[groupKey]);
        const level = num(row.level);
        const exp = num(row.exp);
        if (group < 0 || level < 1 || exp < 0) continue;
        const levels = byGroup.get(String(group)) ?? new Map<number, number>();
        // 同一级有多行时取更小的 exp（更早升到）
        const prev = levels.get(level);
        if (prev === undefined || exp < prev) levels.set(level, exp);
        byGroup.set(String(group), levels);
    }

    const out: Record<string, number[]> = {};
    for (const [group, levels] of byGroup) {
        const maxLevel = Math.max(...levels.keys());
        const thresholds: number[] = [];
        let last = 0;
        for (let level = 1; level <= maxLevel; level++) {
            const exp = levels.get(level);
            // 缺级沿用上一级；第 1 级缺则取 0
            last = exp !== undefined ? Math.max(last, exp) : last;
            thresholds.push(last);
        }
        out[group] = thresholds;
    }
    return out;
}

/** 一行里的三维 rate */
function triple(row: Record<string, unknown>): RateTriple {
    return [num(row.performanceRate, 0), num(row.technicRate, 0), num(row.visualRate, 0)];
}

/**
 * 把「一行一等级」的 rate 表压成 组 → 按 level 下标排列的 rate 数组。
 * 与 `packLevels` 是两张不同的表：那边是 exp→等级，这边是等级→加成，别混。
 */
function packRates(rows: Record<string, unknown>[], groupKey: string, indexKey: string, indexBase = 0): Record<string, RateTriple[]> {
    const byGroup = new Map<string, Map<number, RateTriple>>();
    for (const row of rows) {
        const group = num(row[groupKey]);
        const index = num(row[indexKey]);
        if (group < 0 || index < 0) continue;
        const bucket = byGroup.get(String(group)) ?? new Map<number, RateTriple>();
        bucket.set(index, triple(row));
        byGroup.set(String(group), bucket);
    }

    const out: Record<string, RateTriple[]> = {};
    for (const [group, bucket] of byGroup) {
        const maxIndex = Math.max(...bucket.keys());
        const list: RateTriple[] = [];
        // 缺档补零：上游偶尔缺行，缺的那档就是「没有加成」，不是「沿用上一档」
        for (let i = indexBase; i <= maxIndex; i++) list.push(bucket.get(i) ?? [0, 0, 0]);
        out[group] = list;
    }
    return out;
}

async function buildBundle(server: Server, version: string): Promise<MasterBundle> {
    const [
        songs,
        mcardRows,
        scardRows,
        charRows,
        bandRows,
        itemRows,
        bandItemRows,
        memberLevelRows,
        supportLevelRows,
        charRankRows,
        memberAwakeRows,
        memberRankRows,
        memberLevelLimitRows,
        supportRankRows,
        bandItemEffectRows,
        skillTargetRows,
        eventEffectRows,
        liveSkillEffectRows,
        charTotalRankRows,
        leaderSkillEffectRows,
        vipBonusRows,
        parameterRows,
        liveMusicRows,
        text,
    ] = await Promise.all([
        listSongs(server),
        loadMasterTable(server, 'MasterMemberCard'),
        loadMasterTable(server, 'MasterSupportCard'),
        loadMasterTable(server, 'MasterCharacter'),
        loadMasterTable(server, 'MasterBand'),
        loadMasterTable(server, 'MasterItem'),
        loadMasterTable(server, 'MasterBandItem'),
        loadMasterTable(server, 'MasterMemberCardLevel'),
        loadMasterTable(server, 'MasterSupportCardLevel'),
        loadMasterTable(server, 'MasterCharacterRank'),
        loadMasterTable(server, 'MasterMemberCardAwake'),
        loadMasterTable(server, 'MasterMemberCardRank'),
        loadMasterTable(server, 'MasterMemberCardLevelLimit'),
        loadMasterTable(server, 'MasterSupportCardRank'),
        loadMasterTable(server, 'MasterBandItemSkillEffect'),
        loadMasterTable(server, 'MasterSkillTarget'),
        loadMasterTable(server, 'MasterEventEffect'),
        loadMasterTable(server, 'MasterLiveSkillEffect'),
        loadMasterTable(server, 'MasterCharacterTotalRank'),
        loadMasterTable(server, 'MasterLeaderSkillEffect'),
        loadMasterTable(server, 'MasterVipRankBonus'),
        loadMasterTable(server, 'MasterParameter'),
        loadMasterTable(server, 'MasterLiveMusic'),
        textResolver(server),
    ]);

    // 文本池：同一串只留一份
    const pool: string[] = [];
    const poolIndex = new Map<string, number>();
    const put = (value: string): number => {
        if (!value) return -1;
        const hit = poolIndex.get(value);
        if (hit !== undefined) return hit;
        const idx = pool.length;
        pool.push(value);
        poolIndex.set(value, idx);
        return idx;
    };

    const bands = bandRows.map(row => [num(row.id), put(text(row.nameTextID))] as unknown[]);

    // 歌曲的音乐类型与标签（listSongs 的 SongSummary 不带这两项，得回原表取）
    const musicTypeBySong = new Map<number, number>();
    const musicTagsBySong = new Map<number, number[]>();
    for (const row of liveMusicRows) {
        const id = num(row.id);
        if (id < 0) continue;
        musicTypeBySong.set(id, num(row.musicType, 0));
        musicTagsBySong.set(id, arr(row.bestMusicTagIDs).map(v => num(v)));
    }

    // ---- 歌曲 ----
    const songRows = songs.map(song => {
        const levels = [-1, -1, -1, -1];
        const display = [-1, -1, -1, -1];
        for (const d of song.difficulties) {
            if (d.id < 0 || d.id > 3) continue;
            // 显示等级优先（游戏里就是显示这个，可能是 25.7 这种）；缺失退回定数
            levels[d.id] = Number.isFinite(d.level) ? d.level : -1;
            display[d.id] = Number.isFinite(d.displayLevel) ? d.displayLevel : levels[d.id];
        }
        return [
            song.musicId,
            put(song.title),
            put(song.bandName),
            song.bandId,
            levels,
            display,
            put(song.jacket),
            // 音乐类型：类型加成按「卡的 cardType == 歌的 musicType」判定。
            // 挑战曲的 musicType 实测与乐曲本身**从不不一致**，所以不需要再拉 MasterChallengeMusic。
            musicTypeBySong.get(song.musicId) ?? 0,
            musicTagsBySong.get(song.musicId) ?? [],
        ] as unknown[];
    });

    // ---- 成员卡 / 留影卡 ----
    // 后面几个字段是组卡器算卡力用的：特训/觉醒组、三个参数的上限、最好音乐标签（活动加成按标签匹配）
    const mcards = mcardRows.map(row => [
        num(row.id),
        num(row.assetID),
        put(text(row.nameTextID)),
        put(text(row.subtitleTextID)),
        num(row.characterID),
        num(row.rarity),
        num(row.cardType),
        num(row.memberCardLevelGroup),
        num(row.memberCardAwakeGroup),
        num(row.memberCardRankGroup),
        num(row.performancePowerMax, 0),
        num(row.technicPowerMax, 0),
        num(row.visualPowerMax, 0),
        arr(row.bestMusicTagIDs).map(v => num(v)),
        // 队长技能：只在全量模型里用
        num(row.leaderSkillID, 0),
        // live 技能：全量档的技能基准按它查 liveSkillRatios
        num(row.liveSkillID, 0),
    ] as unknown[]);

    const scards = scardRows.map(row => [
        num(row.id),
        num(row.assetID),
        put(text(row.nameTextID)),
        num(row.rarity),
        num(row.cardType),
        num(row.supportCardLevelGroup),
        num(row.supportCardRankGroup),
        num(row.performancePowerMax, 0),
        num(row.technicPowerMax, 0),
        num(row.visualPowerMax, 0),
        arr(row.characterIDs).map(v => num(v)),
        // v6：卡名（SupportSubtitle_*）；index 2 的 nameTextID 是角色名
        put(text(row.descriptionTextID)),
    ] as unknown[]);

    // ---- 角色 ----
    const chars = charRows.map(row => [num(row.id), put(text(row.nameTextID)), num(row.bandID)] as unknown[]);

    // ---- 道具 ----（注意是小写 d 的 nameTextId）
    const items = itemRows.map(row => [num(row.id), put(text(row.nameTextId)), put(str(row.imagePath)), num(row.max, 0)] as unknown[]);

    // ---- 乐队道具 ----（同样是小写 d；这张表没有等级字段，等级只在账号包里）
    const bandItems = bandItemRows.map(row => [num(row.id), put(text(row.nameTextId)), num(row.bandId)] as unknown[]);

    // ---- 角色等级：exp→rank 的阈值 + 每级加成（加成是三维同加的平坦值，单位 10000 = 100%）----
    const charRankExp: number[] = [];
    const charRankBonus: number[] = [];
    {
        const byRank = new Map<number, Record<string, unknown>>();
        for (const row of charRankRows) {
            const rank = num(row.rank);
            if (rank >= 1) byRank.set(rank, row);
        }
        const maxRank = byRank.size ? Math.max(...byRank.keys()) : 0;
        let lastExp = 0;
        for (let rank = 1; rank <= maxRank; rank++) {
            const row = byRank.get(rank);
            const exp = row ? num(row.exp, 0) : lastExp;
            lastExp = Math.max(lastExp, exp);
            charRankExp.push(lastExp);
            charRankBonus.push(row ? num(row.bonus, 0) : 0);
        }
    }

    // ---- 角色总等级加成：取 totalRank ≤ 实际值里最大的一档 ----
    const charTotalRank = charTotalRankRows
        .map(row => [num(row.totalRank), num(row.bonus, 0)] as [number, number])
        .filter(([totalRank]) => totalRank > 0)
        .sort((a, b) => a[0] - b[0]);

    // ---- 等级上限：rarity → [特训次数 0..4 的上限等级] ----
    const memberLevelCap: Record<string, number[]> = {};
    for (const row of memberLevelLimitRows) {
        const rarity = num(row.rarity);
        // 上游在这张表里用的是 1..5（特训次数 +1），客户端按下标 0..4 取
        const awakeIndex = num(row.awakeCount) - 1;
        const limit = num(row.limitLevel);
        if (rarity < 0 || awakeIndex < 0 || limit <= 0) continue;
        const caps = memberLevelCap[String(rarity)] ?? [];
        caps[awakeIndex] = limit;
        memberLevelCap[String(rarity)] = caps;
    }
    for (const key of Object.keys(memberLevelCap)) {
        const caps = memberLevelCap[key];
        let last = 0;
        for (let i = 0; i < 5; i++) {
            // 缺档沿用上一档：特训档位是递增的，缺了不该变成「没上限」
            caps[i] = caps[i] ?? last;
            last = caps[i];
        }
    }

    // ---- 成员卡觉醒：补上全量模型要的队长技能等级与两个加成率 ----
    const memberRankExtras: Record<string, Array<[number, number, number]>> = {};
    for (const row of memberRankRows) {
        const group = num(row.group);
        const index = num(row.rank) - 1;
        if (group < 0 || index < 0 || index > 4) continue;
        const list = memberRankExtras[String(group)] ?? [];
        list[index] = [num(row.leaderSkillLevel, 0), num(row.musicTypeBonusRate, 0), num(row.musicTagBonusRate, 0)];
        memberRankExtras[String(group)] = list;
    }

    // ---- 留影卡突破：组 → [突破次数 0..4 的 [上限, 技能1, 技能2, 激奏1, 激奏2, 类型链接率]] ----
    const supportRank: Record<string, Array<[number, number, number, number, number, number]>> = {};
    for (const row of supportRankRows) {
        const group = num(row.group);
        const index = num(row.rank) - 1;
        if (group < 0 || index < 0 || index > 4) continue;
        const list = supportRank[String(group)] ?? [];
        list[index] = [
            num(row.limitLevel, 0),
            num(row.supportSkill01Level, 0),
            num(row.supportSkill02Level, 0),
            num(row.gekisouSupportSkill01Level, 0),
            num(row.gekisouSupportSkill02Level, 0),
            num(row.cardTypeLinkBonusRate, 0),
        ];
        supportRank[String(group)] = list;
    }
    // 同样是突破递增，缺档沿用上一档
    for (const key of Object.keys(supportRank)) {
        const list = supportRank[key];
        let last = list[0] ?? [0, 0, 0, 0, 0, 0];
        for (let i = 0; i < 5; i++) {
            if (!list[i]) list[i] = [...last] as (typeof list)[number];
            last = list[i];
        }
    }

    // ---- 乐队道具效果：itemId → [[等级, 效果值], …] ----
    // 全部 1250 行都是 skillEffectType 1000（performance/technic/visual 三维同加），
    // 所以只存一个值；将来出现别的类型时这里要跟着改。
    const bandItemEffects: Record<string, number[][]> = {};
    for (const row of bandItemEffectRows) {
        if (num(row.skillEffectType) !== 1000) continue;
        const itemId = num(row.bandItemId);
        const level = num(row.level);
        if (itemId < 0 || level < 1) continue;
        const targets = arr(row.skillTargetIDs).map(v => num(v));
        (bandItemEffects[String(itemId)] ??= []).push([level, num(row.effectValue, 0), ...targets]);
    }

    // ---- 技能目标：targetId → [bandId, characterId, cardType, tagId] ----
    // 乐队道具的目标不含 tag（上游那张表就没有），队长技能的目标可能是 tag 条件，
    // 所以这里带 tag —— 两边共用一张表，各取所需。
    const skillTargets: Record<string, [number, number, number, number]> = {};
    for (const row of skillTargetRows) {
        const id = num(row.id);
        if (id < 0) continue;
        skillTargets[String(id)] = [num(row.bandID, 0), num(row.characterID, 0), num(row.cardType, 0), num(row.tagID, 0)];
    }

    // ---- 队长技能效果 ----
    const leaderSkillEffects: number[][] = leaderSkillEffectRows.map(row => [
        num(row.leaderSkillID),
        num(row.level),
        num(row.skillEffectType, 0),
        num(row.effectValue, 0),
        ...arr(row.skillTargetIDs).map(v => num(v)),
    ]);

    // ---- T.G.W CARD 加成（vipBonusType 7 = 卡组综合力）----
    const tgwRates = vipBonusRows
        .filter(row => num(row.vipBonusType) === 7)
        .map(row => [num(row.vipRank), num(row.value, 0)] as [number, number])
        .sort((a, b) => a[0] - b[0]);

    // ---- 三个基础加成率（MasterParameter 的字符串键值）----
    const paramOf = (key: string): number => {
        const row = parameterRows.find(r => str(r.id) === key);
        return row ? num(row.value, 0) : 0;
    };
    const rateBases = {
        typeBase: paramOf('music_type_base_bonus_rate'),
        tagBase: paramOf('music_tag_base_bonus_rate'),
        linkBase: paramOf('type_link_base_bonus_rate'),
    };
    // ---- 活动加成条件 ----
    const eventEffects = eventEffectRows.map(row => [
        num(row.eventId),
        num(row.resourceTypeConstraint),
        num(row.characterId, 0),
        num(row.bandId, 0),
        num(row.cardType, 0),
        num(row.tagId, 0),
        num(row.memberCardId, 0),
        num(row.supportCardId, 0),
        num(row.eventBonusType, 0),
        num(row.rank1EffectValue, 0),
        num(row.rank2EffectValue, 0),
        num(row.rank3EffectValue, 0),
        num(row.rank4EffectValue, 0),
        num(row.rank5EffectValue, 0),
    ] as unknown[]);

    // ---- live 技能的无条件得分比率（全量档技能基准用）----
    // 每张成员卡的 live 技能按其技能等级取「无条件」得分档；整组条件行都没有无条件项时
    // （如【LIFE】两段式：基础档 + LIFE≥700 的条件档）取模板基础档 = id 最小的那行。
    const liveSkillRatios: Record<string, number[]> = {};
    /** v5：每个技能的**形态**（档匹配用）—— 与 liveSkillRatios 取自同一行 */
    const liveSkillShapes: Record<string, LiveSkillShape> = {};
    {
        const bySkill = new Map<number, Record<string, unknown>[]>();
        for (const row of liveSkillEffectRows) {
            const id = num(row.liveSkillID);
            if (id < 0) continue;
            const list = bySkill.get(id);
            if (list) list.push(row);
            else bySkill.set(id, [row]);
        }
        const unconditional = (row: Record<string, unknown>): boolean =>
            num(row.skillConditionGroup) === 0 && num(row.skillReleaseConditionGroup) === 0 &&
            num(row.skillCumulativeConditionID) === 0 && num(row.effectLimitCount) === 0 &&
            num(row.effectExecuteLimitCount) === 0;
        for (const [id, rows] of bySkill) {
            // 形态：与 liveSkillRatios 同一套选行口径（得分类且值 > 0；先无条件、再按行 id 最小）。
            // 逐等级的形态在数据里是一致的，取这一行就够。
            const scoredAll = rows
                .filter(r => SCORE_EFFECT_TYPES.has(num(r.skillEffectType)) && num(r.effectValue) > 0)
                .sort((a, b) => num(a.id) - num(b.id));
            const shapeRow = scoredAll.find(unconditional) ?? scoredAll[0];
            if (shapeRow) {
                liveSkillShapes[String(id)] = {
                    effectType: num(shapeRow.skillEffectType),
                    activationTimeSecond: num(shapeRow.activationTimeSecond),
                    skillConditionGroup: num(shapeRow.skillConditionGroup),
                    skillReleaseConditionGroup: num(shapeRow.skillReleaseConditionGroup),
                    skillTargetIds: Array.isArray(shapeRow.skillTargetIDs) ? (shapeRow.skillTargetIDs as unknown[]).map(v => num(v)) : [],
                    effectLimitCount: num(shapeRow.effectLimitCount),
                    effectExecuteLimitCount: num(shapeRow.effectExecuteLimitCount),
                    effectExecuteLimitResetConditionGroup: num(shapeRow.effectExecuteLimitResetConditionGroup),
                };
            }
            const byLevel = new Map<number, Record<string, unknown>[]>();
            for (const row of rows) {
                const level = Math.max(1, num(row.level, 1));
                const list = byLevel.get(level);
                if (list) list.push(row);
                else byLevel.set(level, [row]);
            }
            const maxLevel = Math.max(1, ...byLevel.keys());
            const out: number[] = [];
            for (let level = 1; level <= maxLevel; level++) {
                // 候选：得分类且值 > 0；优先普通加分（2000），再按行序（= 模板 effects[] 下标）
                const scored = (byLevel.get(level) ?? [])
                    .filter(r => SCORE_EFFECT_TYPES.has(num(r.skillEffectType)) && num(r.effectValue) > 0)
                    .sort((a, b) => (num(a.skillEffectType) === 2000 ? 0 : 1) - (num(b.skillEffectType) === 2000 ? 0 : 1) || num(a.id) - num(b.id));
                const pick = scored.find(unconditional) ?? scored[0];
                out.push(pick ? num(pick.effectValue) : 0);
            }
            liveSkillRatios[String(id)] = out;
        }
    }

    logger(
        'masterdata',
        `账号包 bundle(${server}) 已生成: ${songRows.length} 曲 / ${mcards.length} 成员卡 / ${scards.length} 留影卡 / ` +
            `${items.length} 道具 / ${bandItemRows.length} 乐队道具 / ${eventEffects.length} 活动条件 / ` +
            `${Object.keys(liveSkillRatios).length} live 技能 / 文本池 ${pool.length}`
    );

    return {
        fmt: BUNDLE_FORMAT,
        server,
        v: version,
        builtAt: Date.now(),
        t: pool,
        songs: songRows,
        mcards,
        scards,
        chars,
        bands,
        memberCardLevels: packLevels(memberLevelRows, 'group'),
        supportCardLevels: packLevels(supportLevelRows, 'group'),
        charRank: { exp: charRankExp, bonus: charRankBonus },
        charTotalRank,
        items,
        bandItems,
        memberLevelRates: packRates(memberLevelRows, 'group', 'level', 1),
        memberAwakeRates: packRates(memberAwakeRows, 'group', 'awakeCount', 1),
        memberRankRates: packRates(memberRankRows, 'group', 'rank', 1),
        memberLevelCap,
        supportLevelRates: packRates(supportLevelRows, 'group', 'level', 1),
        supportRank,
        bandItemEffects,
        skillTargets,
        leaderSkillEffects,
        memberRankExtras,
        tgwRates,
        rateBases,
        liveSkillRatios,
        liveSkillShapes,
        eventEffects,
    };
}

interface CachedBundle {
    version: string;
    /** 完整的 bundle 对象(进程内用) */
    bundle: MasterBundle;
    /**
     * 直接发给浏览器的响应体 —— **已经套好 `{ok:true,data}` 信封**。
     *
     * `/api/*` 下的一切都走统一信封, 客户端的 http 封装会拆信封取 data;
     * 这里如果原样发 bundle 对象, 客户端拿到的东西没有 `ok` 字段,
     * 会被当成失败请求(而且因为 error 也没有, 报出来的是一句没头没尾的「请求失败」)。
     * 所以信封在这里一次性套好并缓存 —— 反正整块都随版本号缓存。
     */
    json: string;
    gzip: Buffer;
}

const cache = new Map<Server, CachedBundle>();
/** 并发去重：同一服的 bundle 同时被多个请求要时只构建一次 */
const inflight = new Map<Server, Promise<CachedBundle>>();

async function cachedBundle(server: Server): Promise<CachedBundle> {
    const version = await masterVersion(server);
    const hit = cache.get(server);
    if (hit && hit.version === version) return hit;

    const running = inflight.get(server);
    if (running) return running;

    const task = (async () => {
        try {
            const bundle = await buildBundle(server, version);
            // 响应体按统一信封包好再压缩 —— 压缩的是最终字节, 不是裸 bundle
            const json = JSON.stringify({ ok: true, data: bundle });
            const entry: CachedBundle = { version, bundle, json, gzip: gzipSync(Buffer.from(json, 'utf8')) };
            cache.set(server, entry);
            return entry;
        } finally {
            inflight.delete(server);
        }
    })();
    inflight.set(server, task);
    return task;
}

/** 组装好的 bundle（进程内直接用, 比如脚本与测试） */
export async function masterBundle(server: Server): Promise<{ version: string; bundle: MasterBundle }> {
    const { version, bundle } = await cachedBundle(server);
    return { version, bundle };
}

/** 可直接下发/入库的响应体（带统一信封, 未压缩的那一份） */
export async function masterBundleResponse(server: Server): Promise<CachedBundle> {
    return cachedBundle(server);
}

/** 清空进程内 bundle 缓存 */
export function clearMasterBundle(): void {
    cache.clear();
    inflight.clear();
}
