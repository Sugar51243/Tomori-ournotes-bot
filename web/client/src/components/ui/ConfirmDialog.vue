<script setup lang="ts">
import BaseButton from './BaseButton.vue';
import Modal from './Modal.vue';

/**
 * 危险操作(删帖/封禁/撤下房号)的二次确认。统一走 Modal 基座 ——
 * Esc 关闭、焦点陷阱与背景滚动锁都由它兜着（以前这里只有"点遮罩关闭"）。
 */
const props = withDefaults(
    defineProps<{
        open: boolean;
        title?: string;
        message: string;
        confirmText?: string;
        cancelText?: string;
        danger?: boolean;
        loading?: boolean;
    }>(),
    { title: '确认操作', confirmText: '确认', cancelText: '取消', danger: false, loading: false }
);

const emit = defineEmits<{ confirm: []; cancel: [] }>();
</script>

<template>
    <!-- loading 期间不许 Esc/遮罩关掉：请求已经发出去了，关掉界面只会让人以为没执行 -->
    <Modal :open="props.open" :title="props.title" :closable="!props.loading" :show-close="false" width="420px" @close="emit('cancel')">
        <h3 class="title">{{ props.title }}</h3>
        <p class="message">{{ props.message }}</p>
        <div class="actions">
            <BaseButton :disabled="props.loading" @click="emit('cancel')">{{ props.cancelText }}</BaseButton>
            <BaseButton data-autofocus="true" :variant="props.danger ? 'danger' : 'primary'" :loading="props.loading" @click="emit('confirm')">
                {{ props.confirmText }}
            </BaseButton>
        </div>
    </Modal>
</template>

<style scoped>
.title { font-size: var(--text-lg); margin-bottom: var(--space-2); }
.message { color: var(--text-dim); margin-bottom: var(--space-5); word-break: break-word; }
.actions { display: flex; justify-content: flex-end; gap: var(--space-2); flex-wrap: wrap; }
</style>
