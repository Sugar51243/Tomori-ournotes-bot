<script setup lang="ts">
import { onMounted, reactive, ref, watch } from 'vue';
import { adminApi } from '@/api/admin';
import { ApiError } from '@/api/http';
import { useAuthStore } from '@/stores/auth';
import { useToastStore } from '@/stores/toast';
import { ROLE_LABELS, type PublicUser, type Role } from '@/types/api';
import { formatDate, relativeTime } from '@/utils/format';
import BaseButton from '@/components/ui/BaseButton.vue';
import BaseField from '@/components/ui/BaseField.vue';
import BasePagination from '@/components/ui/BasePagination.vue';
import StateBlock from '@/components/ui/StateBlock.vue';
import UserAvatar from '@/components/ui/UserAvatar.vue';
import RoleBadge from '@/components/ui/RoleBadge.vue';
import NavIcon from '@/components/layout/NavIcon.vue';

/**
 * 账号管理。
 * 低级管理员只能看(用于排查), 改角色/封禁/重置密码仅高级管理员 —— 后端也会再校验一次,
 * 这里按角色隐藏按钮只是别让用户点了才发现没权限。
 */
const auth = useAuthStore();
const toast = useToastStore();

const q = ref('');
const page = ref(1);
const pageSize = 20;
const items = ref<PublicUser[]>([]);
const total = ref(0);
const loading = ref(true);
const error = ref<string | null>(null);

/** 正在编辑的用户 id */
const editing = ref<number | null>(null);
const editForm = reactive({ role: 'user' as Role, nickname: '', newPassword: '', banReason: '' });
const saving = ref(false);
const confirmAction = ref<{ user: PublicUser; kind: 'ban' | 'unban' } | null>(null);

async function load(): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
        const res = await adminApi.users({ q: q.value.trim() || undefined, page: page.value, pageSize });
        items.value = res.items;
        total.value = res.total;
    } catch (e) {
        error.value = e instanceof ApiError ? e.message : '加载失败';
    } finally {
        loading.value = false;
    }
}

function startEdit(u: PublicUser): void {
    if (!auth.isSuperAdmin) return void toast.warn('只有超级管理员可以修改账号');
    editing.value = u.id;
    editForm.role = u.role;
    editForm.nickname = u.nickname;
    editForm.newPassword = '';
    editForm.banReason = u.banReason ?? '';
}

async function save(): Promise<void> {
    if (editing.value === null) return;
    saving.value = true;
    try {
        const payload: Record<string, unknown> = {};
        const original = items.value.find(u => u.id === editing.value);
        if (original && editForm.role !== original.role) payload.role = editForm.role;
        if (original && editForm.nickname.trim() && editForm.nickname.trim() !== original.nickname) {
            payload.nickname = editForm.nickname.trim();
        }
        if (editForm.newPassword) payload.newPassword = editForm.newPassword;

        if (!Object.keys(payload).length) {
            toast.info('没有改动');
            editing.value = null;
            return;
        }

        const res = await adminApi.updateUser(editing.value, payload);
        // 直接更新本地行, 免得整页重拉
        items.value = items.value.map(u =>
            u.id === editing.value ? { ...u, ...(res.user ?? {}), role: editForm.role, nickname: editForm.nickname || u.nickname } : u
        );
        toast.success('已保存');
        editing.value = null;
    } catch (e) {
        toast.error(e instanceof ApiError ? e.message : '保存失败');
    } finally {
        saving.value = false;
    }
}

async function doToggleBan(): Promise<void> {
    const target = confirmAction.value;
    if (!target) return;
    const banning = target.kind === 'ban';
    try {
        await adminApi.updateUser(target.user.id, {
            status: banning ? 'banned' : 'active',
            banReason: banning ? editForm.banReason || undefined : undefined,
        });
        items.value = items.value.map(u =>
            u.id === target.user.id ? { ...u, status: banning ? 'banned' : 'active', banReason: banning ? editForm.banReason : undefined } : u
        );
        toast.success(banning ? '已封禁' : '已解封');
        confirmAction.value = null;
    } catch (e) {
        toast.error(e instanceof ApiError ? e.message : '操作失败');
    }
}

let searchTimer: ReturnType<typeof setTimeout> | null = null;
watch(q, () => {
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
        page.value = 1;
        void load();
    }, 300);
});
watch(page, () => void load());

onMounted(() => void load());

const ROLE_OPTIONS: Role[] = ['user', 'admin_low', 'admin_high'];
</script>

<template>
    <div class="page">
        <div class="page-head">
            <div>
                <h1 class="page-title">账号管理</h1>
                <p class="page-sub">
                    <template v-if="auth.isSuperAdmin">可以修改角色、封禁账号、重置密码</template>
                    <template v-else>只读视图；修改账号需要超级管理员权限</template>
                </p>
            </div>
            <BaseButton size="sm" :loading="loading" @click="load()">
                <NavIcon name="refresh" :size="14" /> 刷新
            </BaseButton>
        </div>

        <div class="toolbar">
            <input v-model="q" class="search" type="search" placeholder="搜索用户名或昵称…" />
            <span v-if="!loading" class="muted xs">共 {{ total }} 个账号</span>
        </div>

        <StateBlock v-if="loading && !items.length" state="loading" />
        <StateBlock v-else-if="error" state="error" :description="error" retryable @retry="load()" />
        <StateBlock v-else-if="!items.length" state="empty" title="没有匹配的账号" />

        <div v-else class="list">
            <article v-for="u in items" :key="u.id" class="user" :class="{ banned: u.status === 'banned' }">
                <UserAvatar :name="u.nickname" :src="u.avatarUrl" :seed="u.username" :size="36" />

                <div class="u-main">
                    <div class="u-name">
                        {{ u.nickname }}
                        <RoleBadge :role="u.role" />
                        <span v-if="u.status === 'banned'" class="banned-tag">已封禁</span>
                    </div>
                    <div class="xs muted">
                        <span class="mono">@{{ u.username }}</span>
                        <span class="dot">·</span>ID {{ u.id }}
                        <template v-if="u.createdAt"><span class="dot">·</span>注册于 {{ formatDate(u.createdAt) }}</template>
                        <template v-if="u.lastLoginAt"><span class="dot">·</span>最后登录 {{ relativeTime(u.lastLoginAt) }}</template>
                    </div>
                    <div v-if="u.banReason" class="xs ban-reason">封禁原因：{{ u.banReason }}</div>
                </div>

                <div class="u-actions">
                    <template v-if="auth.isSuperAdmin">
                        <BaseButton size="sm" :disabled="u.id === auth.user?.id" @click="startEdit(u)">
                            <NavIcon name="edit" :size="13" /> 编辑
                        </BaseButton>
                        <BaseButton
                            size="sm"
                            :variant="u.status === 'banned' ? 'secondary' : 'danger'"
                            :disabled="u.id === auth.user?.id"
                            @click="confirmAction = { user: u, kind: u.status === 'banned' ? 'unban' : 'ban' }"
                        >
                            {{ u.status === 'banned' ? '解封' : '封禁' }}
                        </BaseButton>
                    </template>
                </div>
            </article>
        </div>

        <BasePagination :page="page" :page-size="pageSize" :total="total" @update:page="page = $event" />

        <!-- 编辑弹窗 -->
        <Transition name="fade">
            <div v-if="editing !== null" class="overlay" @click.self="editing = null">
                <div class="dialog" role="dialog" aria-modal="true">
                    <h3 class="dlg-title">编辑账号</h3>

                    <div class="stack">
                        <BaseField label="昵称">
                            <input v-model="editForm.nickname" type="text" maxlength="32" />
                        </BaseField>

                        <BaseField label="角色" hint="超级管理员可以任命/撤销管理员">
                            <select v-model="editForm.role">
                                <option v-for="r in ROLE_OPTIONS" :key="r" :value="r">{{ ROLE_LABELS[r] }}</option>
                            </select>
                        </BaseField>

                        <BaseField label="重置密码" hint="留空则不修改；重置后该账号所有登录都会失效">
                            <input v-model="editForm.newPassword" type="text" placeholder="新密码（至少 8 位，含字母和数字）" />
                        </BaseField>
                    </div>

                    <div class="dlg-actions">
                        <BaseButton @click="editing = null">取消</BaseButton>
                        <BaseButton variant="primary" :loading="saving" @click="save">保存</BaseButton>
                    </div>
                </div>
            </div>
        </Transition>

        <!-- 封禁确认 -->
        <Transition name="fade">
            <div v-if="confirmAction" class="overlay" @click.self="confirmAction = null">
                <div class="dialog" role="dialog" aria-modal="true">
                    <h3 class="dlg-title">{{ confirmAction.kind === 'ban' ? '封禁账号' : '解除封禁' }}</h3>
                    <p class="muted small">
                        {{
                            confirmAction.kind === 'ban'
                                ? `确定要封禁「${confirmAction.user.nickname}」吗？该账号会立即被踢下线，且无法登录。`
                                : `确定要解除「${confirmAction.user.nickname}」的封禁吗？`
                        }}
                    </p>

                    <BaseField v-if="confirmAction.kind === 'ban'" label="封禁原因" hint="会显示给被封禁的用户">
                        <input v-model="editForm.banReason" type="text" maxlength="255" placeholder="例如 发布违规内容" />
                    </BaseField>

                    <div class="dlg-actions">
                        <BaseButton @click="confirmAction = null">取消</BaseButton>
                        <BaseButton :variant="confirmAction.kind === 'ban' ? 'danger' : 'primary'" @click="doToggleBan">
                            {{ confirmAction.kind === 'ban' ? '确认封禁' : '解除封禁' }}
                        </BaseButton>
                    </div>
                </div>
            </div>
        </Transition>
    </div>
</template>

<style scoped>
.toolbar { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); margin-bottom: var(--space-4); }
.search {
    flex: 1;
    max-width: 320px;
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    height: 34px;
    padding: 0 var(--space-3);
}
.search:focus { outline: none; border-color: var(--accent); box-shadow: var(--shadow-focus); }

.list { display: flex; flex-direction: column; gap: var(--space-2); }
.user {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    padding: var(--space-3) var(--space-4);
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
}
.user.banned { border-color: color-mix(in srgb, var(--danger) 35%, transparent); background: var(--danger-soft); }

.u-main { flex: 1; min-width: 0; }
.u-name { display: flex; align-items: center; gap: var(--space-2); font-weight: 500; }
.banned-tag {
    font-size: var(--text-xs);
    color: var(--danger);
    background: var(--danger-soft);
    border-radius: var(--radius-sm);
    padding: 0 6px;
    font-weight: 600;
}
.dot { opacity: 0.5; margin: 0 4px; }
.ban-reason { color: var(--danger); }

.u-actions { display: flex; gap: var(--space-2); flex: none; }

.overlay {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal);
    background: var(--bg-overlay);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: var(--space-4);
    backdrop-filter: blur(2px);
}
.dialog {
    width: min(440px, 100%);
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-lg);
    padding: var(--space-5);
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
}
.dlg-title { font-size: var(--text-lg); }
.dlg-actions { display: flex; justify-content: flex-end; gap: var(--space-2); margin-top: var(--space-2); }
</style>
