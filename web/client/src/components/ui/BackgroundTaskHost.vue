<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import BaseButton from '@/components/ui/BaseButton.vue';
import { backgroundTasks, type BackgroundTask } from '@/stores/backgroundTasks';
import { getPendingRequestCount, subscribePendingRequests } from '@/utils/activity';
import { useUiStore } from '@/stores/ui';
import { useMusicPlayerStore } from '@/stores/musicPlayer';

/**
 * 全局「后台处理中」提示。
 *
 * 显示两件事：
 *  1. 显式登记的后台任务（`beginBackgroundTask`）：标题、当前步骤、进度条、取消按钮；
 *  2. 在途 HTTP 请求（`api/http.ts` 自动计数）—— 延迟 ~180ms 才显示，避免快速请求闪一下。
 *
 * 统一用进度条表达「还在跑」：有明确进度就画确定长度，没有就画不确定进度条（滑动）。
 * 整个提示可收起成右下角/左下角的小胶囊，点一下再展开；收起状态记在 localStorage。
 *
 * 它只是**提示**：不遮罩、不拦点击、禁用不了任何东西；后台任务本身都不锁前景操作。
 */

const COLLAPSED_KEY = 'tomori-task-panel-collapsed';

function readCollapsed(): boolean {
    try {
        return localStorage.getItem(COLLAPSED_KEY) === '1';
    } catch {
        return false;
    }
}

const ui = useUiStore();
const musicPlayer = useMusicPlayerStore();

const collapsed = ref(readCollapsed());
watch(collapsed, v => {
    try {
        localStorage.setItem(COLLAPSED_KEY, v ? '1' : '0');
    } catch {
        /* 隐私模式下写不了, 忽略 */
    }
});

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

/** 每 500ms 刷新一次耗时显示（只在面板展开且可见时跑） */
const now = ref(Date.now());
let ticker: number | null = null;
function syncTicker(): void {
    if (hasAnything.value && !collapsed.value && ticker === null) {
        now.value = Date.now();
        ticker = window.setInterval(() => {
            now.value = Date.now();
        }, 500);
    } else if ((!hasAnything.value || collapsed.value) && ticker !== null) {
        window.clearInterval(ticker);
        ticker = null;
    }
}
watch([hasAnything, collapsed], syncTicker);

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

/** 行尾时间：有确定进度时带上百分比 */
function taskTimeText(task: BackgroundTask): string {
    const elapsed = elapsedText(task.startedAt);
    return task.progress === null ? elapsed : `${Math.round(clampPercent(task.progress))}% · ${elapsed}`;
}

/** 收起成胶囊时：只有唯一任务有确定进度才显示百分比 */
const pillProgress = computed<number | null>(() => {
    const tasks = backgroundTasks.value;
    return tasks.length === 1 && tasks[0].progress !== null ? clampPercent(tasks[0].progress) : null;
});

const pillLabel = computed(() => {
    const tasks = backgroundTasks.value;
    if (tasks.length === 1 && tasks[0].progress !== null) return `处理中 ${Math.round(clampPercent(tasks[0].progress))}%`;
    return tasks.length > 1 ? `处理中 ${tasks.length} 项` : '处理中';
});
</script>

<template>
    <Transition name="task-panel">
        <div v-if="hasAnything && !collapsed" class="task-panel" :style="panelStyle" role="status" aria-live="polite">
            <div class="panel-head">
                <span class="panel-title">后台处理中</span>
                <span class="xs muted">页面仍可正常操作</span>
                <button type="button" class="panel-toggle xs" aria-label="收起后台任务" @click="collapsed = true">
                    收起
                </button>
            </div>

            <div v-for="task in backgroundTasks" :key="task.id" class="task-item">
                <div class="task-head">
                    <span class="task-title">{{ task.title }}</span>
                    <span class="task-time xs muted">{{ taskTimeText(task) }}</span>
                    <BaseButton v-if="task.cancel" size="sm" variant="ghost" @click="task.cancel?.()">
                        {{ task.cancelLabel || '取消' }}
                    </BaseButton>
                </div>
                <div v-if="task.detail" class="task-detail xs">{{ task.detail }}</div>
                <div
                    class="task-progress"
                    :class="{ indeterminate: task.progress === null }"
                    role="progressbar"
                    :aria-label="task.title"
                    :aria-valuenow="task.progress === null ? undefined : Math.round(clampPercent(task.progress))"
                    :aria-valuemin="task.progress === null ? undefined : 0"
                    :aria-valuemax="task.progress === null ? undefined : 100"
                >
                    <span v-if="task.progress !== null" :style="{ width: `${clampPercent(task.progress)}%` }" />
                    <span v-else class="indeterminate-bar" />
                </div>
            </div>

            <div v-if="showRequests" class="task-item">
                <div class="task-head">
                    <span class="task-title">正在请求数据{{ pendingRequests > 1 ? `（${pendingRequests} 个）` : '' }}</span>
                </div>
                <div class="task-progress indeterminate" role="progressbar" aria-label="正在请求数据">
                    <span class="indeterminate-bar" />
                </div>
            </div>
        </div>
    </Transition>

    <Transition name="task-panel">
        <button
            v-if="hasAnything && collapsed"
            type="button"
            class="task-pill"
            :style="panelStyle"
            aria-label="展开后台任务"
            @click="collapsed = false"
        >
            <span class="pill-progress" :class="{ indeterminate: pillProgress === null }" aria-hidden="true">
                <span v-if="pillProgress !== null" :style="{ width: `${pillProgress}%` }" />
                <span v-else class="indeterminate-bar" />
            </span>
            <span class="pill-text xs">{{ pillLabel }}</span>
        </button>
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

.panel-head {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    padding-bottom: var(--space-1);
    border-bottom: 1px dashed var(--border-subtle);
}
.panel-title { font-size: var(--text-sm); font-weight: 600; color: var(--text); line-height: 1.4; }
.panel-toggle {
    margin-left: auto;
    flex: none;
    border: 0;
    background: transparent;
    color: var(--text-dim);
    padding: 2px 4px;
    border-radius: var(--radius-sm);
    cursor: pointer;
    line-height: 1.4;
}
.panel-toggle:hover { color: var(--text); background: var(--bg-hover); }

.task-item {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}
.task-head {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    min-width: 0;
}
.task-title {
    flex: 1;
    min-width: 0;
    font-size: var(--text-sm);
    font-weight: 600;
    color: var(--text);
    line-height: 1.4;
    overflow-wrap: anywhere;
}
.task-detail { color: var(--text-dim); line-height: 1.5; word-break: break-word; }
.task-time { flex: none; font-variant-numeric: tabular-nums; white-space: nowrap; }

.task-progress,
.pill-progress {
    position: relative;
    overflow: hidden;
    border-radius: var(--radius-pill);
    background: var(--bg-elev-3);
}
.task-progress {
    margin-top: 4px;
    height: 4px;
}
.task-progress > span:not(.indeterminate-bar),
.pill-progress > span:not(.indeterminate-bar) {
    display: block;
    height: 100%;
    border-radius: inherit;
    background: var(--accent);
    transition: width 200ms ease;
}
.indeterminate-bar {
    display: block;
    height: 100%;
    width: 40%;
    border-radius: inherit;
    background: var(--accent);
    animation: task-indeterminate 1.3s ease-in-out infinite;
}
@keyframes task-indeterminate {
    from { transform: translateX(-110%); }
    to { transform: translateX(280%); }
}
@media (prefers-reduced-motion: reduce) {
    .indeterminate-bar { animation-duration: 3.5s; }
}

/* 收起后的胶囊：一条迷你进度条 + 一句状态，点一下重新展开 */
.task-pill {
    position: fixed;
    z-index: 38;
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    height: 32px;
    padding: 0 var(--space-3);
    border-radius: var(--radius-pill);
    border: 1px solid var(--border-strong);
    background: color-mix(in srgb, var(--bg-elev-2) 94%, transparent);
    color: var(--text-dim);
    box-shadow: var(--shadow-lg);
    backdrop-filter: blur(8px);
    cursor: pointer;
    transition: background var(--transition), color var(--transition), border-color var(--transition);
}
.task-pill:hover {
    background: var(--bg-elev-3);
    color: var(--text);
    border-color: var(--accent);
}
.pill-progress {
    flex: none;
    width: 30px;
    height: 4px;
}
.pill-text { white-space: nowrap; font-variant-numeric: tabular-nums; }

.task-panel-enter-active,
.task-panel-leave-active { transition: opacity 180ms ease, transform 180ms ease; }
.task-panel-enter-from,
.task-panel-leave-to { opacity: 0; transform: translateY(8px); }
</style>
