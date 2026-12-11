/**
 * 组卡器共用的展示标签。
 *
 * 数字难度（0..3）在算法、组件、出图里都要翻译成短名（EZ/NM/HD/EX）或长名
 * （EASY/NORMAL/HARD/EXPERT），以前散落在多个文件里各写一份。这里只放**纯常量与纯函数**，
 * 不依赖 Vue / DOM / 其它 accountPackage 模块，避免循环引用。
 */

export const DIFFICULTY_SHORT = ['EZ', 'NM', 'HD', 'EX'] as const;
export const DIFFICULTY_LONG = ['EASY', 'NORMAL', 'HARD', 'EXPERT'] as const;

export interface DifficultyOption {
    value: number;
    label: string;
}

/** 勾选框/下拉框用的选项（顺序固定 EZ → EX） */
export const DIFFICULTY_OPTIONS: DifficultyOption[] = DIFFICULTY_SHORT.map((label, value) => ({ value, label }));

export function difficultyShortLabel(difficulty: number): string {
    return DIFFICULTY_SHORT[difficulty] ?? String(difficulty);
}

export function difficultyLongLabel(difficulty: number): string {
    return DIFFICULTY_LONG[difficulty] ?? '?';
}

/**
 * 规范化搜索难度：去重、只留 0..3，并按 `order` 排序。
 * 不传/全非法时返回空数组 —— 调用方据此决定「没有可选难度」的提示。
 */
export function normalizeDifficulties(ids: readonly number[], order: 'asc' | 'desc' = 'asc'): number[] {
    const valid = [...new Set(ids.filter(d => Number.isInteger(d) && d >= 0 && d <= 3))];
    valid.sort((a, b) => (order === 'desc' ? b - a : a - b));
    return valid;
}

export type GameMode = 'normal' | 'free' | 'challenge' | 'challengeScore';

/** 模式名（组卡器界面、历史记录、出图表头共用同一份文案） */
export const MODE_LABELS: Record<GameMode, string> = {
    normal: '普通',
    free: '活动·自由live',
    challenge: '活动·挑战live',
    challengeScore: '挑战·最大出分',
};
