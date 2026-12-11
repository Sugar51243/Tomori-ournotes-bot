/**
 * 兼容性排查 / 转换回归脚本：
 *
 *   npm run sonolus:report            # 扫描本地缓存过的官方谱面
 *   npm run sonolus:report -- 100069  # 只跑某首歌（会现拉）
 *
 * 对每张官方谱做 RawChart → LevelData 转换，输出：
 *  - op 覆盖（哪些 op 出现过、各自转换了多少）
 *  - 被跳过的音符（引擎里会丢的）
 *  - 判定音符数 vs 官方 fullComboCount（连击数对不上的信号）
 *  - 所有兼容性问题
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config';
import { getChartMeta, getChartNotes, type ChartDifficulty } from '../upstream/chartSource';
import { opSupportSummary } from './compat';
import { buildLevelData } from './levelData';

interface Target {
    musicId: number;
    difficulty: ChartDifficulty;
}

function cachedTargets(): Target[] {
    const out: Target[] = [];
    const root = config.chartCacheDir;
    if (!fs.existsSync(root)) return out;
    for (const dir of fs.readdirSync(root)) {
        const m = /^(\d+)_(easy|normal|hard|expert)$/.exec(dir);
        if (m && fs.existsSync(path.join(root, dir, 'manifest.json'))) {
            out.push({ musicId: Number(m[1]), difficulty: m[2] as ChartDifficulty });
        }
    }
    return out.sort((a, b) => a.musicId - b.musicId || a.difficulty.localeCompare(b.difficulty));
}

/**
 * 引擎里"会算一个连击"的原型。
 *
 * 新引擎（sonolus-our-notes）里除了 `IgnoredSlideTickNote`（不判定也不显示）之外，
 * **所有 `*Note` 原型都有输入判定** —— 包括轨迹系列（`NormalTraceNote` 等，游戏里
 * 也是计连击的）和隐藏路径点（`HiddenSlideTickNote`，计连击但不画）。
 * 其余实体（`SimLine`/`Stage`/`Initialization`/`#BPM_CHANGE`/槽位特效）都不计。
 */
function isJudgedArchetype(archetype: string): boolean {
    if (archetype === 'IgnoredSlideTickNote') return false;
    return /Note$/.test(archetype);
}

async function main(): Promise<void> {
    const only = process.argv[2];
    const targets = cachedTargets().filter(t => !only || String(t.musicId) === only);
    if (!targets.length) {
        console.log('没有可跑的谱面：先至少打开一次谱面缓存，或 npm run sonolus:report -- <musicId>');
        return;
    }

    console.log('=== op 支持表（单一事实源） ===');
    for (const s of opSupportSummary()) {
        console.log(`  op${String(s.op).padStart(3)}  ${s.level.padEnd(11)} ${s.how}${s.note ? `  —— ${s.note}` : ''}`);
    }

    const opTotals: Record<number, number> = {};
    let failed = 0;

    for (const target of targets) {
        const tag = `${target.musicId}/${target.difficulty}`;
        try {
            const chart = await getChartNotes(target.musicId, target.difficulty);
            const meta = await getChartMeta(target.musicId, target.difficulty).catch(() => undefined);
            const built = buildLevelData(chart);
            const judged = built.data.entities.filter(e => isJudgedArchetype(e.archetype)).length;
            const byArch: Record<string, number> = {};
            for (const e of built.data.entities) byArch[e.archetype] = (byArch[e.archetype] ?? 0) + 1;
            for (const [op, count] of Object.entries(built.stats.byOp)) {
                opTotals[Number(op)] = (opTotals[Number(op)] ?? 0) + (count as number);
            }

            const fcc = meta?.fullComboCount;
            const delta = typeof fcc === 'number' && fcc > 0 ? judged - fcc : undefined;
            console.log(
                `\n[${tag}] 音符 ${chart.notes.length} · 转换物件 ${built.stats.objects}` +
                    ` · 判定音符 ${judged}${fcc ? ` / 官方满连 ${fcc}` : ''}` +
                    `${delta !== undefined ? ` (差 ${delta > 0 ? '+' : ''}${delta})` : ''}` +
                    ` · 跳过 ${built.stats.skipped} · ${built.playable ? '可上架' : '**不可上架**'}`
            );
            const ops = Object.entries(built.stats.byOp)
                .sort((a, b) => Number(a[0]) - Number(b[0]))
                .map(([op, n]) => `op${op}×${n}`)
                .join(' ');
            console.log(`  op: ${ops}`);
            const arch = Object.entries(byArch)
                .sort((a, b) => b[1] - a[1])
                .map(([k, n]) => `${k}×${n}`)
                .join(' ');
            console.log(`  实体: ${arch}`);
            for (const issue of built.issues) {
                console.log(`  [${issue.level}] ${issue.message}`);
            }
        } catch (e) {
            failed++;
            console.log(`\n[${tag}] 转换失败: ${e instanceof Error ? e.message : String(e)}`);
        }
    }

    console.log('\n=== 官方谱面里各 op 的总出现次数（覆盖检查） ===');
    console.log(
        Object.entries(opTotals)
            .sort((a, b) => Number(a[0]) - Number(b[0]))
            .map(([op, n]) => `op${op}=${n}`)
            .join('  ')
    );
    const seen = new Set(Object.keys(opTotals).map(Number));
    const missing = opSupportSummary()
        .map(s => s.op)
        .filter(op => !seen.has(op));
    console.log(`未在这些谱面里出现过的 op（没验证到）: ${missing.join(', ') || '（全覆盖）'}`);
    if (failed) console.log(`失败 ${failed} 张`);
}

void main();
