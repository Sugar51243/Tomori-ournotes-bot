import { WEB_IDENTITY_PREFIX, webIdentity } from '../constants';
import { findManyByIds } from '../db/repos/userRepo';
import { logger, describeError } from '../logger';
import * as friendRepo from '../db/repos/friendRepo';
import type { Friend } from '../routes/serialize';

/**
 * 把 `web:<id>` 的记录补上站点账号信息(昵称/头像)。
 *
 * 名片文档里也会存一份账号头像(登记/同步时写入, 机器人出图直接用它);
 * 这里再按账号 ID 现查一遍, 是为了**网页端显示永远跟账号走** ——
 * 读取时拿到的总是最新头像, 不必等下一次同步。交友列表与社区搜索都要用, 所以放在这里共用。
 */
export async function attachAccounts<T extends Friend>(items: T[]): Promise<T[]> {
    const ids = items
        .filter(i => i.origin === 'web')
        .map(i => Number(i.userId.slice(WEB_IDENTITY_PREFIX.length)))
        .filter(n => Number.isInteger(n) && n > 0);
    if (!ids.length) return items;

    const users = await findManyByIds(ids).catch(() => new Map());
    return items.map(item => {
        if (item.origin !== 'web') return item;
        const id = Number(item.userId.slice(WEB_IDENTITY_PREFIX.length));
        const row = users.get(id);
        if (!row) return item;
        return {
            ...item,
            userName: row.nickname,
            avatarUrl: row.avatar_url ?? undefined,
            account: { id, nickname: row.nickname, avatarUrl: row.avatar_url ?? undefined },
        };
    });
}

/**
 * 账号换了头像(或撤下头像)时, 把已登记的交友名片同步过去。
 *
 * 名片里的头像地址指向内容哈希文件, 不跟着换的话, 机器人出的交友列表会一直顶着旧头像
 * (旧文件不会删, 那个地址永远有效, 所以不会坏、只会过时)。没有名片时这条更新什么也不做。
 *
 * 失败只记日志 —— 头像本身已经改好了, 不该因为数据库 API 抖动让用户看到"修改失败"。
 */
export async function syncAccountAvatar(userId: number, avatarUrl: string | null): Promise<void> {
    try {
        await friendRepo.setFriendAvatar(webIdentity(userId), avatarUrl ?? undefined);
    } catch (e) {
        logger('friend', `名片头像同步失败(账号 ${userId}): ${describeError(e)}`, 'warn');
    }
}
