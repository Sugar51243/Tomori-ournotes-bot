<script setup lang="ts">
import { useRouter } from 'vue-router';
import { useAuthStore } from '@/stores/auth';
import BaseButton from './BaseButton.vue';

/**
 * 游客在社区里看到的"登录后可互动"提示。
 * 社区各版块的所有写操作都套这一层 —— 游客看得见内容, 但点不到按钮。
 */
const props = withDefaults(defineProps<{ text?: string; compact?: boolean }>(), {
    text: '登录后即可参与互动',
    compact: false,
});

const auth = useAuthStore();
const router = useRouter();

function goLogin(): void {
    router.push({ path: '/login', query: { next: router.currentRoute.value.fullPath } });
}
</script>

<template>
    <div v-if="!auth.isLoggedIn" class="gate" :class="{ compact }">
        <span class="text">{{ props.text }}</span>
        <BaseButton size="sm" variant="primary" @click="goLogin">登录 / 注册</BaseButton>
    </div>
    <slot v-else />
</template>

<style scoped>
.gate {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: var(--space-3);
    padding: var(--space-3) var(--space-4);
    border: 1px dashed var(--border-strong);
    border-radius: var(--radius);
    background: var(--bg-elev-2);
    color: var(--text-dim);
    font-size: var(--text-sm);
}
.gate.compact {
    padding: var(--space-2) var(--space-3);
    font-size: var(--text-xs);
}
</style>
