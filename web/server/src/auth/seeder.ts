import { config } from '../config';
import { logger } from '../logger';
import { hashPassword } from './password';
import { passwordPolicyError } from '../utils/text';
import { countByRole, createUser, findByUsername, setRole, updatePassword, invalidateUser } from '../db/repos/userRepo';

/**
 * 首个高级管理员种子。
 *
 * 理想情况下应在 listen 之前跑完 —— 否则存在"服务已开、管理员账号还没建, 被人抢先注册"的窗口。
 * 当前启动流程是 listen 后在后台调用并重试（见 index.ts 的 startBootstrap），这个窗口仍在。
 * 库里已经有高级管理员时直接跳过, 不再理会 .env 里的种子密码(免得每次重启都重置人家改过的密码)。
 */
export async function ensureSuperadmin(): Promise<void> {
    const existing = await countByRole('admin_high');
    if (existing > 0) return;

    const username = config.superadminUsername.trim();
    const password = config.superadminPassword;

    if (!username || !password) {
        const msg =
            '库中还没有任何高级管理员，且未配置 WEB_SUPERADMIN_USERNAME / WEB_SUPERADMIN_PASSWORD。' +
            '站点将处于「没有管理员」的状态（社区内容无人可管）。';
        if (config.production) throw new Error(msg);
        logger('auth', msg, 'warn');
        return;
    }

    const policyError = passwordPolicyError(password, username);
    if (policyError) throw new Error(`WEB_SUPERADMIN_PASSWORD 不符合要求: ${policyError}`);

    const passwordHash = await hashPassword(password);
    const existingUser = await findByUsername(username);

    if (existingUser) {
        // 名字被普通账号占了: 直接提升并重置密码, 但要说清楚做了什么
        await updatePassword(Number(existingUser.id), passwordHash);
        await setRole(Number(existingUser.id), 'admin_high');
        invalidateUser(Number(existingUser.id));
        logger('auth', `已把既有账号 "${username}" 提升为高级管理员并重置密码`, 'warn');
        return;
    }

    const id = await createUser({ username, nickname: username, passwordHash, role: 'admin_high' });
    logger('auth', `已创建首个高级管理员 "${username}" (id=${id})，请登录后尽快修改密码`, 'warn');
}
