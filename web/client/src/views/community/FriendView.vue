<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { friendApi } from '@/api/community';
import { ApiError } from '@/api/http';
import { useAsync } from '@/composables/useAsync';
import { useAuthStore } from '@/stores/auth';
import { useToastStore } from '@/stores/toast';
import { SERVER_LABELS, SERVER_LIST, type Friend, type ServerKey } from '@/types/api';
import { relativeTime } from '@/utils/format';
import BaseButton from '@/components/ui/BaseButton.vue';
import BaseField from '@/components/ui/BaseField.vue';
import StateBlock from '@/components/ui/StateBlock.vue';
import UserAvatar from '@/components/ui/UserAvatar.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import NavIcon from '@/components/layout/NavIcon.vue';

/**
 * 交友平台。数据与 QQ 机器人共用同一个集合 ——
 * 这边登记的名片, 群里让机器人出交友列表时也能看到(反之亦然)。
 */
const auth = useAuthStore();
const toast = useToastStore();

const list = useAsync(() => friendApi.list());
const myCard = ref<Friend | null>(null);
/** 「我的登记」读取失败：别让表单伪装成"还没登记" */
const mineError = ref<string | null>(null);
const filterServer = ref<ServerKey | 'all'>('all');
const query = ref('');

const form = reactive({ playerId: '', server: 'tw' as ServerKey, userName: '' });
const saving = ref(false);
const formError = ref<string | null>(null);
const removeOpen = ref(false);

const filtered = computed(() => {
    const items = list.data.value?.items ?? [];
    const q = query.value.trim().toLowerCase();
    return items.filter(f => {
        if (filterServer.value !== 'all' && f.server !== filterServer.value) return false;
        if (!q) return true;
        return f.userName.toLowerCase().includes(q) || f.playerId.includes(q);
    });
});

const counts = computed(() => {
    const items = list.data.value?.items ?? [];
    const out: Record<string, number> = { all: items.length };
    for (const s of SERVER_LIST) out[s] = items.filter(i => i.server === s).length;
    return out;
});

async function loadMine(): Promise<void> {
    if (!auth.isLoggedIn) {
        myCard.value = null;
        return;
    }
    try {
        const res = await friendApi.mine();
        myCard.value = res.friend;
        mineError.value = null;
        if (res.friend) {
            form.playerId = res.friend.playerId;
            form.server = res.friend.server;
            form.userName = res.friend.userName;
        }
    } catch (e) {
        // 失败时别把表单伪装成"你还没登记"：用户会照着空表单重填一遍，
        // 真正保存时反而撞上"已经登记过"的冲突
        myCard.value = null;
        mineError.value = e instanceof ApiError ? e.message : '读取自己的交友信息失败';
    }
}

async function save(): Promise<void> {
    formError.value = null;
    if (!/^\d{1,15}$/.test(form.playerId.trim())) {
        formError.value = '游戏 ID 必须是 1~15 位数字';
        return;
    }
    saving.value = true;
    try {
        const res = await friendApi.save({
            playerId: form.playerId.trim(),
            server: form.server,
            userName: form.userName.trim() || undefined,
        });
        myCard.value = res.friend;
        toast.success(myCard.value ? '交友信息已更新' : '交友信息已登记');
        await list.run();
    } catch (e) {
        formError.value = e instanceof ApiError ? e.message : '保存失败';
    } finally {
        saving.value = false;
    }
}

async function doRemove(): Promise<void> {
    try {
        await friendApi.remove();
        myCard.value = null;
        removeOpen.value = false;
        form.playerId = '';
        toast.success('已删除你的交友信息');
        await list.run();
    } catch (e) {
        toast.error(e instanceof ApiError ? e.message : '删除失败');
    }
}

onMounted(() => {
    void list.run();
    void loadMine();
});
</script>

<template>
    <div class="page">
        <div class="page-head">
            <div>
                <h1 class="page-title">交友平台</h1>
                <p class="page-sub">登记你的游戏 ID，找到一起打活动的人</p>
            </div>
            <BaseButton size="sm" :loading="list.loading.value" @click="list.run()">
                <NavIcon name="refresh" :size="14" /> 刷新
            </BaseButton>
        </div>

        <!-- 我的名片 -->
        <section class="card mine">
            <h2 class="card-title">我的交友名片</h2>

            <div v-if="!auth.isLoggedIn" class="guest">
                <p class="muted small">登录后可以登记自己的游戏 ID，让别人找到你。</p>
                <BaseButton size="sm" variant="primary" @click="$router.push('/login')">去登录</BaseButton>
            </div>

            <template v-else>
                <p v-if="mineError" class="error">
                    {{ mineError }}
                    <button class="retry" @click="loadMine">重试</button>
                </p>
                <div v-if="myCard" class="current">
                    <UserAvatar :name="myCard.userName" :src="myCard.avatarUrl" :seed="myCard.userId" :size="44" />
                    <div class="cur-info">
                        <div class="cur-name">{{ myCard.userName }}</div>
                        <div class="xs muted">
                            {{ SERVER_LABELS[myCard.server] }} ·
                            <span class="mono">ID {{ myCard.playerId }}</span> ·
                            更新于 {{ relativeTime(myCard.updatedAt) }}
                        </div>
                    </div>
                    <BaseButton size="sm" variant="danger" @click="removeOpen = true">删除</BaseButton>
                </div>

                <form class="form" @submit.prevent="save">
                    <div class="fields">
                        <BaseField label="游戏 ID" required hint="纯数字">
                            <input v-model="form.playerId" type="text" inputmode="numeric" placeholder="例如 1234567890" />
                        </BaseField>
                        <BaseField label="服务器" required>
                            <select v-model="form.server">
                                <option v-for="s in SERVER_LIST" :key="s" :value="s">{{ SERVER_LABELS[s] }}</option>
                            </select>
                        </BaseField>
                        <BaseField label="显示昵称" hint="留空则用账号昵称">
                            <input v-model="form.userName" type="text" maxlength="32" :placeholder="auth.user?.nickname" />
                        </BaseField>
                    </div>

                    <p class="muted xs avatar-note">
                        名片头像采用你的账号头像，
                        <RouterLink to="/profile">去「我的账号」更换</RouterLink>
                    </p>

                    <p v-if="formError" class="error small">{{ formError }}</p>

                    <div class="form-actions">
                        <BaseButton type="submit" variant="primary" :loading="saving">
                            {{ myCard ? '更新' : '登记' }}
                        </BaseButton>
                    </div>
                </form>
            </template>
        </section>

        <!-- 筛选 -->
        <div class="toolbar">
            <div class="servers">
                <button class="sv" :class="{ on: filterServer === 'all' }" @click="filterServer = 'all'">
                    全部 <span class="n">{{ counts.all }}</span>
                </button>
                <button v-for="s in SERVER_LIST" :key="s" class="sv" :class="{ on: filterServer === s }" @click="filterServer = s">
                    {{ SERVER_LABELS[s] }} <span class="n">{{ counts[s] }}</span>
                </button>
            </div>
            <input v-model="query" class="search" type="search" placeholder="搜索昵称或游戏 ID…" />
        </div>

        <StateBlock v-if="list.loading.value && !list.data.value" state="loading" />
        <StateBlock v-else-if="list.error.value" state="error" :description="list.error.value" retryable @retry="list.run()" />
        <StateBlock
            v-else-if="!filtered.length"
            state="empty"
            :title="query || filterServer !== 'all' ? '没有符合条件的名片' : '还没有人登记交友信息'"
            :description="query || filterServer !== 'all' ? '换个筛选条件试试' : '成为第一个吧'"
        />

        <div v-else class="grid">
            <article v-for="f in filtered" :key="f.userId" class="friend">
                <UserAvatar :name="f.userName" :src="f.avatarUrl" :seed="f.userId" :size="48" />
                <div class="f-body">
                    <div class="f-name">
                        {{ f.userName }}
                        <span v-if="f.origin === 'web'" class="src web">网页</span>
                        <span v-else class="src qq">QQ</span>
                    </div>
                    <div class="f-server">{{ SERVER_LABELS[f.server] }}</div>
                    <div class="f-id mono xs">ID {{ f.playerId }}</div>
                </div>
                <RouterLink
                    v-if="f.account"
                    :to="`/u/${f.account.id}`"
                    class="f-link"
                    title="查看主页"
                >
                    <NavIcon name="external" :size="14" />
                </RouterLink>
            </article>
        </div>

        <ConfirmDialog
            :open="removeOpen"
            title="删除交友信息"
            message="删除后别人就搜不到你了，可以随时重新登记。"
            confirm-text="删除"
            danger
            @confirm="doRemove"
            @cancel="removeOpen = false"
        />
    </div>
</template>

<style scoped>
.card-title { font-size: var(--text-md); margin-bottom: var(--space-3); }

.mine { margin-bottom: var(--space-5); }
.guest { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: var(--space-3); }

.current {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    padding: var(--space-3);
    background: var(--accent-soft);
    border: 1px solid color-mix(in srgb, var(--accent) 25%, transparent);
    border-radius: var(--radius);
    margin-bottom: var(--space-4);
}
.cur-info { flex: 1; min-width: 0; }
.cur-name { font-weight: 600; }

.fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: var(--space-3); }
.avatar-note { margin-top: var(--space-3); }
.avatar-note a { color: var(--accent); }
.form-actions { display: flex; justify-content: flex-end; margin-top: var(--space-3); }
.error { color: var(--danger); }
.retry { background: none; border: 0; color: var(--accent-2); text-decoration: underline; padding: 0 4px; }

.toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: var(--space-3);
    margin-bottom: var(--space-4);
}
.servers { display: flex; flex-wrap: wrap; gap: var(--space-1); }
.sv {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    border: 1px solid var(--border);
    background: var(--bg-elev-2);
    color: var(--text-dim);
    border-radius: var(--radius-pill);
    padding: 4px var(--space-3);
    font-size: var(--text-sm);
    transition: all var(--transition);
}
.sv:hover { color: var(--text); }
.sv.on { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); font-weight: 600; }
.n { font-size: var(--text-xs); opacity: 0.7; }

.search {
    flex: 1;
    min-width: 180px;
    max-width: 280px;
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    height: 32px;
    padding: 0 var(--space-3);
    font-size: var(--text-sm);
}
.search:focus { outline: none; border-color: var(--accent); box-shadow: var(--shadow-focus); }

.grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(230px, 1fr));
    gap: var(--space-3);
}
.friend {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    padding: var(--space-3);
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    transition: border-color var(--transition);
}
.friend:hover { border-color: var(--border-strong); }
.f-body { flex: 1; min-width: 0; }
.f-name { font-weight: 600; display: flex; align-items: center; gap: var(--space-2); }
.f-server { font-size: var(--text-xs); color: var(--text-dim); }
.f-id { color: var(--text-mute); overflow: hidden; text-overflow: ellipsis; }

.src {
    font-size: 10px;
    padding: 0 5px;
    border-radius: var(--radius-sm);
    font-weight: 600;
}
.src.web { background: var(--info-soft); color: var(--accent-2); }
.src.qq { background: var(--bg-elev-3); color: var(--text-mute); }

.f-link { color: var(--text-mute); flex: none; }
.f-link:hover { color: var(--accent); }
</style>
