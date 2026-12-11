/**
 * 正文里 @（艾特）的解析。
 *
 * 写法固定为 `@[昵称](user:12)` —— **存的是用户 id，不是昵称**：
 * 昵称能改、也可能重名，只存昵称的话过几天这个 @ 就指向别人了。
 *
 * ⚠ 客户端 `client/src/composables/useMarkdown.ts` 的 `linkifyMentions()` 认的是**同一套语法**。
 * 两边是分开的两个项目、没有共享包，这条注释就是它们之间的约定 —— **改一边必须改另一边，
 * 而且正则的语义要一模一样**：对不上的话会出现「有通知但渲染不出来」这种最难查的错位。
 */

/**
 * 昵称部分用**惰性**匹配：昵称里允许出现 `]`（`isValidNickname` 只挡控制字符），
 * 用贪婪的 `[^\]]*` 会让 `@[a]b](user:1)` 整条匹配不上 —— 那就既不渲染也不发通知，
 * 静默失效。惰性的 `[^\n]{0,64}?` 会一直扩到「后面正好跟 `(user:…`」为止。
 *
 * id 部分限死 1~10 位：id 是 BIGINT UNSIGNED，不设上界的话
 * 手写 `user:9999999999999999999` 经 `Number()` 会**四舍五入成另一个用户**，
 * 于是通知发给了无辜的人。10 位十进制够 99 亿，远超实际用户量。
 */
const MENTION_RE = /[@＠]\[([^\n]{0,64}?)\]\(user:(\d{1,10})\)/g;

/** 一条消息最多通知多少人：满屏 @ 一次能塞几十个，不设上限就是刷通知的入口 */
export const MAX_MENTIONS_PER_MESSAGE = 20;

/**
 * 逐行扫描，跳过代码块内的内容。
 *
 * 代码块里的 @ 不算数：帖子里讲「怎么 @ 别人」时写个例子，不该真去打扰那个人。
 * 客户端渲染那边跳过代码块是为了别把代码改花，这里是别误伤 —— 理由不同，结论一样。
 */
function scanOutsideFence(source: string, visit: (line: string) => void): void {
    let inFence = false;
    for (const line of source.split('\n')) {
        if (/^\s{0,3}(?:```|~~~)/.test(line)) {
            inFence = !inFence;
            continue;
        }
        if (!inFence) visit(line);
    }
}

/**
 * 正文里被艾特到的用户 id：去重、保持出现顺序、最多 {@link MAX_MENTIONS_PER_MESSAGE} 个。
 *
 * 这里只管「正文里写了谁」，**不负责判断这些人存不存在** —— 不存在的 id 由调用方
 * 拿 `userRepo.findManyByIds` 滤掉（见 notificationRepo.notifyForumActivity）。
 */
export function extractMentionIds(content: string): number[] {
    const seen = new Set<number>();
    scanOutsideFence(content ?? '', line => {
        MENTION_RE.lastIndex = 0;
        for (let m = MENTION_RE.exec(line); m; m = MENTION_RE.exec(line)) {
            const id = Number(m[2]);
            // isSafeInteger 一起挡：超过 2^53 的 id 早就不是"这个用户"了
            if (Number.isSafeInteger(id) && id > 0) {
                seen.add(id);
                if (seen.size >= MAX_MENTIONS_PER_MESSAGE) return;
            }
        }
    });
    return [...seen];
}
