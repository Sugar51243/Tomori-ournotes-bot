import dotenv from 'dotenv';
import path from 'node:path';
import { normalizeServer } from './constants';

dotenv.config();

function envStr(key: string, def: string): string {
    const v = process.env[key];
    return v === undefined || v === '' ? def : v;
}

function envInt(key: string, def: number): number {
    const n = Number(process.env[key]);
    return Number.isFinite(n) ? n : def;
}

function envBool(key: string, def: boolean): boolean {
    const v = process.env[key];
    if (v === undefined || v === '') return def;
    return /^(1|true|yes|on)$/i.test(v);
}

/** 逗号分隔的列表; 空串 → 空数组 */
function envList(key: string): string[] {
    return envStr(key, '')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
}

const nodeEnv = envStr('NODE_ENV', 'development');
const production = nodeEnv === 'production';

/**
 * 静态资源新址：2026-12-27 moenotes 把旧 `assets.bdon.moe` / `storage.bdon.moe` 统一迁到
 * storage-next 的 `moenotes-assets/current/`（旧域名仅保留 14 天过渡）。
 * 图片按 5 个语言别名分目录（zh-cn/zh-tw/ja-jp/en-us/ko-kr），谱面站在 `chart-site/`，
 * 歌曲与组卡数据在 `music/{语言}/`。
 */
const STORAGE_NEXT_BASE = 'https://storage-next.bdon.moe/moenotes-assets/current';

/** 旧素材/歌曲数据地址 → 新存储路径；兼容部署端 .env 里遗留的旧值（其它自定义地址原样返回） */
function legacyAssetsUrl(raw: string): string {
    const v = raw.replace(/\/+$/, '');
    if (v === 'https://assets.bdon.moe') return STORAGE_NEXT_BASE;
    if (v === 'https://storage.bdon.moe/moenotes/music-data' || v === 'https://storage.bdon.moe/moenotes/music-data/music-data.json') {
        return `${STORAGE_NEXT_BASE}/music/zh-cn${v.endsWith('music-data.json') ? '/music-data.json' : ''}`;
    }
    if (v === 'https://storage.bdon.moe/moenotes/jp/music-data' || v === 'https://storage.bdon.moe/moenotes/jp/music-data/music-data.json') {
        return `${STORAGE_NEXT_BASE}/music/ja-jp${v.endsWith('music-data.json') ? '/music-data.json' : ''}`;
    }
    return v;
}

/**
 * 平台配置。全部走 WEB_ 前缀, 避免与 bot 的 .env 键名撞车
 * (两个进程可能从同一个 shell 环境继承变量)。
 */
export const config = {
    nodeEnv,
    production,
    port: envInt('WEB_PORT', 3003),
    location: envStr('WEB_LOCATION', '127.0.0.1'),
    logLevel: envStr('WEB_LOG_LEVEL', 'info') as 'debug' | 'info' | 'warn' | 'error',
    /** 反代层数; 部署在 nginx/caddy 之后设为 1, 否则 req.ip 全是 127.0.0.1(限流会误伤所有人) */
    trustProxy: envInt('WEB_TRUST_PROXY', 0),
    /** 允许的浏览器来源(CSRF 校验用); dev 默认放行 Vite 的两个地址 */
    publicOrigins: envList('WEB_PUBLIC_ORIGIN').length
        ? envList('WEB_PUBLIC_ORIGIN')
        : ['http://127.0.0.1:5173', 'http://localhost:5173', `http://127.0.0.1:${envInt('WEB_PORT', 3003)}`],

    // ---- 自带 https 监听(可选) ----
    /**
     * https 监听端口; **0 = 不监听**。要和 `WEB_SSL_CERT`/`WEB_SSL_KEY` 一起配才生效
     * （两个端口同时监听: http 走 `WEB_PORT`，https 走这里; 之后手动改成 80 / 443 即可）。
     */
    httpsPort: envInt('WEB_HTTPS_PORT', 0),
    /** 自带 https 监听用 HTTP/2（allowHTTP1：老客户端照样走 HTTP/1.1）。关掉切回纯 https.createServer */
    http2: envBool('WEB_HTTP2', true),
    /** 证书链 PEM 路径(相对 web/server 解析) */
    sslCert: envStr('WEB_SSL_CERT', ''),
    /** 私钥 PEM 路径 */
    sslKey: envStr('WEB_SSL_KEY', ''),

    // ---- 对外 https 自动引导 ----
    /**
     * 站点对外地址(含 scheme, 例 `https://your.domain`)。服务端会探测它的 https 能否用，据此在
     * http/https 之间互相引导。留空 = 退回 `WEB_PUBLIC_ORIGIN` 里第一个 https 地址; 都没有 = 不引导。
     */
    publicUrl: envStr('WEB_PUBLIC_URL', '').replace(/\/+$/, ''),
    /** `auto` = 按探测结果自动引导; `off` = 彻底关掉(不探测也不跳转) */
    httpsRedirect: envStr('WEB_HTTPS_REDIRECT', 'auto') === 'off' ? ('off' as const) : ('auto' as const),
    /**
     * 重引导落点（可选，两个方向各自独立；留空 = 按来访主机名 / 对外地址推导）：
     *   WEB_REDIRECT_HTTPS —— 要被引到 https 的请求落在哪
     *   WEB_REDIRECT_HTTP  —— https 不可用时，要被引回 http 的请求落在哪
     * 填了就把**所有来访主机名**（含 IP / 内网名）的请求引到这个地址（路径与查询照搬）。
     */
    redirectHttps: envStr('WEB_REDIRECT_HTTPS', '').replace(/\/+$/, ''),
    redirectHttp: envStr('WEB_REDIRECT_HTTP', '').replace(/\/+$/, ''),
    /** 探测间隔(秒) */
    httpsProbeIntervalS: envInt('WEB_HTTPS_PROBE_INTERVAL_S', 60),
    /** 探测超时(毫秒), 超时按失败计 */
    httpsProbeTimeoutMs: envInt('WEB_HTTPS_PROBE_TIMEOUT_MS', 4000),
    /** 前端构建产物目录(相对 web/server 解析); 存在则由本进程托管 */
    clientDist: path.resolve(__dirname, '..', envStr('WEB_CLIENT_DIST', '../client/dist')),
    /** 出图结果等运行时文件目录 */
    dataDir: path.resolve(__dirname, '..', envStr('WEB_DATA_DIR', './data')),

    // ---- 鉴权 ----
    jwtSecret: envStr('WEB_JWT_SECRET', ''),
    jwtTtlS: envInt('WEB_JWT_TTL_S', 7 * 24 * 3600),
    cookieName: envStr('WEB_COOKIE_NAME', 'tomori_web_token'),
    cookieSecure: envBool('WEB_COOKIE_SECURE', production),
    /** 用户行的会话微缓存(ms): 本进程里的封禁/改角色/改资料会立刻失效缓存；这里只兜外部改库的生效延迟 */
    sessionCacheMs: envInt('WEB_SESSION_CACHE_MS', 15_000),

    // ---- 注册策略 ----
    registerEnabled: envBool('WEB_REGISTER_ENABLED', true),
    inviteCode: envStr('WEB_REGISTER_INVITE_CODE', ''),

    // ---- 首个高级管理员种子 ----
    superadminUsername: envStr('WEB_SUPERADMIN_USERNAME', ''),
    superadminPassword: envStr('WEB_SUPERADMIN_PASSWORD', ''),

    // ---- 数据库 API(独占 MySQL/Mongo 凭据的独立服务, database/ 项目) ----
    dbApi: {
        baseUrl: envStr('WEB_DB_API_URL', 'http://127.0.0.1:3004').replace(/\/+$/, ''),
        /** 与 database/ 的 .env 里 DB_API_TOKENS 的 web= 那段同值 */
        token: envStr('WEB_DB_API_TOKEN', ''),
        timeoutMs: envInt('WEB_DB_API_TIMEOUT_MS', 10000),
    },

    // ---- bot 代理 ----
    bot: {
        baseUrl: envStr('WEB_BOT_BASE_URL', 'http://127.0.0.1:3002').replace(/\/+$/, ''),
        /**
         * 默认 85s —— 略小于 web/README 里 nginx 的 `proxy_read_timeout 90s`，留出回包/传输时间。
         *
         * **不能按 bot 单次上游超时（20s）来定**：首次渲染经常是冷缓存，bot 要先把
         * 版本清单 / master 表 / music-data（十几 MB）/ 图片素材逐个拉一遍，
         * 一次查询里串起多次上游请求，20s 很容易在「刚启动/刚换版本」时被误判成超时。
         * 90s 仍然有上限，真挂了不会无限等。
         */
        timeoutMs: envInt('WEB_BOT_TIMEOUT_MS', 85000),
    },

    // ---- 反向: bot 调本站的 /api/bot/*（账号包查询与绑定码兑换）----
    /** 与 bot 的 WEB_PLATFORM_TOKEN 配成同一个值; 留空 = 整段 /api/bot 视为未启用(404) */
    botApiToken: envStr('WEB_BOT_TOKEN', ''),

    // ---- 上游公告(公开 JSON, 与 bot 的 gameApiBase 同源) ----
    bdon: {
        apiBase: envStr('WEB_BDON_API_BASE', 'https://api.bdon.moe').replace(/\/+$/, ''),
        cacheS: envInt('WEB_ANNOUNCEMENT_CACHE_S', 300),
        timeoutMs: envInt('WEB_BDON_TIMEOUT_MS', 15000),
    },

    /**
     * StarMoe 开放平台(可选): 用户把存档用 StarMoe Box 上传到 StarMoe 账号并授权给本站后,
     * 服务端凭应用密钥调用 `/api/open/v1/saves/{saveServer}/{accountID}` 读回原始存档。
     * 需要在 https://bdon.moe/open-platform 创建应用并填好 Client ID / Secret(Secret 只放服务端);
     * 两项都留空 = 「StarMoe 云存档」导入入口不出现。
     */
    starmoe: {
        openClientId: envStr('WEB_STARMOE_OPEN_CLIENT_ID', ''),
        openClientSecret: envStr('WEB_STARMOE_OPEN_CLIENT_SECRET', ''),
        openApiBase: envStr('WEB_STARMOE_OPEN_API_BASE', 'https://passport.bdon.moe').replace(/\/+$/, ''),
        /** 用户授权页(带上 ?invite=<clientID>); 默认主站账号页 */
        invitePage: envStr('WEB_STARMOE_OPEN_INVITE_PAGE', 'https://bdon.moe/account'),
        /** 上传存档指引(Android 虚拟机教程) */
        guideUrl: envStr('WEB_STARMOE_BOX_GUIDE_URL', 'https://bdon.moe/account/box/guide'),
        timeoutMs: envInt('WEB_STARMOE_OPEN_TIMEOUT_MS', 20000),
        /** 开放平台对存档的硬限制: gzip ≤ 8MiB, 解压后 JSON ≤ 32MiB */
        maxGzipBytes: 8 * 1024 * 1024,
        maxJsonBytes: 32 * 1024 * 1024,
    },

    /**
     * 谱面聚合模型（music-data.json，挑战live「最大出分」用）。
     * 与 bot 的「歌曲meta」同一份上游 —— 但 web 自己拉、自己落盘，不读 bot 的缓存目录。
     * 2026-12-27 起静态资源统一迁到 storage-next 的 `current/music/{语言}/`（旧 storage.bdon.moe 仅过渡 14 天）。
     */
    musicDataUrl: legacyAssetsUrl(envStr('WEB_MUSIC_DATA_URL', `${STORAGE_NEXT_BASE}/music/zh-cn/music-data.json`)),

    /**
     * 精确组卡模式（ournotes-deck WASM）的歌曲数据站点：按区服分两条线，intl 线给港澳台/韩/国际服用，
     * jp 线单独发布。站点下的 build.json 指向 replay manifest，manifest 里有 deck-data.json 与发布引擎。
     * 浏览器不直连（确保走服务端代理、并实时拼主数据 overlay）。
     */
    deck: {
        musicDataSite: legacyAssetsUrl(envStr('WEB_DECK_MUSIC_DATA_SITE', `${STORAGE_NEXT_BASE}/music/zh-cn`)).replace(/\/+$/, ''),
        musicDataSiteJp: legacyAssetsUrl(envStr('WEB_DECK_MUSIC_DATA_SITE_JP', `${STORAGE_NEXT_BASE}/music/ja-jp`)).replace(/\/+$/, ''),
        timeoutMs: envInt('WEB_DECK_UPSTREAM_TIMEOUT_MS', 20000),
        maxDeckDataBytes: envInt('WEB_DECK_DATA_MAX_BYTES', 32 * 1024 * 1024),
    },

    // ---- haneoka.org（只用于「导出 haneoka 卡库 JSON」：JSON 里要写上它当前的数据版本号）----
    haneoka: {
        baseUrl: envStr('WEB_HANEOKA_BASE', 'https://haneoka.org').replace(/\/+$/, ''),
        /** 数据版本号的进程内缓存（秒）。版本换得很少，抓不到就省略字段，不阻塞导出 */
        releaseCacheS: envInt('WEB_HANEOKA_RELEASE_CACHE_S', 600),
        timeoutMs: envInt('WEB_HANEOKA_TIMEOUT_MS', 8000),
    },

    // ---- 上游数据源(与 bot 同源, 但 web 自己拉, 不经过 bot) ----
    /** 主数据(歌曲/乐团/文本) */
    metaBase: envStr('WEB_META_BASE', 'https://metadata.bdon.moe').replace(/\/+$/, ''),
    /** 素材与谱面(封面、谱面清单与资源、音频); 2026-12-27 起迁至 storage-next 的 current/ 目录 */
    assetBase: legacyAssetsUrl(envStr('WEB_ASSET_BASE', STORAGE_NEXT_BASE)).replace(/\/+$/, ''),
    /** 谱面与清单的磁盘缓存 */
    chartCacheDir: path.resolve(__dirname, '..', envStr('WEB_CHART_CACHE_DIR', './data/chartcache')),
    /** 主数据表的磁盘缓存(整表很大, 必须落盘) */
    masterCacheDir: path.resolve(__dirname, '..', envStr('WEB_MASTER_CACHE_DIR', './data/mastercache')),
    /** 上传的谱面音频(只收 mp3) */
    chartAudioDir: path.resolve(__dirname, '..', envStr('WEB_CHART_AUDIO_DIR', './data/chart-audio')),
    /** 是否允许用户上传音频。关掉后自制谱只能引用上游音源 */
    chartAudioUpload: envBool('WEB_CHART_AUDIO_UPLOAD', true),
    /** 上传的谱面封面(只收 png/jpg/webp) */
    chartCoverDir: path.resolve(__dirname, '..', envStr('WEB_CHART_COVER_DIR', './data/chart-covers')),
    /**
     * 「自带音源」谱面默认借用的场景模板(官方歌 id, 逗号分隔, 依次回退)。
     * 网页播放清单要从官方 bundle 取场景/素材, 所以独立音源的谱面也得指一首官方歌 ——
     * 只是它不再决定曲名与音源, 只提供场景。默认 100001: 四档难度齐全。
     */
    chartSceneTemplateIds: (() => {
        const ids = envList('WEB_CHART_SCENE_TEMPLATE_IDS')
            .map(Number)
            .filter(n => Number.isInteger(n) && n > 0);
        return ids.length ? ids : [100001];
    })(),

    // ---- 业务 ----
    /** 查询未指定服务器时用的默认服; 与 bot 的 DEFAULT_SERVER_CHAIN 首项保持一致 */
    defaultServer: normalizeServer(envStr('WEB_DEFAULT_SERVER', 'tw')) ?? ('tw' as const),
    cutoffCacheS: envInt('WEB_CUTOFF_CACHE_S', 60),
    /** 采样超过这么久没更新就提示"数据可能滞后"(bot 降级到 SQLite 时会这样) */
    cutoffStaleMs: envInt('WEB_CUTOFF_STALE_MS', 3 * 3600 * 1000),
    /** 聊天室单次查询结果的落盘保留时长(秒), 到期由清理任务删除 */
    attachmentTtlS: envInt('WEB_ATTACHMENT_TTL_S', 14 * 24 * 3600),
    /** 头像文件保留目录(相对 web/server), 与聊天附件分开存 */
    avatarDir: path.resolve(__dirname, '..', envStr('WEB_AVATAR_DIR', './data/avatars')),
    /** 论坛帖子里上传的图片与视频(内容寻址落盘) */
    forumMediaDir: path.resolve(__dirname, '..', envStr('WEB_FORUM_MEDIA_DIR', './data/forum-media')),
    /** 是否允许往论坛传视频。关掉后只能传图片 */
    forumVideoUpload: envBool('WEB_FORUM_VIDEO_UPLOAD', true),
    /** 单条视频大小上限(MB)。视频不转码, 原样落盘; 改完要重启 */
    forumVideoMaxMb: envInt('WEB_FORUM_VIDEO_MAX_MB', 100),

    // ---- Sonolus 服务器 ----
    sonolus: {
        /** 总开关: 关掉后整个 /sonolus 不挂载 */
        enabled: envBool('WEB_SONOLUS_ENABLE', true),
        /** 对外可达的绝对基址(手机上的 Sonolus 客户端要能直接拉); 留空则按请求头推导 */
        publicUrl: envStr('WEB_SONOLUS_PUBLIC_URL', '').replace(/\/+$/, ''),
        /** 本地引擎包目录(优先于 npm 包); 放 engine.json + Engine* 资源 */
        engineDir: path.resolve(__dirname, '..', envStr('WEB_SONOLUS_ENGINE_DIR', './data/sonolus/engine')),
        /** 转换出的 LevelData 磁盘缓存 */
        cacheDir: path.resolve(__dirname, '..', envStr('WEB_SONOLUS_CACHE_DIR', './data/sonolus/levels')),
        /** 列表每页条数(与 sonolus-express 一致) */
        pageSize: envInt('WEB_SONOLUS_PAGE_SIZE', 20),
        /**
         * 是否把**游戏内的官方素材**做成 item 并让谱面默认使用（皮肤/打击音效/背景）。
         * 关掉即完全回到引擎自带那套（pixel / vanilla / none）—— 观感出问题时一键回退。
         */
        officialAssets: envBool('WEB_SONOLUS_OFFICIAL_ASSETS', true),
        /**
         * **镜像 haneoka.org 的成品素材**（皮肤/打击音/粒子/背景）—— 同一套引擎的官方宿主，
         * 它的四个 item 就是权威素材（自己按游戏图集拼的那套是很接近的仿制，细节上对不齐）。
         * 上游取不到时自动回退到自研素材，再回退到引擎自带那套。
         */
        mirror: envBool('WEB_SONOLUS_MIRROR', true),
        /** 上游站点基址 */
        mirrorBase: envStr('WEB_SONOLUS_MIRROR_BASE', 'https://haneoka.org'),
        /** 上游引擎 item 名（从它身上读四个子项的名字） */
        mirrorEngine: envStr('WEB_SONOLUS_MIRROR_ENGINE', 'ourNotes'),
        /** 上游 item JSON 的落盘缓存（素材本体进 srl 内容寻址存储） */
        mirrorDir: path.resolve(__dirname, '..', envStr('WEB_SONOLUS_MIRROR_DIR', './data/sonolus/mirror')),
        /**
         * `Sonolus-Version` 响应头的值; 留空 = 不发(默认)。
         * 规范说它可选, 但所有真实服务器都发(官方工具包无条件带), 客户端有可能据此判断
         * 该用哪一代 item 格式 —— 万一「关卡/引擎」页加载失败排查到与 payload 无关时,
         * 把它设成 1.1.4 试一次即可, 不用改代码。
         */
        versionHeader: envStr('WEB_SONOLUS_VERSION_HEADER', ''),
    },

    // ---- 敏感词 ----
    /** 词库文件; 一行一个词, # 开头是注释。改完自动生效, 不用重启 */
    sensitiveWordsFile: envStr('WEB_SENSITIVE_WORDS_FILE', './data/sensitive-words.txt'),
    /** 临时追加的词, 逗号分隔(适合丢几个不想写进文件的) */
    sensitiveWords: envList('WEB_SENSITIVE_WORDS'),
} as const;

/** 生产环境的致命配置缺失在启动时就要报出来, 而不是等到第一个请求 */
export function assertConfig(): void {
    if (!config.jwtSecret || config.jwtSecret.length < 16) {
        const msg = 'WEB_JWT_SECRET 未配置或过短(至少 16 字符); 它是登录令牌的签名密钥, 必须自己生成一个随机串';
        if (config.production) throw new Error(msg);
        console.warn(`[config] 警告: ${msg} —— 开发模式暂用固定密钥, 切勿用于公网`);
    }
    if (config.cookieSecure && config.publicOrigins.every(o => o.startsWith('http://'))) {
        console.warn('[config] WEB_COOKIE_SECURE=true 但公开来源全是 http://, 浏览器不会带上 Cookie');
    }
}

/** 开发模式下没配密钥时的兜底; 生产已在 assertConfig 里拦下 */
export const jwtSecret = (): string => config.jwtSecret || 'dev-only-insecure-secret-do-not-deploy';
