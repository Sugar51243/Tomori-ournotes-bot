import { reqArr, reqInt, optStr, reqDate } from '../http/validate';
import { AppError } from '../http/errors';
import type { OpTable } from './opRouter';
import * as repo from '../db/repos/usage';

/**
 * 网页使用统计模块。
 *   record —— web 进程定期批量上报「小时桶 × 类型 × 名称 → 次数」
 *   query  —— 管理后台按日期范围取折线序列与分项合计
 */

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;

export const usageOps: OpTable = {
    record: async p => {
        const raw = reqArr(p, 'entries', { max: 500 });
        const entries: repo.UsageEntry[] = raw.map((item, i) => {
            if (typeof item !== 'object' || item === null || Array.isArray(item)) {
                throw AppError.validation(`entries[${i}] 必须是对象`);
            }
            const e = item as Record<string, unknown>;
            const at = e.at;
            if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) {
                throw AppError.validation(`entries[${i}].at 必须是毫秒时间戳`);
            }
            const kind = e.kind === 'page' || e.kind === 'api' ? e.kind : undefined;
            if (!kind) throw AppError.validation(`entries[${i}].kind 必须是 page 或 api`);
            const name = e.name;
            if (typeof name !== 'string' || !NAME_RE.test(name)) {
                throw AppError.validation(`entries[${i}].name 不合法`);
            }
            const hits = e.hits;
            if (typeof hits !== 'number' || !Number.isInteger(hits) || hits <= 0 || hits > 1_000_000_000) {
                throw AppError.validation(`entries[${i}].hits 必须是正整数`);
            }
            return { at, kind, name, hits };
        });
        await repo.record(entries);
        return { recorded: entries.length };
    },

    query: async p => {
        const from = reqDate(p, 'from');
        const to = reqDate(p, 'to');
        if (to.getTime() <= from.getTime()) throw AppError.validation('to 必须晚于 from');
        if (to.getTime() - from.getTime() > 400 * 86400_000) throw AppError.validation('时间范围过大');
        const tzOffsetMinutes = reqInt(p, 'tzOffsetMinutes', { min: -840, max: 840 });
        const focusKindRaw = optStr(p, 'focusKind', { max: 16 });
        const focusName = optStr(p, 'focusName', { max: 64 });
        if (focusKindRaw !== undefined && focusKindRaw !== 'page' && focusKindRaw !== 'api') {
            throw AppError.validation('focusKind 必须是 page 或 api');
        }
        if (focusKindRaw !== undefined && !focusName) throw AppError.validation('缺少 focusName');
        if (focusName !== undefined && !NAME_RE.test(focusName)) throw AppError.validation('focusName 不合法');
        return repo.queryRange({
            fromMs: from.getTime(),
            toMs: to.getTime(),
            tzOffsetMinutes,
            focusKind: focusKindRaw as 'page' | 'api' | undefined,
            focusName,
        });
    },
};
