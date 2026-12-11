<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { profileApi } from '@/api/auth';
import { ApiError } from '@/api/http';
import { errorBlockOf, errorCodeOf } from '@/utils/errorState';
import { SERVER_LABELS } from '@/types/api';
import { formatDate } from '@/utils/format';
import BasePagination from '@/components/ui/BasePagination.vue';
import StateBlock from '@/components/ui/StateBlock.vue';
import UserAvatar from '@/components/ui/UserAvatar.vue';
import RoleBadge from '@/components/ui/RoleBadge.vue';
import PostCard from '@/components/community/PostCard.vue';
import AccountDataView from '@/components/account/AccountDataView.vue';

/** 公开主页: 资料 + TA 的帖子。不含任何非公开信息。 */
const route = useRoute();
const userId = computed(() => Number(route.params.id));

const user = ref<import('@/types/api').PublicUser | null>(null);
const loading = ref(true);
const error = ref<string | null>(null);
const errorCode = ref<string | null>(null);

const posts = ref<import('@/types/api').Post[]>([]);
const total = ref(0);
const page = ref(1);
const pageSize = 10;
const postsLoading = ref(true);
const postsError = ref<string | null>(null);

async function loadUser(): Promise<void> {
    loading.value = true;
    error.value = null;
    errorCode.value = null;
    try {
        const res = await profileApi.get(userId.value);
        user.value = res.user;
    } catch (e) {
        error.value = e instanceof ApiError ? e.message : '加载失败';
        errorCode.value = errorCodeOf(e);
        user.value = null;
    } finally {
        loading.value = false;
    }
}

/**
 * 帖子列表。
 * 失败时**不能**清成空数组：那会渲染成"TA 还没有发布过帖子"—— 把"没拉到"说成"没有"，
 * 用户会以为对方的帖子没了。这里单独记一个错误态，模板里给重试。
 */
async function loadPosts(): Promise<void> {
    postsLoading.value = true;
    postsError.value = null;
    try {
        const res = await profileApi.posts(userId.value, { page: page.value, pageSize });
        posts.value = res.items;
        total.value = res.total;
    } catch (e) {
        posts.value = [];
        total.value = 0;
        postsError.value = e instanceof ApiError ? e.message : '帖子加载失败';
    } finally {
        postsLoading.value = false;
    }
}

onMounted(() => {
    void loadUser();
    void loadPosts();
});

watch(userId, () => {
    page.value = 1;
    void loadUser();
    void loadPosts();
});

watch(page, () => void loadPosts());
</script>

<template>
    <div class="page">
        <StateBlock v-if="loading" state="loading" />
        <!-- 用户不存在是空态，不是"加载失败" -->
        <StateBlock v-else-if="error" v-bind="errorBlockOf(errorCode, error, '这个用户不存在')" @retry="loadUser" />

        <template v-else-if="user">
            <section class="card head-card">
                <UserAvatar :name="user.nickname" :src="user.avatarUrl" :seed="user.username" :size="84" />
                <div class="info">
                    <h1 class="nick">
                        {{ user.nickname }}
                        <RoleBadge :role="user.role" />
                    </h1>
                    <p class="mono muted small">@{{ user.username }}</p>
                    <p v-if="user.profile?.bio" class="bio">{{ user.profile.bio }}</p>

                    <div class="chips">
                        <span v-if="user.profile?.playerId" class="chip">
                            游戏 ID：<span class="mono">{{ user.profile.playerId }}</span>
                        </span>
                        <span v-if="user.profile?.server" class="chip">
                            {{ SERVER_LABELS[user.profile.server] }}
                        </span>
                        <span class="chip">注册于 {{ formatDate(user.createdAt) }}</span>
                    </div>
                </div>

                <div class="stats">
                    <div class="stat"><b>{{ user.postCount ?? 0 }}</b><span>发帖</span></div>
                    <div class="stat"><b>{{ user.commentCount ?? 0 }}</b><span>评论</span></div>
                </div>
            </section>

            <!-- 导入的游戏账号。摘要随 profileApi.get 一起回来, 不需要额外请求 -->
            <section v-if="user.gameAccounts?.length" class="accounts">
                <h2 class="section-title">游戏账号</h2>
                <div class="list">
                    <article v-for="acc in user.gameAccounts" :key="acc.id" class="card account-card">
                        <header class="acc-head">
                            <div class="who">
                                <b>{{ acc.label || acc.playerName || '（未命名）' }}</b>
                                <span class="chip">{{ SERVER_LABELS[acc.server] }}</span>
                            </div>
                            <div v-if="acc.gameUid" class="meta mono xs">UID {{ acc.gameUid }}</div>
                        </header>
                        <AccountDataView :account="acc" />
                    </article>
                </div>
            </section>

            <section class="posts">
                <h2 class="section-title">TA 的帖子</h2>
                <StateBlock v-if="postsLoading && !posts.length" state="loading" title="正在读取…" />
                <!-- 失败≠没有：加载不到时说"加载失败"，别渲染成"还没发过帖子" -->
                <StateBlock v-else-if="postsError" state="error" :title="postsError" retryable @retry="loadPosts" />
                <StateBlock v-else-if="!posts.length" state="empty" title="还没有发布过帖子" />
                <div v-else class="list">
                    <PostCard v-for="p in posts" :key="p.id" :post="p" show-board />
                </div>
                <BasePagination :page="page" :page-size="pageSize" :total="total" @update:page="page = $event" />
            </section>
        </template>
    </div>
</template>

<style scoped>
.head-card {
    display: flex;
    align-items: center;
    gap: var(--space-5);
    flex-wrap: wrap;
}
.info { flex: 1; min-width: 200px; display: flex; flex-direction: column; gap: var(--space-2); }
.nick { font-size: var(--text-xl); display: flex; align-items: center; gap: var(--space-2); }
.bio { color: var(--text-dim); font-size: var(--text-sm); }

.chips { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.chip {
    font-size: var(--text-xs);
    color: var(--text-dim);
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-pill);
    padding: 2px var(--space-3);
}

.stats { display: flex; gap: var(--space-5); }
.stat { display: flex; flex-direction: column; align-items: center; }
.stat b { font-size: var(--text-lg); }
.stat span { font-size: var(--text-xs); color: var(--text-mute); }

.accounts { margin-top: var(--space-6); }
.account-card { display: flex; flex-direction: column; gap: var(--space-3); }
.acc-head { display: flex; justify-content: space-between; align-items: baseline; gap: var(--space-3); flex-wrap: wrap; }
.acc-head .who { display: flex; align-items: center; gap: var(--space-2); }
.acc-head .meta { color: var(--text-mute); }
.acc-head .chip {
    font-size: var(--text-xs);
    color: var(--text-dim);
    background: var(--bg-elev-3);
    border-radius: var(--radius-pill);
    padding: 1px var(--space-2);
}

.posts { margin-top: var(--space-6); }
.section-title {
    font-size: var(--text-lg);
    margin-bottom: var(--space-4);
    padding-left: var(--space-3);
    border-left: 3px solid var(--accent);
    line-height: 1.2;
}
.list { display: flex; flex-direction: column; gap: var(--space-3); }
</style>
