import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { config } from '../src/config';
import { logger } from '../src/logger';

/**
 * 把一份 Sonolus 引擎**产物**装成本模块的「本地引擎包」——换引擎一条命令的事。
 *
 *   npx tsx scripts/use-engine.ts <引擎产物目录> [--name 名字] [--title 标题] [--subtitle 副标题] [--author 作者]
 *   npx tsx scripts/use-engine.ts --list          # 看看手上有哪些引擎、当前挂的是谁
 *
 * 引擎产物目录 = 含 `EnginePlayData` 等文件的那一层（sonolus-cli --build 的 dist/，
 * 或 rokiri 那套 sonolus.py build 出来的产物）。可以再带：
 *   - `engine.json`（name/title/subtitle/author/tags/skin/…，缺的键用参数补）
 *   - `thumbnail.png` 或 `EngineThumbnail`（缩略图）
 *   - `resources/`（引擎自带默认皮肤/特效/粒子资源，优先于代码内置那份）
 *
 * 装法是**登记 + 覆盖**：产物先存进 `data/sonolus/engines/<名字>/`（换回来随时可用），
 * 再把当前生效的 `data/sonolus/engine/` 整个换成它。服务端每次都按文件戳比对引擎来源，
 * 所以**不用重启**（旧版本只看目录名，覆盖同名文件不会生效，已修）。
 *
 * ⚠️ **换引擎 = 换 LevelData 词表，不只是换文件。** 我们转换出来的 LevelData 用的是
 * **当前引擎的 archetype 与数据字段**：现在是 `haneoka-gakuen/sonolus-our-notes` 那套
 * （`NormalSlideStartNote` / `HiddenSlideTickNote` / `operateType` / `original*` / `SimLine{a,b}`，
 * 见 `src/sonolus/chartToLevelData.ts`）。换成别的引擎（包括登记处里的旧 `dayla-rush`）
 * 必须**同时**把转换器换成那套词表，否则引擎 item 发得出去、客户端进得去，但谱面跑不起来
 * （实体找不到 archetype）。
 */

const ENGINE_REQUIRED = [
    'EngineConfiguration',
    'EnginePlayData',
    'EngineWatchData',
    'EnginePreviewData',
    'EngineTutorialData',
] as const;
const THUMB_NAMES = ['EngineThumbnail', 'thumbnail.png'] as const;

interface EngineMeta {
    name?: string;
    title?: Record<string, string>;
    subtitle?: Record<string, string>;
    author?: Record<string, string>;
    [k: string]: unknown;
}

function engineDir(): string {
    return config.sonolus.engineDir;
}

/** 引擎仓库：`<引擎目录的上一级>/engines/<名字>/`，跟着 WEB_SONOLUS_ENGINE_DIR 走 */
function registryDir(): string {
    return path.join(path.dirname(engineDir()), 'engines');
}

function exists(p: string): boolean {
    return fsSync.existsSync(p);
}

function readMeta(dir: string): EngineMeta {
    try {
        return JSON.parse(fsSync.readFileSync(path.join(dir, 'engine.json'), 'utf8')) as EngineMeta;
    } catch {
        return {};
    }
}

/** 产物目录往上找一层 package.json 的包名（`sonolus-xxx-engine` 这类），去掉前缀当默认名字 */
function projectName(src: string): string | undefined {
    try {
        const pkg = JSON.parse(fsSync.readFileSync(path.join(src, '..', 'package.json'), 'utf8')) as { name?: string };
        return pkg.name?.replace(/^sonolus-/, '');
    } catch {
        return undefined;
    }
}

/** 名字 → 目录名/文件名安全的 slug（Sonolus 的 item name 只吃小写与连字符） */
function slug(raw: string): string {
    return raw
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48) || 'engine';
}

async function listEngines(): Promise<void> {
    const active = readMeta(engineDir()).name ?? '(没有 engine.json)';
    console.log(`当前生效：${engineDir()}\n  名字: ${active}`);
    const dir = registryDir();
    if (!exists(dir)) {
        console.log(`\n引擎仓库还没有（${dir}）—— 装第一个引擎时会自动建。`);
        return;
    }
    const names = await fs.readdir(dir);
    console.log(`\n仓库里存的引擎（${dir}）：`);
    for (const n of names) {
        const meta = readMeta(path.join(dir, n));
        const mark = meta.name && meta.name === active ? ' ← 当前' : '';
        console.log(`  ${n}${meta.name ? `（${meta.name}）` : ''}${mark}`);
    }
}

/** 把当前生效的那份收进仓库（免得换过去就找不回来了） */
async function preserveActive(dir: string): Promise<void> {
    if (!exists(path.join(dir, 'EnginePlayData'))) return;
    const name = readMeta(dir).name ?? `previous-${Date.now()}`;
    const key = slug(name);
    if (exists(path.join(registryDir(), key, 'EnginePlayData'))) return;
    await fs.mkdir(registryDir(), { recursive: true });
    await fs.cp(dir, path.join(registryDir(), key), { recursive: true });
    logger('sonolus', `当前引擎已收进仓库：engines/${key}`);
}

async function main(): Promise<void> {
    const argv = process.argv.slice(2);
    if (!argv.length || argv.includes('-h') || argv.includes('--help')) {
        console.log('用法: npx tsx scripts/use-engine.ts <引擎产物目录> [--name 名字] [--title 标题] [--subtitle 副标题] [--author 作者]');
        console.log('      npx tsx scripts/use-engine.ts --list');
        process.exit(argv.length ? 0 : 1);
    }
    if (argv.includes('--list')) {
        await listEngines();
        return;
    }

    const VALUE_FLAGS = new Set(['--name', '--title', '--subtitle', '--author']);
    const flag = (name: string): string | undefined => {
        const i = argv.indexOf(`--${name}`);
        return i >= 0 ? argv[i + 1] : undefined;
    };
    // 第一个"不是 flag、也不是 flag 的值"的参数就是产物目录
    let source: string | undefined;
    for (let i = 0; i < argv.length; i++) {
        if (VALUE_FLAGS.has(argv[i])) {
            i++;
            continue;
        }
        if (!argv[i].startsWith('--')) {
            source = argv[i];
            break;
        }
    }
    if (!source) {
        console.error('缺少引擎产物目录');
        process.exit(1);
    }
    const src = path.resolve(source);
    if (!exists(src)) {
        console.error(`目录不存在：${src}`);
        process.exit(1);
    }

    const missing = ENGINE_REQUIRED.filter(f => !exists(path.join(src, f)));
    const thumb = THUMB_NAMES.find(t => exists(path.join(src, t)));
    if (!thumb) missing.push(`缩略图（${THUMB_NAMES.join(' 或 ')}）`);
    if (missing.length) {
        console.error(`这份产物不完整，缺：${missing.join('、')}`);
        console.error(`需要的文件：${ENGINE_REQUIRED.join('、')} + 缩略图`);
        process.exit(1);
    }

    // 元数据：产物自带的 engine.json 打底，命令行覆盖，最后补默认值
    const srcMeta = readMeta(src);
    // 名字优先级：--name > 产物 engine.json > 上一层 package.json 的 name > 目录名
    // （目录名常常是没营养的 `dist`，所以往上看一层包名）
    const name = slug(flag('name') ?? srcMeta.name ?? projectName(src) ?? path.basename(src));
    const meta: EngineMeta = {
        ...srcMeta,
        name,
        // 文本字段带上产物里已有的其它语言，只覆盖 en
        title: { ...srcMeta.title, en: flag('title') ?? srcMeta.title?.en ?? name },
        subtitle: { ...srcMeta.subtitle, en: flag('subtitle') ?? srcMeta.subtitle?.en ?? 'OUR NOTES' },
        author: { ...srcMeta.author, en: flag('author') ?? srcMeta.author?.en ?? 'unknown' },
    };

    const store = path.join(registryDir(), name);
    // 源就是仓库里那一份（把旧引擎装回来）时不能再拷给自己：只更新 engine.json
    const fromRegistry = path.resolve(src) === path.resolve(store);
    if (!fromRegistry) {
        await fs.mkdir(store, { recursive: true });
        for (const f of ENGINE_REQUIRED) await fs.copyFile(path.join(src, f), path.join(store, f));
        for (const extra of ['EngineRom', 'EngineThumbnail', 'thumbnail.png']) {
            if (exists(path.join(src, extra))) await fs.copyFile(path.join(src, extra), path.join(store, extra));
        }
        if (exists(path.join(src, 'resources'))) await fs.cp(path.join(src, 'resources'), path.join(store, 'resources'), { recursive: true });
    }
    await fs.mkdir(store, { recursive: true });
    await fs.writeFile(path.join(store, 'engine.json'), `${JSON.stringify(meta, null, 4)}\n`, 'utf8');
    console.log(`已登记：${store}${fromRegistry ? '（仓库里已有，只更新元数据）' : ''}`);

    // 覆盖生效目录（先把旧引擎收进仓库）
    await preserveActive(engineDir());
    await fs.rm(engineDir(), { recursive: true, force: true });
    await fs.cp(store, engineDir(), { recursive: true });
    console.log(`已生效：${engineDir()}`);
    console.log(`  名字 ${name} · 标题 ${meta.title.en} · 作者 ${meta.author.en}`);
    console.log('\n不用重启服务端：引擎来源每次请求都会按文件戳比对。');
    console.log('验证：npm run sonolus:report（连击数应与官方满连一致）');
    console.log('换回来：npx tsx scripts/use-engine.ts --list 看仓库里有什么，再把它装回去。');
}

void main().catch(e => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
});
