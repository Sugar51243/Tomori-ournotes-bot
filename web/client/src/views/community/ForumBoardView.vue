<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { forumApi, type PostSort } from '@/api/forum';
import { useAsync } from '@/composables/useAsync';
import { useAuthStore } from '@/stores/auth';
import type { Board } from '@/types/api';
import BaseButton from '@/components/ui/BaseButton.vue';
import BasePagination from '@/components/ui/BasePagination.vue';
import StateBlock from '@/components/ui/StateBlock.vue';
import PostCard from '@/components/community/PostCard.vue';
import NavIcon from '@/components/layout/NavIcon.vue';

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();

/** 自制谱板块：发帖 = 去做一份自制谱（发布时会自动在本板块生成帖子），不走普通发帖 */
const isSelfmade = computed(() => route.params.slug === 'selfmade');
/** 华容道板块：发帖 = 去华容道页自定义一关并发布 */
const isPuzzle = computed(() => route.params.slug === 'puzzle');
function onCompose(): void {
    if (isSelfmade.value) void router.push('/community/selfmade/new');
    else if (isPuzzle.value) void router.push({ path: '/game/puzzle', query: { custom: '1' } });
    else void router.push({ path: '/community/forum/new', query: { board: String(route.params.slug) } });
}

const slug = computed(() => String(route.params.slug));
const sort = ref<PostSort>((route.query.sort as PostSort) ?? 'new');
const page = ref(Number(route.query.page) || 1);
const pageSize = 20;

const boards = useAsync(() => forumApi.boards());
const posts = useAsync(() => forumApi.posts({ board: slug.value, sort: sort.value, page: page.value, pageSize }));

const board = computed<Board | undefined>(() => boards.data.value?.items.find(b => b.slug === slug.value));

const SORTS: Array<{ key: PostSort; label: string }> = [
    { key: 'new', label: '最新回复' },
    { key: 'hot', label: '热门' },
    { key: 'top', label: '点赞最多' },
];

async function load(): Promise<void> {
    // 板块信息与帖子列表互不依赖，并行请求（以前要等板块回来才拉帖子，多等一整轮往返）
    await Promise.all([boards.data.value ? Promise.resolve(null) : boards.run(), posts.run()]);
}

/** 把排序/页码同步到地址栏, 这样分享出去的链接带着当前视图 */
function syncQuery(): void {
    void router.replace({ query: { ...route.query, sort: sort.value, page: page.value === 1 ? undefined : page.value } });
}

watch([sort, page], () => {
    syncQuery();
    void posts.run();
});

watch(slug, () => {
    page.value = 1;
    void load();
});

onMounted(() => void load());
</script>

<template>
    <div class="page">
        <nav class="crumbs xs">
            <RouterLink to="/community/forum">论坛</RouterLink>
            <NavIcon name="chevron" :size="12" />
            <span>{{ board?.name ?? slug }}</span>
        </nav>

        <div class="page-head">
            <div>
                <h1 class="page-title">
                    {{ board?.name ?? '板块' }}
                    <NavIcon v-if="board?.locked" name="lock" :size="16" class="lock" />
                </h1>
                <!-- 隐藏板块不出现在列表里, 这里也就取不到名字; 不要把那串 slug 直接甩给用户看 -->
                <p v-if="board?.description" class="page-sub">{{ board.description }}</p>
            </div>
            <BaseButton
                variant="primary"
                size="sm"
                :disabled="board?.locked"
                @click="onCompose"
            >
                <NavIcon name="plus" :size="15" /> {{ isSelfmade ? '制作自制谱' : isPuzzle ? '创建关卡' : '发帖' }}
            </BaseButton>
        </div>

        <div class="toolbar">
            <div class="sorts">
                <button v-for="s in SORTS" :key="s.key" class="sort" :class="{ on: s.key === sort }" @click="sort = s.key">
                    {{ s.label }}
                </button>
            </div>
            <span v-if="posts.data.value" class="muted xs">共 {{ posts.data.value.total }} 个帖子</span>
        </div>

        <StateBlock v-if="posts.loading.value && !posts.data.value" state="loading" />
        <!-- 板块被隐藏(如还没做的自制谱)或压根不存在 -->
        <StateBlock
            v-else-if="posts.errorCode.value === 'NOT_FOUND'"
            state="empty"
            title="板块不存在或暂未开放"
            description="这个板块可能还没有开放，或者链接输错了"
        />
        <StateBlock v-else-if="posts.error.value" state="error" :description="posts.error.value" retryable @retry="posts.run()" />
        <StateBlock
            v-else-if="!posts.data.value?.items.length"
            state="empty"
            title="这个板块还没有帖子"
            :description="auth.isLoggedIn ? '来发第一帖吧' : '登录后可以发帖'"
        />

        <template v-else>
            <div class="list">
                <PostCard v-for="p in posts.data.value.items" :key="p.id" :post="p" />
            </div>
            <BasePagination :page="page" :page-size="pageSize" :total="posts.data.value.total" @update:page="page = $event" />
        </template>
    </div>
</template>

<style scoped>
.crumbs {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    color: var(--text-mute);
    margin-bottom: var(--space-3);
}
.crumbs a { color: var(--text-mute); }
.crumbs a:hover { color: var(--accent-2); }
.lock { color: var(--text-mute); }

.toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: var(--space-3);
    margin-bottom: var(--space-4);
}
.sorts { display: flex; gap: var(--space-1); }
.sort {
    border: 1px solid transparent;
    background: none;
    color: var(--text-dim);
    border-radius: var(--radius-pill);
    padding: 3px var(--space-3);
    font-size: var(--text-sm);
}
.sort:hover { color: var(--text); background: var(--bg-hover); }
.sort.on { color: var(--accent); background: var(--accent-soft); border-color: color-mix(in srgb, var(--accent) 30%, transparent); font-weight: 600; }

.list { display: flex; flex-direction: column; gap: var(--space-3); }
</style>
