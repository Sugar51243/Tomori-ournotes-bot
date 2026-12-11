<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import { adminApi } from '@/api/admin';
import { noticeApi } from '@/api/announcement';
import { ApiError } from '@/api/http';
import { useToastStore } from '@/stores/toast';
import type { Notice } from '@/types/api';
import { formatDate, relativeTime } from '@/utils/format';
import BaseButton from '@/components/ui/BaseButton.vue';
import BasePagination from '@/components/ui/BasePagination.vue';
import StateBlock from '@/components/ui/StateBlock.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import NoticeEditor from '@/components/notice/NoticeEditor.vue';
import NavIcon from '@/components/layout/NavIcon.vue';

/**
 * 网页公告的管理视图(含草稿)。
 * 公告页上也有同一套增删改入口, 这里是集中管理的地方 —— 编辑器是同一个组件,
 * 所以两边不会出现"管理后台能改、公告页改不了"这种不一致。
 */
const toast = useToastStore();

const items = ref<Notice[]>([]);
const total = ref(0);
const page = ref(1);
const pageSize = 15;
const loading = ref(true);
const error = ref<string | null>(null);

const editorOpen = ref(false);
const editing = ref<Notice | null>(null);
const deleteTarget = ref<Notice | null>(null);

async function load(): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
        const res = await adminApi.notices({ page: page.value, pageSize });
        items.value = res.items;
        total.value = res.total;
    } catch (e) {
        error.value = e instanceof ApiError ? e.message : '加载失败';
    } finally {
        loading.value = false;
    }
}

function openCreate(): void {
    editing.value = null;
    editorOpen.value = true;
}

function openEdit(n: Notice): void {
    editing.value = n;
    editorOpen.value = true;
}

async function togglePin(n: Notice): Promise<void> {
    try {
        await noticeApi.update(n.id, { pinned: !n.pinned });
        n.pinned = !n.pinned;
        toast.success(n.pinned ? '已置顶' : '已取消置顶');
    } catch (e) {
        toast.error(e instanceof ApiError ? e.message : '操作失败');
    }
}

async function togglePublish(n: Notice): Promise<void> {
    try {
        await noticeApi.update(n.id, { publish: !n.published });
        n.published = !n.published;
        toast.success(n.published ? '已发布' : '已转为草稿');
    } catch (e) {
        toast.error(e instanceof ApiError ? e.message : '操作失败');
    }
}

async function doDelete(): Promise<void> {
    const target = deleteTarget.value;
    if (!target) return;
    try {
        await noticeApi.remove(target.id);
        toast.success('公告已删除');
        deleteTarget.value = null;
        await load();
    } catch (e) {
        toast.error(e instanceof ApiError ? e.message : '删除失败');
    }
}

watch(page, () => void load());
onMounted(() => void load());
</script>

<template>
    <div class="page">
        <div class="page-head">
            <div>
                <h1 class="page-title">网页公告</h1>
                <p class="page-sub">站点自己发布的公告，游客也能在「公告」页看到</p>
            </div>
            <BaseButton variant="primary" size="sm" @click="openCreate">
                <NavIcon name="plus" :size="15" /> 新建公告
            </BaseButton>
        </div>

        <StateBlock v-if="loading && !items.length" state="loading" />
        <StateBlock v-else-if="error" state="error" :description="error" retryable @retry="load()" />
        <StateBlock v-else-if="!items.length" state="empty" title="还没有任何公告" />

        <div v-else class="list">
            <article v-for="n in items" :key="n.id" class="row">
                <div class="row-main">
                    <div class="row-title">
                        <span v-if="n.pinned" class="tag pin">置顶</span>
                        <span v-if="!n.published" class="tag draft">草稿</span>
                        {{ n.title }}
                    </div>
                    <div class="xs muted">
                        ID {{ n.id }}
                        <span class="dot">·</span>{{ relativeTime(n.publishedAt ?? n.createdAt) }}
                        <template v-if="n.updatedAt && n.updatedAt !== n.createdAt">
                            <span class="dot">·</span>最后修改 {{ formatDate(n.updatedAt) }}
                        </template>
                    </div>
                </div>
                <div class="row-actions">
                    <BaseButton size="sm" :active="n.pinned" @click="togglePin(n)">
                        <NavIcon name="pin" :size="13" /> {{ n.pinned ? '取消置顶' : '置顶' }}
                    </BaseButton>
                    <BaseButton size="sm" @click="togglePublish(n)">{{ n.published ? '转草稿' : '发布' }}</BaseButton>
                    <BaseButton size="sm" @click="openEdit(n)"><NavIcon name="edit" :size="13" /> 编辑</BaseButton>
                    <BaseButton size="sm" variant="danger" @click="deleteTarget = n"><NavIcon name="trash" :size="13" /> 删除</BaseButton>
                </div>
            </article>
        </div>

        <BasePagination :page="page" :page-size="pageSize" :total="total" @update:page="page = $event" />

        <NoticeEditor :open="editorOpen" :notice="editing" @close="editorOpen = false" @saved="load()" />

        <ConfirmDialog
            :open="!!deleteTarget"
            title="删除公告"
            :message="`确定要删除「${deleteTarget?.title ?? ''}」吗？删除后无法恢复。`"
            confirm-text="删除"
            danger
            @confirm="doDelete"
            @cancel="deleteTarget = null"
        />
    </div>
</template>

<style scoped>
.list { display: flex; flex-direction: column; gap: var(--space-2); }
.row {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    padding: var(--space-3) var(--space-4);
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
}
.row-main { flex: 1; min-width: 0; }
.row-title { display: flex; align-items: center; gap: var(--space-2); font-weight: 500; }
.row-actions { display: flex; gap: var(--space-2); flex: none; flex-wrap: wrap; justify-content: flex-end; }

.tag { font-size: var(--text-xs); padding: 0 6px; border-radius: var(--radius-sm); font-weight: 600; }
.tag.pin { background: var(--accent-soft); color: var(--accent); }
.tag.draft { background: var(--bg-elev-3); color: var(--text-mute); }
.dot { opacity: 0.5; margin: 0 4px; }

@media (max-width: 760px) {
    .row { flex-direction: column; align-items: stretch; }
}
</style>
