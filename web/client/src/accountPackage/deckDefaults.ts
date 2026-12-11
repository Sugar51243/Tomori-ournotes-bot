/**
 * 组卡器与本地历史的共用默认值。
 *
 * 这些字面量以前散在 DeckBuilder 的初始化、历史去重键、旧记录回填里；集中到一处后，
 * 调整默认值不会漏掉某一处。**旧记录缺省语义不能改**：它们代表当时实际使用的口径。
 */

/** 搜索方案缺省：方案4（基准取序，bot 同款口径） */
export const DEFAULT_SCHEME = 4;

/** 方案4 的五槽技能基准（%）：默认全 +60% */
export const DEFAULT_SKILL_PERCENT = [60, 60, 60, 60, 60] as const;

/** 判定比率：默认 AP（100% PERFECT） */
export const DEFAULT_JUDGEMENT = [100, 0, 0, 0] as const;

/** 网页组卡器的默认搜索难度：HD + EX */
export const DEFAULT_SEARCH_DIFFICULTIES = [2, 3] as const;

/** 引入搜索难度参数之前的旧结果 = 四难度全算 */
export const LEGACY_SEARCH_DIFFICULTIES = [0, 1, 2, 3] as const;
