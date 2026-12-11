import { ASSET_BASE } from '@/config/asset';
import type { ServerKey } from '@/types/api';

/**
 * 游戏素材的 URL 构造（客户端侧）。
 *
 * ⚠️ 这套模板是**逐条对照 bot 的 `src/upstream/assets.ts`** 写出来的，两边必须一致：
 * 那边已经在真实 CDN 上验证过每一条（包括「每个路径段的末段要重复一次当文件名」这个坑）。
 * 改这里之前先去看那边，别凭直觉改。
 *
 * 形状: {assetBase}/{assetRegion}/{locale}/{路径}/{末段}/{末段}.webp
 */

/** 素材 CDN 的区域段与可用语言目录 —— 与 bot 的 ServerProfile 同源 */
const ASSET_PROFILE: Record<ServerKey, { region: string; locales: string[]; defaultLocale: string }> = {
    // 港澳台服：简中优先（用户指定），繁中退居其后
    tw: { region: 'tw', locales: ['zh-Hans', 'zh-Hant', 'ja', 'en', 'ko'], defaultLocale: 'zh-Hans' },
    // 日服素材只有日文目录：assets.bdon.moe/jp/zh-Hans/... 实测一律 404
    jp: { region: 'jp', locales: ['ja'], defaultLocale: 'ja' },
    kr: { region: 'kr', locales: ['ko'], defaultLocale: 'ko' },
    en: { region: 'en', locales: ['en'], defaultLocale: 'en' },
};

function localeFor(server: ServerKey, locale?: string): string {
    const p = ASSET_PROFILE[server];
    if (locale && p.locales.includes(locale)) return locale;
    return p.defaultLocale;
}

/** 把路径按段编码后拼起来 —— 路径里不会有用户输入，但素材名带空格/特殊字符时得转义 */
function joinPath(path: string): string {
    return path
        .split('/')
        .filter(Boolean)
        .map(encodeURIComponent)
        .join('/');
}

/** 通用资源 URL；path 形如 "MemberCard/123/member_thumbnail/member_thumbnail.webp" */
export function assetUrl(server: ServerKey, path: string, locale?: string): string {
    return `${ASSET_BASE}/${ASSET_PROFILE[server].region}/${localeFor(server, locale)}/${joinPath(path)}`;
}

/** 成员卡缩略图。注意用的是**卡片 id**，不是 assetID */
export function cardThumbUrl(server: ServerKey, cardId: number, locale?: string): string {
    return assetUrl(server, `MemberCard/${cardId}/member_thumbnail/member_thumbnail.webp`, locale);
}

/** 留影卡缩略图。这张用的是 assetId */
export function supportThumbUrl(server: ServerKey, assetId: number, locale?: string): string {
    return assetUrl(server, `SupportCard/${assetId}/snap_thumbnail/snap_thumbnail.webp`, locale);
}

/** 角色头像 */
export function characterIconUrl(server: ServerKey, characterId: number, locale?: string): string {
    return assetUrl(server, `Character/Image/${characterId}/character_face_icon/character_face_icon.webp`, locale);
}

/** 乐团小图标（方形，适合列表格）。乐队道具没有自己的图标资源，借用所属乐团的这个 */
export function bandSmallIconUrl(server: ServerKey, bandId: number, locale?: string): string {
    return assetUrl(server, `Band/${bandId}/band_small_Icon/band_small_Icon.webp`, locale);
}

/** 道具图标；imagePath 形如 "Item/exp/item_icon_exp_004"（末段要重复一次当文件名） */
export function itemIconUrl(server: ServerKey, imagePath: string, locale?: string): string {
    if (!imagePath) return '';
    const name = imagePath.split('/').at(-1) ?? imagePath;
    return assetUrl(server, `${imagePath}/${name}.webp`, locale);
}

/** 歌曲封面；jacketName 形如 jkt_001_100020 */
export function jacketUrl(server: ServerKey, jacketName: string, locale?: string): string {
    if (!jacketName) return '';
    return assetUrl(server, `Image/Jacket/${jacketName}/${jacketName}.webp`, locale);
}
