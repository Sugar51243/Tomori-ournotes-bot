<script setup lang="ts">
import { onBeforeUnmount, ref, watch, type Ref } from 'vue';
import { useScrollLock } from '@/composables/useScrollLock';

/**
 * 浮层基座。全站有 8 处手写 overlay（公告编辑、账号编辑、卡库选择、交友名片……），
 * 各写一套的结果是**都没有** Esc 关闭、焦点陷阱与背景滚动锁 —— 键盘用户要 Tab 遍整页
 * 才能到"确认"，iOS 上滑弹窗还会把背后的页面滚走。统一到这里。
 *
 * 用法：`<Modal :open="open" title="…" @close="open = false">内容</Modal>`
 */
const props = withDefaults(
    defineProps<{
        open: boolean;
        /** 对话框标题（同时作为 aria-label；不显示标题就只当无障碍标签用） */
        title?: string;
        /** 允许 Esc / 点遮罩关闭（loading 期间建议传 false） */
        closable?: boolean;
        /** 点遮罩关闭（默认跟随 closable） */
        maskClosable?: boolean;
        /** 关闭按钮 */
        showClose?: boolean;
        /** 最大宽度，默认 480px */
        width?: string;
    }>(),
    { closable: true, maskClosable: undefined, showClose: true, title: undefined, width: '480px' }
);

const emit = defineEmits<{ close: [] }>();

const boxEl = ref<HTMLElement | null>(null);
/** 打开前的焦点所在，关闭后还回去 */
let lastFocused: HTMLElement | null = null;

const canClose = (): boolean => props.closable;

function requestClose(): void {
    if (canClose()) emit('close');
}

const FOCUSABLE = 'a[href],button:not([disabled]),textarea:not([disabled]),input:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])';

function focusables(): HTMLElement[] {
    const box = boxEl.value;
    if (!box) return [];
    return [...box.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(el => el.offsetParent !== null || el === document.activeElement);
}

function onKeydown(e: KeyboardEvent): void {
    if (e.key === 'Escape') {
        if (!canClose()) return;
        e.preventDefault();
        e.stopPropagation(); // 别让编辑器之类的全局快捷键也吃到
        emit('close');
        return;
    }
    if (e.key !== 'Tab') return;
    // 焦点陷阱：Tab 在对话框里循环，不会跑到背后的页面上
    const list = focusables();
    if (!list.length) return;
    const first = list[0];
    const last = list[list.length - 1];
    const active = document.activeElement as HTMLElement | null;
    if (e.shiftKey && (active === first || !boxEl.value?.contains(active))) {
        e.preventDefault();
        last.focus();
    } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
    }
}

watch(
    () => props.open,
    (open, was) => {
        if (open === was) return;
        if (open) {
            lastFocused = document.activeElement as HTMLElement | null;
            // 打开后把焦点送进对话框（下一个 tick，内容已经渲染出来）
            requestAnimationFrame(() => {
                const list = focusables();
                (list.find(el => el.dataset.autofocus === 'true') ?? list[0])?.focus({ preventScroll: true });
            });
        } else {
            lastFocused?.focus?.({ preventScroll: true });
            lastFocused = null;
        }
    }
);

useScrollLock(() => props.open);

onBeforeUnmount(() => {
    lastFocused?.focus?.({ preventScroll: true });
});

// 供父组件拿到对话框元素（很少用，主要是测试与自定义定位）
defineExpose({ boxEl: boxEl as Ref<HTMLElement | null> });
</script>

<template>
    <Teleport to="body">
        <Transition name="fade">
            <div v-if="props.open" class="overlay" @click.self="(props.maskClosable ?? props.closable) && requestClose()">
                <div
                    ref="boxEl"
                    class="dialog"
                    role="dialog"
                    aria-modal="true"
                    :aria-label="props.title"
                    :style="{ '--modal-w': props.width }"
                    @keydown="onKeydown"
                >
                    <button v-if="props.showClose" class="close" type="button" aria-label="关闭" @click="requestClose">×</button>
                    <slot />
                </div>
            </div>
        </Transition>
    </Teleport>
</template>

<style scoped>
.overlay {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal);
    background: var(--bg-overlay);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: var(--space-4);
    /* 手机上软键盘弹出时，弹窗超高要能滚 */
    overflow-y: auto;
    overscroll-behavior: contain;
    backdrop-filter: blur(2px);
}
.dialog {
    position: relative;
    width: min(var(--modal-w), 100%);
    max-height: calc(100dvh - var(--space-6));
    overflow-y: auto;
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-lg);
    padding: var(--space-5);
}
.close {
    position: absolute;
    top: var(--space-3);
    right: var(--space-3);
    width: 32px;
    height: 32px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 0;
    border-radius: var(--radius);
    background: none;
    color: var(--text-mute);
    font-size: 20px;
    line-height: 1;
}
.close:hover { background: var(--bg-hover); color: var(--text); }

.fade-enter-active,
.fade-leave-active { transition: opacity 160ms ease; }
.fade-enter-from,
.fade-leave-to { opacity: 0; }
</style>
