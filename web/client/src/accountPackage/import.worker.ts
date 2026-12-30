import { analyzeAccount } from './analyze';
import { parseAnyPackage } from './container';
import { parsePastedText } from './decode';
import type { RawPlayer } from './types';

/**
 * 账号包解析 / 换算 Worker。
 *
 * 解压 zip、AES 解密存档、JSON.parse（几 MB 的明文）、再遍历主数据换算成卡片/道具/成绩 ——
 * 这些全在浏览器主线程做的话，导入期间页面会明显卡住（3MB 的包实测约 0.5s，手机更长）。
 * 放到 Worker 里之后主线程只等结果，期间前台照常响应。
 */

interface WorkerScope {
    onmessage: ((event: MessageEvent) => void) | null;
    postMessage(message: unknown): void;
}

type IncomingMessage =
    | { type: 'parse'; id: number; source: { kind: 'text'; text: string } | { kind: 'file'; file: File; fileName?: string } }
    | { type: 'analyze'; id: number; server: string }
    | { type: 'clear' };

const scope = self as unknown as WorkerScope;

/** 最近一次解析出来的原始玩家数据；切服务器时直接复用，不必重新解包 */
let heldRaw: RawPlayer | null = null;

function describe(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
}

function rawInfoOf(raw: RawPlayer): { pkg: string; serverHint?: 'jp' | 'intl'; sourceLabel?: string } {
    return {
        pkg: typeof raw.pkg === 'string' ? raw.pkg : '',
        ...(raw.serverHint ? { serverHint: raw.serverHint } : {}),
        ...(raw._sourceLabel ? { sourceLabel: raw._sourceLabel } : {}),
    };
}

scope.onmessage = (event: MessageEvent) => {
    const message = event.data as IncomingMessage | null;
    if (!message || typeof message !== 'object') return;
    if (message.type === 'clear') {
        heldRaw = null;
        return;
    }
    const id = message.id;
    if (typeof id !== 'number') return;

    if (message.type === 'parse') {
        void (async () => {
            try {
                const { source } = message;
                heldRaw =
                    source.kind === 'text'
                        ? await parsePastedText(source.text)
                        : await parseAnyPackage({ file: source.file, fileName: source.fileName });
                scope.postMessage({ type: 'parsed', id, rawInfo: rawInfoOf(heldRaw) });
            } catch (e) {
                scope.postMessage({ type: 'error', id, message: describe(e) });
            }
        })();
        return;
    }

    if (message.type === 'analyze') {
        void (async () => {
            try {
                const raw = heldRaw;
                if (!raw) throw new Error('账号包还没解析，请重新选择或粘贴。');
                const server = message.server;
                // 这里的 server 由调用方（浏览器端）按解析出的渠道/服务器提示校验过
                const preview = await analyzeAccount(raw, server as Parameters<typeof analyzeAccount>[1], msg => {
                    scope.postMessage({ type: 'progress', id, message: msg });
                });
                scope.postMessage({ type: 'analyzed', id, preview });
            } catch (e) {
                scope.postMessage({ type: 'error', id, message: describe(e) });
            }
        })();
    }
};
