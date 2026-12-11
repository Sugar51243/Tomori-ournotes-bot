<script setup lang="ts">
import { useRouter } from 'vue-router';
import BaseButton from '@/components/ui/BaseButton.vue';
const router = useRouter();
</script>

<template>
    <div class="page narrow">
        <div class="code">404</div>
        <h1>这里没有你要找的东西</h1>
        <p class="muted">页面可能已经被删除，或者链接输错了。</p>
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
    background: linear-gradient(135deg, var(--accent), var(--accent-3));
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
    margin-bottom: var(--space-4);
}
.actions { display: flex; justify-content: center; gap: var(--space-3); margin-top: var(--space-5); }
</style>
