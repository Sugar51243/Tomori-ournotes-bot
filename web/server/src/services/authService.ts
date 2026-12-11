import { config } from '../config';
import { AppError } from '../http/errors';
import { hashPassword, verifyPassword } from '../auth/password';
import { isValidUsername, isValidNickname, passwordPolicyError } from '../utils/text';
import { assertClean } from './sensitiveWords';
import { createUser, findByUsername, findFreshForAuth, updatePassword } from '../db/repos/userRepo';
import type { UserRow } from '../types/models';

/**
 * 注册与登录的业务规则。
 *
 * 两条防用户名探测的措施:
 * - 注册时"用户名已被占用"必须明说(否则用户没法注册), 这是无法避免的信息泄漏;
 *   但登录失败一律回同一句话, 不区分"用户不存在"和"密码错误"。
 * - 用户不存在时也走一次 scrypt 校验(拿一个固定哈希), 让两条路径耗时接近,
 *   免得靠响应时间就能枚举出哪些用户名存在。
 */

/** 用户名不存在时用来消耗等量 CPU 的占位哈希(是 "tomori-placeholder" 的 scrypt 结果, 不匹配任何真实密码) */
let dummyHashPromise: Promise<string> | undefined;
function dummyHash(): Promise<string> {
    dummyHashPromise ??= hashPassword('placeholder-for-timing-equalization');
    return dummyHashPromise;
}

export async function register(input: {
    username: string;
    nickname?: string;
    password: string;
    inviteCode?: string;
}): Promise<UserRow> {
    if (!config.registerEnabled) throw AppError.forbidden('本站当前已关闭注册');

    if (config.inviteCode && input.inviteCode !== config.inviteCode) {
        throw AppError.validation('邀请码不正确');
    }

    const username = input.username.trim();
    if (!isValidUsername(username)) {
        throw AppError.validation('用户名需为 3~32 位字母、数字、下划线或连字符');
    }
    const nickname = (input.nickname?.trim() || username).slice(0, 32);
    if (!isValidNickname(nickname)) throw AppError.validation('昵称不合法');
    assertClean(nickname, '昵称');

    const policyError = passwordPolicyError(input.password, username);
    if (policyError) throw AppError.validation(policyError);

    // 先查一次是为了给出友好的提示; 真正防并发重名靠 uk_username 唯一索引
    if (await findByUsername(username)) throw AppError.conflict('这个用户名已经被注册了');

    const passwordHash = await hashPassword(input.password);
    try {
        const id = await createUser({ username, nickname, passwordHash });
        const row = await findByUsername(username);
        if (!row) throw new AppError('INTERNAL', '注册后读取用户失败');
        void id;
        return row;
    } catch (e) {
        if ((e as { code?: string }).code === 'ER_DUP_ENTRY') throw AppError.conflict('这个用户名已经被注册了');
        throw e;
    }
}

export async function login(input: { username: string; password: string }): Promise<UserRow> {
    const row = await findByUsername(input.username.trim());

    if (!row) {
        await verifyPassword(input.password, await dummyHash());
        throw new AppError('UNAUTHENTICATED', '用户名或密码不正确');
    }

    const ok = await verifyPassword(input.password, row.password_hash);
    if (!ok) throw new AppError('UNAUTHENTICATED', '用户名或密码不正确');

    if (row.status === 'banned') {
        throw new AppError('BANNED', row.ban_reason ? `账号已被封禁：${row.ban_reason}` : '账号已被封禁');
    }
    return row;
}

/** 自助改密码; 成功后会 bump token_version, 所有旧登录态(含当前这台)立即失效 */
export async function changePassword(userId: number, oldPassword: string, newPassword: string): Promise<void> {
    const row = await findFreshForAuth(userId);
    if (!row) throw new AppError('UNAUTHENTICATED', '请先登录');

    const ok = await verifyPassword(oldPassword, row.password_hash);
    if (!ok) throw AppError.validation('当前密码不正确');

    const policyError = passwordPolicyError(newPassword, row.username);
    if (policyError) throw AppError.validation(policyError);
    if (oldPassword === newPassword) throw AppError.validation('新密码不能与当前密码相同');

    await updatePassword(userId, await hashPassword(newPassword));
}
