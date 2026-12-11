<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useAuthStore } from '@/stores/auth';
import { useToastStore } from '@/stores/toast';
import { ApiError } from '@/api/http';
import BaseButton from '@/components/ui/BaseButton.vue';
import BaseField from '@/components/ui/BaseField.vue';

const auth = useAuthStore();
const toast = useToastStore();
const router = useRouter();
const route = useRoute();

const form = reactive({ username: '', password: '' });
const error = ref<string | null>(null);
const loading = ref(false);

const next = computed(() => (typeof route.query.next === 'string' ? route.query.next : '/'));
/** 带去注册页的 query：把"当初想去哪"一起带过去，注册完直接送到那儿 */
const nextQuery = computed(() => (route.query.next ? { next: route.query.next } : {}));

async function submit(): Promise<void> {
    if (loading.value) return;
    error.value = null;

    if (!form.username.trim() || !form.password) {
        error.value = '请填写用户名和密码';
        return;
    }

    loading.value = true;
    try {
        await auth.login(form.username.trim(), form.password);
        toast.success(`欢迎回来，${auth.user?.nickname ?? ''}`);
        router.replace(next.value);
    } catch (e) {
        error.value = e instanceof ApiError ? e.message : '登录失败，请稍后再试';
    } finally {
        loading.value = false;
    }
}
</script>

<template>
    <div class="page auth-page">
        <div class="card panel">
            <h1 class="heading">登录</h1>
            <p class="muted small sub">登录后即可在社区发布内容、参与讨论</p>

            <form class="stack" @submit.prevent="submit">
                <BaseField label="用户名">
                    <input v-model="form.username" type="text" autocomplete="username" placeholder="你的用户名" autofocus />
                </BaseField>

                <BaseField label="密码">
                    <input v-model="form.password" type="password" autocomplete="current-password" placeholder="你的密码" />
                </BaseField>

                <p v-if="error" class="error" role="alert">{{ error }}</p>

                <BaseButton type="submit" variant="primary" block size="lg" :loading="loading">登录</BaseButton>
            </form>

            <div class="divider" />

            <p class="muted small center">
                还没有账号？
                <RouterLink v-if="auth.allowRegister" :to="{ path: '/register', query: nextQuery }">注册一个</RouterLink>
                <span v-else>本站当前已关闭注册</span>
            </p>
        </div>
    </div>
</template>

<style scoped>
.auth-page {
    display: flex;
    justify-content: center;
    padding-top: var(--space-7);
}
.panel { width: min(400px, 100%); padding: var(--space-6); }
.heading { font-size: var(--text-xl); }
.sub { margin-bottom: var(--space-5); }
.error {
    color: var(--danger);
    font-size: var(--text-sm);
    background: var(--danger-soft);
    border: 1px solid color-mix(in srgb, var(--danger) 30%, transparent);
    border-radius: var(--radius);
    padding: var(--space-2) var(--space-3);
}
</style>
