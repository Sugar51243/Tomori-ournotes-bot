import type { ChartDifficulty } from '@/types/chart';

/**
 * 上游素材站 —— 静态资源的来源**写死在客户端**。
 *
 * 谱面包的资源（场景/音符/特效/着色器，一张谱约 40 MB，多张谱共用）由浏览器
 * **直连 CDN**，不再经本站服务器中转：少一跳、首包更快，也不拿本站带宽去搬别人的素材。
 * 上游对本域名的素材带 `access-control-allow-origin: *`、`accept-ranges: bytes` 与长缓存，
 * `fetch` / `<img crossOrigin>` / WebAudio 都能直接用。
 *
 * 2026-12-27 起素材站迁到 storage-next 的 `moenotes-assets/current/`（旧 assets.bdon.moe
 * 仅保留 14 天过渡）：谱面站在 `current/chart-site/`，游戏图片按语言别名分目录
 * （zh-cn/zh-tw/ja-jp/en-us/ko-kr）。
 *
 * ⚠️ 两件事改代码前必须知道：
 *  1. 这里的基址要与 server 的 `WEB_ASSET_BASE`(server/src/config.ts) 指向同一处，
 *     否则会出现"官方谱能放、自制谱放不了"这类半截故障。
 *  2. `VITE_*` 是**构建期**注入的常量：改了 `client/.env` 必须重新 build 客户端，
 *     只重启服务端不生效。
 */
const DEFAULT_ASSET_BASE = 'https://storage-next.bdon.moe/moenotes-assets/current';

/** 旧素材站基址（含迁移前 .env 里遗留的值）→ 新地址；其它自定义基址原样使用 */
function normalizeAssetBase(raw: string): string {
    const v = raw.replace(/\/+$/, '');
    return v === 'https://assets.bdon.moe' ? DEFAULT_ASSET_BASE : v;
}

export const ASSET_BASE = normalizeAssetBase(import.meta.env.VITE_ASSET_BASE || DEFAULT_ASSET_BASE);

/** chart-site 下的资源；清单里的路径形如 `assets/<sha>.png` / `charts/<id>_<难度>.json` */
export function chartSiteAsset(relPath: string): string {
    return `${ASSET_BASE}/chart-site/${relPath.replace(/^\/+/, '')}`;
}

/**
 * 官方谱面的清单地址。播放器拿它当 `src`，并把资源按 `new URL('../', src)` 解析。
 *
 * **故意不走上游原清单**：上游清单里全是相对路径（挂到我们站上会被解析到本站），
 * 而且音效是 FLAC —— 一部分手机浏览器（iOS 的 WebAudio、一些安卓内核）解不开，
 * 播放器一预载音效就整个载入失败。服务端 `/api/charts/manifest/...` 会把相对路径
 * 改写成素材站绝对地址、并把音效换成转好的 wav（见 server/src/services/chartManifest.ts）。
 * 除清单本身外，几万条静态素材仍然是浏览器直连素材站。
 */
export function chartManifestUrl(musicId: number, difficulty: ChartDifficulty): string {
    return `/api/charts/manifest/${musicId}/${difficulty}.json`;
}
