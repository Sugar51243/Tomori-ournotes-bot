<script setup lang="ts">
import NavIcon from '@/components/layout/NavIcon.vue';
import BaseButton from './BaseButton.vue';

/**
 * 空态 / 加载中 / 出错的统一展示。三个状态长得一样, 只换图标和文案,
 * 页面里就不会出现"有的地方转圈有的地方白屏"。
 */
withDefaults(
    defineProps<{
        state: 'loading' | 'empty' | 'error';
        title?: string;
        description?: string;
        /** 出错时显示重试按钮 */
        retryable?: boolean;
    }>(),
    { retryable: false }
);

const emit = defineEmits<{ retry: [] }>();

const ICONS = { loading: 'refresh', empty: 'info', error: 'warning' } as const;
</script>

<template>
    <div class="state" :class="state">
        <span v-if="state === 'loading'" class="ring" aria-hidden="true" />
        <NavIcon v-else :name="ICONS[state]" :size="30" />
        <p class="title">
            {{ title ?? (state === 'loading' ? '加载中…' : state === 'empty' ? '这里还什么都没有' : '加载失败') }}
        </p>
        <p v-if="description" class="desc">{{ description }}</p>
        <BaseButton v-if="state === 'error' && retryable" size="sm" @click="emit('retry')">重试</BaseButton>
    </div>
</template>

<style scoped>
.state {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--space-2);
    padding: var(--space-7) var(--space-4);
    color: var(--text-mute);
    text-align: center;
}
.title { color: var(--text-dim); font-size: var(--text-base); }
.desc { font-size: var(--text-sm); max-width: 42ch; }
.state.error { color: var(--danger); }
.state.error .title { color: var(--danger); }

.ring {
    width: 26px;
    height: 26px;
    border: 2.5px solid var(--border-strong);
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }
</style>
