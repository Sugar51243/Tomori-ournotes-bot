<script setup lang="ts">
import { useRouter } from 'vue-router';
import BaseButton from '@/components/ui/BaseButton.vue';
const router = useRouter();
</script>

<template>
    <div class="page narrow">
        <div class="code">403</div>
        <h1>权限不足</h1>
        <p class="muted">这个页面需要更高的权限才能访问。如果你认为这是个错误，请联系管理员。</p>
        <div class="actions">
            <BaseButton variant="primary" @click="router.push('/')">回到主页</BaseButton>
            <BaseButton @click="router.back()">返回上一页</BaseButton>
        </div>
    </div>
</template>

<style scoped>
.narrow { max-width: 560px; text-align: center; padding-top: var(--space-7); }
.code {
    font-size: 72px;
    font-weight: 800;
    line-height: 1;
    color: var(--warn);
    margin-bottom: var(--space-4);
}
.actions { display: flex; justify-content: center; gap: var(--space-3); margin-top: var(--space-5); }
</style>
