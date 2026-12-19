<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import BaseButton from '@/components/ui/BaseButton.vue';
import { backgroundTasks } from '@/stores/backgroundTasks';
import { getPendingRequestCount, subscribePendingRequests } from '@/utils/activity';
import { useUiStore } from '@/stores/ui';
import { useMusicPlayerStore } from '@/stores/musicPlayer';

/**
 * 全局「后台处理中」提示。
 *
 * 显示两件事：
 *  1. 显式登记的后台任务（`beginBackgroundTask`）：标题、当前步骤、进度、取消按钮；
 *  2. 在途 HTTP 请求（`api/http.ts` 自动计数）—— 延迟 ~180ms 才显示，避免快速请求闪一下。
 *
 * 它只是**提示**：不遮罩、不拦点击、禁用不了任何东西；后台任务本身都不锁前景操作。
 */

const ui = useUiStore();
const musicPlayer = useMusicPlayerStore();

const pendingRequests = ref(getPendingRequestCount());
const showRequests = ref(false);
let unsubscribe: (() => void) | null = null;
let delayTimer: number | null = null;

function syncRequestVisibility(): void {
    if (pendingRequests.value > 0) {
        // 已经显示了就保持；否则延迟一小会儿再显示，过滤掉瞬间完成的请求
        if (!showRequests.value && delayTimer === null) {
            delayTimer = window.setTimeout(() => {
                delayTimer = null;
                showRequests.value = pendingRequests.value > 0;
            }, 180);
        }
    } else {
        if (delayTimer !== null) {
            window.clearTimeout(delayTimer);
            delayTimer = null;
        }
        showRequests.value = false;
    }
}

const hasAnything = computed(() => backgroundTasks.value.length > 0 || showRequests.value);

/** 每 500ms 刷新一次耗时显示（只在面板可见时跑） */
const now = ref(Date.now());
let ticker: number | null = null;
function syncTicker(): void {
    if (hasAnything.value && ticker === null) {
        now.value = Date.now();
        ticker = window.setInterval(() => {
            now.value = Date.now();
        }, 500);
    } else if (!hasAnything.value && ticker !== null) {
        window.clearInterval(ticker);
        ticker = null;
    }
}
watch(hasAnything, syncTicker);

onMounted(() => {
    pendingRequests.value = getPendingRequestCount();
    syncRequestVisibility();
    syncTicker();
    unsubscribe = subscribePendingRequests(n => {
        pendingRequests.value = n;
        syncRequestVisibility();
    });
});

onBeforeUnmount(() => {
    unsubscribe?.();
    unsubscribe = null;
    if (delayTimer !== null) window.clearTimeout(delayTimer);
    if (ticker !== null) window.clearInterval(ticker);
});

/** 避让侧栏（桌面端展开时）与底部曲目播放器 */
const panelStyle = computed(() => {
    const leftBase = ui.isMobile || !ui.sidebarOpen ? '0px' : 'var(--sidebar-w)';
    const dockLift = musicPlayer.hasTracks ? (ui.isMobile ? 150 : 92) : 0;
    return {
        left: `calc(${leftBase} + max(var(--space-4), env(safe-area-inset-left)))`,
        bottom: `calc(var(--space-4) + env(safe-area-inset-bottom) + ${dockLift}px)`,
    };
});

function elapsedText(startedAt: number): string {
    const ms = Math.max(0, now.value - startedAt);
    if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
    const totalS = Math.floor(ms / 1000);
    return `${Math.floor(totalS / 60)}:${String(totalS % 60).padStart(2, '0')}`;
}

function clampPercent(v: number): number {
    return Math.max(0, Math.min(100, v));
}
</script>

<template>
    <Transition name="task-panel">
        <div v-if="hasAnything" class="task-panel" :style="panelStyle" role="status" aria-live="polite">
            <div v-for="task in backgroundTasks" :key="task.id" class="task-item">
                <span class="ring" aria-hidden="true" />
                <div class="task-body">
                    <div class="task-title">{{ task.title }}</div>
                    <div v-if="task.detail" class="task-detail xs">{{ task.detail }}</div>
                    <div v-if="task.progress !== null" class="task-progress" role="progressbar" :aria-valuenow="Math.round(task.progress)" aria-valuemin="0" aria-valuemax="100">
                        <span :style="{ width: `${clampPercent(task.progress)}%` }" />
                    </div>
                </div>
                <span class="task-time xs muted">{{ elapsedText(task.startedAt) }}</span>
                <BaseButton v-if="task.cancel" size="sm" variant="ghost" @click="task.cancel?.()">
                    {{ task.cancelLabel || '取消' }}
                </BaseButton>
            </div>

            <div v-if="showRequests" class="task-item request-row">
                <span class="ring small" aria-hidden="true" />
                <span class="task-detail xs">正在请求数据…{{ pendingRequests > 1 ? `（${pendingRequests} 个请求）` : '' }}</span>
            </div>

            <p class="panel-hint xs muted">后台处理中，页面仍可正常操作</p>
        </div>
    </Transition>
</template>

<style scoped>
.task-panel {
    position: fixed;
    /* 层级低于侧栏抽屉（--z-sidebar=40）：移动端抽屉打开时提示面板不会盖住导航链接 */
    z-index: 38;
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    width: max-content;
    max-width: min(380px, calc(100vw - 32px));
    padding: var(--space-2) var(--space-3);
    border-radius: var(--radius);
    background: color-mix(in srgb, var(--bg-elev-2) 94%, transparent);
    border: 1px solid var(--border-strong);
    box-shadow: var(--shadow-lg);
    backdrop-filter: blur(8px);
}
.task-item {
    display: flex;
    align-items: flex-start;
    gap: var(--space-2);
    min-width: 0;
}
.task-body { flex: 1; min-width: 0; }
.task-title { font-size: var(--text-sm); font-weight: 600; color: var(--text); line-height: 1.4; }
.task-detail { color: var(--text-dim); line-height: 1.5; word-break: break-word; }
.task-time { flex: none; margin-top: 2px; font-variant-numeric: tabular-nums; }
.request-row { align-items: center; gap: var(--space-2); }

.task-progress {
    margin-top: 4px;
    height: 4px;
    border-radius: var(--radius-pill);
    background: var(--bg-elev-3);
    overflow: hidden;
}
.task-progress > span {
    display: block;
    height: 100%;
    border-radius: inherit;
    background: var(--accent);
    transition: width 200ms ease;
}

.ring {
    flex: none;
    width: 15px;
    height: 15px;
    margin-top: 3px;
    border: 2px solid var(--border-strong);
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
}
.ring.small { width: 12px; height: 12px; margin-top: 0; }
.panel-hint { padding-top: 2px; border-top: 1px dashed var(--border-subtle); }

@keyframes spin { to { transform: rotate(360deg); } }

.task-panel-enter-active,
.task-panel-leave-active { transition: opacity 180ms ease, transform 180ms ease; }
.task-panel-enter-from,
.task-panel-leave-to { opacity: 0; transform: translateY(8px); }
</style>
