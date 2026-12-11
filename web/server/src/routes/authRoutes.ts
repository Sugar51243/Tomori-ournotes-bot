import { Router } from 'express';
import { config } from '../config';
import { h } from '../http/errorHandler';
import { ok } from '../utils/response';
import { reqStr, optStr } from '../http/validate';
import { rateLimit, limits, resetRateLimit } from '../http/rateLimit';
import { requireAuth } from '../auth/guard';
import { setAuthCookie, clearAuthCookie } from '../auth/cookies';
import { signToken } from '../auth/jwt';
import { AppError } from '../http/errors';
import { normalizeServer } from '../constants';
import { isValidAvatarUrl, isValidNickname } from '../utils/text';
import { findById, parseProfile, toPublicUser, updateProfileFields, touchLastLogin } from '../db/repos/userRepo';
import { saveAvatar } from '../services/avatarService';
import { syncAccountAvatar } from '../services/friendService';
import { assertClean } from '../services/sensitiveWords';
import type { UserProfile, UserRow } from '../types/models';
import * as authService from '../services/authService';

export const authRouter = Router();

function issueSession(res: Parameters<typeof ok>[0], row: UserRow): void {
    setAuthCookie(res, signToken({ id: Number(row.id), role: row.role, tokenVersion: Number(row.token_version) }));
}

/** 前端启动时调这个: 一次拿到当前身份 + 注册开关, 免得再发一个配置请求 */
authRouter.get('/me', (req, res) => {
    ok(res, {
        user: req.user ? { ...req.user } : null,
        allowRegister: config.registerEnabled,
        inviteRequired: !!config.inviteCode,    });
});

authRouter.post(
    '/register',
    rateLimit(limits.register),
    h(async (req, res) => {
        const row = await authService.register({
            username: reqStr(req.body, 'username', { max: 32 }),
            nickname: optStr(req.body, 'nickname', { max: 32 }),
            password: reqStr(req.body, 'password', { min: 8, max: 128 }),
            inviteCode: optStr(req.body, 'inviteCode', { max: 64 }),
        });
        await touchLastLogin(Number(row.id));
        issueSession(res, row);
        ok(res, { user: toPublicUser(row) });
    })
);

authRouter.post(
    '/login',
    rateLimit(limits.login),
    h(async (req, res) => {
        const row = await authService.login({
            username: reqStr(req.body, 'username', { max: 32 }),
            password: reqStr(req.body, 'password', { min: 1, max: 128 }),
        });
        resetRateLimit(limits.login.scope, req);
        await touchLastLogin(Number(row.id));
        issueSession(res, row);
        ok(res, { user: toPublicUser(row) });
    })
);

authRouter.post('/logout', (req, res) => {
    clearAuthCookie(res);
    ok(res, { ok: true });
});

/**
 * 上传头像。前端会先把图片缩到 256px 再以 data URL 发过来 ——
 * 服务端仍然按文件头重新判定类型并限制大小, 不信任客户端声明。
 */
authRouter.post(
    '/avatar',
    requireAuth,
    rateLimit(limits.write),
    h(async (req, res) => {
        const user = req.user!;
        const saved = await saveAvatar(req.body?.data);
        // 旧头像文件不删: 文件名是内容哈希, 可能有别的账号用着同一张, 删了会把人家的一起弄坏。
        // 头像都很小(压缩后几十 KB), 留着的代价可以忽略。
        await updateProfileFields(user.id, { avatarUrl: saved.url });
        // 已登记的交友名片跟着换(名片头像地址指向内容哈希文件, 不同步会永远顶着旧图)
        await syncAccountAvatar(user.id, saved.url);
        ok(res, { user: { ...user, avatarUrl: saved.url } });
    })
);

/** 移除头像(只清自己的资料, 不动文件) */
authRouter.delete(
    '/avatar',
    requireAuth,
    h(async (req, res) => {
        await updateProfileFields(req.user!.id, { avatarUrl: null });
        await syncAccountAvatar(req.user!.id, null);
        ok(res, { user: { ...req.user!, avatarUrl: undefined } });
    })
);

/** 改昵称/头像/游戏资料。用户名不允许改 —— 它是登录凭据, 改了别人就找不着你了 */
authRouter.patch(
    '/me',
    requireAuth,
    h(async (req, res) => {
        const user = req.user!;
        const nickname = optStr(req.body, 'nickname', { max: 32 });
        if (nickname !== undefined) {
            if (!isValidNickname(nickname)) throw AppError.validation('昵称不能包含控制字符，且长度需在 1~32 之间');
            assertClean(nickname, '昵称');
        }

        const avatarUrl = optStr(req.body, 'avatarUrl', { max: 512 });
        if (avatarUrl !== undefined && !isValidAvatarUrl(avatarUrl)) {
            throw AppError.validation('头像地址必须是 http(s) 链接');
        }

        const row = await findById(user.id);
        const profileRaw = (req.body ?? {}).profile as Record<string, unknown> | undefined;
        let profile: UserProfile | undefined;
        if (profileRaw) {
            // 这个接口是**整体替换** profile 列, 请求里没带的键会被写成 undefined 而消失。
            // gameUid/gamePackage 是账号包导入绑上去的, 资料表单并不会带它们 ——
            // 所以要从库里把现值接回来, 否则用户随手改个昵称就把绑定弄丢了。
            const current = parseProfile(row?.profile) ?? {};
            // 显式传了 gameUid 就以传入的为准(传空串 = 解绑), 没传就沿用现值
            const sendsUid = profileRaw.gameUid !== undefined;
            const nextUid = typeof profileRaw.gameUid === 'string' ? profileRaw.gameUid.trim().slice(0, 20) : '';
            profile = {
                playerId: typeof profileRaw.playerId === 'string' ? profileRaw.playerId.trim().slice(0, 15) : undefined,
                server: normalizeServer(profileRaw.server),
                bio: typeof profileRaw.bio === 'string' ? profileRaw.bio.trim().slice(0, 200) : undefined,
                gameUid: sendsUid ? nextUid || undefined : current.gameUid,
                gamePackage: sendsUid ? undefined : current.gamePackage,
            };
        }

        await updateProfileFields(user.id, {
            nickname,
            avatarUrl: avatarUrl ?? (req.body?.avatarUrl === null ? null : undefined),
            profile,
        });

        // 传了 avatarUrl(或显式传 null 撤下)才需要同步交友名片; 只改昵称/资料时不碰它
        if (avatarUrl !== undefined || req.body?.avatarUrl === null) {
            await syncAccountAvatar(user.id, avatarUrl ?? null);
        }

        // 回**完整的**公开用户而不是 req.user 那个精简对象: 前端 store 拿它整体替换,
        // 少了 profile 的话刚存完的绑定信息就又没了
        const updated = await findById(user.id);
        ok(res, { user: updated ? toPublicUser(updated) : { ...user, nickname: nickname ?? user.nickname } });
    })
);

authRouter.post(
    '/password',
    requireAuth,
    rateLimit(limits.login),
    h(async (req, res) => {
        await authService.changePassword(
            req.user!.id,
            reqStr(req.body, 'oldPassword', { min: 1, max: 128 }),
            reqStr(req.body, 'newPassword', { min: 8, max: 128 })
        );
        // 改密码会 bump token_version, 当前这台设备的 Cookie 也失效了 —— 顺手清掉,
        // 免得前端拿着一个已经作废的 Cookie 反复请求
        clearAuthCookie(res);
        ok(res, { changed: true });
    })
);
