/**
 * 素材自检：**引擎声明的名字** vs **我们生成的官方素材**。
 *
 *   npm run sonolus:check-assets
 *
 * 为什么需要它：官方皮肤/音效是靠**名字**填进 item 的，写错一个名字的表现是
 * "不响"或"掉回像素皮肤"，而这两种在服务端都是静默的。跑一次就能离线看出来。
 *
 * 看的方向（别搞反）：**引擎会查的名字我们有没有** —— 缺了就是"这块素材其实是像素块/不响"；
 * 反过来（我们发了引擎不声明的名字）无害，只报个数。
 *
 * 引擎产物（EnginePlayData）里 `skin.sprites` / `effect.clips` / `particle.effects`
 * 就是它全部会查的名字 —— 直接照着对，不用去解析源码。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { config } from '../src/config';
import { defaultItemDir } from '../src/sonolus/defaults';
import { officialEffectClipNames, officialSkinSpriteNames } from '../src/sonolus/officialAssets';

interface Named {
    name: string;
}

/** EnginePlayData 是 gzip 过的 JSON（Sonolus SRL） */
function readEngineJson(file: string): { skin?: { sprites?: Named[] }; effect?: { clips?: Named[] }; particle?: { effects?: Named[] } } {
    const raw = fs.readFileSync(file);
    try {
        return JSON.parse(raw.toString('utf8')) as never;
    } catch {
        return JSON.parse(zlib.gunzipSync(raw).toString('utf8')) as never;
    }
}

/** 我们这张皮肤里**实际有**的名字：官方映射 + 像素皮肤（拼图时合并成一张） */
function skinNamesWeShip(): Set<string> {
    const names = new Set(officialSkinSpriteNames());
    const dir = defaultItemDir('skins', 'pixel');
    if (dir) {
        const data = JSON.parse(fs.readFileSync(path.join(dir, 'data.json'), 'utf8')) as { sprites: Named[] };
        for (const sprite of data.sprites) names.add(sprite.name);
    }
    return names;
}

/**
 * 这些名字**故意不发**，缺了不是问题：
 *  - `… Left 6`：契约里左右两侧的倾斜上限不同，游戏图集里根本没有第 6 档的左侧端盖
 *    （`native-note-geometry.json` 里那一格宽度就是 0），引擎也不画它；
 *  - `… Flick Arrow … Up 5..8`：无方向划键在游戏里只有 4 档（S/M/L/LL），引擎的索引函数
 *    只会返回 0..3，后四个名字永远选不到。
 */
const INTENTIONALLY_ABSENT = [/Native .* Left 6$/, /Flick Arrow (Red|Yellow) Up [5-8]$/];

/**
 * 这些是**回退/装饰类**的名字，我们不发（见 README「官方素材」一节的说明）：
 * 引擎会回退到标准精灵（像素皮肤里那批 `#NOTE_*`/`#LANE*`），画面差一层皮但不缺件。
 *  - `Our Notes Native Line *`：滑条长条带的 16 格渐变（源图不在音符图集里，要另抓）；
 *  - `Our Notes Note/Diamond/Trace Note/Slide Connection/Slot *`：PJSK 观感的音符体，
 *    只在**没有原生端盖**时才用；我们原生端盖齐全，走不到这条路；
 *  - `Our Notes Simultaneous Line`：多押提示线（回退到标准 `#SIMULTANEOUS_*`）；
 *  - `Our Notes Lane Tap Area <方位>` 那九个：判定区高光的九宫格拆分。我们发的是**整张**
 *    `Our Notes Lane Tap Area` —— 引擎在九块不齐时本来就退回"整张拉满"（`Stage.drawTapArea`
 *    的 fallback 分支），观感一样、只是不随长宽比重新排布；
 *  - `Our Notes Native Flick Arrow Animation Skin 00x`：划键箭头的**动画帧**标记，不发就是静态箭头。
 *
 * （`Our Notes Stage/Guideline/Lane Tap Area/Judgment Line/Outside Line` 曾经也在这张单子里，
 * 但它们是**整块不画**、不是"少一层皮" —— 轨道白框缺失就是这么来的，2026-10-08 已补上。）
 */
const KNOWN_GAPS = [
    /^Our Notes Native Line /,
    /^Our Notes (Note|Diamond|Trace|Slide Connection|Active Slide Connection|Slot)/,
    /^Our Notes Simultaneous Line$/,
    /^Our Notes Lane Tap Area /,
    /^Our Notes Native Flick Arrow Animation Skin/,
    // 原生粒子：`Our Notes <profile> <base> W<宽档> P<平面>`；`Our Notes Unused` 是引擎的占位别名
    /^Our Notes (Light|Native|Simple) /,
    /^Our Notes Unused$/,
];

function report(kind: string, declared: string[], shipped: Set<string>, note?: string): number {
    const wanted = [...new Set(declared)].sort().filter(name => !INTENTIONALLY_ABSENT.some(re => re.test(name)));
    const missing = wanted.filter(name => !shipped.has(name));
    const critical = missing.filter(name => !KNOWN_GAPS.some(re => re.test(name)));
    const extra = [...shipped].filter(name => !wanted.includes(name));
    console.log(
        `\n=== ${kind} ===\n声明 ${wanted.length} 个 · 我们有 ${wanted.length - missing.length} 个 · 我们多发 ${extra.length} 个（无害）`
    );
    if (note) console.log(`（${note}）`);
    if (critical.length) {
        console.log(`**必须有的缺了 ${critical.length} 个**（这些会掉回引擎的默认素材）：`);
        for (const name of critical) console.log(`  ✗ ${name}`);
    } else {
        console.log('必须有的一个不缺 ✓');
    }
    const expected = missing.length - critical.length;
    if (expected) {
        console.log(`另有 ${expected} 个回退/装饰类没发（预期内，走引擎的标准回退）：`);
        for (const name of missing.filter(name => !critical.includes(name))) console.log(`  · ${name}`);
    }
    return critical.length;
}

function main(): void {
    const engineDir = config.sonolus.engineDir;
    const playData = path.join(engineDir, 'EnginePlayData');
    if (!fs.existsSync(playData)) {
        console.error(`没找到引擎产物：${playData}\n先跑 npm run sonolus:build-engine`);
        process.exit(1);
    }

    // **四个 facet 都要看**：各自的皮肤声明是独立的（预览用的是 previewBorder/previewStage
    // 这类别名，虽然值指回同一批名字，但漏一个就是那个模式下整块不画）
    const facets = ['EnginePlayData', 'EngineWatchData', 'EnginePreviewData', 'EngineTutorialData'];
    const sprites: string[] = [];
    const clips: string[] = [];
    const particles: string[] = [];
    for (const facet of facets) {
        const file = path.join(engineDir, facet);
        if (!fs.existsSync(file)) continue;
        const engine = readEngineJson(file);
        sprites.push(...(engine.skin?.sprites ?? []).map(s => s.name));
        clips.push(...(engine.effect?.clips ?? []).map(c => c.name));
        particles.push(...(engine.particle?.effects ?? []).map(p => p.name));
    }
    // 粒子我们**不生成**（原生粒子要从游戏运行时烘焙，见 README）—— 引擎有回退，缺了就不显示特效。
    // 车道填充（`Our Notes Lane *`）是引擎自己 spawn 的 6 个名字，同样不生成
    const particleNames = particles.filter(name => !name.startsWith('Our Notes Lane '));

    const missingSprites = report('皮肤', sprites, skinNamesWeShip());
    const missingClips = report('音效', clips, new Set(officialEffectClipNames()));
    const missingParticles = report("粒子", particleNames, new Set(), "这些我们本来就不做；引擎缺了不显示特效，不影响判定");

    console.log(
        `\n小结：皮肤缺 ${missingSprites} · 音效缺 ${missingClips} · 粒子缺 ${missingParticles}（预期）`
    );
    if (missingSprites || missingClips) {
        console.log('皮肤/音效缺了要处理 —— 对照 officialAssets.ts 里的映射表。');
        process.exitCode = 1;
    }
}

main();
