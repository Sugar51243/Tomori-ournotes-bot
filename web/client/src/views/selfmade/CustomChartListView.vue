<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { customChartApi } from '@/api/chart';
import { useAsync } from '@/composables/useAsync';
import { useDebounceFn } from '@/composables/useDebounce';
import { useAuthStore } from '@/stores/auth';
import { DIFFICULTY_LABELS, type ChartDifficulty } from '@/types/chart';
import { formatNumber, relativeTime } from '@/utils/format';
import BaseButton from '@/components/ui/BaseButton.vue';
import BasePagination from '@/components/ui/BasePagination.vue';
import DifficultyBadge from '@/components/ui/DifficultyBadge.vue';
import StateBlock from '@/components/ui/StateBlock.vue';
import UserAvatar from '@/components/ui/UserAvatar.vue';
import RoleBadge from '@/components/ui/RoleBadge.vue';
import NavIcon from '@/components/layout/NavIcon.vue';

/**
 * 自制谱列表。两个来源同一套卡片：公开列表(已发布)与我的草稿箱。
 * 草稿箱只有自己看得到，所以状态徽章只在那里出现。
 */
const route = useRoute();
const router = useRouter();
const auth = useAuthStore();

type TabKey = 'all' | 'mine';
const tab = ref<TabKey>(route.query.tab === 'mine' && auth.isLoggedIn ? 'mine' : 'all');
const text = ref(typeof route.query.q === 'string' ? route.query.q : '');
const difficulty = ref<ChartDifficulty | ''>((route.query.difficulty as ChartDifficulty) || '');
const sort = ref<'latest' | 'notes'>((route.query.sort as 'latest' | 'notes') || 'latest');
const page = ref(Number(route.query.page) || 1);
const pageSize = 24;
/** 「我的」页签的状态筛选：草稿才是最常用的入口（以前只能一锅端看） */
const status = ref<'all' | 'draft' | 'published'>(
    route.query.status === 'draft' || route.query.status === 'published' ? route.query.status : 'all'
);

const list = useAsync(() =>
    tab.value === 'mine'
        ? customChartApi.mine({ page: page.value, pageSize, status: status.value })
        : customChartApi.list({
              q: text.value.trim() || undefined,
              difficulty: difficulty.value || undefined,
              sort: sort.value,
              page: page.value,
              pageSize,
          })
);

// 防抖：输入停下 300ms 再查（useDebounceFn 与其它搜索框同一个口径）
const searchDebounce = useDebounceFn(() => applyFilter());
watch(text, () => searchDebounce.run());
watch([difficulty, sort, tab, status], () => applyFilter());

/** 换页码：只在这里触发请求（以前 watch(page) + 手动 run() 会打两次） */
function setPage(n: number): void {
    page.value = n;
    syncQuery();
    void list.run();
}

/** 改筛选：页码退回第一页再请求 */
function applyFilter(): void {
    page.value = 1;
    syncQuery();
    void list.run();
}

onMounted(() => void list.run());

function syncQuery(): void {
    void router.replace({
        query: {
            tab: tab.value === 'mine' ? 'mine' : undefined,
            q: tab.value === 'all' ? text.value.trim() || undefined : undefined,
            difficulty: tab.value === 'all' ? difficulty.value || undefined : undefined,
            sort: tab.value === 'all' && sort.value !== 'latest' ? sort.value : undefined,
            page: page.value === 1 ? undefined : page.value,
        },
    });
}

const items = computed(() => list.data.value?.items ?? []);
const total = computed(() => list.data.value?.total ?? 0);
const DIFFS: ChartDifficulty[] = ['easy', 'normal', 'hard', 'expert'];
</script>

<template>
    <div class="page">
        <div class="page-head">
            <div>
                <h1 class="page-title">自制谱</h1>
                <p class="page-sub">玩家自己制作的谱面。做一份 → 保存草稿 → 发布，会自动在论坛「自制谱」板块生成讨论帖</p>
            </div>
            <RouterLink v-if="auth.isLoggedIn" to="/community/selfmade/new">
                <BaseButton variant="primary"><NavIcon name="send" :size="15" /> 制作自制谱</BaseButton>
            </RouterLink>
            <RouterLink v-else to="/login?next=/community/selfmade/new">
                <BaseButton><NavIcon name="lock" :size="15" /> 登录后制作</BaseButton>
            </RouterLink>
        </div>

        <div class="toolbar">
            <div class="tabs">
                <button class="tb" :class="{ on: tab === 'all' }" @click="tab = 'all'">全部</button>
                <button v-if="auth.isLoggedIn" class="tb" :class="{ on: tab === 'mine' }" @click="tab = 'mine'">我的</button>
            </div>

            <template v-if="tab === 'mine'">
                <div class="diffs">
                    <button class="df" :class="{ on: status === 'all' }" @click="status = 'all'">全部</button>
                    <button class="df" :class="{ on: status === 'draft' }" @click="status = 'draft'">草稿</button>
                    <button class="df" :class="{ on: status === 'published' }" @click="status = 'published'">已发布</button>
                </div>
            </template>

            <template v-if="tab === 'all'">
                <div class="search">
                    <NavIcon name="search" :size="15" />
                    <input v-model="text" type="search" placeholder="搜索标题或曲名…" />
                    <button v-if="text" class="clear" aria-label="清空" @click="text = ''">
                        <NavIcon name="close" :size="14" />
                    </button>
                </div>

                <div class="diffs">
                    <button class="df" :class="{ on: difficulty === '' }" @click="difficulty = ''">全部</button>
                    <button
                        v-for="d in DIFFS"
                        :key="d"
                        class="df"
                        :class="[d, { on: difficulty === d }]"
                        @click="difficulty = d"
                    >
                        {{ DIFFICULTY_LABELS[d] }}
                    </button>
                </div>

                <select v-model="sort" class="mini" aria-label="排序">
                    <option value="latest">最近更新</option>
                    <option value="notes">音符数</option>
                </select>
            </template>
        </div>

        <StateBlock v-if="list.loading.value && !list.data.value" state="loading" title="正在读取自制谱…" />
        <StateBlock v-else-if="list.error.value" state="error" :description="list.error.value" retryable @retry="list.run()" />
        <StateBlock
            v-else-if="!items.length"
            state="empty"
            :title="tab === 'mine' ? '还没有自制谱' : '还没有人发布自制谱'"
            :description="tab === 'mine' ? '从「制作自制谱」开始，先存草稿也行' : '等第一份作品发布后就会出现在这里'"
        />

        <template v-else>
            <p class="summary xs muted">共 {{ total }} 份</p>
            <div class="grid">
                <RouterLink v-for="c in items" :key="c.id" :to="`/community/selfmade/${c.id}`" class="card-item">
                    <div v-if="c.coverUrl" class="card-cover">
                        <img :src="c.coverUrl" :alt="c.title" loading="lazy" />
                    </div>
                    <div class="row-top">
                        <DifficultyBadge :difficulty="c.difficulty" :level="c.displayLevel" />
                        <span v-if="tab === 'mine'" class="status" :class="c.status">
                            {{ c.status === 'published' ? '已发布' : '草稿' }}
                        </span>
                        <span v-if="c.audioKind === 'upload'" class="audio-flag" title="自带音源">♪</span>
                    </div>
                    <div class="title" :title="c.title">{{ c.title }}</div>
                    <div class="song xs muted" :title="c.songTitle">
                        {{ c.songTitle }}<template v-if="c.songArtist"> · {{ c.songArtist }}</template>
                    </div>
                    <div class="row-bottom">
                        <span class="author">
                            <UserAvatar :name="c.author.nickname" :src="c.author.avatarUrl" :seed="String(c.author.id)" :size="20" />
                            <span class="xs muted">{{ c.author.nickname }}</span>
                            <RoleBadge :role="c.author.role" />
                        </span>
                        <span class="xs mute-2 nowrap">{{ formatNumber(c.noteCount) }} 音符 · {{ relativeTime(c.updatedAt) }}</span>
                    </div>
                </RouterLink>
            </div>
            <BasePagination :page="page" :page-size="pageSize" :total="total" hide-total @update:page="setPage" />
        </template>
    </div>
</template>

<style scoped>
.page-head { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--space-3); }

.toolbar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-3);
    margin-bottom: var(--space-4);
}
.tabs { display: flex; gap: var(--space-1); }
.tb {
    border: 1px solid var(--border);
    background: var(--bg-elev-2);
    color: var(--text-dim);
    border-radius: var(--radius-pill);
    padding: 4px var(--space-4);
    font-size: var(--text-sm);
}
.tb.on { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); font-weight: 600; }

.search {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    flex: 1;
    min-width: 180px;
    max-width: 300px;
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    height: 34px;
    padding: 0 var(--space-3);
    color: var(--text-mute);
}
.search:focus-within { border-color: var(--accent); box-shadow: var(--shadow-focus); }
.search input { flex: 1; min-width: 0; background: none; border: 0; outline: none; color: var(--text); }
.search input::-webkit-search-cancel-button { display: none; }
.clear { background: none; border: 0; color: var(--text-mute); padding: 2px; }

.diffs { display: flex; gap: var(--space-1); }
.df {
    border: 1px solid var(--border);
    background: var(--bg-elev-2);
    color: var(--text-dim);
    border-radius: var(--radius-sm);
    padding: 3px var(--space-3);
    font-size: var(--text-xs);
    font-weight: 600;
}
.df.on { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); }
.mini {
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text);
    height: 30px;
    padding: 0 var(--space-2);
    font-size: var(--text-xs);
}

.summary { margin-bottom: var(--space-3); }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: var(--space-3); }

.card-item {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: var(--space-3);
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    color: var(--text);
    transition: border-color var(--transition), transform var(--transition);
}
.card-item:hover { color: var(--text); border-color: var(--accent); transform: translateY(-2px); }

.row-top { display: flex; align-items: center; gap: var(--space-2); }
/* 封面横幅: 用负 margin 顶到卡片边缘。只有作者传了封面才显示 */
.card-cover {
    margin: calc(-1 * var(--space-3)) calc(-1 * var(--space-3)) 0;
    height: 96px;
    overflow: hidden;
    border-radius: var(--radius-lg) var(--radius-lg) 0 0;
    background: var(--bg-elev-3);
}
.card-cover img { width: 100%; height: 100%; object-fit: cover; display: block; }
.diff-badge {
    font-size: 11px;
    font-weight: 700;
    border-radius: var(--radius-sm);
    padding: 1px 6px;
    background: var(--bg-elev-3);
    color: var(--text-dim);
}
.diff-badge.easy { color: #6ecb7a; }
.diff-badge.normal { color: #57c8f5; }
.diff-badge.hard { color: #ffb454; }
.diff-badge.expert { color: #ff6b9d; }
.status { font-size: 11px; border-radius: var(--radius-sm); padding: 1px 6px; background: var(--bg-elev-3); color: var(--text-mute); }
.status.published { color: var(--ok); }
.audio-flag { margin-left: auto; color: var(--accent-2); }

.title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.song { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.row-bottom { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); margin-top: var(--space-2); }
.author { display: inline-flex; align-items: center; gap: 5px; min-width: 0; }
</style>
