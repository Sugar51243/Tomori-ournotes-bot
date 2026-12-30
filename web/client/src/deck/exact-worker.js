// 精确组卡（ournotes-deck WASM）的专用 Worker（由 Vite 作为独立入口打包）。
// 核心负责下载/校验 deck-data、引擎 WASM 与 JS 胶水，合并实时主数据与缺失谱面 overlay、
// 初始化 WASM，再按消息执行推荐或养成评估。
// 一次搜索在 Worker 里是同步阻塞的，取消 = 由页面 terminate() 本 Worker。
import { createExactWorkerCore } from './exact-worker-core.mjs';

const post = message => self.postMessage(message);

let core = null;
try {
    core = createExactWorkerCore({ post });
} catch (error) {
    post({
        type: 'failed',
        code: 'init',
        message: 'Worker 核心加载失败: ' + (error instanceof Error ? error.message : String(error)),
    });
}

self.onerror = event => {
    event?.preventDefault?.();
    try {
        post({
            type: 'failed',
            code: 'runtime',
            message: event && event.message ? String(event.message) : 'Worker 未捕获错误',
        });
    } catch {
        /* 通道已关 */
    }
};

self.onunhandledrejection = event => {
    event?.preventDefault?.();
    const reason = event?.reason;
    try {
        post({
            type: 'failed',
            code: 'runtime',
            message: reason instanceof Error ? reason.message : String(reason ?? 'Worker 未处理的 Promise 拒绝'),
        });
    } catch {
        /* 通道已关 */
    }
};

self.onmessage = event => {
    if (!core) {
        post({ type: 'failed', code: 'init', message: 'Worker 核心未载入' });
        return;
    }
    void core.handle(event.data);
};
