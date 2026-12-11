<script setup lang="ts">
withDefaults(
    defineProps<{
        variant?: 'primary' | 'secondary' | 'ghost' | 'danger';
        size?: 'sm' | 'md' | 'lg';
        disabled?: boolean;
        loading?: boolean;
        block?: boolean;
        /** 渲染成 <a> 的语义(仍保留按钮样式); 由外层用 @click 处理跳转 */
        active?: boolean;
    }>(),
    { variant: 'secondary', size: 'md', disabled: false, loading: false, block: false, active: false }
);
</script>

<template>
    <button
        class="btn"
        :class="[variant, size, { block, active, loading }]"
        :disabled="disabled || loading"
        :aria-busy="loading || undefined"
    >
        <span v-if="loading" class="spinner" aria-hidden="true" />
        <slot />
    </button>
</template>

<style scoped>
.btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: var(--space-2);
    border: 1px solid var(--border);
    background: var(--bg-elev-2);
    color: var(--text);
    border-radius: var(--radius);
    padding: 0 var(--space-4);
    height: 36px;
    font-size: var(--text-base);
    font-weight: 500;
    white-space: nowrap;
    transition: background var(--transition), border-color var(--transition), color var(--transition),
        transform var(--transition);
}
.btn:hover:not(:disabled) { background: var(--bg-elev-3); }
.btn:active:not(:disabled) { transform: translateY(1px); }
.btn:disabled { opacity: 0.55; }

.btn.primary {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--on-accent);
    font-weight: 600;
}
.btn.primary:hover:not(:disabled) { background: var(--accent-hover); border-color: var(--accent-hover); }

.btn.ghost { background: transparent; border-color: transparent; color: var(--text-dim); }
.btn.ghost:hover:not(:disabled) { background: var(--bg-hover); color: var(--text); }

.btn.danger { color: var(--danger); border-color: color-mix(in srgb, var(--danger) 35%, transparent); background: var(--danger-soft); }
.btn.danger:hover:not(:disabled) { background: color-mix(in srgb, var(--danger) 22%, transparent); }

.btn.active { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }

.btn.sm { height: 28px; padding: 0 var(--space-3); font-size: var(--text-sm); border-radius: var(--radius-sm); }
.btn.lg { height: 44px; padding: 0 var(--space-5); font-size: var(--text-md); }
.btn.block { width: 100%; }

/* 触屏：手指点得到（Apple 44 / Android 48 的推荐值，这里取中间偏保守的 40） */
@media (pointer: coarse) {
    .btn { height: 40px; }
    .btn.sm { height: 34px; }
    .btn.lg { height: 46px; }
}

.spinner {
    width: 13px;
    height: 13px;
    border: 2px solid currentColor;
    border-top-color: transparent;
    border-radius: 50%;
    animation: spin 0.7s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }
</style>
