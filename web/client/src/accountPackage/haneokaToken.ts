/**
 * haneoka API 令牌的浏览器本地存储。
 *
 * 令牌相当于密码，haneoka 文档也明确要求「保存在用户设备上，不要提交到代码库或放进 URL」。
 * 所以令牌**不发给本站服务器、也不入库**：只存在这台设备浏览器的 localStorage 里，
 * 按账号记录 id 分开存；「更新」时留空就用它，输入了新令牌并更新成功后再覆盖它。
 *
 * localStorage 在隐私模式/配额满时可能抛异常 —— 失败只是「下次要重新输入令牌」，不影响导入本身，
 * 所以这里的读写全部吞掉异常。
 */

const KEY_PREFIX = 'tomori:haneoka-api-token:';

function key(recordId: number): string {
    return `${KEY_PREFIX}${recordId}`;
}

export function getHaneokaToken(recordId: number): string | null {
    try {
        const value = localStorage.getItem(key(recordId))?.trim();
        return value || null;
    } catch {
        return null;
    }
}

/** 保存令牌；返回是否真的写进了本地存储（隐私模式下可能失败） */
export function setHaneokaToken(recordId: number, token: string): boolean {
    const value = token.trim();
    if (!value) return false;
    try {
        localStorage.setItem(key(recordId), value);
        return true;
    } catch {
        return false;
    }
}

export function clearHaneokaToken(recordId: number): void {
    try {
        localStorage.removeItem(key(recordId));
    } catch {
        /* 忽略：删记录不依赖本地存储可用 */
    }
}
