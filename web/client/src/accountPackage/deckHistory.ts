import { ref } from 'vue';
import type { ServerKey } from '@/types/api';
import type { DeckPrecision } from './deck';
import { DEFAULT_JUDGEMENT, DEFAULT_SCHEME, DEFAULT_SKILL_PERCENT, LEGACY_SEARCH_DIFFICULTIES } from './deckDefaults';
import type { DeckScheme, OptimizeResult } from './optimize';

/**
 * 组卡器「本机保存的结果」。
 *
 * 从 DeckBuilder 组件里拆出来做成模块级状态：组卡计算已经放到 Web Worker 里后台跑，
 * 用户可以在计算期间切去别的页面 —— 算完时组件可能已经卸载，但结果仍要写进历史，
 * 回来就能在列表里看到。模块级的 `deckHistory` ref 也让所有挂载的组件共享同一份列表。
 */

export type SavedRunMode = 'normal' | 'free' | 'challenge' | 'challengeScore';

export interface SavedRun {
    id: string;
    savedAt: number;
    recordId: number;
    recordLabel: string;
    server: ServerKey;
    mode: SavedRunMode;
    precision: DeckPrecision;
    /** 搜索方案（0~5）；旧记录没有这个字段时按方案4 处理 */
    scheme: DeckScheme;
    /** 方案4 的技能基准手填值（%）；旧记录缺省按全 60 */
    skillPercent?: number[];
    tgwRank: number;
    /** 参与搜索的谱面难度；旧记录没有这个字段 = 当时的四难度全算 */
    difficulties?: number[];
    /** 判定比率 P/G/O/M（%）；旧记录缺省 = AP（100/0/0/0），恰好等于旧结果的实际口径 */
    judgement?: number[];
    /** 自由live 消耗档（火）；旧记录缺省 0（×1） */
    liveFire?: number;
    /** 挑战live 消耗档（CP）；旧记录缺省 200（×1） */
    challengeCp?: number;
    /** 挑战榜收益口径；旧记录缺省 'hour'（效率）—— 同样是旧结果的实际口径 */
    challengeBasis?: 'hour' | 'play';
    eventName?: string;
    result: OptimizeResult;
}

export interface DeckHistoryInput {
    recordId: number;
    recordLabel: string;
    server: ServerKey;
    eventName?: string;
    mode: SavedRunMode;
    precision: DeckPrecision;
    scheme: DeckScheme;
    skillPercent: number[];
    tgwRank: number;
    judgement: number[];
    liveFire: number;
    challengeCp: number;
    challengeBasis: 'hour' | 'play';
    difficulties: number[];
    result: OptimizeResult;
}

// v2：方案按精准度重编号（最准为 0）——旧条目的编号含义不同，升版直接丢弃，避免载入错方案
// v3：再整理一次编号（0 全曲+实际基准 / 1 暴力枚举 / 2 均值基准取序 / 3 曲长前50 / 4 基准取序 / 5 队伍反采）
const HISTORY_KEY = 'tomori.deckHistory.v3';
/** 最多留几份（结果 JSON 不小，别把浏览器配额塞满） */
const HISTORY_MAX = 8;

export const deckHistory = ref<SavedRun[]>([]);
export const deckHistoryNote = ref('');

let loaded = false;

export function readDeckHistory(): SavedRun[] {
    try {
        const raw = localStorage.getItem(HISTORY_KEY);
        return raw ? (JSON.parse(raw) as SavedRun[]) : [];
    } catch {
        return [];
    }
}

/** 进入组卡页时读一次本地历史（多次调用只读一次） */
export function ensureDeckHistoryLoaded(): void {
    if (loaded) return;
    loaded = true;
    deckHistory.value = readDeckHistory();
}

function writeDeckHistory(list: SavedRun[]): void {
    // 配额满了就丢最旧的再试（隐私模式下写不进去则提示，不影响本次结果）
    const attempt = [...list];
    for (;;) {
        try {
            localStorage.setItem(HISTORY_KEY, JSON.stringify(attempt));
            deckHistory.value = attempt;
            deckHistoryNote.value = '';
            return;
        } catch {
            if (attempt.length <= 1) {
                deckHistoryNote.value = '浏览器本地存储写不进去（可能是无痕模式），这次结果没能保存。';
                return;
            }
            attempt.pop();
        }
    }
}

/** 写入一条结果；同一账号 + 同一套参数只留最新一份 */
export function pushDeckHistory(input: DeckHistoryInput): void {
    const entry: SavedRun = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        savedAt: Date.now(),
        ...input,
    };
    // 同一账号 + 同一套参数只留最新一份；旧记录没有新字段 → 按各自的缺省（= 旧结果的实际口径）补
    const rest = readDeckHistory().filter(
        h =>
            !(
                h.recordId === entry.recordId &&
                h.mode === entry.mode &&
                h.precision === entry.precision &&
                (h.scheme ?? DEFAULT_SCHEME) === entry.scheme &&
                (h.skillPercent ?? DEFAULT_SKILL_PERCENT).join() === (entry.skillPercent ?? DEFAULT_SKILL_PERCENT).join() &&
                h.tgwRank === entry.tgwRank &&
                h.server === entry.server &&
                (h.judgement ?? DEFAULT_JUDGEMENT).join() === (entry.judgement ?? DEFAULT_JUDGEMENT).join() &&
                (h.liveFire ?? 0) === entry.liveFire &&
                (h.challengeCp ?? 200) === entry.challengeCp &&
                (h.challengeBasis ?? 'hour') === entry.challengeBasis &&
                // 旧记录没有难度字段 = 当时的四难度全算
                (h.difficulties ?? LEGACY_SEARCH_DIFFICULTIES).join() ===
                    (entry.difficulties ?? LEGACY_SEARCH_DIFFICULTIES).join()
            )
    );
    writeDeckHistory([entry, ...rest].slice(0, HISTORY_MAX));
}

export function removeDeckHistoryEntry(id: string): void {
    writeDeckHistory(readDeckHistory().filter(h => h.id !== id));
}
