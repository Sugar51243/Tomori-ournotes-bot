<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { notificationApi } from '@/api/notification';
import { ApiError } from '@/api/http';
import { useNotificationStore } from '@/stores/notification';
import { relativeTime } from '@/utils/format';
import type { Notification } from '@/types/api';
import BaseButton from '@/components/ui/BaseButton.vue';
import BasePagination from '@/components/ui/BasePagination.vue';
import StateBlock from '@/components/ui/StateBlock.vue';
import UserAvatar from '@/components/ui/UserAvatar.vue';
import RoleBadge from '@/components/ui/RoleBadge.vue';
import NavIcon from '@/components/layout/NavIcon.vue';

/**
 * 通知页：谁、在哪个帖子、什么事、什么时候。
 *
 * 点一条会顺手把它标成已读再跳到目标 —— 用 `markRead` 而不是整页已读，
 * 免得"只想看这一条"的人把红点全清了。
 */
const router = useRouter();
const notifications = useNotificationStore();

const items = ref<Notification[]>([]);
const total = ref(0);
const page = ref(1);
const pageSize = 20;
const loading = ref(true);
const error = ref<string | null>(null);
const marking = ref(false);


async function load(reset = false): Promise<void> {
    const wantPage = reset ? 1 : page.value;
    loading.value = true;
    error.value = null;
    try {
        const res = await notificationApi.list(wantPage, pageSize);
        items.value = reset ? res.items : [...items.value, ...res.items];
        total.value = res.total;
        page.value = wantPage;
        // 列表自带权威的未读数，拿它校准顶栏（比如在别的标签页里读过）
        notifications.unread = res.unread;
    } catch (e) {
        error.value = e instanceof ApiError ? e.message : '读取通知失败';
    } finally {
        loading.value = false;
    }
}

/**
 * 「加载更多」：**先请求成功再翻页**。
 * 以前是先把 page +1 再请求，失败时页码已经走了 —— 重试会整页跳过，
 * 而且错误只在「列表为空」时才渲染，有内容时失败完全没提示。
 */
async function loadMore(next: number): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
        const res = await notificationApi.list(next, pageSize);
        items.value = [...items.value, ...res.items];
        total.value = res.total;
        page.value = next;
        notifications.unread = res.unread;
    } catch (e) {
        error.value = e instanceof ApiError ? e.message : '读取通知失败';
    } finally {
        loading.value = false;
    }
}

/** 评论被删了就别往那条上跳，帖子还在的话跳帖子本身 */
function targetOf(n: Notification): string | null {
    if (n.postDeleted) return null;
    if (n.commentId > 0 && !n.commentDeleted) return `/community/forum/post/${n.postId}#comment-${n.commentId}`;
    return `/community/forum/post/${n.postId}`;
}

async function open(n: Notification): Promise<void> {
    if (!n.read) await markOne(n);
    const target = targetOf(n);
    if (target) void router.push(target);
}

async function markOne(n: Notification): Promise<void> {
    n.read = true;
    notifications.markLocally(1);
    try {
        await notificationApi.read([n.id]);
    } catch {
        // 失败就把它改回未读，别让界面撒谎
        n.read = false;
        void notifications.refresh();
    }
}

async function markAll(): Promise<void> {
    if (marking.value || !items.value.some(n => !n.read)) return;
    marking.value = true;
    try {
        await notificationApi.readAll();
        for (const n of items.value) n.read = true;
        notifications.clearLocal();
    } catch (e) {
        error.value = e instanceof ApiError ? e.message : '操作失败，请稍后再试';
    } finally {
        marking.value = false;
    }
}

onMounted(() => void load(true));
</script>

<template>
    <div class="page">
        <div class="card-head">
            <h2 class="card-title">通知</h2>
            <BaseButton size="sm" :loading="marking" :disabled="!items.some(n => !n.read)" @click="markAll">
                <NavIcon name="check" :size="14" /> 全部已读
            </BaseButton>
        </div>
        <p class="card-sub">被人在帖子里 @ 到、或者有人回复你时，会在这里留一条。</p>

        <StateBlock v-if="loading && !items.length" state="loading" title="正在读取…" />
        <StateBlock v-else-if="error && !items.length" state="error" :title="error" retryable @retry="load(true)" />
        <StateBlock v-else-if="!items.length" state="empty" title="还没有通知" description="被人在帖子里 @ 到，或有人回复你时会出现在这里。" />

        <ul v-else class="list">
            <li v-for="n in items" :key="n.id" class="row" :class="{ unread: !n.read }">
                <button type="button" class="hit" @click="open(n)">
                    <UserAvatar :name="n.actor.nickname" :src="n.actor.avatarUrl" :seed="n.actor.nickname" :size="34" />
                    <span class="body">
                        <span class="line">
                            <b class="who">{{ n.actor.nickname }}</b>
                            <RoleBadge :role="n.actor.role" />
                            <span class="what">{{ n.kind === 'reply' ? '回复了你' : '提到了你' }}</span>
                            <span v-if="!n.read" class="dot" aria-label="未读" />
                        </span>
                        <span class="title">
                            {{ n.postTitle }}
                            <span v-if="n.postDeleted" class="muted">（帖子已删除）</span>
                            <span v-else-if="n.commentDeleted" class="muted">（该评论已删除，跳到帖子）</span>
                        </span>
                        <span class="time">{{ relativeTime(n.createdAt) }}</span>
                    </span>
                </button>
            </li>
        </ul>

        <div v-if="items.length" class="foot">
            <!-- 加载更多的失败要在列表底部说出来（顶部的错误块只在"列表空"时才会命中） -->
            <span v-if="error" class="xs err">{{ error }}</span>
            <BasePagination
                mode="load-more"
                :page="page"
                :page-size="pageSize"
                :total="total"
                :loading="loading"
                @update:page="loadMore"
            />
        </div>
    </div>
</template>

<style scoped>
.page {
    max-width: 720px;
    margin: 0 auto;
}

.card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
}
.card-title { font-size: var(--text-md); }
.card-sub { font-size: var(--text-sm); color: var(--text-mute); margin: var(--space-1) 0 var(--space-3); }

.list {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    list-style: none;
    padding: 0;
    margin: 0;
}

.row {
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-elev-2);
    transition: border-color var(--transition);
}
.row:hover { border-color: var(--border-strong); }
/* 未读给一条左侧的强调边：比整行变色克制，扫一眼又能分出来 */
.row.unread { border-left: 3px solid var(--accent); }

.hit {
    display: flex;
    align-items: flex-start;
    gap: var(--space-3);
    width: 100%;
    padding: var(--space-3);
    border: 0;
    background: none;
    color: inherit;
    text-align: left;
    cursor: pointer;
}

.body { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.line { display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap; }
.who { font-size: var(--text-sm); color: var(--text); }
.what { font-size: var(--text-sm); color: var(--text-dim); }
.title { font-size: var(--text-sm); color: var(--text-dim); overflow: hidden; text-overflow: ellipsis; }
.time { font-size: var(--text-xs); color: var(--text-mute); }
.muted { color: var(--text-mute); }

.dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--danger);
}

.foot {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    justify-content: center;
    padding: var(--space-3) 0;
}
.err { color: var(--danger); }
</style>
