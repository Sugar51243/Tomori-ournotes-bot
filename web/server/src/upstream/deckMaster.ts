import crypto from 'node:crypto';
import type { Server } from '../constants';
import { logger, describeError } from '../logger';
import { loadMasterTable, masterVersion, textResolver } from './masterData';
import { deckDataRegionOf, deckLineOf } from './deckLine';
import { buildCompressedPayload, type CompressedPayload } from '../http/precompressed';

/**
 * 给 ournotes-deck 引擎的**实时主数据 overlay**。
 *
 * 上游 storage-next.bdon.moe 发布的 deck-data.json 是某个时间点的 nnnotes.deck-data/1 快照；本服务改为在
 * Worker 里把当前 bdon 主数据（与 /master-bundle 同一批、按服版本）投影成 deck-data 的列式表，覆盖到
 * 快照的 master 上。这样新卡、新技能、新活动 / 试炼 / Arena 规则与表结构变化都能立即生效，不需要
 * 等上游重新导出 deck-data。
 *
 * 列式表名与列名取自 nnnotes.deck-data/1（master.rs 读到的全部表），这里只挑引擎会读的列；
 * 缺失列按 null（引擎按 0 / 空数组读）；未知列被忽略。
 *
 * 响应用 `Cache-Control: no-store`（同 chart-efficiency 的口径）：这份数据活在浏览器当前会话，
 * 页面关掉即失；服务端只借用 masterData.ts 自己的按版本主数据缓存。
 */

export interface ColumnarTable {
    columns: string[];
    rows: unknown[][];
}

export interface DeckEventMeta {
    id: number;
    name: string;
    startAt: string;
    endAt: string;
    displayEndAt: string;
    eventType: number;
    itemId: number;
}

export interface DeckMasterOverlay {
    format: 'tomori.deck-master-overlay/1';
    server: Server;
    region: 'tw' | 'jp';
    dataVersion: string;
    masterVersion: string;
    sha256: string;
    master: Record<string, ColumnarTable>;
    events: DeckEventMeta[];
}

interface TableSpec {
    columns: readonly string[];
    /** 列在原始行里出现才收（兼容不同版本的表结构） */
    optionalColumns?: readonly string[];
    /** 元数据里缺这张表时用零行表补上（引擎要求表存在；零行允许） */
    supplyEmptyOnMissing?: boolean;
    /** 取不到（如 404）就跳过、保留 deck-data 快照里的那张表 */
    skipOnMissing?: boolean;
}

/**
 * 每张表要投影的列（`_` 前缀与 deck-data 列名一致；从 masterData 规范化行按去前缀后的键取值）。
 * 基础列来自 nnnotes.deck-data/1 的既有表；末尾几张是 1.3.1 引擎新增要求的表。
 */
export const DECK_MASTER_TABLE_SPECS: Readonly<Record<string, TableSpec>> = {
    MasterBand: { columns: ['_id'] },
    MasterBandItem: { columns: ['_id', '_bandId'] },
    MasterBandItemLevel: { columns: ['_id', '_bandItemId', '_level', '_playerRank'] },
    MasterBandItemSkillEffect: { columns: ['_id', '_bandItemId', '_level', '_skillTargetIDs', '_skillEffectType', '_effectValue'] },
    MasterChallengeLiveEventPoint: { columns: ['_id', '_group', '_scoreRank', '_value'] },
    MasterChallengeLiveEventReward: { columns: ['_id', '_group', '_eventGroup', '_scoreRank', '_resourceType', '_resourceId', '_resourceCount', '_probability'] },
    MasterChallengeMusic: { columns: ['_id', '_eventId', '_liveMusicId', '_musicType', '_gekisouMission1', '_gekisouMission2', '_gekisouMission3', '_rankingRewardGroup', '_stratAt', '_endAt'] },
    MasterChallengeMusicBoostBonus: { columns: ['_id', '_consumedChallengePointCount', '_playerExpRate', '_memberCardExpRate', '_friendshipExpRate', '_eventPointRate', '_liveMusicRewardRate'] },
    MasterCharacter: { columns: ['_id', '_bandID', '_isNonPlayable'] },
    MasterCharacterRank: { columns: ['_id', '_rank', '_exp', '_bonus'] },
    MasterCharacterTotalRank: { columns: ['_id', '_totalRank', '_bonus'] },
    MasterEvent: { columns: ['_id', '_nameTextId', '_startAt', '_endAt', '_displayEndAt', '_eventType', '_storyChapterId', '_eventItemId', '_isRankingDisabled', '_isMusicRankingDisabled', '_isTotalMusicRankingDisabled', '_liveEventRewardGroup', '_liveEventPointGroup', '_challengeLiveEventRewardGroup', '_challengeLiveEventPointGroup', '_gekisouLiveRankingEventPointGroup', '_gekisouLiveRankingEventRewardGroup', '_musicId', '_imageAsset', '_logoAsset', '_backgroundAsset', '_bannerAsset', '_backgroundVideoAsset', '_carouselHelpId'] },
    MasterEventAchievementLoopReward: { columns: ['_id', '_eventId', '_loopStartEventPoint', '_loopEventPoint', '_rewardIds'] },
    MasterEventAchievementReward: { columns: ['_id', '_eventId', '_eventPoint', '_rewardIds'] },
    MasterEventEffect: { columns: ['_id', '_eventId', '_resourceTypeConstraint', '_characterId', '_bandId', '_cardType', '_tagId', '_memberCardId', '_supportCardId', '_eventBonusType', '_rank1EffectValue', '_rank2EffectValue', '_rank3EffectValue', '_rank4EffectValue', '_rank5EffectValue'] },
    MasterGekisouSkill: { columns: ['_id', '_gekisouMissionType', '_skillCategories'] },
    MasterGekisouSkillEffect: { columns: ['_id', '_gekisouSkillID', '_level', '_skillTriggerConditionGroup', '_skillTriggerType', '_skillConditionGroup', '_skillReleaseConditionGroup', '_skillTargetIDs', '_skillEffectType', '_activationTimeSecond', '_effectValue', '_maxEffectValue', '_effectLimitCount', '_skillCumulativeConditionID', '_effectExecuteLimitCount', '_effectExecuteLimitResetConditionGroup'] },
    MasterGekisouSupportSkill: { columns: ['_id', '_gekisouSupportSkillExecTiming', '_gekisouMissionType'] },
    MasterGekisouSupportSkillEffect: { columns: ['_id', '_gekisouSupportSkillID', '_level', '_skillTriggerConditionGroup', '_skillTriggerType', '_skillConditionGroup', '_skillReleaseConditionGroup', '_skillTargetIDs', '_skillEffectType', '_activationTimeSecond', '_effectValue', '_maxEffectValue', '_effectLimitCount', '_skillCumulativeConditionID', '_effectExecuteLimitCount', '_effectExecuteLimitResetConditionGroup'] },
    MasterLeaderSkillEffect: { columns: ['_id', '_leaderSkillID', '_level', '_skillConditionGroup', '_skillTargetIDs', '_skillEffectType', '_effectValue', '_skillCumulativeConditionID'] },
    MasterLiveChallengePoint: { columns: ['_id', '_scoreRank', '_value'] },
    MasterLiveComboScoreBonus: { columns: ['_id', '_comboBonusType', '_requiredComboCount', '_bonusFactor'] },
    MasterLiveEventPoint: { columns: ['_id', '_group', '_scoreRank', '_value'] },
    MasterLiveEventReward: { columns: ['_id', '_group', '_eventGroup', '_scoreRank', '_resourceType', '_resourceId', '_resourceCount', '_probability'] },
    MasterLiveGekisouLuckBasePoint: { columns: ['_id', '_noteCategory', '_noteSimulateJudgement', '_weight', '_basePoint'] },
    MasterLiveGekisouLuckBonusLot: { columns: ['_id', '_chanceLotType', '_lotResult', '_weight'] },
    MasterLiveGekisouRankingScoreBonus: { columns: ['_id', '_missionPattern', '_rank', '_count', '_scoreBonusPercent'] },
    MasterLiveJudgementParameter: { columns: ['_id', '_noteSimulateJudgement', '_scorePercent', '_damage'] },
    MasterLiveJudgementTiming: { columns: ['_id', '_assistLevel', '_judgementPriority', '_noteJudgementType', '_noteSimulateJudgement', '_beforeMs', '_afterMs'] },
    MasterLiveMusic: { columns: ['_id', '_musicType', '_bestMusicTagIDs', '_liveScoreRankGroup', '_easyID', '_normalID', '_hardID', '_expertID', '_gekisouMission1', '_gekisouMission2', '_gekisouMission3'], optionalColumns: ['_bandIDs', '_bandID'] },
    MasterLiveMusicBoostBonus: { columns: ['_id', '_consumedLiveBoostCount', '_liveMusicRewardRate', '_playerExpRate', '_memberCardExpRate', '_friendshipExpRate', '_eventPointRate'] },
    MasterLiveMusicScore: { columns: ['_id', '_musicScoreTextFileName', '_musicScoreLevel', '_fullComboCount'] },
    MasterLiveNoteParameter: { columns: ['_id', '_noteOperateType', '_scorePercent'] },
    MasterLiveScoreRank: { columns: ['_id', '_group', '_liveScoreRank', '_requiredScore', '_battleLiveRequiredScore'] },
    MasterLiveSettings: { columns: ['_id', '_key', '_value', '_subValue'] },
    MasterLiveSkill: { columns: ['_id', '_skillCategories'] },
    MasterLiveSkillEffect: { columns: ['_id', '_liveSkillID', '_level', '_skillConditionGroup', '_skillReleaseConditionGroup', '_skillTargetIDs', '_skillEffectType', '_activationTimeSecond', '_effectValue', '_maxEffectValue', '_effectLimitCount', '_skillCumulativeConditionID', '_effectExecuteLimitCount', '_effectExecuteLimitResetConditionGroup'] },
    MasterMemberCard: { columns: ['_id', '_characterID', '_rarity', '_cardType', '_bestMusicTagIDs', '_performancePowerMax', '_technicPowerMax', '_visualPowerMax', '_memberCardLevelGroup', '_memberCardAwakeGroup', '_memberCardRankGroup', '_leaderSkillID', '_liveSkillID', '_gekisouSkillID'] },
    MasterMemberCardAwake: { columns: ['_id', '_group', '_awakeCount', '_performanceRate', '_technicRate', '_visualRate'] },
    MasterMemberCardLevel: { columns: ['_id', '_group', '_level', '_exp', '_performanceRate', '_technicRate', '_visualRate'] },
    MasterMemberCardLevelLimit: { columns: ['_id', '_rarity', '_awakeCount', '_limitLevel'] },
    MasterMemberCardRank: { columns: ['_id', '_group', '_rank', '_performanceRate', '_technicRate', '_visualRate', '_leaderSkillLevel', '_musicTypeBonusRate', '_musicTagBonusRate'] },
    MasterMemoryMemberLevel: { columns: ['_id', '_point', '_performance', '_technic', '_visual'] },
    MasterMemoryMusic: { columns: ['_id', '_groupId'] },
    MasterMemoryMusicBonus: { columns: ['_id', '_groupId', '_scoreRank', '_performance', '_technic', '_visual'] },
    MasterMemoryMusicGroup: { columns: ['_id', '_skillTargetIds'] },
    MasterMemorySupportLevel: { columns: ['_id', '_point', '_performance', '_technic', '_visual'] },
    MasterParameter: { columns: ['_id', '_type', '_value'] },
    MasterSkillCondition: { columns: ['_id', '_conditionType', '_conditionValues', '_isPositive', '_conditionTargetIDs'] },
    MasterSkillConditionSet: { columns: ['_id', '_group', '_conditionIds'] },
    MasterSkillCumulativeCondition: { columns: ['_id', '_skillCumulativeConditionType', '_conditionValues', '_conditionTargetIDs', '_maxCumulativeCount'] },
    MasterSkillEffectSetting: { columns: ['_id', '_skillEffectType', '_phase'] },
    MasterSkillTarget: { columns: ['_id', '_skillTargetType', '_characterID', '_bandID', '_cardType', '_tagID', '_judgement', '_liveMusicType', '_gekisouMissionType', '_liveSkillCategories', '_gekisouSkillCategories'] },
    MasterSupportCard: { columns: ['_id', '_characterIDs', '_rarity', '_cardType', '_performancePowerMax', '_technicPowerMax', '_visualPowerMax', '_supportCardLevelGroup', '_supportCardRankGroup', '_supportSkillId01', '_supportSkillId02', '_gekisouSupportSkillId01', '_gekisouSupportSkillId02'] },
    MasterSupportCardLevel: { columns: ['_id', '_group', '_level', '_exp', '_performanceRate', '_technicRate', '_visualRate'] },
    MasterSupportCardRank: { columns: ['_id', '_group', '_rank', '_limitLevel', '_cardTypeLinkBonusRate', '_supportSkill01Level', '_supportSkill02Level', '_gekisouSupportSkill01Level', '_gekisouSupportSkill02Level'] },
    MasterSupportSkill: { columns: ['_id'] },
    MasterSupportSkillEffect: { columns: ['_id', '_supportSkillID', '_level', '_skillTriggerConditionGroup', '_skillTriggerType', '_skillConditionGroup', '_skillReleaseConditionGroup', '_skillTargetIDs', '_skillEffectType', '_activationTimeSecond', '_effectValue', '_maxEffectValue', '_effectLimitCount', '_skillCumulativeConditionID', '_effectExecuteLimitCount', '_effectExecuteLimitResetConditionGroup'] },
    MasterVip: { columns: ['_id', '_vipRank'] },
    MasterVipRankBonus: { columns: ['_id', '_vipRank', '_vipBonusType', '_value'] },
    // ---- 1.3.1 引擎新增读取的表 ----
    MasterArenaLeagueRegulation: {
        columns: ['_id', '_leagueId', '_liveMusicType', '_gekisouMission1', '_gekisouMission2', '_gekisouMission3', '_startAt', '_endAt'],
        supplyEmptyOnMissing: true,
    },
    MasterTryMusic: { columns: ['_id', '_eventId', '_liveMusicId', '_liveMusicType'], supplyEmptyOnMissing: true },
    MasterTryMission: {
        columns: ['_id', '_eventId', '_missionType', '_descriptionTextId', '_level', '_tryType', '_achievementCount', '_value', '_isEx', '_isTryMusicOnly', '_isAssistDisallowed', '_liveMusicType', '_useMusicDifficulty', '_musicDifficulty', '_musicLevel', '_notesJudgement', '_bandId', '_missionRewardIds', '_rewardEventPoint'],
        supplyEmptyOnMissing: true,
    },
    MasterGekisouLiveRankingEventPoint: { columns: ['_id', '_eventGroup', '_ranking', '_value'], supplyEmptyOnMissing: true },
    MasterMissionLiveStage: {
        columns: ['_id', '_missionLiveChapterId', '_stage', '_musicId', '_characterIds', '_cardTypes', '_liveMusicType', '_gekisouMission1', '_gekisouMission2', '_gekisouMission3'],
        supplyEmptyOnMissing: true,
    },
};

function projectTable(spec: TableSpec, rawRows: readonly Record<string, unknown>[]): ColumnarTable {
    const presentOptional = (spec.optionalColumns ?? []).filter(col =>
        rawRows.some(row => Object.prototype.hasOwnProperty.call(row, col.slice(1)))
    );
    const columns = [...spec.columns, ...presentOptional];
    const keys = columns.map(col => col.replace(/^_/, ''));
    const rows = rawRows.map(row => keys.map(key => (row[key] === undefined ? null : row[key])));
    return { columns, rows };
}

function emptyTable(spec: TableSpec): ColumnarTable {
    return { columns: [...spec.columns], rows: [] };
}

/**
 * 这份 overlay 是 60 张主数据表的投影（约 400KB JSON）。早先每次请求都把 60 张表按 4 个一批
 * 顺序读一遍、逐行投影、SHA-256、再 JSON.stringify + gzipSync —— 冷的时候要 1 秒多，热的时候
 * 也要十几毫秒的同步压缩占着主线程。
 *
 * overlay 只随主数据版本变，所以按 `server + masterVersion` 缓存完整对象，并把序列化/压缩结果
 * 一起缓存；同一版本的并发请求共用一次构建。客户端仍是 no-store，这里只是进程内按版本复用。
 */
const OVERLAY_TTL_MS = 10 * 60 * 1000;
const OVERLAY_CACHE_MAX = 8;
interface OverlayEntry {
    at: number;
    payload: CompressedPayload;
    overlay: DeckMasterOverlay;
}
const overlayCache = new Map<string, OverlayEntry>();
const overlayInflight = new Map<string, Promise<OverlayEntry>>();

async function buildDeckMasterOverlay(server: Server, version: string): Promise<DeckMasterOverlay> {
    const line = deckLineOf(server);
    const region = deckDataRegionOf(line);
    const entries = Object.entries(DECK_MASTER_TABLE_SPECS);
    const master: Record<string, ColumnarTable> = {};
    const rawEvents: Record<string, unknown>[] = [];

    const loaded = await Promise.all(
        entries.map(async ([tableName, spec]) => {
            try {
                const rows = await loadMasterTable(server, tableName);
                return [tableName, projectTable(spec, rows), rows] as const;
            } catch (e) {
                if (spec.skipOnMissing) {
                    logger('deck', `主数据 overlay 跳过 ${tableName}(${server}): ${describeError(e)}`, 'debug');
                    return null;
                }
                if (spec.supplyEmptyOnMissing) {
                    logger('deck', `主数据 overlay 缺少 ${tableName}(${server})，按零行表补上`, 'warn');
                    return [tableName, emptyTable(spec), [] as Record<string, unknown>[]] as const;
                }
                throw e;
            }
        })
    );
    for (const item of loaded) {
        if (!item) continue;
        master[item[0]] = item[1];
        if (item[0] === 'MasterEvent') rawEvents.push(...item[2]);
    }

    let dataVersion = '';
    try {
        dataVersion = version || (await masterVersion(server));
    } catch {
        /* 版本号只做标识；拿不到不影响 overlay */
    }

    let events: DeckEventMeta[] = [];
    try {
        const text = await textResolver(server);
        events = rawEvents
            .map(row => {
                const id = Number(row.id);
                if (!Number.isFinite(id) || id <= 0) return null;
                const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
                const str = (v: unknown) => (typeof v === 'string' ? v : '');
                return {
                    id,
                    name: text(row.nameTextId).trim() || `活动 ${id}`,
                    startAt: str(row.startAt),
                    endAt: str(row.endAt),
                    displayEndAt: str(row.displayEndAt),
                    eventType: num(row.eventType),
                    itemId: num(row.eventItemId),
                };
            })
            .filter((e): e is DeckEventMeta => e !== null)
            .sort((a, b) => a.id - b.id);
    } catch (e) {
        logger('deck', `overlay 解析活动名失败(${server}): ${describeError(e)}`, 'debug');
    }

    const sha256 = crypto.createHash('sha256').update(JSON.stringify(master)).digest('hex');
    return {
        format: 'tomori.deck-master-overlay/1',
        server,
        region,
        dataVersion,
        masterVersion: dataVersion,
        sha256,
        master,
        events,
    };
}

async function overlayEntry(server: Server): Promise<OverlayEntry> {
    let version = '';
    try {
        version = await masterVersion(server);
    } catch {
        /* 版本号拿不到时仍按 TTL 构建（键带空标记） */
    }
    const key = `${server}|${version}`;
    const hit = overlayCache.get(key);
    if (hit && Date.now() - hit.at < OVERLAY_TTL_MS) return hit;
    const running = overlayInflight.get(key);
    if (running) return running;
    const task = (async () => {
        const overlay = await buildDeckMasterOverlay(server, version);
        const payload = await buildCompressedPayload(JSON.stringify(overlay));
        const entry: OverlayEntry = { at: Date.now(), payload, overlay };
        const cacheKey = `${server}|${version}`;
        overlayCache.delete(cacheKey);
        overlayCache.set(cacheKey, entry);
        while (overlayCache.size > OVERLAY_CACHE_MAX) {
            const oldest = overlayCache.keys().next().value;
            if (oldest === undefined || oldest === cacheKey) break;
            overlayCache.delete(oldest);
        }
        return entry;
    })().finally(() => overlayInflight.delete(key));
    overlayInflight.set(key, task);
    return task;
}

export async function getDeckMasterOverlay(server: Server): Promise<DeckMasterOverlay> {
    return (await overlayEntry(server)).overlay;
}

/** 路由用：同一版本的序列化与压缩只做一次 */
export async function getDeckMasterOverlayResponse(server: Server): Promise<CompressedPayload> {
    return (await overlayEntry(server)).payload;
}
