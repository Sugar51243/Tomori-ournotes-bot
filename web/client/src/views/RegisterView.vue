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

const form = reactive({ username: '', nickname: '', password: '', confirm: '', inviteCode: '' });
const error = ref<string | null>(null);
const loading = ref(false);

/** 前端先做一遍和后端一致的校验, 让用户不用等服务端往返就知道哪里不对 */
const localError = computed<string | null>(() => {
    const username = form.username.trim();
    if (username && !/^[A-Za-z0-9_-]{3,32}$/.test(username)) return '用户名需为 3~32 位字母、数字、下划线或连字符';
    if (form.password && form.password.length < 8) return '密码至少 8 位';
    if (form.password && !(/[A-Za-z]/.test(form.password) && /\d/.test(form.password))) return '密码需同时包含字母和数字';
    if (form.confirm && form.password !== form.confirm) return '两次输入的密码不一致';
    return null;
});

async function submit(): Promise<void> {
    if (loading.value) return;
    error.value = null;

    const username = form.username.trim();
    if (!username) return void (error.value = '请填写用户名');
    if (!form.password) return void (error.value = '请填写密码');
    if (localError.value) return void (error.value = localError.value);
    if (auth.inviteRequired && !form.inviteCode.trim()) return void (error.value = '本站需要邀请码才能注册');

    loading.value = true;
    try {
        await auth.register({
            username,
            nickname: form.nickname.trim() || undefined,
            password: form.password,
            inviteCode: form.inviteCode.trim() || undefined,
        });
        toast.success('注册成功，欢迎加入！');
        // 从"登录后制作"这类入口过来的话，回当初要去的地方（注册页也带 ?next=）
        const next = typeof route.query.next === 'string' && route.query.next.startsWith('/') ? route.query.next : '/';
        router.replace(next);
    } catch (e) {
        error.value = e instanceof ApiError ? e.message : '注册失败，请稍后再试';
    } finally {
        loading.value = false;
    }
}
</script>

<template>
    <div class="page auth-page">
        <div class="card panel">
            <h1 class="heading">注册账号</h1>
            <p class="muted small sub">浏览不需要账号；注册后才能在社区里发布、评论和点赞</p>

            <div v-if="!auth.allowRegister" class="notice">
                本站当前已关闭注册。如需账号请联系管理员。
            </div>

            <form v-else class="stack" @submit.prevent="submit">
                <BaseField label="用户名" required hint="登录用，注册后不可修改；3~32 位字母、数字、下划线或连字符">
                    <input v-model="form.username" type="text" autocomplete="username" placeholder="例如 tomori_fan" autofocus />
                </BaseField>

                <BaseField label="昵称" hint="别人看到的名字；留空则与用户名相同">
                    <input v-model="form.nickname" type="text" autocomplete="nickname" placeholder="例如 偷摸零" />
                </BaseField>

                <BaseField label="密码" required hint="至少 8 位，需同时包含字母和数字">
                    <input v-model="form.password" type="password" autocomplete="new-password" placeholder="设置一个密码" />
                </BaseField>

                <BaseField label="确认密码" required>
                    <input v-model="form.confirm" type="password" autocomplete="new-password" placeholder="再输入一次" />
                </BaseField>

                <BaseField v-if="auth.inviteRequired" label="邀请码" required>
                    <input v-model="form.inviteCode" type="text" placeholder="请输入邀请码" />
                </BaseField>

                <p v-if="error || localError" class="error" role="alert">{{ error ?? localError }}</p>

                <BaseButton type="submit" variant="primary" block size="lg" :loading="loading">注册并登录</BaseButton>
            </form>

            <div class="divider" />

            <p class="muted small center">
                已经有账号了？<RouterLink to="/login">去登录</RouterLink>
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
.panel { width: min(440px, 100%); padding: var(--space-6); }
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
.notice {
    color: var(--warn);
    background: var(--warn-soft);
    border: 1px solid color-mix(in srgb, var(--warn) 30%, transparent);
    border-radius: var(--radius);
    padding: var(--space-3);
    font-size: var(--text-sm);
}
</style>
