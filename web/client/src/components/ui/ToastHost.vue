<script setup lang="ts">
import { storeToRefs } from 'pinia';
import { useToastStore } from '@/stores/toast';
import NavIcon from '@/components/layout/NavIcon.vue';

const toast = useToastStore();
const { items } = storeToRefs(toast);

const ICONS = { success: 'check', error: 'warning', warn: 'warning', info: 'info' } as const;
</script>

<template>
    <div class="toasts" role="status" aria-live="polite">
        <TransitionGroup name="toast">
            <div v-for="t in items" :key="t.id" class="toast" :class="t.kind" @click="toast.dismiss(t.id)">
                <NavIcon :name="ICONS[t.kind]" :size="16" />
                <span>{{ t.message }}</span>
            </div>
        </TransitionGroup>
    </div>
</template>

<style scoped>
.toasts {
    position: fixed;
    /* 让开刘海与手势条：index.html 开了 viewport-fit=cover，安全区得自己留 */
    right: max(var(--space-4), env(safe-area-inset-right));
    bottom: calc(var(--space-4) + env(safe-area-inset-bottom));
    z-index: var(--z-toast);
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    max-width: min(380px, calc(100vw - var(--space-6)));
    pointer-events: none;
}
.toast {
    display: flex;
    align-items: flex-start;
    gap: var(--space-2);
    padding: var(--space-3) var(--space-4);
    border-radius: var(--radius);
    background: var(--bg-elev-3);
    border: 1px solid var(--border-strong);
    box-shadow: var(--shadow-lg);
    font-size: var(--text-sm);
    line-height: 1.5;
    cursor: pointer;
    pointer-events: auto;
}
.toast.success { border-color: color-mix(in srgb, var(--ok) 45%, transparent); }
.toast.success svg { color: var(--ok); }
.toast.error { border-color: color-mix(in srgb, var(--danger) 45%, transparent); }
.toast.error svg { color: var(--danger); }
.toast.warn { border-color: color-mix(in srgb, var(--warn) 45%, transparent); }
.toast.warn svg { color: var(--warn); }
.toast.info svg { color: var(--accent-2); }
.toast svg { flex: none; margin-top: 2px; }

.toast-enter-active,
.toast-leave-active { transition: opacity 200ms ease, transform 200ms ease; }
.toast-enter-from,
.toast-leave-to { opacity: 0; transform: translateX(20px); }
</style>
