/**
 * 逐键计分套件的数据形状（移植自 web/client/src/api/gameAccount.ts）。
 *
 * 由网页平台的 `/api/game-accounts/live-score-kit` 下发（web 服务端从游戏 master 表裁出），
 * bot 侧只消费、不自行维护规则表 —— 这样两边的计分规则是**同一份**。
 */

/** 技能效果行（MasterLiveSkillEffect / MasterSupportSkillEffect / MasterLeaderSkillEffect 同构） */
export interface LiveSkillEffectRow {
    level: number;
    type: number;
    value: number;
    seconds: number;
    conditionGroup: number;
    triggerGroup: number;
    cumulativeId: number;
    targetIds: number[];
}

/** 技能目标选择器（MasterSkillTarget） */
export interface LiveTargetRow {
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

/** 条件行（MasterSkillCondition） */
export interface LiveConditionRow {
    type: number;
    targetIds: number[];
    values: number[];
    positive: boolean;
}

/** 累计型条件（MasterSkillCumulativeCondition） */
export interface LiveCumulativeRow {
    type: number;
    targetIds: number[];
    cap: number;
}

/** 逐键计分规则（服务端从 master 表裁出来的常数与技能目录） */
export interface LiveScoreRules {
    /** 上游版本标记 */
    v: string;
    /** 音符分调整系数（note_score_adjustment_factor） */
    adjustment: number;
    /** 满血基准（life_base；本模式恒满血，只用它判 LIFE 条件） */
    lifeBase: number;
    /** op → 权重百分数 */
    notePercent: Record<string, number>;
    /** scoreType（1 Just … 6 Miss）→ 判定百分数 */
    judgePercent: Record<string, number>;
    /** [需要的 combo 数, 累计加成系数]，升序（type 0） */
    combo: Array<[number, number]>;
    liveSkills: Record<string, LiveSkillEffectRow[]>;
    supportSkills: Record<string, LiveSkillEffectRow[]>;
    leaderSkills: Record<string, LiveSkillEffectRow[]>;
    /** 留影卡 id → [支援技能1, 支援技能2] */
    supportSkillIds: Record<string, [number, number]>;
    /** 成员卡 id → 激奏技能 id（扩展目标匹配用） */
    gekisouSkillIds: Record<string, number>;
    liveSkillCategories: Record<string, number[]>;
    gekisouSkillCategories: Record<string, number[]>;
    gekisouMissionTypes: Record<string, number>;
    targets: Record<string, LiveTargetRow>;
    conditions: Record<string, LiveConditionRow>;
    /** 条件组 → 组内各「AND 集合」（外层 OR、内层 AND） */
    conditionSets: Record<string, number[][]>;
    cumulative: Record<string, LiveCumulativeRow>;
}

/** 一张谱面的逐键数据 */
export interface LiveChartData {
    /** 五个技能发动时刻（谱面 skill[] 的 timeMs） */
    skillTimesMs: number[];
    /** judged 音符 `[timeMs, op]`（含 combo 音符；未判定的音符已剔除） */
    notes: Array<[number, number]>;
    /** 定数（MasterLiveMusicScore.musicScoreLevel，等级系数用） */
    playLevel: number;
}

/** 逐键计分套件：规则 + 本次请求的试炼/挑战曲谱面（键 `<musicId>|<难度下标>`） */
export interface LiveScoreKitPayload {
    v: string;
    rules: LiveScoreRules;
    charts: Record<string, LiveChartData>;
}
