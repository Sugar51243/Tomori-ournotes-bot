/**
 * 页面访问上报。每次前端路由切换成功后调一次，服务端按小时汇总，
 * 供超级管理员在「管理后台 → 网页数据」查看各页面的使用情况。
 *
 * 失败完全静默 —— 统计不能影响正常浏览。优先用 sendBeacon（页面被快速关掉也能发出去），
 * 不支持时退回 keepalive fetch。request body 必须是 JSON 才走服务端统一的 express.json。
 */
export function trackPageView(page: string): void {
    if (!page) return;
    const body = JSON.stringify({ page });
    try {
        if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
            const blob = new Blob([body], { type: 'application/json' });
            if (navigator.sendBeacon('/api/usage/pageview', blob)) return;
        }
    } catch {
        /* 走下面的 fetch 兜底 */
    }
    try {
        void fetch('/api/usage/pageview', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
            credentials: 'same-origin',
            keepalive: true,
        }).catch(() => undefined);
    } catch {
        /* 忽略 */
    }
}
