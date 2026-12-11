<script setup lang="ts">
/**
 * 表单字段外壳: 标签 + 说明 + 错误。输入控件本身由调用方通过 slot 传进来,
 * 这样 input / textarea / select 都能共用同一套排版与错误样式。
 */
withDefaults(
    defineProps<{
        label?: string;
        hint?: string;
        error?: string | string[] | null;
        required?: boolean;
        /**
         * 外壳标签。默认 `<label>`（点标题会聚焦/切换第一个控件）；
         * 字段里再放勾选框组时传 `div` —— HTML 不允许 label 嵌套 label，
         * 否则点「字段标题」会把第一个勾选框也切了。
         */
        as?: 'label' | 'div';
    }>(),
    { required: false, as: 'label' }
);
</script>

<template>
    <component :is="as" class="field">
        <span v-if="label" class="label">
            {{ label }}
            <span v-if="required" class="req" aria-hidden="true">*</span>
        </span>
        <slot />
        <span v-if="error" class="error" role="alert">
            {{ Array.isArray(error) ? error.join('；') : error }}
        </span>
        <span v-else-if="hint" class="hint">{{ hint }}</span>
    </component>
</template>

<style scoped>
.field {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    min-width: 0;
}
.label {
    font-size: var(--text-sm);
    color: var(--text-dim);
    font-weight: 500;
}
.req { color: var(--danger); margin-left: 2px; }
.hint { font-size: var(--text-xs); color: var(--text-mute); }
.error { font-size: var(--text-xs); color: var(--danger); }

/* 让 slot 里的原生控件自动继承样式, 页面里就不用逐个加类了 */
.field :deep(input),
.field :deep(textarea),
.field :deep(select) {
    width: 100%;
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 0 var(--space-3);
    height: 36px;
    color: var(--text);
    transition: border-color var(--transition), box-shadow var(--transition), background var(--transition);
}
.field :deep(textarea) {
    height: auto;
    min-height: 96px;
    padding: var(--space-2) var(--space-3);
    line-height: 1.6;
    resize: vertical;
}
.field :deep(select) { cursor: pointer; }
.field :deep(input:focus),
.field :deep(textarea:focus),
.field :deep(select:focus) {
    outline: none;
    border-color: var(--accent);
    box-shadow: var(--shadow-focus);
}
.field :deep(input:disabled),
.field :deep(textarea:disabled),
.field :deep(select:disabled) {
    opacity: 0.6;
    cursor: not-allowed;
}
.field :deep(input::placeholder),
.field :deep(textarea::placeholder) { color: var(--text-mute); }
</style>
