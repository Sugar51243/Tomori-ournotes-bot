<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { announcementApi, noticeApi } from '@/api/announcement';
import { adminApi } from '@/api/admin';
import { ApiError } from '@/api/http';
import { useAsync } from '@/composables/useAsync';
import { renderMarkdown, sanitizeHtml } from '@/composables/useMarkdown';
import { useAuthStore } from '@/stores/auth';
import { useToastStore } from '@/stores/toast';
import { SERVER_LABELS, SERVER_LIST, type GameAnnouncement, type Notice, type ServerKey } from '@/types/api';
import { formatDate, relativeTime } from '@/utils/format';
import BaseButton from '@/components/ui/BaseButton.vue';
import BaseTabs from '@/components/ui/BaseTabs.vue';
import BasePagination from '@/components/ui/BasePagination.vue';
import StateBlock from '@/components/ui/StateBlock.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import NoticeEditor from '@/components/notice/NoticeEditor.vue';
import NavIcon from '@/components/layout/NavIcon.vue';
import SourceNote from '@/components/ui/SourceNote.vue';

/**
 * 公告: 游戏公告 + 网页公告两块。
 *
 * 游戏公告直接渲染上游的结构化数据(标题/时间/正文 HTML), 而不是显示机器人出的图 ——
 * 网页上能选中复制、能搜索、也能被搜索引擎收录。
 *
 * 网页公告这块**对管理员就地开放增删改**: 看到哪条不对可以直接改, 不用再跳去管理后台。
 * 编辑器与后台是同一个组件, 两边不会出现行为不一致。
 */
const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const toast = useToastStore();

const tab = ref<'game' | 'site'>(route.query.tab === 'site' ? 'site' : 'game');
const server = ref<ServerKey>('tw');

watch(tab, v => router.replace({ query: { ...route.query, tab: v } }));

// ---------------- 游戏公告 ----------------
const game = useAsync(() => announcementApi.list(server.value));
const expandedId = ref<string | null>(null);
/** 详情正文按需拉取后缓存在这里, 免得每次展开都重新请求 */
const detailCache = ref<Record<string, string>>({});
/** 正文取失败的说明（不写进缓存，失败可以重试） */
const detailErrors = ref<Record<string, string>>({});
const detailLoading = ref<string | null>(null);

async function loadGameDetail(item: GameAnnouncement): Promise<void> {
    detailLoading.value = item.id;
    try {
        const res = await announcementApi.detail(server.value, item.id);
        detailCache.value = { ...detailCache.value, [item.id]: sanitizeHtml(res.announcement.body ?? '') };
        const { [item.id]: _drop, ...rest } = detailErrors.value;
        void _drop;
        detailErrors.value = rest;
    } catch (e) {
        toast.error(e instanceof ApiError ? e.message : '公告正文加载失败');
        // **不要把失败写进缓存**：以前这里存了个空串，公告展开后永远空白，
        // 而且再点也不会重试（缓存命中直接 return）。不写缓存 + 记下错误，就能重试。
        detailErrors.value = { ...detailErrors.value, [item.id]: e instanceof ApiError ? e.message : '正文加载失败' };
    } finally {
        detailLoading.value = null;
    }
}

async function toggleGameItem(item: GameAnnouncement): Promise<void> {
    if (expandedId.value === item.id) {
        expandedId.value = null;
        return;
    }
    expandedId.value = item.id;
    if (detailCache.value[item.id] !== undefined) return;
    await loadGameDetail(item);
}

watch(server, () => {
    expandedId.value = null;
    detailCache.value = {};
    void game.run();
});

// ---------------- 网页公告 ----------------
const sitePage = ref(1);
const sitePageSize = 8;

/**
 * 管理员走管理接口: 能看到草稿, 而且条目自带正文(草稿在公开详情接口里是取不到的)。
 * 两者返回的形状一致, 所以这里的差别只有"看不看得见草稿"。
 */
const site = useAsync(() =>
    auth.isAdmin
        ? adminApi.notices({ page: sitePage.value, pageSize: sitePageSize })
        : noticeApi.list({ page: sitePage.value, pageSize: sitePageSize })
);

const openNotice = ref<Notice | null>(null);
const editorOpen = ref(false);
const editing = ref<Notice | null>(null);
const deleteTarget = ref<Notice | null>(null);

async function readNotice(item: Notice): Promise<void> {
    // 管理接口已经带了正文, 不用再跑一趟(草稿也查不到)
    if (item.content !== undefined) {
        openNotice.value = item;
        return;
    }
    try {
        const res = await noticeApi.detail(item.id);
        openNotice.value = res.notice;
    } catch (e) {
        toast.error(e instanceof ApiError ? e.message : '公告加载失败');
    }
}

function openCreate(): void {
    editing.value = null;
    editorOpen.value = true;
}

function openEdit(item: Notice): void {
    editing.value = item;
    editorOpen.value = true;
}

async function togglePin(item: Notice): Promise<void> {
    try {
        await noticeApi.update(item.id, { pinned: !item.pinned });
        item.pinned = !item.pinned;
        toast.success(item.pinned ? '已置顶' : '已取消置顶');
    } catch (e) {
        toast.error(e instanceof ApiError ? e.message : '操作失败');
    }
}

async function togglePublish(item: Notice): Promise<void> {
    try {
        await noticeApi.update(item.id, { publish: !item.published });
        item.published = !item.published;
        toast.success(item.published ? '已发布' : '已转为草稿');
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
        await site.run();
    } catch (e) {
        toast.error(e instanceof ApiError ? e.message : '删除失败');
    }
}

watch(sitePage, () => void site.run());
watch(tab, v => {
    if (v === 'game' && !game.data.value) void game.run();
    if (v === 'site' && !site.data.value) void site.run();
});
// 登录态变化会改变列表数据源(管理员能看见草稿), 重新拉一次
watch(() => auth.isAdmin, () => void site.run());

onMounted(() => {
    void game.run();
    void site.run();
});

const CATEGORY_LABELS: Record<string, string> = {
    EVENT: '活动',
    GACHA: '卡池',
    UPDATE: '更新',
    MAINTENANCE: '维护',
    INFO: '公告',
    OTHER: '其他',
};

const gameItems = computed(() => game.data.value?.items ?? []);
const siteItems = computed(() => site.data.value?.items ?? []);
</script>

<template>
    <div class="page">
        <div class="page-head">
            <div>
                <h1 class="page-title">公告</h1>
                <p class="page-sub">游戏内公告与本站发布的站点公告</p>
            </div>
            <BaseButton v-if="tab === 'site' && auth.isAdmin" variant="primary" size="sm" @click="openCreate">
                <NavIcon name="plus" :size="15" /> 新建公告
            </BaseButton>
        </div>

        <BaseTabs v-model="tab" :tabs="[{ key: 'game', label: '游戏公告' }, { key: 'site', label: '网页公告' }]" />

        <!-- ============ 游戏公告 ============ -->
        <section v-if="tab === 'game'" class="body">
            <div class="toolbar">
                <div class="servers">
                    <button v-for="s in SERVER_LIST" :key="s" class="sv" :class="{ on: s === server }" @click="server = s">
                        {{ SERVER_LABELS[s] }}
                    </button>
                </div>
                <BaseButton size="sm" :loading="game.loading.value" @click="game.run()">
                    <NavIcon name="refresh" :size="14" /> 刷新
                </BaseButton>
            </div>

            <p v-if="game.data.value?.stale" class="banner warn">
                <NavIcon name="warning" :size="15" />
                上游暂时不可用，下面显示的是上次取到的内容，可能不是最新的。
            </p>

            <StateBlock v-if="game.loading.value && !gameItems.length" state="loading" />
            <StateBlock v-else-if="game.error.value" state="error" :description="game.error.value" retryable @retry="game.run()" />
            <StateBlock v-else-if="!gameItems.length" state="empty" title="该服务器暂无公告" />

            <div v-else class="list">
                <article v-for="item in gameItems" :key="item.id" class="item" :class="{ open: expandedId === item.id }">
                    <button class="item-head" :aria-expanded="expandedId === item.id" @click="toggleGameItem(item)">
                        <span class="cat">{{ CATEGORY_LABELS[item.category] ?? item.category }}</span>
                        <span class="item-title">{{ item.title }}</span>
                        <span class="item-time muted xs">{{ relativeTime(item.startAt ?? item.lastUpdatedAt) }}</span>
                        <NavIcon name="down" :size="16" class="caret" />
                    </button>

                    <div v-if="expandedId === item.id" class="item-body">
                        <div v-if="detailLoading === item.id" class="muted small">正在加载正文…</div>
                        <div v-else-if="detailCache[item.id]" class="md" v-html="detailCache[item.id]" />
                        <!-- 取失败要说清楚并能重试：以前失败会被缓存成空白，永远显示"没有正文" -->
                        <p v-else-if="detailErrors[item.id]" class="muted small">
                            {{ detailErrors[item.id] }}
                            <button class="link" @click="loadGameDetail(item)">重试</button>
                        </p>
                        <p v-else class="muted small">这条公告没有正文内容。</p>

                        <div class="item-foot xs muted">
                            <span v-if="item.startAt">开始：{{ formatDate(item.startAt) }}</span>
                            <span v-if="item.endAt">结束：{{ formatDate(item.endAt) }}</span>
                            <span class="mono">ID: {{ item.id }}</span>
                        </div>
                    </div>
                </article>
            </div>
        </section>

        <!-- ============ 网页公告 ============ -->
        <section v-else class="body">
            <StateBlock v-if="site.loading.value && !site.data.value" state="loading" />
            <StateBlock v-else-if="site.error.value" state="error" :description="site.error.value" retryable @retry="site.run()" />
            <StateBlock
                v-else-if="!siteItems.length"
                state="empty"
                title="还没有发布过站点公告"
                :description="auth.isAdmin ? '点右上角「新建公告」发一条' : ''"
            />

            <template v-else>
                <div class="list">
                    <article v-for="n in siteItems" :key="n.id" class="notices" :class="{ unpub: !n.published }">
                        <button class="notice-main" @click="readNotice(n)">
                            <span v-if="n.pinned" class="pin-badge">置顶</span>
                            <span v-if="!n.published" class="pin-badge draft">草稿</span>
                            <span class="item-title">{{ n.title }}</span>
                            <span class="spacer" />
                            <span class="muted xs">{{ relativeTime(n.publishedAt ?? n.createdAt) }}</span>
                            <NavIcon name="chevron" :size="15" />
                        </button>

                        <!-- 就地管理: 管理员不用为了改一条公告跳到管理后台 -->
                        <div v-if="auth.isAdmin" class="notice-actions">
                            <BaseButton size="sm" :active="n.pinned" title="置顶/取消置顶" @click="togglePin(n)">
                                <NavIcon name="pin" :size="13" />
                            </BaseButton>
                            <BaseButton size="sm" :title="n.published ? '转为草稿' : '发布'" @click="togglePublish(n)">
                                <NavIcon :name="n.published ? 'lock' : 'check'" :size="13" />
                            </BaseButton>
                            <BaseButton size="sm" title="编辑" @click="openEdit(n)">
                                <NavIcon name="edit" :size="13" />
                            </BaseButton>
                            <BaseButton size="sm" variant="danger" title="删除" @click="deleteTarget = n">
                                <NavIcon name="trash" :size="13" />
                            </BaseButton>
                        </div>
                    </article>
                </div>
                <BasePagination
                    :page="sitePage"
                    :page-size="sitePageSize"
                    :total="site.data.value?.total ?? 0"
                    @update:page="sitePage = $event"
                />
            </template>
        </section>

        <!-- 网页公告详情 -->
        <Transition name="fade">
            <div v-if="openNotice" class="overlay" @click.self="openNotice = null">
                <div class="modal" role="dialog" aria-modal="true">
                    <header class="modal-head">
                        <h2>
                            {{ openNotice.title }}
                            <span v-if="!openNotice.published" class="pin-badge draft">草稿</span>
                        </h2>
                        <button class="close" aria-label="关闭" @click="openNotice = null">
                            <NavIcon name="close" :size="18" />
                        </button>
                    </header>
                    <p class="modal-meta xs muted">
                        发布于 {{ formatDate(openNotice.publishedAt ?? openNotice.createdAt) }}
                    </p>
                    <div class="md modal-body" v-html="renderMarkdown(openNotice.content ?? '')" />
                </div>
            </div>
        </Transition>

        <NoticeEditor :open="editorOpen" :notice="editing" @close="editorOpen = false" @saved="site.run()" />

        <ConfirmDialog
            :open="!!deleteTarget"
            title="删除公告"
            :message="`确定要删除「${deleteTarget?.title ?? ''}」吗？删除后无法恢复。`"
            confirm-text="删除"
            danger
            @confirm="doDelete"
            @cancel="deleteTarget = null"
        />

        <SourceNote text="游戏公告数据来源" source="bdon.moe（api.bdon.moe）" />
    </div>
</template>

<style scoped>
.body { margin-top: var(--space-4); }

.toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: var(--space-3);
    margin-bottom: var(--space-4);
}
.servers { display: flex; gap: var(--space-1); flex-wrap: wrap; }
.sv {
    border: 1px solid var(--border);
    background: var(--bg-elev-2);
    color: var(--text-dim);
    border-radius: var(--radius-pill);
    padding: 4px var(--space-4);
    font-size: var(--text-sm);
    transition: all var(--transition);
}
.sv:hover { color: var(--text); border-color: var(--border-strong); }
.sv.on { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); font-weight: 600; }

.banner {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-3) var(--space-4);
    border-radius: var(--radius);
    font-size: var(--text-sm);
    margin-bottom: var(--space-4);
}
.banner.warn { color: var(--warn); background: var(--warn-soft); border: 1px solid color-mix(in srgb, var(--warn) 30%, transparent); }

.list { display: flex; flex-direction: column; gap: var(--space-2); }

.item { background: var(--bg-elev-1); border: 1px solid var(--border); border-radius: var(--radius-lg); overflow: hidden; transition: border-color var(--transition); }
.item.open { border-color: var(--accent); }

.item-head {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    width: 100%;
    padding: var(--space-3) var(--space-4);
    background: none;
    border: 0;
    text-align: left;
    color: var(--text);
}
.item-head:hover { background: var(--bg-hover); }

.cat {
    flex: none;
    font-size: var(--text-xs);
    padding: 1px 8px;
    border-radius: var(--radius-sm);
    background: var(--accent-soft);
    color: var(--accent);
    font-weight: 600;
}
.item-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.item-time { flex: none; }
.caret { flex: none; color: var(--text-mute); transition: transform var(--transition); }
.item.open .caret { transform: rotate(180deg); }

.item-body { padding: var(--space-4); border-top: 1px solid var(--border-subtle); }
.item-foot {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-4);
    margin-top: var(--space-4);
    padding-top: var(--space-3);
    border-top: 1px solid var(--border-subtle);
}

/* ---- 网页公告 ---- */
.notices {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    padding-right: var(--space-3);
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    transition: border-color var(--transition), background var(--transition);
}
.notices:hover { border-color: var(--accent); background: var(--bg-elev-2); }
.notices.unpub { border-style: dashed; }

.notice-main {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    flex: 1;
    min-width: 0;
    padding: var(--space-3) var(--space-4);
    background: none;
    border: 0;
    color: var(--text);
    text-align: left;
}
.notice-actions { display: flex; gap: var(--space-1); flex: none; }

.pin-badge {
    flex: none;
    font-size: var(--text-xs);
    padding: 1px 8px;
    border-radius: var(--radius-sm);
    background: var(--accent-soft);
    color: var(--accent);
    font-weight: 600;
}
.pin-badge.draft { background: var(--bg-elev-3); color: var(--text-mute); }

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
.modal {
    width: min(720px, 100%);
    max-height: 82vh;
    display: flex;
    flex-direction: column;
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-lg);
    padding: var(--space-5);
}
.modal-head { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--space-3); }
.modal-head h2 { font-size: var(--text-lg); display: flex; align-items: center; gap: var(--space-2); }
.close { flex: none; background: none; border: 0; color: var(--text-mute); padding: var(--space-1); border-radius: var(--radius-sm); }
.close:hover { background: var(--bg-hover); color: var(--text); }
.modal-meta { margin-bottom: var(--space-4); }
.modal-body { overflow-y: auto; }

@media (max-width: 620px) {
    .notices { flex-direction: column; align-items: stretch; padding-right: 0; }
    .notice-actions { justify-content: flex-end; padding: 0 var(--space-4) var(--space-3); }
}
</style>
