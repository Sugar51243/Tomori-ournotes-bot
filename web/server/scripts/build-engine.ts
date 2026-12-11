/**
 * 从 `haneoka-gakuen/sonolus-our-notes` 构建「本地引擎包」→ `data/sonolus/engine/`。
 *
 *   npm run sonolus:build-engine                 # 克隆/更新仓库并构建
 *   npm run sonolus:build-engine -- --repo <路径>  # 用已有的仓库副本
 *   npm run sonolus:build-engine -- --skip-pull   # 不更新仓库，直接构建
 *
 * 产物（Sonolus 服务器 /sonolus/engines/* 直接用）：
 *   data/sonolus/engine/
 *   ├── engine.json          # 元数据（名称/标题/默认皮肤等），可手改
 *   ├── EngineConfiguration  # ↓ 五个都是 sonolus-cli --build 的产物
 *   ├── EnginePlayData
 *   ├── EngineWatchData
 *   ├── EnginePreviewData
 *   ├── EngineTutorialData
 *   ├── LICENSE* / NOTICE.txt / SOURCE.txt   # 跟着产物一起发的许可证与出处
 *   └── EngineThumbnail      # 缩略图（仓库不带，沿用已有的那张）
 *
 * 工具链：**必须 Node >= 24**（仓库的构建脚本是裸 TypeScript，靠 Node 的类型剥离跑；
 * 而且 `package.json` 的 engines 就写着 >=24）。本机没有就放一份便携版到
 * `data/sonolus/build/tools/node/node[.exe]`（照 uv.exe 的老办法），脚本会自动发现。
 * 包管理器用 corepack 按仓库的 `packageManager` 字段拉 pnpm 11.14.0。
 *
 * **构建本身很慢**：四个 facet 各跑一次 sonolus.js 编译器，单线程、实测每个约 40 分钟 CPU
 * （第一次更慢）。所以默认 `--jobs 2` 并行两个；机器核多就往上调，内存小就
 * `--memory 1536 --jobs 1`（但会慢到怀疑人生）。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const REPO_URL = 'https://github.com/haneoka-gakuen/sonolus-our-notes.git';
/** 仓库要求的 Node 大版本（见其 package.json 的 engines） */
const REQUIRED_NODE_MAJOR = 24;
const PNPM_VERSION = '11.14.0';

const serverRoot = path.resolve(__dirname, '..');

interface Options {
    repo: string;
    out: string;
    skipPull: boolean;
    keepBuildDir: boolean;
    name?: string;
    title?: string;
    /** facet 并发（1..4） */
    jobs: number;
    /** 编译器堆上限（MB） */
    memoryMb: number;
    /** 跳过构建，直接从这份 dist/ 安装（在别处构建好时用） */
    fromDist?: string;
}

function parseArgs(argv: string[]): Options {
    const opts: Options = {
        repo: '',
        out: path.join(serverRoot, 'data', 'sonolus', 'engine'),
        skipPull: false,
        keepBuildDir: true,
        jobs: 2,
        memoryMb: 4096,
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--repo') opts.repo = String(argv[++i] ?? '');
        else if (a === '--out') opts.out = String(argv[++i] ?? '');
        else if (a === '--name') opts.name = String(argv[++i] ?? '');
        else if (a === '--title') opts.title = String(argv[++i] ?? '');
        else if (a === '--from-dist') opts.fromDist = String(argv[++i] ?? '');
        else if (a === '--jobs') opts.jobs = Math.min(4, Math.max(1, Number(argv[++i] ?? 1) || 1));
        else if (a === '--memory') opts.memoryMb = Math.max(512, Number(argv[++i] ?? 4096) || 4096);
        else if (a === '--skip-pull') opts.skipPull = true;
        else if (a === '--clean') opts.keepBuildDir = false;
        else if (a === '--help' || a === '-h') {
            console.log(
                '用法: npm run sonolus:build-engine [-- --repo <路径>] [--out <目录>] [--jobs N] [--memory MB] [--skip-pull] [--clean]\n' +
                    '  --repo <路径>  已有的仓库副本（默认克隆到 data/sonolus/build/sonolus-our-notes）\n' +
                    '  --out <目录>   引擎包输出目录（默认 data/sonolus/engine）\n' +
                    '  --name/--title 覆盖 engine.json 里的引擎名/标题\n' +
                    '  --jobs N       facet 并发 1..4（默认 2；每个约 40 分钟 CPU）\n' +
                    '  --memory MB    编译器堆上限（默认 4096；小内存机器调到 1536）\n' +
                    '  --from-dist <目录>  跳过构建，直接把这份 dist/ 装成引擎包（在别处构建好时用）\n' +
                    '  --skip-pull    不 git pull，直接构建\n' +
                    '  --clean        构建前清掉产物目录（默认复用）'
            );
            process.exit(0);
        }
    }
    if (!opts.repo) opts.repo = path.join(serverRoot, 'data', 'sonolus', 'build', 'sonolus-our-notes');
    return opts;
}

function run(cmd: string, cmdArgs: string[], cwd: string, env?: NodeJS.ProcessEnv): void {
    console.log(`$ ${cmd} ${cmdArgs.join(' ')}`);
    const res = spawnSync(cmd, cmdArgs, {
        cwd,
        stdio: 'inherit',
        shell: process.platform === 'win32',
        env: env ? { ...process.env, ...env } : process.env,
    });
    if (res.status !== 0) throw new Error(`${cmd} 退出码 ${res.status ?? 'null'}`);
}

function capture(cmd: string, cmdArgs: string[], cwd: string): string | undefined {
    const res = spawnSync(cmd, cmdArgs, {
        cwd,
        encoding: 'utf8',
        shell: process.platform === 'win32',
    });
    return res.status === 0 ? res.stdout.trim() : undefined;
}

function which(cmd: string): boolean {
    const probe = process.platform === 'win32' ? 'where' : 'which';
    return spawnSync(probe, [cmd], { stdio: 'pipe', shell: process.platform === 'win32' }).status === 0;
}

// ---------------- 1. 仓库 ----------------

function gitRemote(repo: string): string | undefined {
    const url = capture('git', ['-C', repo, 'config', '--get', 'remote.origin.url'], process.cwd());
    // 归一化：git@github.com:x/y.git 与 https://github.com/x/y 视为同一个
    return url
        ?.replace(/^git@([^:]+):/, 'https://$1/')
        .replace(/\.git$/, '')
        .toLowerCase();
}

/**
 * 换行符归一化。
 *
 * Windows 上的 git 默认 `core.autocrlf=true`，检出时会把文本文件写成 CRLF ——
 * 而引擎的 `scripts/verify-compiler.ts` 是**按 sha256 校验** `patches/*.patch` 的，
 * 一换行就整个构建失败（报 "Compiler patch changed"）。所以这里关掉自动转换，
 * 发现已检出的文件是 CRLF 就按 LF 重新检出。
 */
function normalizeLineEndings(repo: string): void {
    if (process.platform !== 'win32') return;
    run('git', ['-C', repo, 'config', 'core.autocrlf', 'false'], process.cwd());
    run('git', ['-C', repo, 'config', 'core.eol', 'lf'], process.cwd());
    const eol = capture('git', ['-C', repo, 'ls-files', '--eol'], process.cwd()) ?? '';
    if (!/w\/crlf/.test(eol)) return;
    console.log('检测到 CRLF 换行（core.autocrlf），按 LF 重新检出…');
    run('git', ['-C', repo, 'rm', '--cached', '-r', '-q', '.'], process.cwd());
    run('git', ['-C', repo, 'checkout', '-f', 'HEAD', '--', '.'], process.cwd());
}

function ensureRepo(opts: Options): void {
    const gitDir = path.join(opts.repo, '.git');
    if (!fs.existsSync(gitDir)) {
        if (fs.existsSync(opts.repo) && fs.readdirSync(opts.repo).length) {
            throw new Error(`${opts.repo} 已存在且不是 git 仓库；换个 --repo 或清空它`);
        }
        fs.mkdirSync(path.dirname(opts.repo), { recursive: true });
        console.log(`克隆引擎仓库 → ${opts.repo}`);
        run('git', ['clone', '-c', 'core.autocrlf=false', '--depth', '1', REPO_URL, opts.repo], process.cwd());
        normalizeLineEndings(opts.repo);
        return;
    }

    const remote = gitRemote(opts.repo);
    if (remote && remote !== REPO_URL.replace(/\.git$/, '').toLowerCase()) {
        throw new Error(
            `${opts.repo} 里是另一个仓库（${remote}），不是 ${REPO_URL}。\n` +
                '  → 删掉它重跑，或用 --repo 指到别处'
        );
    }

    if (opts.skipPull) {
        console.log('跳过 git pull（--skip-pull）');
        return;
    }
    console.log('更新引擎仓库…');
    // 我们可能给 scripts/build.ts 打过 Windows 兼容补丁（见 patchBuildScript），先还原再拉
    capture('git', ['-C', opts.repo, 'checkout', '--', 'scripts/build.ts'], process.cwd());
    try {
        run('git', ['-C', opts.repo, 'pull', '--ff-only'], opts.repo);
    } catch {
        console.warn('git pull 失败（本地改动或网络问题），继续用当前版本构建');
    }
    normalizeLineEndings(opts.repo);
}

// ---------------- 2. 工具链 ----------------

/** 找一个 >= 24 的 Node：便携版优先（`data/sonolus/build/tools/node/node[.exe]`），其次 PATH */
function findNode(): string {
    const local = path.join(
        serverRoot,
        'data',
        'sonolus',
        'build',
        'tools',
        'node',
        process.platform === 'win32' ? 'node.exe' : 'node'
    );
    const candidates: string[] = [];
    if (fs.existsSync(local)) candidates.push(local);
    if (which('node')) candidates.push('node');

    for (const bin of candidates) {
        const version = capture(bin, ['--version'], process.cwd());
        const major = Number((version ?? '').replace(/^v/, '').split('.')[0]);
        if (major >= REQUIRED_NODE_MAJOR) {
            console.log(`使用 Node ${version}（${bin}）`);
            return bin;
        }
        console.warn(`跳过 ${bin}（${version ?? '取不到版本'}，需要 >= ${REQUIRED_NODE_MAJOR}）`);
    }

    throw new Error(
        `没找到 Node >= ${REQUIRED_NODE_MAJOR}。这个引擎的构建脚本是裸 TypeScript，低版本跑不起来。\n` +
            '  → 推荐：把免安装的 Node 解压到 data/sonolus/build/tools/node/（node.exe 在这一层），再重跑；\n' +
            '  → 或装一个 Node 24 到 PATH 上。'
    );
}

/**
 * 让 `pnpm` 能被找到：便携版 Node 的目录里用 corepack 装好 shim，并把它挂到 PATH 最前面。
 *
 * 必须这么做，而不是简单地 `corepack pnpm …`：仓库的 build 脚本自己是
 * `pnpm run typecheck:tools && node ./scripts/build.ts` —— 里面又调了一次 `pnpm`，
 * 只把 `pnpm build` 包一层是不够的（实测报 "'pnpm' is not recognized"）。
 */
function ensurePnpm(node: string): NodeJS.ProcessEnv {
    if (node === 'node') return process.env; // PATH 上的 node：corepack/pnpm 按老样子走
    const nodeDir = path.dirname(node);
    run(path.join(nodeDir, process.platform === 'win32' ? 'corepack.cmd' : 'corepack'), ['enable'], nodeDir);
    const env = { ...process.env };
    env.PATH = `${nodeDir}${path.delimiter}${env.PATH ?? ''}`;
    return env;
}

/** 仓库自带的编译器补丁校验（`node scripts/verify-compiler.ts` 会打印 JSON，失败即非 0） */
function compilerPatched(repo: string, env: NodeJS.ProcessEnv, node: string): boolean {
    const res = spawnSync(node, ['scripts/verify-compiler.ts'], { cwd: repo, env, stdio: 'pipe', encoding: 'utf8' });
    if (res.status !== 0 && res.stderr) {
        console.warn(`  （校验输出：${res.stderr.trim().split('\n')[0]}）`);
    }
    return res.status === 0;
}

function ensureDeps(opts: Options, env: NodeJS.ProcessEnv, node: string): void {
    // **每次都跑**：pnpm 会把 patches/*.patch 重新应用一遍，几十毫秒的事
    console.log(`安装构建依赖（corepack 会按仓库的 packageManager 拉 pnpm ${PNPM_VERSION}）…`);
    run('pnpm', ['install', '--frozen-lockfile'], opts.repo, env);
    if (compilerPatched(opts.repo, env, node)) return;

    // 补丁装歪了（最常见的是 Windows 换行符：patch 是 CRLF 时装出来的编译器对不上 sha256），
    // 清掉 node_modules 重装一次 —— pnpm 有 store 缓存，重装很快
    console.warn('编译器的补丁校验不过，清掉 node_modules 重装一次…');
    fs.rmSync(path.join(opts.repo, 'node_modules'), { recursive: true, force: true });
    run('pnpm', ['install', '--frozen-lockfile'], opts.repo, env);
    if (!compilerPatched(opts.repo, env, node)) {
        throw new Error('编译器补丁校验仍不通过（见仓库 docs/COMPILER.md）');
    }
}

/**
 * Windows 兼容补丁（幂等；`git pull` 前会还原，见 ensureRepo）。
 *
 * 仓库的 `scripts/build.ts` 用 `spawn()` 直接跑 `node_modules/.bin/sonolus-cli`，
 * 这一步在 Windows 上有两个坑：
 *  1. 那个文件是**无扩展名的 shell 脚本**，pnpm 真正能执行的是旁边的 `.CMD`，
 *     而 CreateProcess 不会给无扩展名的路径补 `.CMD`；→ 换成 `.CMD`
 *  2. Node 从 2024 年起**拒绝**在没有 `shell: true` 的情况下 spawn `.cmd`/`.bat`
 *     （安全加固，报 `EINVAL`）；→ 给那次 spawn 加上 `shell`
 */
const BUILD_TS_PATCHES: Array<[string, string]> = [
    [
        'resolve(engineRoot, "node_modules/.bin/sonolus-cli")',
        'resolve(engineRoot, "node_modules/.bin/sonolus-cli" + (process.platform === "win32" ? ".CMD" : ""))',
    ],
    [
        'spawn(bin, args, { cwd: engineRoot, env: { ...process.env, ...env }, stdio: "inherit" })',
        'spawn(bin, args, { cwd: engineRoot, env: { ...process.env, ...env }, stdio: "inherit", shell: process.platform === "win32" })',
    ],
];

function patchBuildScript(repo: string): void {
    if (process.platform !== 'win32') return;
    const target = path.join(repo, 'scripts', 'build.ts');
    if (!fs.existsSync(target)) return;
    let text = fs.readFileSync(target, 'utf8');
    let changed = false;
    for (const [before, after] of BUILD_TS_PATCHES) {
        if (text.includes(after)) continue;
        if (!text.includes(before)) {
            console.warn(`scripts/build.ts 里没找到预期的这行，跳过一处补丁：${before.slice(0, 60)}…`);
            continue;
        }
        text = text.replace(before, after);
        changed = true;
    }
    if (changed) {
        fs.writeFileSync(target, text);
        console.log('已给 scripts/build.ts 打上 Windows 执行补丁（.CMD + shell）');
    }
}

// ---------------- 3. 构建 ----------------

/** 产物文件 → 引擎包里的文件名。许可证/出处文件一起发（MPL-2.0 的要求） */
const ENGINE_FILES = [
    'EngineConfiguration',
    'EnginePlayData',
    'EngineWatchData',
    'EnginePreviewData',
    'EngineTutorialData',
] as const;
const EXTRA_FILES = ['LICENSE', 'LICENSE.pjsekai.txt', 'LICENSE.sonolus-compiler.txt', 'NOTICE.txt', 'SOURCE.txt'] as const;

function build(opts: Options, env: NodeJS.ProcessEnv): string {
    if (!opts.keepBuildDir) fs.rmSync(path.join(opts.repo, 'dist'), { recursive: true, force: true });
    console.log('开始构建引擎（四个 facet 各编译一次，第一次会慢几分钟）…');
    run('pnpm', ['build'], opts.repo, {
        ...env,
        // facet 并发（仓库接受 1..4）：默认跑完一个再跑下一个，省内存
        SONOLUS_BUILD_JOBS: String(opts.jobs),
        SONOLUS_COMPILER_WORKERS: '1',
        // **堆上限别照抄仓库 README 的 1536**：那是给 CI 的小机器留的。
        // 编译器在受限堆上会疯狂 GC（实测 1.5G 跑一个 facet 40 分钟还没完），
        // 放开到 4G 后同样的机器几分钟就过了。内存小的机器用 --memory 调低。
        NODE_OPTIONS: `--max-old-space-size=${opts.memoryMb}`,
    });
    const dist = path.join(opts.repo, 'dist');
    if (!fs.existsSync(path.join(dist, 'EnginePlayData'))) {
        throw new Error(`构建产物不完整：${dist} 里没有 EnginePlayData`);
    }
    void staging;
    return dist;
}

// ---------------- 4. 安装到本地引擎包 ----------------

function install(opts: Options, dist: string): void {
    fs.mkdirSync(opts.out, { recursive: true });

    for (const name of [...ENGINE_FILES, ...EXTRA_FILES]) {
        const src = path.join(dist, name);
        if (fs.existsSync(src)) fs.copyFileSync(src, path.join(opts.out, name));
    }

    // 缩略图：新仓库不带，沿用输出目录里已有的那张（没有就提示，客户端会缺图）
    const thumbnail = ['EngineThumbnail', 'thumbnail.png']
        .map(name => path.join(dist, name))
        .find(p => fs.existsSync(p));
    if (thumbnail) {
        fs.copyFileSync(thumbnail, path.join(opts.out, 'EngineThumbnail'));
    } else if (!fs.existsSync(path.join(opts.out, 'EngineThumbnail')) && !fs.existsSync(path.join(opts.out, 'thumbnail.png'))) {
        console.warn('产物与输出目录里都没有缩略图 —— 客户端里引擎会缺图（可手动放一张 EngineThumbnail）');
    }

    // engine.json：已存在就不覆盖（用户可能手改过），只提示
    const metaFile = path.join(opts.out, 'engine.json');
    if (fs.existsSync(metaFile) && !opts.name && !opts.title) {
        console.log('engine.json 已存在，保留原样（要重建先删掉它）');
        return;
    }
    const payload = {
        name: opts.name ?? 'ournotes-native',
        title: { en: opts.title ?? 'Our Notes' },
        subtitle: { en: 'OUR NOTES' },
        author: { en: 'Haneoka' },
        skin: 'pixel',
        background: 'vanilla',
        effect: 'none',
        particle: 'pixel',
    };
    fs.writeFileSync(metaFile, `${JSON.stringify(payload, null, 4)}\n`);
    console.log(`写入 engine.json（name=${payload.name}）`);
}

// ---------------- main ----------------

function finish(): void {
    console.log('\n完成 ✓');
    console.log('引擎来源每次请求都比对文件戳，覆盖同名文件后**不用重启**就会生效；');
    console.log('验证：curl -s localhost:3002/sonolus/engines/info | grep name');
}

function main(): void {
    const opts = parseArgs(process.argv.slice(2));
    console.log(`引擎仓库: ${opts.repo}`);
    console.log(`输出目录: ${opts.out}\n`);

    // 在别处构建好的产物：只做安装那一步
    if (opts.fromDist) {
        const dist = path.resolve(opts.fromDist);
        console.log(`跳过构建，直接用 ${dist}`);
        if (!fs.existsSync(path.join(dist, 'EnginePlayData'))) {
            throw new Error(`${dist} 里没有 EnginePlayData —— 这里要的是构建产物那一层（含 Engine* 文件）`);
        }
        install(opts, dist);
        finish();
        return;
    }

    ensureRepo(opts);
    const node = findNode();
    const env = ensurePnpm(node);
    ensureDeps(opts, env, node);
    patchBuildScript(opts.repo);
    const dist = build(opts, env);
    install(opts, dist);
    finish();
}

try {
    main();
} catch (e) {
    console.error(`\n构建失败: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
}
