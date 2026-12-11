/**
 * Sonolus 引擎兼容性规则 —— **单一事实源**。
 *
 * 目标引擎是 `haneoka-gakuen/sonolus-our-notes`（原生 Our Notes 引擎）。它的音符原型在
 * `web/server/src/sonolus/chartToLevelData.ts` 里按 **operateType（= 我们的 `op`）** 选定，
 * 原型再决定「计不计连击」。和上一代引擎（dayla-rush+）比，它把当时表达不了的写法都表达了：
 * 滑条头划键（op41）、引导线里的判定点（op101/102）、计连击的路径点（op120）现在都是一一对应的
 * 原型，所以这张表里**没有 unsupported 项**了，剩下的是结构性检查与「连击口径」的一致性检查。
 *
 * 本文件被服务端（出口拦截 + 给作者的检查接口）复用；客户端不重复这张表，
 * 走 `GET /api/charts/custom/:id/sonolus-check`。
 */

export type CompatLevel = 'ok' | 'lossy' | 'unsupported';

export interface CompatIssue {
    level: 'error' | 'warn';
    message: string;
    noteIds?: number[];
}

export interface OpSupport {
    level: CompatLevel;
    /** 映射成什么（给作者看的解释） */
    how: string;
    /** 有问题时的说明 */
    note?: string;
}

/**
 * 逐 op 的支持度。`ok` = 语义一一对应；`lossy` = 能跑但与游戏观感有出入；
 * `unsupported` = 引擎表达不了，必须拦。
 *
 * 同时给出「这个 op 在新引擎里计不计连击」（`judged`），供下面的一致性检查用 ——
 * 引擎不看谱面的 `judgement` 字段，两者不符就会掉连击或者多算。
 */
const OP_TABLE: Record<number, OpSupport & { judged: boolean }> = {
    // ---- 判定音符 ----
    1: { level: 'ok', judged: true, how: 'NormalTapNote' },
    40: { level: 'ok', judged: true, how: 'NormalFlickNote（带方向）' },
    // ---- 滑条 ----
    20: { level: 'ok', judged: true, how: 'NormalSlideStartNote' },
    41: { level: 'ok', judged: true, how: 'NormalFlickNote（长条头·划）' },
    21: { level: 'ok', judged: true, how: 'NormalSlideTickNote' },
    22: { level: 'ok', judged: true, how: 'NormalSlideEndNote' },
    42: { level: 'ok', judged: true, how: 'NormalSlideEndFlickNote' },
    // ---- 轨迹 ----
    60: { level: 'ok', judged: true, how: 'NormalTraceNote' },
    61: { level: 'ok', judged: true, how: 'NormalSlideTraceNote' },
    62: { level: 'ok', judged: true, how: 'NormalSlideEndTraceNote' },
    63: { level: 'ok', judged: true, how: 'NormalSlideTraceNote（中继轨迹）' },
    // ---- 辅助 ----
    80: { level: 'ok', judged: false, how: '隐藏头（IgnoredSlideTickNote）' },
    82: { level: 'ok', judged: false, how: '隐藏尾（IgnoredSlideTickNote）' },
    100: { level: 'ok', judged: false, how: '轨迹头' },
    101: {
        level: 'ok',
        judged: true,
        how: '轨迹单键（NormalTapNote：判定但不显示）',
        note: 'op101 在游戏里"判定但不显示"，新引擎正好有这个形态（不可见的判定点）',
    },
    102: { level: 'ok', judged: true, how: '轨迹头·划（NormalFlickNote）' },
    103: { level: 'ok', judged: false, how: '轨迹尾' },
    104: { level: 'ok', judged: true, how: '轨迹头·连线（NormalSlideTraceNote）' },
    105: { level: 'ok', judged: true, how: '轨迹尾·连线（NormalSlideEndTraceNote）' },
    // ---- 路径点 ----
    120: {
        level: 'ok',
        judged: true,
        how: '路径点（HiddenSlideTickNote：计连击但不显示）',
        note: 'op120 在游戏里不画判定点但计连击，新引擎的隐藏路径点就是这样',
    },
    121: { level: 'ok', judged: false, how: '跳过点（IgnoredSlideTickNote）' },
    122: { level: 'ok', judged: false, how: '辅助点（IgnoredSlideTickNote）' },
};

/** 逐 op 的支持度（对外只暴露 level/how/note，`judged` 是内部口径） */
export const OP_SUPPORT: Record<number, OpSupport> = OP_TABLE;

/**
 * 这个 op 在引擎里计不计连击 —— **转换器选原型时的依据**（单一事实源，别在别处再写一张表）。
 * 引擎按 archetype 判定，谱面的 `judgement` 字段它不看。
 */
export function isJudgedOp(op: number): boolean {
    return OP_TABLE[op]?.judged ?? true;
}

/** 首点落在这一族 = 轨迹线（引擎把整条按"不判定"处理，只额外生成下面那几个判定点） */
export const GUIDE_LINE_OPS = new Set([100, 101, 102, 103, 104, 105]);

/** 轨迹线里**引擎仍会生成判定点**的 op（其余一律 IgnoredSlideTickNote） */
const GUIDE_LINE_KEEPS_JUDGMENT = new Set([101, 102, 104, 105, 63]);

/** 谱面级/结构性的兼容性检查（与具体 op 无关的那些） */
export interface ChartLike {
    laneCount?: number;
    notes?: Array<Record<string, unknown>>;
    lines?: Array<{ lineId: number; noteIds: number[]; comboIds: number[] }>;
}

export interface CompatResult {
    playable: boolean;
    issues: CompatIssue[];
}

/**
 * 检查一张谱面能不能在 Sonolus 引擎里跑。
 * - `playable=false` → 不上架（有引擎不认识的 op，或结构上转换不了）
 * - `level:'warn'` 的问题只提示，不影响上架
 */
export function checkChart(chart: ChartLike): CompatResult {
    const issues: CompatIssue[] = [];
    const notes = chart.notes ?? [];

    if (!notes.length) {
        issues.push({ level: 'error', message: '谱面是空的，Sonolus 里没法玩' });
        return { playable: false, issues };
    }

    // ---- 1. 逐 op 的支持度 ----
    const unsupported = new Map<number, number[]>();
    const lossy = new Map<number, number[]>();
    for (const n of notes) {
        const op = Number(n.op);
        const support = OP_SUPPORT[op];
        if (!support) {
            const list = unsupported.get(op) ?? [];
            list.push(Number(n.id));
            unsupported.set(op, list);
            continue;
        }
        if (support.level === 'unsupported') {
            const list = unsupported.get(op) ?? [];
            if (list.length < 50) list.push(Number(n.id));
            unsupported.set(op, list);
        } else if (support.level === 'lossy') {
            const list = lossy.get(op) ?? [];
            if (list.length < 50) list.push(Number(n.id));
            lossy.set(op, list);
        }
    }
    for (const [op, ids] of unsupported) {
        const support = OP_SUPPORT[op];
        issues.push({
            level: 'error',
            message: support
                ? `op${op}：${support.note ?? support.how}（${ids.length} 个）—— 该谱面不会出现在 Sonolus 里`
                : `op${op}：引擎不认识这个操作码（${ids.length} 个）—— 该谱面不会出现在 Sonolus 里`,
            noteIds: ids,
        });
    }
    for (const [op, ids] of lossy) {
        issues.push({
            level: 'warn',
            message: `op${op}：${OP_SUPPORT[op]?.note ?? '与游戏观感有出入'}（${ids.length} 个）`,
            noteIds: ids,
        });
    }

    // ---- 2. 连击口径：引擎按 archetype 判定，不看谱面的 `judgement` ----
    // 两者不符 = 连击数与游戏不一致（这是本模块唯一的硬指标），必须报出来。
    const mismatches = new Map<string, number[]>();
    for (const n of notes) {
        const op = Number(n.op);
        const judged = OP_TABLE[op]?.judged;
        if (judged === undefined) continue; // 不认识的 op 上面已经报过
        const declared = n.judgement !== false;
        if (declared === judged) continue;
        const key = `${op}:${declared ? 'declared' : 'silent'}`;
        const list = mismatches.get(key) ?? [];
        if (list.length < 50) list.push(Number(n.id));
        mismatches.set(key, list);
    }
    for (const [key, ids] of mismatches) {
        const [opText, kind] = key.split(':');
        const op = Number(opText);
        issues.push({
            level: 'warn',
            message:
                `op${op}：谱面标成${kind === 'declared' ? '计连击' : '不计连击'}，但引擎里这个写法` +
                `${OP_TABLE[op].judged ? '计连击' : '不计连击'}（${ids.length} 个）—— 连击数会与游戏不一致`,
            noteIds: ids,
        });
    }

    // ---- 3. 结构规则 ----
    const laneCount = Number(chart.laneCount ?? 0);
    if (laneCount && laneCount !== 24) {
        issues.push({
            level: 'warn',
            message: `轨道数 ${laneCount}：游戏与引擎的标准舞台是 24 轨，非 24 轨的谱面在 Sonolus 里位置可能不对`,
        });
    }

    for (const line of chart.lines ?? []) {
        const nodes = (line.noteIds ?? []).length;
        const combos = (line.comboIds ?? []).length;
        if (nodes < 2) {
            issues.push({
                level: 'warn',
                message: `长条线 #${line.lineId} 只有 ${nodes} 个节点：引擎里连不成长条，会被跳过`,
            });
        }
        if (nodes + combos > 2000) {
            issues.push({
                level: 'warn',
                message: `长条线 #${line.lineId} 有 ${nodes + combos} 个点：路径点过密，引擎可能吃不下（建议减少或调粗插值粒度）`,
            });
        }
    }

    // ---- 4. 引导线里会被降级的判定点 ----
    // 引擎的引导线整条按不判定处理，只有 101/102/104/105/63 会另外生成判定点。
    // 引导线里若混进别的计连击写法（op1/21/40…），那些连击在 Sonolus 里会丢。
    const byId = new Map<number, Record<string, unknown>>();
    for (const n of notes) byId.set(Number(n.id), n);
    for (const line of chart.lines ?? []) {
        const head = byId.get(Number((line.noteIds ?? [])[0]));
        if (!head || !GUIDE_LINE_OPS.has(Number(head.op))) continue;
        const demoted: number[] = [];
        for (const id of [...(line.noteIds ?? []).slice(1), ...(line.comboIds ?? [])]) {
            const n = byId.get(Number(id));
            if (!n || n.judgement === false) continue;
            if (GUIDE_LINE_KEEPS_JUDGMENT.has(Number(n.op))) continue;
            demoted.push(Number(id));
        }
        if (demoted.length) {
            issues.push({
                level: 'error',
                message:
                    `轨迹线 #${line.lineId} 里有 ${demoted.length} 个计连击的点（op ` +
                    `${[...new Set(demoted.map(id => Number(byId.get(id)?.op)))].join('、')}）：` +
                    '引擎的轨迹线不判定，这些连击会丢（按长条改写才能保住连击）',
                noteIds: demoted.slice(0, 50),
            });
        }
    }

    return { playable: !issues.some(i => i.level === 'error'), issues };
}

/** op 支持度的汇总（给文档/报告用） */
export function opSupportSummary(): Array<{ op: number; level: CompatLevel; how: string; note?: string }> {
    return Object.entries(OP_SUPPORT)
        .map(([op, s]) => ({ op: Number(op), ...s }))
        .sort((a, b) => a.op - b.op);
}
