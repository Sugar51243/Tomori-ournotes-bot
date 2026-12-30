/** 展示用的格式化。数字按中文习惯走万/亿, 时间走相对描述。 */

export function formatNumber(v: number | undefined | null): string {
    if (v === undefined || v === null || !Number.isFinite(v)) return '-';
    const abs = Math.abs(v);
    if (abs >= 1e8) return `${trim(v / 1e8)}亿`;
    if (abs >= 1e4) return `${trim(v / 1e4)}万`;
    return String(v);
}

/** 分数用千分位更易读: 1,234,567 */
export function formatScore(v: number | undefined | null): string {
    if (v === undefined || v === null || !Number.isFinite(v)) return '-';
    return v.toLocaleString('zh-CN');
}

/** 保留两位小数, 但去掉无意义的尾随 0 */
function trim(v: number): string {
    return v.toFixed(2).replace(/\.?0+$/, '');
}

export function formatDate(ms: number | undefined | null): string {
    if (!ms) return '-';
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatDateShort(ms: number | undefined | null, padMonth = false): string {
    if (!ms) return '-';
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, '0');
    const month = padMonth ? pad(d.getMonth() + 1) : String(d.getMonth() + 1);
    return `${month}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 只显示日期 YYYY-MM-DD(按浏览器本地时区) */
export function formatDay(ms: number | undefined | null): string {
    if (!ms) return '-';
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 只显示月-日 M/D(折线图按天统计时的横轴刻度) */
export function formatMonthDay(ms: number | undefined | null): string {
    if (!ms) return '-';
    const d = new Date(ms);
    return `${d.getMonth() + 1}/${d.getDate()}`;
}

/** 相对时间: 刚刚 / 5 分钟前 / 3 天前 / 具体日期 */
export function relativeTime(ms: number | undefined | null): string {
    if (!ms) return '-';
    const diff = Date.now() - ms;
    // 时钟不同步时可能出现"未来"的时间戳, 不要把负数说成"负几分钟前"
    if (diff < 0) return '刚刚';
    const s = Math.floor(diff / 1000);
    if (s < 60) return '刚刚';
    const m = Math.floor(s / 60);
    if (m < 60) return `${m} 分钟前`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h} 小时前`;
    const d = Math.floor(h / 24);
    if (d < 30) return `${d} 天前`;
    const mo = Math.floor(d / 30);
    if (mo < 12) return `${mo} 个月前`;
    return `${Math.floor(mo / 12)} 年前`;
}

/** 车站这类短时效的倒计时: 直到 expireAt 还剩多久 */
export function countdown(expireAtMs: number): string {
    const left = Math.max(0, expireAtMs - Date.now());
    if (left <= 0) return '已过期';
    const s = Math.ceil(left / 1000);
    if (s < 60) return `${s} 秒`;
    return `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
}

/** 时长(秒) → "2 小时 5 分" */
export function formatDuration(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds < 0) return '-';
    const d = Math.floor(seconds / 86400);
    const h = Math.floor((seconds % 86400) / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const parts: string[] = [];
    if (d) parts.push(`${d} 天`);
    if (h) parts.push(`${h} 小时`);
    if (!d && m) parts.push(`${m} 分`);
    if (!parts.length) parts.push(`${Math.floor(seconds)} 秒`);
    return parts.join(' ');
}

/** 头像取不到时用昵称首字 + 确定性配色兜底 */
const AVATAR_COLORS = ['#ff6b9d', '#57c8f5', '#b388ff', '#4ade80', '#fbbf24', '#fb7185', '#38bdf8', '#a3e635'];

export function avatarColor(seed: string): string {
    let h = 0;
    for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
    return AVATAR_COLORS[h % AVATAR_COLORS.length];
}

export function initialOf(name: string): string {
    return (name || '?').trim().charAt(0).toUpperCase() || '?';
}
