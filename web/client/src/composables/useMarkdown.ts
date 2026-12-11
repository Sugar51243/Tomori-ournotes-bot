import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { computed, type Ref } from 'vue';
import { linkifyMentions } from '@/utils/mention';

/**
 * 论坛正文的 Markdown 渲染。
 *
 * **用户输入永远不直接进 v-html** —— marked 产出 HTML 后必须过一遍 DOMPurify,
 * 否则一个 `<img onerror=...>` 就能偷走登录态。这里把两者绑在一起,
 * 让"忘了净化"这件事在结构上不可能发生。
 */

marked.setOptions({
    gfm: true,
    breaks: true, // 中文书写习惯: 单换行就该断行
});

/** 允许的标签/属性白名单。比默认值再收紧一点: 不要表单、不要 iframe、不给媒体自动播放 */
const PURIFY_CONFIG = {
    ALLOWED_TAGS: [
        'p', 'br', 'hr', 'strong', 'em', 'del', 's', 'u', 'blockquote',
        'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
        'ul', 'ol', 'li', 'code', 'pre',
        'a', 'img', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
        'span', 'div', 'sup', 'sub',
        // 帖子里的视频: 只给播放器本体, 不给 autoplay(白名单里根本不出现它)
        'video', 'source',
    ],
    // 注意: DOMPurify 对「非 URI 安全」的白名单属性还会拿 ALLOWED_URI_REGEXP 校验它的值,
    // 所以 preload="metadata" 这类非 URL 值会被丢掉 —— 干脆不白名单它, 视频按浏览器默认预载走。
    ALLOWED_ATTR: ['href', 'title', 'alt', 'src', 'class', 'colspan', 'rowspan', 'align', 'controls', 'poster'],
    ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|\/|#)/i,
    // 外链一律新窗口打开, 且不给 opener
    ADD_ATTR: ['target', 'rel'],
};

// 给所有链接补上 target/rel(DOMPurify 的 hook 是全局的, 只需挂一次)
DOMPurify.addHook('afterSanitizeAttributes', node => {
    if (node instanceof Element && node.tagName === 'A' && node.hasAttribute('href')) {
        node.setAttribute('target', '_blank');
        node.setAttribute('rel', 'noopener noreferrer nofollow');
    }
});

/**
 * 独占一行的媒体直链自动变成播放器: 本站上传的(`/api/forum/media/<sha1>.mp4|webm`)
 * 或直链到别处的 .mp4/.webm。写 `<video>` 标签也行, 这只是给手贴链接的人省事。
 * 代码块里的原样保留(讲怎么贴链接的帖子不该真被换成播放器)。
 */
function embedBareMedia(source: string): string {
    const line = /^[ \t]*(\/api\/forum\/media\/[a-f0-9]{40}\.(?:mp4|webm)|https?:\/\/[^\s"'<>]+\.(?:mp4|webm)(?:\?[^\s"'<>]*)?)[ \t]*$/i;
    let inFence = false;
    return source
        .split('\n')
        .map(l => {
            if (/^\s{0,3}(?:```|~~~)/.test(l)) {
                inFence = !inFence;
                return l;
            }
            if (inFence) return l;
            const m = line.exec(l);
            return m ? `<video src="${m[1]}" controls></video>` : l;
        })
        .join('\n');
}

/**
 * 给表格套一层可横向滚动的容器。
 *
 * 数据帖里 5-6 列的对照表非常常见，`.md table` 是 `width: 100%` 且不换行，
 * 手机上会把整页撑横（`pre` 早有 overflow，表格没有）。markdown 不会嵌套表格，
 * 所以按 `<table>…</table>` 配对包一层就够了；`div` 在白名单里，净化不会把它剥掉。
 */
function wrapTables(html: string): string {
    if (!html.includes('<table')) return html;
    return html.replace(/<table[\s\S]*?<\/table>/gi, m => `<div class="md-table">${m}</div>`);
}

export function renderMarkdown(source: string): string {
    // 先认 @ 再认裸媒体链接：两者改写的目标不同（一个是 `[](…)`，一个是 `<video>`），
    // 各自都跳过代码块，先后顺序不影响结果。
    const html = marked.parse(embedBareMedia(linkifyMentions(source ?? '')), { async: false }) as string;
    return DOMPurify.sanitize(wrapTables(html), PURIFY_CONFIG);
}

/**
 * 净化一段现成的 HTML(游戏公告的正文来自上游, 同样是外部内容)。
 * 上游被投毒时, 这里就是最后一道防线。
 */
export function sanitizeHtml(html: string): string {
    return DOMPurify.sanitize(wrapTables(html ?? ''), PURIFY_CONFIG);
}

/** 响应式的版本: 传一个 ref 进去, 得到净化后的 HTML */
export function useMarkdown(source: Ref<string> | (() => string)) {
    const html = computed(() => renderMarkdown(typeof source === 'function' ? source() : source.value));
    return { html };
}

/** 列表页的摘要: 去掉 Markdown 记号与 HTML 标签(上传的媒体是标签形式), 只留纯文本 */
export function markdownToPlain(source: string, max = 160): string {
    const text = (source ?? '')
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/`([^`]*)`/g, '$1')
        .replace(/<[^>]*>/g, ' ')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/^\s{0,3}#{1,6}\s+/gm, '')
        .replace(/^\s{0,3}>\s?/gm, '')
        .replace(/[*_~]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    return text.length > max ? `${text.slice(0, max)}…` : text;
}
