import type { LocalizationTag, LocalizationText, Tag } from './types';

/**
 * 文本的「内部记录 → 线上字符串」转换。
 *
 * Sonolus 的线上格式里文本字段是**纯字符串**：规范写的 `title: Text | (string & {})` 里，
 * `Text` 是内置文案 key（`'#TITLE'` 这类）的联合，也就是字符串；多语言记录叫
 * `LocalizationText`，只出现在 `@sonolus/core` 的 **database** 模型里。
 * 官方 @sonolus/express 正是这么做的：内部存记录，出线前用 localize() 闭包选成一条。
 *
 * 把记录直接发出去，客户端按字符串解析会失败，且**整个响应作废**
 * （表现为 HTTP 200 但报「加载服务器信息失败」）。
 *
 * 回退顺序与官方实现一致：请求的语言 → en → 记录里的第一条。
 */
export function localize(text: LocalizationText | string | undefined, locale: string): string {
    if (text === undefined) return '';
    if (typeof text === 'string') return text;
    return text[locale] ?? text.en ?? Object.values(text)[0] ?? '';
}

/** 请求里的 `?localization=`；没给或不认识就按 en（客户端只认规范列出的那十几个 locale，多语言记录里没有的 key 自然会回退） */
export function localeOf(value: unknown): string {
    return typeof value === 'string' && value ? value : 'en';
}

/** 元数据文件里的 tag（title 是记录）→ 线上 tag（title 是字符串） */
export function localizeTag(tag: LocalizationTag, locale: string): Tag {
    return { ...(tag.title ? { title: localize(tag.title, locale) } : {}), ...(tag.icon ? { icon: tag.icon } : {}) };
}
