import { EventRow, EventEffectRow, EventPickupCardRow, ChallengeMusicRow } from './MasterData';
import { EventPhase } from './EventPhase';
import { refreshRegion, regionFor } from '../../db/adapter';
import { parseGameDate } from './Gacha';
import { eventBackgroundUrl, eventLogoUrl } from '../../upstream/adapter';
import { attributeName } from './Card';
import { Server, defaultServer } from './Server';

type TextFn = (id: string, locale?: string) => Promise<string>;
type Store = ReturnType<typeof regionFor>["store"];

/** 活动里引到的一张卡(成员卡或留影) */
export interface EventCardRef {
    kind: 'member' | 'support';
    cardId: number;
    /** 卡片名(主标题; 不是角色名) */
    name: string;
    /** 素材编号(成员卡即 cardId, 留影用 assetID) */
    assetId: number;
}

/** 活动加成里的具体卡片: 带 rank1..5 的加成百分比 */
export interface EventBonusCard extends EventCardRef {
    /** 5 个觉醒等级的加成(百分数, 已从万分位换算) */
    bonusByRank: number[];
}

/**
 * 加成条件(按乐队/属性)。
 * 同一个条件常常同时有成员与支援两行且数值不同, 这里按条件名合并:
 * `member` / `support` 各存一侧的加成, 展示时用一行 + 两列, 不重复列条件。
 */
export interface EventBonusCondition {
    /** 如「梦限大MewType」「绀碧属性」 */
    label: string;
    /** 成员加成(百分数); 没有该侧时为 undefined */
    member?: number;
    /** 支援加成(百分数) */
    support?: number;
}

export interface EventSong {
    musicId: number;
    title: string;
    jacketAssetName: string;
    /** 是否为本次活动的**新曲**(即 MasterEvent.musicId); 挑战曲/试炼曲复用的老歌为 false */
    isNew: boolean;
    /** 是否为试炼曲(MasterTryMusic)。试炼活动没有挑战曲，曲池来自这张表 */
    isTrial?: boolean;
}

/**
 * 活动种类名(出图时标在相关曲目右侧)。
 * 2026-12 起观测到 2 = 试炼演出(新活动模式)；未知种类不标 —— 宁可少标也不要标错。
 */
export const EVENT_TYPE_LABELS: Record<number, string> = {
    1: '挑战live',
    2: '试炼live'
};

/** 试炼活动的事件种类 id(与 MasterEvent.eventType 对齐) */
export const TRIAL_EVENT_TYPE = 2;

/** 一条试炼任务(已换成可展示文本) */
export interface EventTrialMission {
    id: number;
    /** 层内序号 1..8 */
    tryType: number;
    /** 条件文本(占位符已替换) */
    text: string;
    /** 表格用的紧凑条件值（如 `≥100,000` / `GOOD以下 ≤100次` / `FULL COMBO`） */
    valueText: string;
    /** 表格用的紧凑奖励文本（如 `1,500pt + ×1,500`） */
    rewardText: string;
    /** 附注: 限定难度 / 限定乐团 / 仅试炼曲 / 禁止助战等 */
    tags: string[];
    /** 该任务给的活动点数 */
    eventPoints: number;
    /** 奖励条目 */
    rewards: EventRewardItem[];
}

/** 试炼的一层: 8 项任务 + 通关奖励 */
export interface EventTrialLevel {
    level: number;
    /** 是否为 EX 层(本活动为 11..15) */
    isEx: boolean;
    missions: EventTrialMission[];
    /** 清完该层给的东西 */
    rewards: EventRewardItem[];
}

/** 试炼曲总分奖励的一档 */
export interface EventTrialScoreReward {
    totalScore: number;
    rewards: EventRewardItem[];
}

/** 活动类型 id → 展示名 */
export function eventTypeLabel(eventType: number): string {
    return EVENT_TYPE_LABELS[eventType] ?? '';
}

/** 奖励条目(道具 / 角色卡 / 支援卡 / 其它未识别资源) */
export interface EventRewardItem {
    kind: 'item' | 'member' | 'support' | 'other';
    id: number;
    name: string;
    /** 道具图标的 imagePath(卡片为空) */
    imagePath: string;
    count: number;
}

/** 累计点数奖励的一档: 达到 pt 给这些奖励 */
export interface EventPointMilestone {
    point: number;
    rewards: EventRewardItem[];
}

/** 演出报酬的一行: 得分评级 -> 活动点数 + 道具 */
export interface EventLiveRewardRow {
    scoreRank: number;
    /** 该评级每场演出拿到的活动点数(来自 MasterLiveEventPoint) */
    points: number;
    /** 该评级对应的分数门槛(可能缺省) */
    requiredScore?: number;
    items: EventRewardItem[];
}

export type EventStatus = 'upcoming' | 'open' | 'ended';

/**
 * 活动模型。
 * 与其它领域模型一致: 构造函数只收 id, 区域是构造后的字段(默认主服)。
 *
 * 主数据里**没有「活动种类名称」表**, 所以「种类」用活动自身的排名开关拼出来
 * (实测该活动 = 乐曲排名 · 乐曲总排名), 见 typeLabel()。
 */
export class Event {
    eventId: number;
    /** 该实体由哪个区域渲染(文本/素材来源) */
    server: Server = defaultServer();
    isExist = false;
    row?: EventRow;
    eventName = '';
    startAt?: Date;
    endAt?: Date;
    /** 展示用结束时间(结算展示, 通常晚于 endAt) */
    displayEndAt?: Date;
    /**
     * 上游 rankd 给的活动阶段(仅该活动正被上游追踪时有值, 由功能层在 init() 后赋值)。
     * 上游阶段**优先于**时间推导 —— 它是唯一能区分「集计中/结果公布」的信息源。
     */
    upstreamPhase?: EventPhase;
    eventType = 0;
    logoAsset = '';

    itemId = 0;
    itemName = '';
    itemImagePath = '';

    songs: EventSong[] = [];
    bonusCards: EventBonusCard[] = [];
    bonusConditions: EventBonusCondition[] = [];
    eventCards: EventCardRef[] = [];
    /**
     * 达到指定活动点数可拿的奖励。
     * **只保留含星钻/幸运水晶/奇迹水晶/棱晶/角色卡/支援卡的档位** —— 全量 78 档里大半是金币与经验,
     * 全画出来图会非常长。被筛掉的档位仍然计入 totalRewards。
     */
    pointMilestones: EventPointMilestone[] = [];
    /** **全部**累计点数奖励的合计(不做筛选, 含金币/经验/技能券等) */
    totalRewards: EventRewardItem[] = [];
    /** 演出报酬(得分评级 + 活动点数 + 道具) */
    liveRewards: EventLiveRewardRow[] = [];
    /** 挑战演出报酬(同结构, 数据来自 MasterChallengeLive* 两张表) */
    challengeRewards: EventLiveRewardRow[] = [];

    // ---- 试炼活动(2026-12 新增, eventType = 2) ----
    /** 试炼任务，按层分组（15 层 × 8 项）；非试炼活动为空 */
    trialLevels: EventTrialLevel[] = [];
    /** 试炼曲总分奖励（三首试炼曲的总分门槛）；非试炼活动为空 */
    trialScoreRewards: EventTrialScoreReward[] = [];
    /** 试炼曲 id 列表（MasterTryMusic）；非试炼活动为空 */
    trialSongIds: number[] = [];

    /** 模糊搜索维度: 本活动涉及到的乐队 / 角色 / 卡片属性 */
    bonusBandIds: number[] = [];
    bonusCharacterIds: number[] = [];
    bonusCardTypes: number[] = [];
    /**
     * 乐队/角色的**名称**文本。
     * 关键词只写了名字的一部分(如「千石」)时 fuzzySearch 不会命中索引别名, 会落到 `_all` 子串回退,
     * 而回退只认目标对象里的字符串字段 —— 所以名称必须一并暴露出来。
     */
    bonusBandNames: string[] = [];
    bonusCharacterNames: string[] = [];

    constructor(eventId: number) {
        this.eventId = eventId;
    }

    async init(): Promise<void> {
        // 活动相关入口（组卡活动收益、榜线、推荐曲）不经过 search 那些会顺手刷新主数据的路径，
        // 长命进程里就可能拿着旧版本的表：新活动查不到、加成条件行为空。这里先校核一次版本；
        // 版本没变时只是一次内存比较（manifest 自带 TTL），失败也**不拦**着用旧表出结果。
        await refreshRegion(this.server).catch(() => undefined);
        const { store, t } = regionFor(this.server);
        this.row = await store.eventById(this.eventId);
        if (!this.row) return;
        this.isExist = true;

        const r = this.row;
        const nameId = String(r.nameTextId ?? r.eventNameTextId ?? '');
        this.eventName = nameId ? await t(nameId) : `Event ${this.eventId}`;
        this.startAt = parseGameDate(String(r.startAt ?? ''), this.server);
        this.endAt = parseGameDate(String(r.endAt ?? ''), this.server);
        this.displayEndAt = parseGameDate(String(r.displayEndAt ?? ''), this.server);
        this.eventType = r.eventType ?? 0;
        this.logoAsset = String(r.logoAsset ?? '');

        await this.loadItem(store, t);
        await this.loadSongs(store, t);
        await this.loadBonus(store, t);
        await this.loadEventCards(store, t);
        await this.loadRewards(store, t);
        // 试炼数据只在试炼活动上加载；缺表/缺数据静默跳过，不影响活动本体
        if (this.isTrial()) await this.loadTrial(store, t);
    }

    /** 是否试炼活动（新活动模式，没有挑战曲、有试炼曲与试炼任务） */
    isTrial(): boolean {
        return Number(this.eventType) === TRIAL_EVENT_TYPE;
    }

    // ---- 各段数据: 缺表/缺数据一律静默跳过, 不影响活动本体 ----

    private async loadItem(store: Store, t: TextFn): Promise<void> {
        if (!this.row?.eventItemId) return;
        const item = await store.itemById(this.row.eventItemId);
        if (!item) return;
        this.itemId = item.id;
        this.itemName = await t(item.nameTextId);
        this.itemImagePath = item.imagePath;
    }

    /**
     * 相关曲目: 活动新曲(MasterEvent.musicId)**在前**, 后面接挑战曲列表(MasterChallengeMusic,
     * 大多是复用的老歌)。两者按 musicId 去重, 老歌排重后仍保留在上游给的挑战曲顺序上。
     * 新曲由 isNew 标出, 出图时在封面上叠「活动新曲」角标。
     */
    private async loadSongs(store: Store, t: TextFn): Promise<void> {
        const seen = new Set<number>();
        const add = async (musicId: number, isNew: boolean, isTrial = false): Promise<void> => {
            if (!musicId || seen.has(musicId)) return;
            const music = await store.songById(musicId);
            if (!music) return;
            seen.add(musicId);
            this.songs.push({
                musicId,
                title: await t(music.titleTextID),
                jacketAssetName: music.jacketAssetName,
                isNew,
                ...(isTrial ? { isTrial: true } : {})
            });
        };

        const newMusicId = Number(this.row?.musicId ?? 0);
        if (newMusicId) await add(newMusicId, true);

        // 试炼活动没有挑战曲，曲池 = MasterTryMusic（三首试炼曲，含活动新曲时去重）。
        // 活动新曲同时是试炼曲时先去重了，这里回填 isTrial 角标。
        if (this.isTrial()) {
            const tried = await store.trialMusicByEvent(this.eventId).catch(() => []);
            for (const row of tried) {
                const musicId = Number(row.liveMusicId);
                const existing = this.songs.find(s => s.musicId === musicId);
                if (existing) existing.isTrial = true;
                else await add(musicId, false, true);
            }
        }

        const challenges = await store.challengeMusicByEvent(this.eventId).catch(() => []);
        for (const row of challenges.sort((a, b) => Number(a.id) - Number(b.id))) {
            await add(Number(row.liveMusicId), false);
        }
    }

    private async loadBonus(store: Store, t: TextFn): Promise<void> {
        const rows: EventEffectRow[] = await store.eventEffectsByEvent(this.eventId);
        const bands = new Set<number>();
        const characters = new Set<number>();
        const cardTypes = new Set<number>();

        // 具体卡片(成员卡/留影): 同一张卡可能有多条 eventBonusType 但数值相同, 按卡去重
        const byCard = new Map<string, EventBonusCard>();
        for (const row of rows) {
            const isMember = row.memberCardId > 0;
            if (!isMember && !row.supportCardId) continue;
            const key = `${isMember ? 'm' : 's'}-${isMember ? row.memberCardId : row.supportCardId}`;
            if (byCard.has(key)) continue;
            const ref = await resolveCard(this.server, isMember ? 2 : 3, isMember ? row.memberCardId : row.supportCardId, t);
            if (!ref) continue;
            byCard.set(key, { ...ref, bonusByRank: [row.rank1EffectValue, row.rank2EffectValue, row.rank3EffectValue, row.rank4EffectValue, row.rank5EffectValue].map(v => Math.round(Number(v ?? 0)) / 100) });
        }
        this.bonusCards = [...byCard.values()];

        // 条件行(按乐队/角色/属性): 同一条件的成员/支援两侧合并成一行
        const byCond = new Map<string, EventBonusCondition>();
        for (const row of rows) {
            if (row.bandId) bands.add(row.bandId);
            if (row.characterId) characters.add(row.characterId);
            if (row.cardType) cardTypes.add(row.cardType);
            if (row.memberCardId || row.supportCardId) continue;
            let label = '';
            if (row.bandId) {
                const band = await store.bandById(row.bandId);
                label = band ? await t(band.nameTextID) : `乐队#${row.bandId}`;
            } else if (row.characterId) {
                const character = await store.characterById(row.characterId);
                label = character ? await t(character.nameTextID) : `角色#${row.characterId}`;
            } else if (row.cardType) {
                label = `${await attributeName(this.server, row.cardType)}属性`;
            }
            if (!label) continue;
            const entry = byCond.get(label) ?? { label };
            const bonus = Math.round(Number(row.rank1EffectValue ?? 0)) / 100;
            if (row.resourceTypeConstraint === 3) entry.support = bonus;
            else entry.member = bonus;
            byCond.set(label, entry);
        }
        this.bonusConditions = [...byCond.values()];

        // 卡片自身的乐队/角色/属性也算进搜索维度, 这样按角色名也能搜到活动
        for (const card of this.bonusCards) {
            if (card.kind === 'member') {
                const row = await store.cardById(card.cardId);
                if (row?.characterID) {
                    characters.add(row.characterID);
                    const ch = await store.characterById(row.characterID);
                    if (ch?.bandID) bands.add(ch.bandID);
                }
                if (row?.cardType) cardTypes.add(row.cardType);
            } else {
                const row = await store.supportCardById(card.cardId);
                for (const cid of row?.characterIDs ?? []) {
                    characters.add(cid);
                    const ch = await store.characterById(cid);
                    if (ch?.bandID) bands.add(ch.bandID);
                }
                if (row?.cardType) cardTypes.add(row.cardType);
            }
        }

        this.bonusBandIds = [...bands];
        this.bonusCharacterIds = [...characters];
        this.bonusCardTypes = [...cardTypes];

        // 名称文本(供 _all 子串回退)
        for (const id of this.bonusBandIds) {
            const band = await store.bandById(id);
            if (band) this.bonusBandNames.push(await t(band.nameTextID));
        }
        for (const id of this.bonusCharacterIds) {
            const ch = await store.characterById(id);
            if (ch) this.bonusCharacterNames.push(await t(ch.nameTextID));
        }
    }

    private async loadEventCards(store: Store, t: TextFn): Promise<void> {
        const rows: EventPickupCardRow[] = await store.eventPickupCardsByEvent(this.eventId);
        for (const row of rows) {
            const ref = await resolveCard(this.server, row.resourceType, row.resourceId, t);
            if (ref) this.eventCards.push(ref);
        }
    }

    private async loadRewards(store: Store, t: TextFn): Promise<void> {
        const music = this.row?.musicId ? await store.songById(this.row.musicId) : undefined;
        const thresholds = await store.liveScoreRanksByGroup(music?.liveScoreRankGroup ?? 0);
        const thresholdOf = (rank: number) => thresholds.find(x => x.liveScoreRank === rank)?.requiredScore;

        // 演出报酬 = 该评级的活动点数(MasterLiveEventPoint) + 道具(MasterLiveEventReward)
        const pointByRank = new Map<number, number>((await store.liveEventPointsByGroup(this.row?.liveEventPointGroup ?? 0)).map(r => [r.scoreRank, r.value] as [number, number]));
        this.liveRewards = await this.buildRewardRows(
            store, t,
            await store.liveEventRewardsByGroup(this.row?.liveEventRewardGroup ?? 0),
            pointByRank, thresholdOf
        );

        // 挑战演出报酬: 同样两张表, 但用 MasterChallengeLive*
        const challengePointByRank = new Map<number, number>((await store.challengeLiveEventPointsByGroup(this.row?.challengeLiveEventPointGroup ?? 0)).map(r => [r.scoreRank, r.value] as [number, number]));
        this.challengeRewards = await this.buildRewardRows(
            store, t,
            await store.challengeLiveEventRewardsByGroup(this.row?.challengeLiveEventRewardGroup ?? 0),
            challengePointByRank, thresholdOf
        );

        await this.loadMilestones(store, t);
    }

    /**
     * 试炼数据(MasterTry* 四张表):
     * - 试炼曲(MasterTryMusic) → trialSongIds(相关曲目已由 loadSongs 加进 songs)
     * - 试炼任务(MasterTryMission) → 按层分组; 条件文本是 MasterText 模板，占位符在这里替换
     * - 层通关奖励(MasterTryLevelReward) / 试炼曲总分奖励(MasterTryMusicTotalScoreReward)
     *
     * 注意两套 reward id 空间：任务奖励走 MasterMissionReward，层/总分奖励走 MasterReward
     * （见下方说明）；查不到的奖励条目不进表。
     */
    private async loadTrial(store: Store, t: TextFn): Promise<void> {
        const [music, missions, levelRewards, scoreRewards] = await Promise.all([
            store.trialMusicByEvent(this.eventId).catch(() => []),
            store.trialMissionsByEvent(this.eventId).catch(() => []),
            store.trialLevelRewardsByEvent(this.eventId).catch(() => []),
            store.trialMusicScoreRewardsByEvent(this.eventId).catch(() => [])
        ]);
        this.trialSongIds = music.map(r => Number(r.liveMusicId)).filter(id => id > 0);
        if (!missions.length && !levelRewards.length && !scoreRewards.length) return;

        // ⚠ 两套 reward id 空间：
        // - 任务奖励(MasterTryMission.missionRewardIds) → MasterMissionReward
        // - 层奖励/总分奖励(MasterTryLevelReward.rewardIds / MasterTryMusicTotalScoreReward.rewardIds) → MasterReward
        const missionRewardIds = [
            ...new Set(missions.flatMap(m => (m.missionRewardIds ?? []).map(Number)).filter(Number.isFinite))
        ];
        const eventRewardIds = [
            ...new Set([
                ...levelRewards.flatMap(r => (r.rewardIds ?? []).map(Number)),
                ...scoreRewards.flatMap(r => (r.rewardIds ?? []).map(Number))
            ].filter(Number.isFinite))
        ];
        const missionRewardMap = await store.missionRewardsByIds(missionRewardIds);
        const eventRewardMap = await store.rewardsByIds(eventRewardIds);
        const resolved = new Map<string, EventRewardItem | undefined>();
        const resolve = async (key: string, row: { resourceType: number; resourceId: number; resourceCount: number } | undefined) => {
            if (resolved.has(key)) return resolved.get(key);
            const item = row
                ? await this.resolveReward(store, t, row.resourceType, row.resourceId, row.resourceCount, true)
                : undefined;
            resolved.set(key, item);
            return item;
        };
        const missionRewardsOf = async (ids: number[] | undefined): Promise<EventRewardItem[]> => {
            const out: EventRewardItem[] = [];
            for (const id of ids ?? []) {
                const item = await resolve(`m:${id}`, missionRewardMap.get(Number(id)));
                if (item) out.push(item);
            }
            return out;
        };
        const eventRewardsOf = async (ids: number[] | undefined): Promise<EventRewardItem[]> => {
            const out: EventRewardItem[] = [];
            for (const id of ids ?? []) {
                const item = await resolve(`r:${id}`, eventRewardMap.get(Number(id)));
                if (item) out.push(item);
            }
            return out;
        };

        // 层奖励按 level 建索引；任务按 level 分组
        const levelRewardById = new Map(levelRewards.map(r => [Number(r.level), r]));
        const grouped = new Map<number, Array<{ mission: typeof missions[number]; text: string; tags: string[] }>>();
        for (const mission of missions) {
            const level = Number(mission.level);
            const text = renderMissionText(await t(mission.descriptionTextId), mission);
            const tags: string[] = [];
            // EX 标记在层头上，不在每条任务里重复
            if (mission.isTryMusicOnly) tags.push('仅试炼曲');
            if (mission.isAssistDisallowed) tags.push('禁止助战');
            if (mission.useMusicDifficulty) tags.push(DIFFICULTY_LABELS[Number(mission.musicDifficulty)] ?? `难度 ${mission.musicDifficulty}`);
            if (Number(mission.musicLevel) > 0) tags.push(`Lv.${mission.musicLevel}`);
            if (Number(mission.bandId) > 0) {
                const band = await store.bandById(Number(mission.bandId));
                if (band) tags.push(await t(band.nameTextID));
            }
            const list = grouped.get(level) ?? [];
            list.push({ mission, text, tags });
            grouped.set(level, list);
        }

        this.trialLevels = [];
        for (const [level, list] of [...grouped.entries()].sort((a, b) => a[0] - b[0])) {
            const missionsOf: EventTrialMission[] = [];
            for (const entry of list.sort((a, b) => Number(a.mission.tryType) - Number(b.mission.tryType))) {
                const eventPoints = Number(entry.mission.rewardEventPoint) || 0;
                const rewards = await missionRewardsOf(entry.mission.missionRewardIds);
                missionsOf.push({
                    id: Number(entry.mission.id),
                    tryType: Number(entry.mission.tryType),
                    text: entry.text,
                    valueText: missionValueText(entry.mission),
                    rewardText: missionRewardText(eventPoints, rewards),
                    tags: entry.tags,
                    eventPoints,
                    rewards
                });
            }
            this.trialLevels.push({
                level,
                isEx: list.some(x => x.mission.isEx),
                missions: missionsOf,
                rewards: await eventRewardsOf(levelRewardById.get(level)?.rewardIds)
            });
        }

        this.trialScoreRewards = [];
        for (const row of scoreRewards) {
            this.trialScoreRewards.push({
                totalScore: Number(row.totalScore) || 0,
                rewards: await eventRewardsOf(row.rewardIds)
            });
        }
    }

    /** 把「每 rank 的多条道具」并成一行; 点数取自另一张表 */
    private async buildRewardRows(
        store: Store,
        t: TextFn,
        rows: Array<{ scoreRank: number; resourceType: number; resourceId: number; resourceCount: number }>,
        pointByRank: Map<number, number>,
        thresholdOf: (rank: number) => number | undefined
    ): Promise<EventLiveRewardRow[]> {
        const byRank = new Map<number, EventLiveRewardRow>();
        for (const row of rows) {
            let entry = byRank.get(row.scoreRank);
            if (!entry) {
                entry = { scoreRank: row.scoreRank, points: pointByRank.get(row.scoreRank) ?? 0, requiredScore: thresholdOf(row.scoreRank), items: [] };
                byRank.set(row.scoreRank, entry);
            }
            const item = await this.resolveReward(store, t, row.resourceType, row.resourceId, row.resourceCount);
            if (item) entry.items.push(item);
        }
        return [...byRank.values()].sort((a, b) => a.scoreRank - b.scoreRank);
    }

    /**
     * 累计点数奖励(里程碑)。
     * 表格**只保留**含星钻/幸运水晶/奇迹水晶/棱晶/角色卡/支援卡的档位(全量 78 档大半是金币与经验,
     * 全画出来会非常长); 而**总奖励不做筛选**, 把上面没列出的金币、经验、技能券等一并计入。
     */
    private async loadMilestones(store: Store, t: TextFn): Promise<void> {
        const rows = await store.achievementRewardsByEvent(this.eventId);
        if (!rows.length) return;
        const rewardMap = await store.rewardsByIds([...new Set(rows.flatMap(r => r.rewardIds ?? []))]);
        const totals = new Map<string, EventRewardItem>();

        for (const row of rows) {
            const listed: EventRewardItem[] = [];
            for (const rewardId of row.rewardIds ?? []) {
                const reward = rewardMap.get(rewardId);
                if (!reward) continue;
                const item = await this.resolveReward(store, t, reward.resourceType, reward.resourceId, reward.resourceCount);
                if (!item) continue;
                // 合计: 全部奖励
                const key = `${item.kind}-${item.id}`;
                const acc = totals.get(key);
                if (acc) acc.count += item.count;
                else totals.set(key, { ...item });
                // 表格: 只放筛选出来的那几类
                if (isWantedReward(item)) listed.push(item);
            }
            if (listed.length) this.pointMilestones.push({ point: row.eventPoint, rewards: listed });
        }
        // 按数量升序(即原先的降序反过来): 小数量的排前面
        this.totalRewards = [...totals.values()].sort((a, b) => a.count - b.count);
    }

    /** 把 (资源类型, 资源 id, 数量) 解析成可展示的奖励条目 */
    private async resolveReward(
        store: Store,
        t: TextFn,
        resourceType: number,
        resourceId: number,
        count: number,
        /** 试炼奖励用: 未知资源类型也保留一条「资源 17-153」的占位，不静默吞掉 */
        allowOther = false
    ): Promise<EventRewardItem | undefined> {
        if (resourceType === 2 || resourceType === 3) {
            const ref = await resolveCard(this.server, resourceType, resourceId, t);
            return ref ? { kind: ref.kind, id: ref.cardId, name: ref.name, imagePath: '', count } : undefined;
        }
        if (resourceType === 1) {
            const item = await store.itemById(resourceId);
            if (!item) return undefined;
            return { kind: 'item', id: item.id, name: await t(item.nameTextId), imagePath: item.imagePath, count };
        }
        if (!allowOther || !resourceType) return undefined;
        return { kind: 'other', id: resourceId, name: `资源 ${resourceType}-${resourceId}`, imagePath: '', count };
    }

    // ---- 展示 ----

    status(now = new Date()): EventStatus {
        if (!this.startAt || !this.endAt) return 'ended';
        if (now < this.startAt) return 'upcoming';
        if (now > this.endAt) return 'ended';
        return 'open';
    }

    /**
     * 当前阶段(判断「有没有活动进行中」一律用它, 不要直接用 status())。
     * 上游阶段优先(唯一能区分集计/结果); 没有时按 masterdata 时间粗判:
     * 未开始 feature / 进行中 nowOn / 已结束 end —— **[endAt, displayEndAt] 的结算展示期归入已结束**,
     * 不猜 aggregation 与 result(主数据没有聚合时长, 猜错比不猜更糟); 时间缺失时返回 undefined(未知)。
     */
    phase(now = new Date()): EventPhase | undefined {
        if (this.upstreamPhase) return this.upstreamPhase;
        if (!this.startAt || !this.endAt) return undefined;
        if (now < this.startAt) return 'feature';
        if (now <= this.endAt) return 'nowOn';
        return 'end';
    }

    /** 总时长(毫秒) */
    durationMs(): number | undefined {
        if (!this.startAt || !this.endAt) return undefined;
        return this.endAt.getTime() - this.startAt.getTime();
    }

    /**
     * 活动「种类」标签。
     * 主数据没有种类名称表, 用活动自身的排名开关描述 —— 实测该活动为「乐曲排名 · 乐曲总排名」。
     */
    typeLabel(): string {
        const r = this.row;
        if (!r) return '未知种类';
        // 活动种类优先（主数据 eventType）：试炼活动所有排名都是关的，只用排名开关拼会变成「无排名」。
        // 种类之后仍拼上排名开关 —— 挑战活动保留「乐曲排名 · 乐曲总排名」这类信息。
        const parts: string[] = [];
        const type = eventTypeLabel(Number(r.eventType));
        if (type) parts.push(type);
        if (!r.isRankingDisabled) parts.push('综合排名');
        if (!r.isMusicRankingDisabled) parts.push('乐曲排名');
        if (!r.isTotalMusicRankingDisabled) parts.push('乐曲总排名');
        return parts.length ? parts.join(' · ') : '无排名';
    }

    /** 背景图用哪个团: 活动相关的团只有一个时才用, 多个团混合时退回通用背景 */
    backgroundBandId(): number | undefined {
        return this.bonusBandIds.length === 1 ? this.bonusBandIds[0] : undefined;
    }

    logoUrl(): string {
        return this.logoAsset ? eventLogoUrl(this.server, this.logoAsset) : '';
    }

    backgroundUrl(): string {
        return this.row?.backgroundAsset ? eventBackgroundUrl(this.server, String(this.row.backgroundAsset)) : '';
    }

    /** 供 match() 使用: 名称走 eventId, 角色/乐队/属性复用既有索引类型 */
    fuzzyTarget(): Record<string, unknown> {
        return {
            eventId: this.eventId,
            eventName: this.eventName,
            bandId: this.bonusBandIds,
            characterId: this.bonusCharacterIds,
            cardType: this.bonusCardTypes,
            // 下面的字符串字段供 _all(子串)回退使用
            bonusLabels: this.bonusConditions.map(c => c.label),
            bandName: this.bonusBandNames,
            characterName: this.bonusCharacterNames
        };
    }
}

/** 任务条件里的难度名（与 MasterTryMission.musicDifficulty 的 0..3 对齐） */
const DIFFICULTY_LABELS = ['EASY', 'NORMAL', 'HARD', 'EXPERT'] as const;

/**
 * 判定名表：MasterTryMission.notesJudgement 是「X 判定以下」里的 X。
 * 只有 3 / 4 在本次活动的数据里出现过（分别对应 GREAT / GOOD）。
 */
const JUDGEMENT_LABELS: Record<number, string> = { 1: 'JUST', 2: 'PERFECT', 3: 'GREAT', 4: 'GOOD', 5: 'BAD', 6: 'MISS' };

/**
 * 把 MasterTryMission 的条件模板换成可展示文本。
 * 模板来自 MasterText（已按区域语言取好），占位符只剩这几个：
 * `{AchievementCount}` / `{NotesJudgement}`；未知占位符一律清掉，别把 `{...}` 原样画到图上。
 */
function renderMissionText(template: string, mission: { achievementCount: number; notesJudgement: number }): string {
    return template
        .replace(/\{AchievementCount\}/g, Number(mission.achievementCount).toLocaleString('en-US'))
        .replace(/\{NotesJudgement\}/g, JUDGEMENT_LABELS[Number(mission.notesJudgement)] ?? '')
        .replace(/\{[^}]*\}/g, '')
        .trim();
}

/**
 * 表格里的紧凑条件值。同系列任务只有数值不同，所以列头写条件类型、单元格只放阈值，
 * 15 层 × 8 项压成一张 15 行的表（不再逐条重复整句条件文本）。
 */
function missionValueText(mission: { missionType: number; achievementCount: number; notesJudgement: number }): string {
    const value = Number(mission.achievementCount).toLocaleString('en-US');
    if (Number(mission.missionType) === 77) return 'FULL COMBO';
    if (Number(mission.missionType) === 157) {
        const judgement = JUDGEMENT_LABELS[Number(mission.notesJudgement)] ?? '';
        return `${judgement}以下 ≤${value}`;
    }
    return `≥${value}`;
}

/** 表格里的紧凑奖励文本：活动点数 + 道具数量（多个奖励只列第一个，其余以 +N 表示） */
function missionRewardText(eventPoints: number, rewards: EventRewardItem[]): string {
    const parts: string[] = [];
    if (eventPoints) parts.push(`${eventPoints.toLocaleString('en-US')}pt`);
    if (rewards.length) {
        parts.push(`×${rewards[0].count.toLocaleString('en-US')}`);
        if (rewards.length > 1) parts.push(`+${rewards.length - 1}`);
    }
    return parts.join(' + ');
}

/**
 * 里程碑奖励的筛选: 只保留这几类。
 * 判断依据用**道具图标的路径**而不是 id 区间 —— id 会随版本变动, 图标分类稳定:
 * - `Item/common/item_icon_star`  星钻(注意不含 `_purchase` 有偿星钻)
 * - `Item/crystal/*`              幸运水晶 / 奇迹水晶
 * - `Item/prism/*`                各团棱晶 / 希望棱晶
 * - 角色卡(resourceType 2) / 支援卡(resourceType 3)
 */
function isWantedReward(item: EventRewardItem): boolean {
    if (item.kind !== 'item') return true;
    const p = item.imagePath;
    return p === 'Item/common/item_icon_star'
        || p.startsWith('Item/crystal/')
        || p.startsWith('Item/prism/');
}

/**
 * 按资源类型取出成员卡/留影的展示信息。
 * 卡片名口径: 成员卡在 subtitleTextID, 支援卡在 descriptionTextID(SupportSubtitle_*)；
 * 两表的 nameTextID 都是**角色名**, 不能当卡名用。
 */
async function resolveCard(server: Server, resourceType: number, resourceId: number, t: TextFn): Promise<EventCardRef | undefined> {
    const { store } = regionFor(server);
    if (resourceType === 3) {
        const card = await store.supportCardById(resourceId);
        if (!card) return undefined;
        return { kind: 'support', cardId: card.id, name: await t(card.descriptionTextID), assetId: card.assetID };
    }
    const card = await store.cardById(resourceId);
    if (!card) return undefined;
    return { kind: 'member', cardId: card.id, name: await t(card.subtitleTextID), assetId: card.assetID };
}
