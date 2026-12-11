<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import { adminApi, type AuditEntry } from '@/api/admin';
import { ApiError } from '@/api/http';
import { formatDate } from '@/utils/format';
import { ROLE_LABELS } from '@/types/api';
import BasePagination from '@/components/ui/BasePagination.vue';
import BaseButton from '@/components/ui/BaseButton.vue';
import StateBlock from '@/components/ui/StateBlock.vue';
import NavIcon from '@/components/layout/NavIcon.vue';

/** 管理操作日志。每一次删帖/封禁/改角色都在这里留痕，用于事后追责。 */
const items = ref<AuditEntry[]>([]);
const total = ref(0);
const page = ref(1);
const pageSize = 30;
const loading = ref(true);
const error = ref<string | null>(null);
/** 按操作类型筛选（接口早就支持了，页面上一直没有入口，ACTION_LABELS 只能当展示用） */
const action = ref('');

const ACTION_LABELS: Record<string, string> = {
    'post.delete': '删除帖子',
    'post.flags': '置顶/锁定',
    'comment.delete': '删除评论',
    'user.update': '修改账号',
    'notice.create': '发布公告',
    'notice.update': '修改公告',
    'notice.delete': '删除公告',
    'sensitive.update': '更新敏感词库',
};

/** 把审计里记的 detail 摘要成一行中文，比直接抛 JSON 好读 */
function describeDetail(entry: AuditEntry): string {
    const d = entry.detail as Record<string, unknown> | undefined;
    if (!d) return '';
    const parts: string[] = [];
    if (d.role) {
        const r = d.role as { from: string; to: string };
        parts.push(`角色 ${ROLE_LABELS[r.from as keyof typeof ROLE_LABELS] ?? r.from} → ${ROLE_LABELS[r.to as keyof typeof ROLE_LABELS] ?? r.to}`);
    }
    if (d.status) {
        const s = d.status as { to: string; reason?: string };
        parts.push(s.to === 'banned' ? `封禁${s.reason ? `（${s.reason}）` : ''}` : '解除封禁');
    }
    if (d.password) parts.push('重置密码');
    if (d.nickname) parts.push(`昵称改为「${d.nickname}」`);
    if (d.title) parts.push(`标题「${d.title}」`);
    if (d.words) {
        const w = d.words as { from: number; to: number };
        parts.push(`词条数 ${w.from} → ${w.to}`);
    }
    if (d.pinned !== undefined || d.locked !== undefined) {
        parts.push(`置顶=${d.pinned ?? '-'} 锁定=${d.locked ?? '-'}`);
    }
    return parts.join('；');
}

async function load(): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
        const res = await adminApi.audit({ page: page.value, pageSize, action: action.value || undefined });
        items.value = res.items;
        total.value = res.total;
    } catch (e) {
        error.value = e instanceof ApiError ? e.message : '加载失败';
    } finally {
        loading.value = false;
    }
}

function applyFilter(): void {
    page.value = 1;
    void load();
}

/** 换页码：只在这里触发请求 */
function setPage(n: number): void {
    page.value = n;
    void load();
}

watch(action, () => applyFilter());
onMounted(() => void load());
</script>

<template>
    <div class="page">
        <div class="page-head">
            <div>
                <h1 class="page-title">审计日志</h1>
                <p class="page-sub">管理员的每一次操作都会记录在这里</p>
            </div>
            <div class="row-wrap">
                <select v-model="action" class="filter">
                    <option value="">全部操作</option>
                    <option v-for="(label, key) in ACTION_LABELS" :key="key" :value="key">{{ label }}</option>
                </select>
                <BaseButton size="sm" :loading="loading" @click="load()">
                    <NavIcon name="refresh" :size="14" /> 刷新
                </BaseButton>
            </div>
        </div>

        <StateBlock v-if="loading && !items.length" state="loading" />
        <StateBlock v-else-if="error" state="error" :description="error" retryable @retry="load()" />
        <StateBlock v-else-if="!items.length" state="empty" :title="action ? '这个操作类型还没有记录' : '还没有任何管理操作记录'" />

        <div v-else class="list">
            <article v-for="e in items" :key="e.id" class="entry">
                <div class="e-main">
                    <div class="e-head">
                        <span class="action">{{ ACTION_LABELS[e.action] ?? e.action }}</span>
                        <span class="actor">
                            {{ e.actor.nickname }}
                            <span class="role">{{ ROLE_LABELS[e.actor.role] }}</span>
                        </span>
                        <span class="xs mute-2">#{{ e.id }}</span>
                    </div>
                    <div class="xs muted">
                        <span class="mono">{{ e.targetType }}</span>
                        <template v-if="e.targetId"><span class="dot">·</span>目标 {{ e.targetId }}</template>
                        <template v-if="describeDetail(e)"><span class="dot">·</span>{{ describeDetail(e) }}</template>
                    </div>
                </div>
                <div class="e-meta xs">
                    <div>{{ formatDate(e.createdAt) }}</div>
                    <div v-if="e.ip" class="mono mute-2">{{ e.ip }}</div>
                </div>
            </article>
        </div>

        <BasePagination :page="page" :page-size="pageSize" :total="total" @update:page="setPage" />
    </div>
</template>

<style scoped>
.list { display: flex; flex-direction: column; gap: var(--space-2); }
.entry {
    display: flex;
    align-items: center;
    gap: var(--space-4);
    padding: var(--space-3) var(--space-4);
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius);
}
.e-main { flex: 1; min-width: 0; }
.e-head { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-3); }
.action { font-weight: 600; }
.filter {
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text);
    padding: 5px 8px;
    font-size: var(--text-sm);
}
.actor { color: var(--text-dim); font-size: var(--text-sm); }
.role { font-size: var(--text-xs); color: var(--text-mute); }
.e-meta { text-align: right; color: var(--text-mute); flex: none; }
.dot { opacity: 0.5; margin: 0 4px; }
</style>
