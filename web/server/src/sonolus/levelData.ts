import type { RawChart } from '../upstream/chartSource';
import { chartToLevelData, type ChartToLevelDataResult, type LevelData } from './chartToLevelData';
import { checkChart, type CompatIssue } from './compat';

/**
 * RawChart → Sonolus LevelData 的唯一入口。
 *
 * 一步到位：`chartToLevelData` 直接按目标引擎（`haneoka-gakuen/sonolus-our-notes`）的
 * archetype 词表出实体（移植自该引擎配套的 cassiopeia 转换插件），
 * 兼容性问题（能否上架）来自 `compat.checkChart` 与转换过程两处，合并返回。
 */
export interface BuiltLevelData {
    data: LevelData;
    issues: CompatIssue[];
    /** false = 不能在 Sonolus 里跑（不上架） */
    playable: boolean;
    stats: ChartToLevelDataResult['stats'];
}

export function buildLevelData(chart: RawChart): BuiltLevelData {
    const compat = checkChart(chart as never);
    const converted = chartToLevelData(chart);
    const issues = [...compat.issues, ...converted.issues];
    return {
        data: converted.data,
        issues,
        playable: !issues.some(i => i.level === 'error'),
        stats: converted.stats,
    };
}
