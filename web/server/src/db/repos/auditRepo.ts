import { logger, describeError } from '../../logger';
import type { Role } from '../../constants';
import { apiCall } from '../apiClient';

/** 管理审计: 每一次管理动作都留一行, 供管理台查阅与事后追责(SQL 在 database/ 项目)。 */

export interface AuditEntry {
    actorId: number;
    actorRole: Role;
    action: string;
    targetType: string;
    targetId?: number;
    detail?: unknown;
    ip?: string;
}

/**
 * 写审计。**失败不抛** —— 审计写不进去不应该让"删帖"这个动作本身失败,
 * 记一条错误日志就够了(数据库 API 整体不可用时同理)。
 */
export async function writeAudit(entry: AuditEntry): Promise<void> {
    try {
        await apiCall('audit', 'writeAudit', {
            actorId: entry.actorId,
            actorRole: entry.actorRole,
            action: entry.action,
            targetType: entry.targetType,
            ...(entry.targetId !== undefined ? { targetId: entry.targetId } : {}),
            ...(entry.detail !== undefined ? { detail: entry.detail } : {}),
            ...(entry.ip !== undefined ? { ip: entry.ip } : {}),
        });
    } catch (e) {
        logger('audit', `写入审计失败(${entry.action}): ${describeError(e)}`, 'error');
    }
}

export interface AuditRow {
    id: number;
    actor_id: number;
    actor_nickname: string | null;
    actor_role: Role;
    action: string;
    target_type: string;
    target_id: number | null;
    detail: unknown;
    ip: string | null;
    created_at: Date;
}

export async function listAudit(opts: { offset: number; limit: number; action?: string }): Promise<{ items: AuditRow[]; total: number }> {
    return apiCall<{ items: AuditRow[]; total: number }>('audit', 'listAudit', {
        offset: opts.offset,
        limit: opts.limit,
        ...(opts.action !== undefined ? { action: opts.action } : {}),
    });
}
