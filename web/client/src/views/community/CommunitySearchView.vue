<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { searchApi, type SearchGroup } from '@/api/search';
import { ApiError } from '@/api/http';
import { SERVER_LABELS, type Friend, type PublicUser, type StationRoom } from '@/types/api';
import { relativeTime } from '@/utils/format';
import StateBlock from '@/components/ui/StateBlock.vue';
import UserAvatar from '@/components/ui/UserAvatar.vue';
import RoleBadge from '@/components/ui/RoleBadge.vue';
import PostCard from '@/components/community/PostCard.vue';
import NavIcon from '@/components/layout/NavIcon.vue';

/**
 * 社区快速搜索: 一次搜帖子、用户、交友名片和车站, 分组出结果。
 *
 * 输入带防抖(300ms), 并会取消上一次未完成的请求 —— 快速改词时不会出现
 * "先发的慢请求后到, 把新结果覆盖掉"这种经典错乱。
 */
const route = useRoute();
const router = useRouter();

const text = ref(typeof route.query.q === 'string' ? route.query.q : '');
const groups = ref<SearchGroup[]>([]);
const total = ref(0);
const partial = ref(false);
const loading = ref(false);
const error = ref<string | null>(null);
/** 已经搜过至少一次(用来区分"还没搜"和"搜了但没结果") */
const searched = ref(false);
const inputEl = ref<HTMLInputElement | null>(null);

let controller: AbortController | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

const SECTION_LINKS: Record<string, { to: string; label: string }> = {
    post: { to: '/community/forum', label: '论坛' },
    friend: { to: '/community/friend', label: '交友平台' },
    station: { to: '/community/station', label: '车站' },
};

async function run(q: string): Promise<void> {
    controller?.abort();
    if (!q.trim()) {
        groups.value = [];
        total.value = 0;
        partial.value = false;
        error.value = null;
        searched.value = false;
        return;
    }

    const ac = new AbortController();
    controller = ac;
    loading.value = true;
    error.value = null;
    try {
        const res = await searchApi.query(q.trim(), 5, ac.signal);
        if (ac.signal.aborted) return;
        groups.value = res.groups;
        total.value = res.total;
        partial.value = !!res.partial;
        searched.value = true;
    } catch (e) {
        if (ac.signal.aborted) return;
        error.value = e instanceof ApiError ? e.message : '搜索失败';
    } finally {
        if (!ac.signal.aborted) loading.value = false;
    }
}

/** 防抖: 打字停下来 300ms 再发请求 */
function schedule(q: string): void {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void run(q), 300);
}

watch(text, q => {
    // 同步到地址栏, 这样搜到的东西可以直接把链接发给别人
    void router.replace({ query: q.trim() ? { q: q.trim() } : {} });
    schedule(q);
});

function submit(): void {
    if (timer) clearTimeout(timer);
    void run(text.value);
}

onMounted(() => {
    inputEl.value?.focus();
    if (text.value.trim()) void run(text.value);
});
onBeforeUnmount(() => {
    if (timer) clearTimeout(timer);
    controller?.abort();
});

function asPosts(g: SearchGroup) {
    return g.type === 'post' ? g.items : [];
}
function asUsers(g: SearchGroup) {
    return g.type === 'user' ? (g.items as PublicUser[]) : [];
}
function asFriends(g: SearchGroup) {
    return g.type === 'friend' ? (g.items as Friend[]) : [];
}
function asStations(g: SearchGroup) {
    return g.type === 'station' ? (g.items as StationRoom[]) : [];
}

const EMPTY = computed(() => searched.value && !loading.value && !error.value && !groups.value.length);
</script>

<template>
    <div class="page">
        <div class="page-head">
            <div>
                <h1 class="page-title">社区搜索</h1>
                <p class="page-sub">一次搜遍论坛帖子、用户、交友名片和车站</p>
            </div>
        </div>

        <div class="searchbar">
            <NavIcon name="search" :size="18" class="icon" />
            <input
                ref="inputEl"
                v-model="text"
                class="input"
                type="search"
                placeholder="输入关键词…"
                autocomplete="off"
                @keydown.enter="submit"
            />
            <span v-if="loading" class="ring" aria-hidden="true" />
            <button v-else-if="text" class="clear" aria-label="清空" @click="text = ''">
                <NavIcon name="close" :size="16" />
            </button>
        </div>

        <p v-if="partial" class="banner warn">
            <NavIcon name="warning" :size="15" />
            有部分内容没能搜到（对应的服务暂时不可用），下面的结果可能不完整。
        </p>

        <StateBlock v-if="error" state="error" :description="error" retryable @retry="submit" />

        <StateBlock
            v-else-if="!text.trim()"
            state="empty"
            title="搜点什么"
            description="可以搜帖子标题与正文、用户昵称、交友名片的昵称或游戏 ID、车站的房间号与留言"
        />

        <StateBlock v-else-if="EMPTY" state="empty" title="没有找到相关内容" :description="`换个关键词试试，或检查有没有打错字`" />

        <template v-else>
            <p v-if="searched" class="summary xs muted">
                共找到 <b>{{ total }}</b> 条结果
            </p>

            <section v-for="g in groups" :key="g.type" class="group">
                <header class="group-head">
                    <h2>{{ g.label }}</h2>
                    <span class="count">{{ g.items.length }}</span>
                    <span class="spacer" />
                    <RouterLink v-if="SECTION_LINKS[g.type]" :to="SECTION_LINKS[g.type].to" class="more xs">
                        去{{ SECTION_LINKS[g.type].label }} <NavIcon name="chevron" :size="12" />
                    </RouterLink>
                </header>

                <p v-if="g.failed" class="failed xs">
                    <NavIcon name="warning" :size="13" /> 这部分搜索暂时不可用
                </p>

                <!-- 帖子 -->
                <div v-else-if="g.type === 'post'" class="list">
                    <PostCard v-for="p in asPosts(g)" :key="p.id" :post="p" show-board />
                </div>

                <!-- 用户 -->
                <div v-else-if="g.type === 'user'" class="cards">
                    <RouterLink v-for="u in asUsers(g)" :key="u.id" :to="`/u/${u.id}`" class="mini">
                        <UserAvatar :name="u.nickname" :src="u.avatarUrl" :seed="u.username" :size="36" />
                        <div class="mini-body">
                            <div class="mini-title">
                                {{ u.nickname }}
                                <RoleBadge :role="u.role" />
                            </div>
                            <div class="xs muted mono">@{{ u.username }}</div>
                        </div>
                    </RouterLink>
                </div>

                <!-- 交友名片 -->
                <div v-else-if="g.type === 'friend'" class="cards">
                    <div v-for="f in asFriends(g)" :key="f.userId" class="mini">
                        <UserAvatar :name="f.userName" :src="f.avatarUrl" :seed="f.userId" :size="36" />
                        <div class="mini-body">
                            <div class="mini-title">
                                {{ f.userName }}
                                <span class="src" :class="f.origin">{{ f.origin === 'web' ? '网页' : 'QQ' }}</span>
                            </div>
                            <div class="xs muted">
                                {{ SERVER_LABELS[f.server] }} · <span class="mono">ID {{ f.playerId }}</span>
                            </div>
                        </div>
                        <RouterLink v-if="f.account" :to="`/u/${f.account.id}`" class="mini-link" title="查看主页">
                            <NavIcon name="external" :size="14" />
                        </RouterLink>
                    </div>
                </div>

                <!-- 车站 -->
                <div v-else-if="g.type === 'station'" class="cards">
                    <div v-for="r in asStations(g)" :key="r.number" class="mini">
                        <div class="mini-body">
                            <div class="mini-title mono">{{ r.number }}</div>
                            <div class="xs muted">{{ r.rawMessage }}</div>
                            <div class="xs mute-2">{{ r.userName }} · {{ relativeTime(r.time < 1e11 ? r.time * 1000 : r.time) }}</div>
                        </div>
                    </div>
                </div>
            </section>
        </template>
    </div>
</template>

<style scoped>
.searchbar {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    padding: var(--space-3) var(--space-4);
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    margin-bottom: var(--space-4);
    transition: border-color var(--transition), box-shadow var(--transition);
}
.searchbar:focus-within { border-color: var(--accent); box-shadow: var(--shadow-focus); }
.icon { color: var(--text-mute); flex: none; }
.input {
    flex: 1;
    min-width: 0;
    background: none;
    border: 0;
    outline: none;
    font-size: var(--text-md);
    color: var(--text);
}
.input::placeholder { color: var(--text-mute); }
.input::-webkit-search-cancel-button { display: none; }

.clear { background: none; border: 0; color: var(--text-mute); padding: 2px; border-radius: var(--radius-sm); }
.clear:hover { background: var(--bg-hover); color: var(--text); }

.ring {
    width: 16px;
    height: 16px;
    flex: none;
    border: 2px solid var(--border-strong);
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }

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

.summary { margin-bottom: var(--space-4); }
.summary b { color: var(--text); }

.group { margin-bottom: var(--space-5); }
.group-head { display: flex; align-items: center; gap: var(--space-2); margin-bottom: var(--space-3); }
.group-head h2 { font-size: var(--text-md); }
.count {
    font-size: var(--text-xs);
    background: var(--accent-soft);
    color: var(--accent);
    border-radius: var(--radius-pill);
    padding: 1px 8px;
}
.more { display: inline-flex; align-items: center; gap: 2px; color: var(--text-mute); }
.more:hover { color: var(--accent-2); }

.failed { display: flex; align-items: center; gap: var(--space-1); color: var(--warn); }

.list { display: flex; flex-direction: column; gap: var(--space-3); }
.cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: var(--space-2); }

.mini {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    padding: var(--space-3);
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    color: var(--text);
    transition: border-color var(--transition);
}
a.mini:hover { border-color: var(--accent); color: var(--text); }
.mini-body { flex: 1; min-width: 0; }
.mini-title { display: flex; align-items: center; gap: var(--space-2); font-weight: 500; }
.mini-link { color: var(--text-mute); flex: none; }
.mini-link:hover { color: var(--accent); }

.src { font-size: 10px; padding: 0 5px; border-radius: var(--radius-sm); font-weight: 600; }
.src.web { background: var(--info-soft); color: var(--accent-2); }
.src.qq { background: var(--bg-elev-3); color: var(--text-mute); }
</style>
