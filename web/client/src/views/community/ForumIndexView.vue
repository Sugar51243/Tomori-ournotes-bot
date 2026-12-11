<script setup lang="ts">
import { onMounted } from 'vue';
import { forumApi } from '@/api/forum';
import { useAsync } from '@/composables/useAsync';
import { useAuthStore } from '@/stores/auth';
import { relativeTime } from '@/utils/format';
import BaseButton from '@/components/ui/BaseButton.vue';
import StateBlock from '@/components/ui/StateBlock.vue';
import PostCard from '@/components/community/PostCard.vue';
import NavIcon from '@/components/layout/NavIcon.vue';

/** 论坛首页: 板块入口 + 最新讨论 */
const auth = useAuthStore();
const boards = useAsync(() => forumApi.boards());
const latest = useAsync(() => forumApi.posts({ sort: 'new', page: 1, pageSize: 8 }));

onMounted(() => {
    void boards.run();
    void latest.run();
});
</script>

<template>
    <div class="page">
        <div class="page-head">
            <div>
                <h1 class="page-title">论坛</h1>
                <p class="page-sub">讨论游戏内容、分享心得、反馈问题</p>
            </div>
            <BaseButton variant="primary" size="sm" @click="$router.push({ path: '/community/forum/new', query: { board: 'general' } })">
                <NavIcon name="plus" :size="15" /> 发帖
            </BaseButton>
        </div>

        <StateBlock v-if="boards.loading.value && !boards.data.value" state="loading" />
        <StateBlock v-else-if="boards.error.value" state="error" :description="boards.error.value" retryable @retry="boards.run()" />
        <StateBlock v-else-if="!boards.data.value?.items.length" state="empty" title="还没有创建任何板块" />

        <div v-else class="boards">
            <RouterLink v-for="b in boards.data.value.items" :key="b.id" :to="`/community/forum/board/${b.slug}`" class="board">
                <div class="b-head">
                    <span class="b-name">{{ b.name }}</span>
                    <NavIcon v-if="b.locked" name="lock" :size="13" class="lock" />
                    <span class="spacer" />
                    <span class="b-count xs">{{ b.postCount }} 帖</span>
                </div>
                <p class="b-desc">{{ b.description }}</p>
                <p class="b-time xs muted">
                    {{ b.lastActivityAt ? `最后活动 ${relativeTime(b.lastActivityAt)}` : '还没有帖子' }}
                </p>
            </RouterLink>
        </div>

        <section class="latest">
            <h2 class="section-title">最新讨论</h2>
            <StateBlock v-if="latest.loading.value && !latest.data.value" state="loading" />
            <StateBlock v-else-if="latest.error.value" state="error" :description="latest.error.value" retryable @retry="latest.run()" />
            <StateBlock
                v-else-if="!latest.data.value?.items.length"
                state="empty"
                title="还没有人发过帖子"
                :description="auth.isLoggedIn ? '成为第一个吧' : '登录后可以发帖'"
            />
            <div v-else class="list">
                <PostCard v-for="p in latest.data.value.items" :key="p.id" :post="p" show-board />
            </div>
        </section>
    </div>
</template>

<style scoped>
.boards {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
    gap: var(--space-3);
    margin-bottom: var(--space-6);
}

.board {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    padding: var(--space-4);
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    color: var(--text);
    transition: border-color var(--transition), transform var(--transition);
}
.board:hover { color: var(--text); border-color: var(--accent); transform: translateY(-2px); }

.b-head { display: flex; align-items: center; gap: var(--space-2); }
.b-name { font-weight: 600; font-size: var(--text-md); }
.lock { color: var(--text-mute); }
.b-count { color: var(--text-mute); }
.b-desc { font-size: var(--text-sm); color: var(--text-dim); line-height: 1.5; }

.section-title {
    font-size: var(--text-lg);
    margin-bottom: var(--space-4);
    padding-left: var(--space-3);
    border-left: 3px solid var(--accent);
    line-height: 1.2;
}
.list { display: flex; flex-direction: column; gap: var(--space-3); }
</style>
