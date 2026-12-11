import { config } from '../config';

/**
 * 聊天文案里的「网页」指代。
 *
 * 配了 WEB_SITE_URL（config.webSiteUrl）时返回 `网页 https://… ` —— **末尾留了一个空格**，
 * 网址与后面的中文之间要隔开（项目里 URL 嵌句的既有写法，见 features/types/Player.ts）；
 * 没配时只返回「网页」（无空格）。两种写法都直接接「的」或动词：
 * `到${webSiteHint()}的「我的账号」…` → 到网页 https://… 的「我的账号」… / 到网页的「我的账号」…
 *
 * 只给用户看的文案用；与 config.webPlatformBase（bot → 网页的 API 地址, 常是内网地址）无关。
 */
export function webSiteHint(): string {
    return config.webSiteUrl ? `网页 ${config.webSiteUrl} ` : '网页';
}
