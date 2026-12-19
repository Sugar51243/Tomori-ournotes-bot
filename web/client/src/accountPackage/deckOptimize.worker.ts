import { optimize, type OptimizeInput, type OptimizeResult } from './optimize';

/**
 * 组卡计算 Worker。
 *
 * `optimize()` 是纯 CPU 的同步穷举（全量模型下动辄 1.6s 起、复杂活动模式更久），
 * 放在主线程会把页面整个冻住 —— 动画停摆、点击排队、手机直接「页面无响应」。
 * 搬到这里之后主线程只负责收发消息，前台交互照常进行。
 */

interface WorkerScope {
    onmessage: ((event: MessageEvent) => void) | null;
    postMessage(message: unknown): void;
}

const scope = self as unknown as WorkerScope;

scope.onmessage = (event: MessageEvent) => {
    const message = event.data as { type?: string; id?: number; input?: OptimizeInput } | null;
    if (!message || message.type !== 'run' || typeof message.id !== 'number' || !message.input) return;
    try {
        const result: OptimizeResult = optimize(message.input);
        scope.postMessage({ type: 'result', id: message.id, result });
    } catch (e) {
        scope.postMessage({ type: 'error', id: message.id, message: e instanceof Error ? e.message : String(e) });
    }
};
