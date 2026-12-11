/** 用户名: 字母/数字/下划线/连字符, 3~32 位 —— 免得出现纯符号名或带空格的登录名 */
const USERNAME_RE = /^[A-Za-z0-9_-]{3,32}$/;

export function isValidUsername(v: string): boolean {
    return USERNAME_RE.test(v);
}

export function isValidNickname(v: string): boolean {
    // 允许中文/日文等任意可见字符, 只拦控制字符与纯空白
    return v.length >= 1 && v.length <= 32 && !/[\u0000-\u001f\u007f]/.test(v);
}

/**
 * 密码策略: 8~128 位, 至少含字母与数字两类。
 * 不强制大小写/符号 —— 强度交给长度, 免得用户被逼着写在便签上。
 */
export function passwordPolicyError(pw: string, username?: string): string | undefined {
    if (typeof pw !== 'string' || pw.length < 8) return '密码至少 8 位';
    if (pw.length > 128) return '密码最多 128 位';
    const hasLetter = /[A-Za-z]/.test(pw);
    const hasDigit = /\d/.test(pw);
    if (!hasLetter || !hasDigit) return '密码需同时包含字母和数字';
    if (username && pw.toLowerCase().includes(username.toLowerCase())) return '密码不能包含用户名';
    if (/^(.)\1+$/.test(pw)) return '密码不能是单一字符重复';
    return undefined;
}

/** 头像只允许 http(s) 外链; 不允许 data:/javascript: 之类 */
export function isValidAvatarUrl(v: string): boolean {
    try {
        const u = new URL(v);
        return u.protocol === 'https:' || u.protocol === 'http:';
    } catch {
        return false;
    }
}

/** 去掉控制字符(除换行/制表), 防止有人往正文里塞终端控制序列 */
export function stripControlChars(v: string): string {
    return v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
}

export function escapeHtml(v: string): string {
    return v
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/** 昵称/标题这类单行文本: 折掉换行后取前 n 个字符, 超长补省略号 */
export function oneLine(v: string, max = 40): string {
    const s = v.replace(/\s+/g, ' ').trim();
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * LIKE 模式里的通配符转义。
 * 不转的话, 用户在搜索框里打一个 `%` 就等于 `LIKE '%%%'` —— 直接全表扫描 + 全量返回。
 * （MySQL 默认的转义符是反斜杠。）
 */
export function escapeLike(v: string): string {
    return v.replace(/[\\%_]/g, c => `\\${c}`);
}

/**
 * 正则元字符转义, 给 MongoDB 的 $regex 用。
 * 同样是不转就出事: 用户输入 `(a+)+` 这种能构造出灾难性回溯的表达式。
 * 转义后剩下的就是纯字面量匹配, 没有回溯风险。
 */
export function escapeRegex(v: string): string {
    return v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 搜索词规范化: 去掉首尾空白、压掉多余空白、限制长度 */
export function normalizeSearchQuery(v: unknown, max = 40): string {
    if (typeof v !== 'string') return '';
    return v.replace(/\s+/g, ' ').trim().slice(0, max);
}
