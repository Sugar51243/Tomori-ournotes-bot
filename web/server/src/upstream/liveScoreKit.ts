import { gzipSync } from 'node:zlib';
import type { Server } from '../constants';
import { logger, describeError } from '../logger';
import { AppError } from '../http/errors';
import { loadMasterTable, masterVersion } from './masterData';
import { getChartNotes, type RawChart } from './chartSource';

/**
 * 挑战live「最大出分」用的**逐键计分套件**（规则 + 谱面）。
 *
 * 规则 = 游戏客户端单人 live 计分要用到的 master 表常量与目录（对照 haneoka 参考实现
 * engine/master.ts 的适配表名逐张取）：
 *   MasterLiveSettings（note_score_adjustment_factor / life_base）、MasterLiveNoteParameter、
 *   MasterLiveJudgementParameter、MasterLiveComboScoreBonus、MasterLiveSkillEffect、
 *   MasterSupportSkillEffect、MasterSupportCard（支援技能 id）、MasterMemberCard（激奏技能 id）、
 *   MasterLiveSkill / MasterGekisouSkill（技能类别与激奏任务，扩展目标匹配用）、
 *   MasterSkillTarget / MasterSkillCondition / MasterSkillConditionSet / MasterSkillCumulativeCondition、
 *   MasterLiveMusicScore（定数 playLevel）。
 *
 * 谱面 = 指定挑战曲的官方谱面（chartSource 取数，磁盘缓存复用编辑器的 chart-cache），
 * 裁成 judged 音符 `[timeMs, op]` + 技能发动时刻 + 定数。上游形态很大（最大 500KB+），
 * 裁剪后每张只有十几 KB。
 *
 * 口径（用户 2026-10-13 拍板）：单人 live —— 激奏 / JUST / luck / fever 一律不参与，
 * 所以套件里**不含**任何激奏相关表（MasterGekisouSkill 只取技能类别与任务号，供目标匹配）。
 */

export interface LiveSkillEffectRowPayload {
    level: number;
    type: number;
    value: number;
    seconds: number;
    conditionGroup: number;
    triggerGroup: number;
    cumulativeId: number;
    targetIds: number[];
}

export interface LiveTargetRowPayload {
    bandId: number;
    characterId: number;
    cardType: number;
    tagId: number;
    judgement: number;
    liveMusicType: number;
    gekisouMissionType: number;
    liveSkillCategories: number[];
    gekisouSkillCategories: number[];
}

export interface LiveConditionRowPayload {
    type: number;
    targetIds: number[];
    values: number[];
    positive: boolean;
}

export interface LiveCumulativeRowPayload {
    type: number;
    targetIds: number[];
    cap: number;
}

export interface LiveScoreRulesPayload {
    v: string;
    adjustment: number;
    lifeBase: number;
    notePercent: Record<string, number>;
    judgePercent: Record<string, number>;
    combo: Array<[number, number]>;
    liveSkills: Record<string, LiveSkillEffectRowPayload[]>;
    supportSkills: Record<string, LiveSkillEffectRowPayload[]>;
    /** 队长技能效果行（扩展口径要用累计条件 id；bundle 里的行没有这个字段） */
    leaderSkills: Record<string, LiveSkillEffectRowPayload[]>;
    supportSkillIds: Record<string, [number, number]>;
    gekisouSkillIds: Record<string, number>;
    liveSkillCategories: Record<string, number[]>;
    gekisouSkillCategories: Record<string, number[]>;
    gekisouMissionTypes: Record<string, number>;
    targets: Record<string, LiveTargetRowPayload>;
    conditions: Record<string, LiveConditionRowPayload>;
    conditionSets: Record<string, number[][]>;
    cumulative: Record<string, LiveCumulativeRowPayload>;
}

/** 一张谱面的逐键数据（judged 音符按谱面顺序） */
export interface LiveChartDataPayload {
    skillTimesMs: number[];
    notes: Array<[number, number]>;
    playLevel: number;
}

export interface LiveScoreKitPayload {
    v: string;
    rules: LiveScoreRulesPayload;
    charts: Record<string, LiveChartDataPayload>;
}

const num = (v: unknown, fallback = 0): number => {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
};
const numArray = (v: unknown): number[] => (Array.isArray(v) ? v.map(x => num(x, 0)) : []);

/** 上游表字段名大小写不统一（历史遗留），取值时给几个别名 */
const pick = (row: Record<string, unknown>, ...keys: string[]): unknown => {
    for (const key of keys) if (key in row) return row[key];
    return undefined;
};

/** 技能效果行 → 裁剪形状（MasterLiveSkillEffect / MasterSupportSkillEffect 同构） */
function skillEffectRow(row: Record<string, unknown>): LiveSkillEffectRowPayload {
    return {
        level: num(row.level),
        type: num(row.skillEffectType),
        value: num(row.effectValue),
        seconds: num(row.activationTimeSecond),
        conditionGroup: num(pick(row, 'skillConditionGroup', 'conditionGroup')),
        triggerGroup: num(pick(row, 'skillTriggerConditionGroup', 'triggerConditionGroup')),
        cumulativeId: num(pick(row, 'skillCumulativeConditionID', 'cumulativeConditionId')),
        targetIds: numArray(pick(row, 'skillTargetIDs', 'targetIds')),
    };
}

/** 把效果行按技能 id 分组（同一 id 的多个等级都在） */
function groupSkills(rows: Record<string, unknown>[], idKey: string): Record<string, LiveSkillEffectRowPayload[]> {
    const out: Record<string, LiveSkillEffectRowPayload[]> = {};
    for (const row of rows) {
        const id = num(pick(row, idKey));
        (out[String(id)] ??= []).push(skillEffectRow(row));
    }
    return out;
}

// ---------------------------------------------------------------- 规则（按服 + master 版本缓存）

const RULES_TTL_MS = 6 * 60 * 60 * 1000;
const rulesCache = new Map<string, { at: number; rules: LiveScoreRulesPayload }>();

/** combo 表：type 0 的 [需要的 combo 数, 累计系数]（f32 累计，与参考实现 comboTable 一致） */
function comboTable(rows: Record<string, unknown>[]): Array<[number, number]> {
    const byType = new Map<number, Array<[number, number]>>();
    for (const row of rows) {
        const type = num(row.comboBonusType);
        const list = byType.get(type) ?? [];
        list.push([num(row.requiredComboCount), num(row.bonusFactor)]);
        byType.set(type, list);
    }
    const items = (byType.get(0) ?? []).sort((a, b) => a[0] - b[0]);
    let sum = 0;
    return items.map(([required, factor]) => [required, (sum = Math.fround(sum + Math.fround(factor)))]);
}

async function buildRules(server: Server): Promise<LiveScoreRulesPayload> {
    const [
        settings,
        noteParameters,
        judgementParameters,
        comboBonuses,
        liveEffects,
        supportEffects,
        leaderEffects,
        supportCards,
        memberCards,
        liveSkills,
        gekisouSkills,
        targets,
        conditions,
        conditionSets,
        cumulative,
    ] = await Promise.all([
        loadMasterTable(server, 'MasterLiveSettings'),
        loadMasterTable(server, 'MasterLiveNoteParameter'),
        loadMasterTable(server, 'MasterLiveJudgementParameter'),
        loadMasterTable(server, 'MasterLiveComboScoreBonus'),
        loadMasterTable(server, 'MasterLiveSkillEffect'),
        loadMasterTable(server, 'MasterSupportSkillEffect'),
        loadMasterTable(server, 'MasterLeaderSkillEffect'),
        loadMasterTable(server, 'MasterSupportCard'),
        loadMasterTable(server, 'MasterMemberCard'),
        loadMasterTable(server, 'MasterLiveSkill'),
        loadMasterTable(server, 'MasterGekisouSkill'),
        loadMasterTable(server, 'MasterSkillTarget'),
        loadMasterTable(server, 'MasterSkillCondition'),
        loadMasterTable(server, 'MasterSkillConditionSet'),
        loadMasterTable(server, 'MasterSkillCumulativeCondition'),
    ]);

    // MasterLiveSettings：key → value（数值型的才收；"0:00" 之类非数值设置忽略）
    const settingOf = new Map<string, number>();
    for (const row of settings) {
        const key = String(row.key ?? '');
        const value = Number(row.value);
        if (key && Number.isFinite(value)) settingOf.set(key, value);
    }

    // 音符权重：op → percent
    const notePercent: Record<string, number> = {};
    for (const row of noteParameters) notePercent[String(num(row.noteOperateType))] = num(row.scorePercent);

    // 判定权重：scoreType（1 Just … 6 Miss）= 7 − noteSimulateJudgement（8 Excellent 不是计分型）
    const judgePercent: Record<string, number> = {};
    for (const row of judgementParameters) {
        const simulate = num(row.noteSimulateJudgement, -1);
        if (simulate >= 1 && simulate <= 6) judgePercent[String(7 - simulate)] = num(row.scorePercent);
    }

    // 技能目标：id → 选择器
    const targetRows: Record<string, LiveTargetRowPayload> = {};
    for (const row of targets) {
        targetRows[String(num(row.id))] = {
            bandId: num(pick(row, 'bandID', 'bandId')),
            characterId: num(pick(row, 'characterID', 'characterId')),
            cardType: num(row.cardType),
            tagId: num(pick(row, 'tagID', 'tagId')),
            judgement: num(row.judgement, -1),
            liveMusicType: num(row.liveMusicType),
            gekisouMissionType: num(row.gekisouMissionType),
            liveSkillCategories: numArray(row.liveSkillCategories),
            gekisouSkillCategories: numArray(row.gekisouSkillCategories),
        };
    }

    // 条件与条件组：组 → 多个「AND 集合」（同组多行累积，与参考实现一致）
    const conditionRows: Record<string, LiveConditionRowPayload> = {};
    for (const row of conditions) {
        conditionRows[String(num(row.id))] = {
            type: num(row.conditionType),
            targetIds: numArray(pick(row, 'conditionTargetIDs', 'conditionTargetIds')),
            values: numArray(row.conditionValues),
            positive: row.isPositive !== false,
        };
    }
    const conditionSetRows: Record<string, number[][]> = {};
    for (const row of conditionSets) {
        const group = String(num(row.group));
        (conditionSetRows[group] ??= []).push(numArray(row.conditionIds));
    }

    const cumulativeRows: Record<string, LiveCumulativeRowPayload> = {};
    for (const row of cumulative) {
        cumulativeRows[String(num(row.id))] = {
            type: num(pick(row, 'skillCumulativeConditionType', 'conditionType')),
            targetIds: numArray(pick(row, 'conditionTargetIDs', 'conditionTargetIds')),
            cap: num(pick(row, 'maxCumulativeCount', 'cap')),
        };
    }

    // 留影卡 → 支援技能 id（注意是小写 d 的 SkillId01）
    const supportSkillIds: Record<string, [number, number]> = {};
    for (const row of supportCards) {
        supportSkillIds[String(num(row.id))] = [
            num(pick(row, 'supportSkillId01', 'supportSkillID01')),
            num(pick(row, 'supportSkillId02', 'supportSkillID02')),
        ];
    }

    // 成员卡 → 激奏技能 id（扩展目标匹配：技能类别 / 激奏任务）
    const gekisouSkillIds: Record<string, number> = {};
    for (const row of memberCards) gekisouSkillIds[String(num(row.id))] = num(pick(row, 'gekisouSkillID', 'gekisouSkillId'));

    const liveSkillCategories: Record<string, number[]> = {};
    for (const row of liveSkills) liveSkillCategories[String(num(row.id))] = numArray(row.skillCategories);
    const gekisouSkillCategories: Record<string, number[]> = {};
    const gekisouMissionTypes: Record<string, number> = {};
    for (const row of gekisouSkills) {
        const id = String(num(row.id));
        gekisouSkillCategories[id] = numArray(row.skillCategories);
        gekisouMissionTypes[id] = num(row.gekisouMissionType);
    }

    return {
        v: await masterVersion(server),
        adjustment: settingOf.get('note_score_adjustment_factor') ?? 3,
        lifeBase: settingOf.get('life_base') ?? 1000,
        notePercent,
        judgePercent,
        combo: comboTable(comboBonuses),
        liveSkills: groupSkills(liveEffects, 'liveSkillID'),
        supportSkills: groupSkills(supportEffects, 'supportSkillID'),
        leaderSkills: groupSkills(leaderEffects, 'leaderSkillID'),
        supportSkillIds,
        gekisouSkillIds,
        liveSkillCategories,
        gekisouSkillCategories,
        gekisouMissionTypes,
        targets: targetRows,
        conditions: conditionRows,
        conditionSets: conditionSetRows,
        cumulative: cumulativeRows,
    };
}

const rulesInflight = new Map<Server, Promise<LiveScoreRulesPayload>>();

export async function getLiveScoreRules(server: Server): Promise<LiveScoreRulesPayload> {
    const key = server;
    const version = await masterVersion(server).catch(() => '');
    const hit = rulesCache.get(key);
    if (hit && hit.rules.v === version && Date.now() - hit.at < RULES_TTL_MS) return hit.rules;
    const running = rulesInflight.get(key);
    if (running) return running;
    const task = (async () => {
        const rules = await buildRules(server);
        rulesCache.set(key, { at: Date.now(), rules });
        return rules;
    })().finally(() => rulesInflight.delete(key));
    rulesInflight.set(key, task);
    return task;
}

// ---------------------------------------------------------------- 谱面（裁剪 + 缓存）

const CHART_TTL_MS = 6 * 60 * 60 * 1000;
const CHART_DATA_CACHE_MAX = 1024;
const chartDataCache = new Map<string, { at: number; data: LiveChartDataPayload }>();
const chartDataInflight = new Map<string, Promise<LiveChartDataPayload>>();

function trimChart(raw: RawChart, playLevel: number): LiveChartDataPayload {
    return { skillTimesMs: skillTimesOf(raw), notes: notesForScoring(raw), playLevel };
}

/** 定数：MasterLiveMusicScore 的 musicScoreLevel（scoreId = musicId×100 + 难度） */
async function playLevels(server: Server): Promise<Map<string, number>> {
    const rows = await loadMasterTable(server, 'MasterLiveMusicScore');
    const out = new Map<string, number>();
    for (const row of rows) {
        const id = num(row.id);
        if (id < 0) continue;
        const musicId = Math.floor(id / 100);
        const difficulty = id % 100;
        out.set(`${musicId}|${difficulty}`, num(row.musicScoreLevel));
    }
    return out;
}

const DIFFICULTY_KEYS = ['easy', 'normal', 'hard', 'expert'] as const;

/** 四难度下标（EZ/NM/HD/EX）—— 「最大出分」逐（歌 × 难度）各求一次最优队，默认全给 */
export const ALL_DIFFICULTIES = [0, 1, 2, 3] as const;

/**
 * 谱面 → 参与算分的音符 `[timeMs, op]`（**按时间稳定排序**）。
 *
 * 两条口径（`web/scripts/_check-max-score.ts` 全部 352 张谱面实测：零技能总分与窗口权重回放
 * 在 350 张上 0 误差，别凭直觉改回去）：
 *  - **判定音符只认资产自己的 `judgement` 布尔**（ComboSkip/op121、Hidden/op122 都是 false，
 *    全库 1851 个 op121 里上游只把 100032 的两张算成 combo 音符 —— 那是 chart-site 资产与上游
 *    .bytes 转换管线的固有差异，我们按资产自述口径走，那两张记为已知偏差 ~0.04%）；
 *  - **按 timeMs 稳定排序**：谱面资产是乐谱序（tick 序），变速小节边界上会出现 1ms 级倒序；
 *    上游的运行期谱面按时间排序（参考实现 runtime-chart.ts 同款），二分与 combo 都以此为前提。
 */
export function notesForScoring(raw: RawChart): Array<[number, number]> {
    const out: Array<[number, number]> = [];
    for (const note of raw.notes) {
        if (!note || note.judgement !== true) continue;
        out.push([num(note.timeMs), num(note.op)]);
    }
    // 稳定排序：同刻音符保持乐谱序（combo 共享语义依赖它）
    return out
        .map((note, index) => ({ note, index }))
        .sort((a, b) => a.note[0] - b.note[0] || a.index - b.index)
        .map(({ note }) => note);
}

/** 谱面 → 五个技能发动时刻（谱面 `skill[]` 的 timeMs） */
export function skillTimesOf(raw: RawChart): number[] {
    const skillRaw = (raw as { skill?: unknown }).skill;
    return (Array.isArray(skillRaw) ? skillRaw : [])
        .map(item => num((item as Record<string, unknown>)?.timeMs, -1))
        .filter(t => t >= 0);
}

/**
 * 组装套件：规则 + 指定挑战曲 × 指定难度的逐键谱面（默认四难度全给 —— 「最大出分」逐
 * （歌 × 难度）各求一次最优队）。某张谱面拿不到时**不带它**（调用方按「该张不出行」处理），
 * 整个请求不失败。
 */
export async function loadLiveScoreKit(
    server: Server,
    difficulties: readonly number[],
    musicIds: number[]
): Promise<LiveScoreKitPayload> {
    const wanted = difficulties.filter(d => !!DIFFICULTY_KEYS[d]);
    if (!wanted.length) throw AppError.validation('difficulties 里没有合法难度（0=EZ…3=EX）');
    const rules = await getLiveScoreRules(server);
    const levels = await playLevels(server);
    const charts: Record<string, LiveChartDataPayload> = {};
    // 各（歌 × 难度）并行取数：冷缓存时要逐张拉上游谱面，串行 12 张会等好几秒
    const tasks: Array<Promise<void>> = [];
    for (const musicId of musicIds) {
        if (!Number.isFinite(musicId) || musicId <= 0) continue;
        for (const difficulty of wanted) {
            const key = `${musicId}|${difficulty}`;
            // playLevel 来自该服的主数据，缓存键必须带 server + 版本；
            // 谱面本体虽然跨服相同，但定数不同，混用会让别的服拿到错的等级系数。
            const cacheKey = `${server}|${rules.v}|${key}`;
            const hit = chartDataCache.get(cacheKey);
            if (hit && Date.now() - hit.at < CHART_TTL_MS) {
                chartDataCache.delete(cacheKey);
                chartDataCache.set(cacheKey, hit);
                charts[key] = hit.data;
                continue;
            }
            let loading = chartDataInflight.get(cacheKey);
            if (!loading) {
                loading = (async () => {
                    const raw = await getChartNotes(musicId, DIFFICULTY_KEYS[difficulty]);
                    const data = trimChart(raw, levels.get(key) ?? 0);
                    chartDataCache.delete(cacheKey);
                    chartDataCache.set(cacheKey, { at: Date.now(), data });
                    while (chartDataCache.size > CHART_DATA_CACHE_MAX) {
                        const oldest = chartDataCache.keys().next().value;
                        if (oldest === undefined || oldest === cacheKey) break;
                        chartDataCache.delete(oldest);
                    }
                    return data;
                })().finally(() => chartDataInflight.delete(cacheKey));
                chartDataInflight.set(cacheKey, loading);
            }
            tasks.push(
                loading
                    .then(data => {
                        charts[key] = data;
                    })
                    .catch(e => {
                        // 单张失败不影响其它：日志记一笔，调用方看 charts 里缺了谁
                        logger('livescore', `谱面取数失败 ${key}: ${describeError(e)}`, 'warn');
                    })
            );
        }
    }
    await Promise.all(tasks);
    return { v: rules.v, rules, charts };
}

// ---------------------------------------------------------------- HTTP 响应体（带 gzip）

interface KitResponse {
    version: string;
    json: Buffer;
    gzip: Buffer;
}

interface KitResponseEntry {
    at: number;
    value: KitResponse;
    bytes: number;
}
const responseCache = new Map<string, KitResponseEntry>();
const responseInflight = new Map<string, Promise<KitResponse>>();
const RESPONSE_TTL_MS = 10 * 60 * 1000;
const RESPONSE_CACHE_MAX = 32;
const RESPONSE_CACHE_MAX_BYTES = 32 * 1024 * 1024;
let responseCacheBytes = 0;

/**
 * 路由用的响应体：**统一信封包好再压缩**（与 masterBundleResponse 同款）——
 * 这台服务器没有全局 compression 中间件，不手动 gzip 的话 ~330KB 会原样出去。
 * 缓存键含曲子集合与 master 版本；TTL 只是兜底，版本一变就会重建。
 */
export async function liveScoreKitResponse(
    server: Server,
    difficulties: readonly number[],
    musicIds: number[]
): Promise<KitResponse> {
    const payload = await loadLiveScoreKit(server, difficulties, musicIds);
    const key = `${server}|${[...difficulties].sort((a, b) => a - b).join('.')}|${[...musicIds].sort((a, b) => a - b).join(',')}`;
    const hit = responseCache.get(key);
    if (hit && hit.value.version === payload.v && Date.now() - hit.at < RESPONSE_TTL_MS) return hit.value;
    const running = responseInflight.get(key);
    if (running) return running;
    const task = (async () => {
        const json = JSON.stringify({ ok: true, data: payload });
        const jsonBuf = Buffer.from(json, 'utf8');
        const value: KitResponse = { version: payload.v, json: jsonBuf, gzip: gzipSync(jsonBuf) };
        const prev = responseCache.get(key);
        if (prev) {
            responseCacheBytes -= prev.bytes;
            responseCache.delete(key);
        }
        const entry: KitResponseEntry = { at: Date.now(), value, bytes: jsonBuf.length };
        responseCache.set(key, entry);
        responseCacheBytes += entry.bytes;
        while (
            (responseCache.size > RESPONSE_CACHE_MAX || responseCacheBytes > RESPONSE_CACHE_MAX_BYTES) &&
            responseCache.size > 0
        ) {
            const oldest = responseCache.keys().next().value;
            if (oldest === undefined || oldest === key) break;
            const dropped = responseCache.get(oldest);
            if (dropped) responseCacheBytes -= dropped.bytes;
            responseCache.delete(oldest);
        }
        return value;
    })().finally(() => responseInflight.delete(key));
    responseInflight.set(key, task);
    return task;
}
