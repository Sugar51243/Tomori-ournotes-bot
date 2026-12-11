import { apiCall } from '../apiClient';

/**
 * bot 绑定码的读写 —— SQL 与码的随机生成都在 database/ 项目。
 *
 * 用途: 用户在网页为自己的某个账号包签发一次性短时码, 发到 QQ 里让 bot 兑换成
 * 「QQ ↔ 该账号」绑定 —— 证明归属用, **不解锁任何隐藏数据**(QQ 内的展示一律按
 * show_cards/show_items/show_songs 的公开规则来, 见 routes/botRoutes.ts)。
 */

/** 码的有效期(发放后)。人在 QQ 里粘贴的工夫, 15 分钟足够。 */
export const BIND_CODE_TTL_MS = 15 * 60 * 1000;

/** 兑换失败的原因(与成功值一起做判别联合, 调用方逐个给不同文案) */
export type ConsumeResult =
    | { kind: 'ok'; userId: number; accountId: number }
    | { kind: 'not_found' }
    | { kind: 'used' }
    | { kind: 'expired' };

/** 给某账号包签发一个绑定码(过期旧码由服务端顺手清理) */
export async function issueCode(userId: number, accountId: number): Promise<{ code: string; expiresAt: number }> {
    return apiCall<{ code: string; expiresAt: number }>('bindCodes', 'issueCode', { userId, accountId });
}

/** 兑换绑定码(一次性; "标记已用"是服务端单条原子 UPDATE, 并发兑换只有一个能成) */
export async function consumeCode(code: string): Promise<ConsumeResult> {
    return apiCall<ConsumeResult>('bindCodes', 'consumeCode', { code });
}

/** 该账号包是否被某个用户签过码(仅用于测试/诊断, 业务侧不用) */
export async function countByAccount(accountId: number): Promise<number> {
    return apiCall<number>('bindCodes', 'countByAccount', { accountId });
}
