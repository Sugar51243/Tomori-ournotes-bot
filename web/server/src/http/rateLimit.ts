import type { Request, RequestHandler, Response } from 'express';
import { AppError } from './errors';
import { config } from '../config';

/**
 * 进程内滑动窗口限流。单进程部署够用; 将来多实例要换成 Redis 之类的共享计数。
 * 键默认取 req.ip —— 只有在 trustProxy 配置正确时才等于真实客户端 IP。
 */

interface Bucket {
    /** 命中时刻(ms), 按时间升序 */
    hits: number[];
}

const buckets = new Map<string, Bucket>();

/** 定期清掉空桶, 否则被扫过的 IP 会永久占内存 */
const CLEANUP_MS = 10 * 60 * 1000;
const cleanupTimer = setInterval(() => {
    const deadline = Date.now() - CLEANUP_MS;
    for (const [key, bucket] of buckets) {
        if (!bucket.hits.length || bucket.hits[bucket.hits.length - 1] < deadline) buckets.delete(key);
    }
}, CLEANUP_MS);
cleanupTimer.unref?.();

export interface RateLimitOptions {
    windowMs: number;
    max: number;
    /** 默认按 IP; 传 scope 可让不同用途各自计数(登录与注册互不影响) */
    scope: string;
    message?: string;
}

export function rateLimit(opts: RateLimitOptions): RequestHandler {
    return (req: Request, res: Response, next) => {
        const ip = req.ip ?? req.socket.remoteAddress ?? 'unknown';
        const key = `${opts.scope}:${ip}`;
        const now = Date.now();
        const bucket = buckets.get(key) ?? { hits: [] };
        // 丢掉窗口外的命中
        const cutoff = now - opts.windowMs;
        while (bucket.hits.length && bucket.hits[0] < cutoff) bucket.hits.shift();

        if (bucket.hits.length >= opts.max) {
            const retryS = Math.ceil((bucket.hits[0] + opts.windowMs - now) / 1000);
            res.setHeader('Retry-After', String(Math.max(retryS, 1)));
            return next(new AppError('RATE_LIMITED', opts.message ?? `操作过于频繁，请 ${Math.max(retryS, 1)} 秒后再试`));
        }

        bucket.hits.push(now);
        buckets.set(key, bucket);
        next();
    };
}

/** 登录成功后清掉失败计数, 免得正常用户被自己之前的输错拖累 */
export function resetRateLimit(scope: string, req: Request): void {
    const ip = req.ip ?? req.socket.remoteAddress ?? 'unknown';
    buckets.delete(`${scope}:${ip}`);
}

export const limits = {
    login: { scope: 'login', windowMs: 15 * 60 * 1000, max: 10 },
    register: { scope: 'register', windowMs: 60 * 60 * 1000, max: 5 },
    write: { scope: 'write', windowMs: 60 * 1000, max: 20, message: '发布太频繁了，缓一缓再发' },
    query: { scope: 'query', windowMs: 60 * 1000, max: 30, message: '查询太频繁了，稍等一下' },
    // bot(单机进程)调 /api/bot/*: 一路查询会连带几个请求, 放宽但不放任
    bot: { scope: 'bot-api', windowMs: 60 * 1000, max: 120 },
    // 谱面保存要留出自动保存的量, 所以比 write 宽; 发布与上传各自独立计数
    chartSave: { scope: 'chart-save', windowMs: 60 * 1000, max: 60, message: '保存太频繁了，稍等一下' },
    chartPublish: { scope: 'chart-publish', windowMs: 60 * 1000, max: 10, message: '发布太频繁了，缓一缓再发' },
    puzzlePublish: { scope: 'puzzle-publish', windowMs: 60 * 1000, max: 10, message: '发布太频繁了，缓一缓再发' },
    chartUpload: { scope: 'chart-upload', windowMs: 60 * 60 * 1000, max: 10, message: '上传音频太频繁了，稍后再试' },
    // 单独一个桶: 建一张自带音源的谱要传一次音频 + 一次封面, 共用 chartUpload 的配额会被吃掉一半
    chartCover: { scope: 'chart-cover', windowMs: 60 * 60 * 1000, max: 20, message: '上传封面太频繁了，稍后再试' },
    // Sonolus 客户端会连拉列表/详情，放宽一点；谱面转换是 CPU 活，稍紧
    // （资源类请求 /sonolus/srl/*、bgm、cover 不限流：内容寻址 + 客户端会按 Range 多次取）
    sonolusList: { scope: 'sonolus-list', windowMs: 60 * 1000, max: 120, message: '请求太频繁了，稍等一下' },
    sonolusConvert: { scope: 'sonolus-convert', windowMs: 60 * 1000, max: 60, message: '请求太频繁了，稍等一下' },
    // 一份账号包解析后是几百 KB, 比普通写重得多; 正常用户一天也导不了几次
    gameAccountImport: { scope: 'game-account-import', windowMs: 60 * 60 * 1000, max: 15, message: '导入太频繁了，稍后再试' },
    // 论坛媒体: 图片小可以多发几张; 视频又大又吃磁盘, 单独一个更紧的桶
    forumImage: { scope: 'forum-image', windowMs: 60 * 60 * 1000, max: 60, message: '上传太频繁了，稍后再试' },
    forumVideo: { scope: 'forum-video', windowMs: 60 * 60 * 1000, max: 10, message: '上传视频太频繁了，稍后再试' },
    // 主数据 bundle 是 25KB 的静态数据, 客户端按版本缓存, 但不妨人无脑刷
    gameAccountBundle: { scope: 'game-account-bundle', windowMs: 60 * 1000, max: 60, message: '请求太频繁了，稍等一下' },
    // 截图识别: 一张图一次请求(客户端逐张传), 一次导入可能十几张; 识别是 CPU 活, 给足但不放任
    recognition: { scope: 'game-account-recognition', windowMs: 60 * 60 * 1000, max: 120, message: '识别太频繁了，稍后再试' },
    // StarMoe 云存档读取: 每次都要向开放平台下载一份几 MB 的 gzip, 还会占用对方的全局限流
    starmoeSave: { scope: 'game-account-starmoe', windowMs: 60 * 1000, max: 10, message: '读取云端存档太频繁了，稍等一下' },
    // 精确组卡: 运行时描述与代理 deck-data / 实时主数据 overlay / 缺失谱面补齐
    deckRuntime: { scope: 'deck-runtime', windowMs: 60 * 1000, max: 60, message: '请求太频繁了，稍等一下' },
    deckFile: { scope: 'deck-file', windowMs: 60 * 1000, max: 120, message: '请求太频繁了，稍等一下' },
    deckMaster: { scope: 'deck-master', windowMs: 60 * 1000, max: 60, message: '请求太频繁了，稍等一下' },
    deckCharts: { scope: 'deck-charts', windowMs: 60 * 1000, max: 60, message: '请求太频繁了，稍等一下' },
    // 前端每次路由切换上报一次页面访问(游客也报), 正常浏览远低于这个数
    pageview: { scope: 'pageview', windowMs: 60 * 1000, max: 120 },
} as const;

/** 供 /api/health 观测用 */
export function rateLimitBucketCount(): number {
    return buckets.size;
}

export const rateLimitConfig = config;
