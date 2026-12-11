/**
 * 大范围回归：**现拉一批官方谱面**跑转换，逐张比对「判定音符数 = 官方满连数」。
 *
 *   npm run sonolus:coverage            # 默认 60 张
 *   npm run sonolus:coverage -- 200     # 多跑几张
 *
 * 和 `npm run sonolus:report` 的分工：report 只跑**本地缓存过**的谱（快，但覆盖面取决于
 * 用户打开过哪些歌），本脚本按 musicId 依次现拉（慢，但能把 op 覆盖面撑开）。
 * 改动 `chartToLevelData.ts` / `compat.ts` 之后两个都值得跑 —— 走到过哪些 op 会打在最后一行。
 */
import { getChartMeta, getChartNotes, type ChartDifficulty } from '../src/upstream/chartSource';
import { buildLevelData } from '../src/sonolus/levelData';

const DIFFS: ChartDifficulty[] = ['expert', 'hard', 'normal', 'easy'];

async function main(): Promise<void> {
    const limit = Number(process.argv[2] ?? 60);
    let done = 0;
    let bad = 0;
    const opsSeen = new Set<number>();

    for (let base = 100001; base <= 100400 && done < limit; base++) {
        for (const difficulty of DIFFS) {
            if (done >= limit) break;
            try {
                const chart = await getChartNotes(base, difficulty);
                const meta = await getChartMeta(base, difficulty).catch(() => undefined);
                const built = buildLevelData(chart);
                const judged = built.data.entities.filter(
                    e => e.archetype !== 'IgnoredSlideTickNote' && /Note$/.test(e.archetype)
                ).length;
                for (const op of Object.keys(built.stats.byOp)) opsSeen.add(Number(op));

                const fcc = meta?.fullComboCount;
                const delta = typeof fcc === 'number' && fcc > 0 ? judged - fcc : undefined;
                if (delta !== undefined && delta !== 0) bad++;
                console.log(
                    `[${base}/${difficulty}] 判定 ${judged}${fcc ? ` / 满连 ${fcc}` : ''}` +
                        `${delta !== undefined ? ` (差 ${delta > 0 ? '+' : ''}${delta})` : ''}` +
                        ` · ${built.playable ? '可上架' : '**不可上架**'}` +
                        (built.issues.length ? ` · 问题 ${built.issues.length}` : '')
                );
                for (const issue of built.issues.slice(0, 3)) console.log(`    [${issue.level}] ${issue.message}`);
                done++;
            } catch {
                /* 这首歌没有这个难度，跳过 */
            }
        }
    }

    console.log(`\n检查 ${done} 张，差值非 0 的 ${bad} 张`);
    console.log(`跑到的 op：${[...opsSeen].sort((a, b) => a - b).join(', ')}`);
    if (bad) process.exitCode = 1;
}

void main();
