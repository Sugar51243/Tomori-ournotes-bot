/**
 * @（艾特）的写法与渲染改写。
 *
 * 存储语法固定为 `@[昵称](user:12)` —— **存 id 不存昵称**：昵称能改、也可能重名，
 * 只存昵称的话过几天这个 @ 就指向别人了。
 *
 * ⚠ 服务端 `server/src/services/mentions.ts` 的 `MENTION_RE` 必须与这里的**语义一模一样**
 * （它负责从正文里挑出要通知谁）。两边是分开的两个项目、没有共享包，
 * 这条注释就是约定 —— **改一边必须改另一边**，否则会出现「渲染出来了却没发通知」
 * 或者反过来，这是最难查的一类错位。
 */

/**
 * 昵称部分用**惰性**匹配：昵称里允许出现 `]`（服务端的 isValidNickname 只挡控制字符），
 * 用贪婪的 `[^\]]*` 会让 `@[a]b](user:1)` 整条匹配不上，@ 就静默失效了。
 * id 限死 1~10 位：id 是 BIGINT UNSIGNED，不设上界的话手写的超长数字经 Number()
 * 会四舍五入成**另一个用户**。
 *
 * `＠` 是**全角**的 at（U+FF20）：中文输入法开着全角标点时打出来的就是它，
 * 只认半角的话「为什么我 @ 不出来」永远不会在开发机上复现。
 */
export const MENTION_RE = /[@＠]\[([^\n]{0,64}?)\]\(user:(\d{1,10})\)/g;

/** 昵称里会破坏 `[...]` 结构的字符，插进正文前先摘掉（id 才是权威，昵称只是给人看的） */
const UNSAFE_LABEL = /[\\`[\]<>\n\r]/g;

/** 把选人器选中的用户拼成正文里的 @ 语法 */
export function buildMention(userId: number, nickname: string): string {
    const label = (nickname || `用户${userId}`).replace(UNSAFE_LABEL, '').trim() || `用户${userId}`;
    return `@[${label}](user:${userId})`;
}

/**
 * 进链接文本前把会改变 Markdown 结构的字符转义掉（marked 会还原，肉眼看不出差别）。
 *
 * 不转义的话昵称里的 `<img src=x onerror=…>` 会被 marked 当 HTML 原样吐出去 ——
 * 后面 DOMPurify 那道墙拦得住，但那是最后一道防线，不该把自家生成的构造押在它身上。
 */
function escapeLabel(label: string): string {
    return label.replace(/[\\`[\]<>*_]/g, c => `\\${c}`);
}

/** 一行里按行内代码 `` ` `` 切成段，只在非代码段上做替换 */
function replaceOutsideInlineCode(line: string, fn: (seg: string) => string): string {
    return line
        .split(/(`[^`]*`)/)
        .map(seg => (seg.length >= 2 && seg.startsWith('`') && seg.endsWith('`') ? seg : fn(seg)))
        .join('');
}

/**
 * 渲染前把 `@[昵称](user:12)` 改成可点的 `[@昵称](/u/12)`（`/u/:id` 是现成的用户主页路由）。
 *
 * 逐行处理，**跳过围栏代码块与行内代码** —— 帖子里讲「怎么写 @」时贴的例子不该被改花。
 * 逐行 split/join 是为了让换行原样保留（拼回去还是一个字符不多不少）。
 */
export function linkifyMentions(source: string): string {
    let inFence = false;
    return (source ?? '')
        .split('\n')
        .map(line => {
            if (/^\s{0,3}(?:```|~~~)/.test(line)) {
                inFence = !inFence;
                return line;
            }
            if (inFence) return line;
            return replaceOutsideInlineCode(line, seg => {
                MENTION_RE.lastIndex = 0;
                return seg.replace(MENTION_RE, (_m, label: string, id: string) => `[${escapeLabel(label)}](/u/${id})`);
            });
        })
        .join('\n');
}
