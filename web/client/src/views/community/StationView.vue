<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { stationApi } from '@/api/community';
import { ApiError } from '@/api/http';
import { useAuthStore } from '@/stores/auth';
import { useToastStore } from '@/stores/toast';
import type { StationRoom } from '@/types/api';
import { countdown, relativeTime } from '@/utils/format';
import BaseButton from '@/components/ui/BaseButton.vue';
import BaseField from '@/components/ui/BaseField.vue';
import StateBlock from '@/components/ui/StateBlock.vue';
import UserAvatar from '@/components/ui/UserAvatar.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import NavIcon from '@/components/layout/NavIcon.vue';

/**
 * 车站: 分享当前的车站房号。房号有效期很短(默认 150 秒),
 * 所以这里既定时自动刷新列表, 也自己跑一个每秒的计时器给每张卡片做倒计时 ——
 * 否则用户看到的是一个已经作废的房号。
 */
const auth = useAuthStore();
const toast = useToastStore();

const rooms = ref<StationRoom[]>([]);
const ttl = ref(150);
const loading = ref(true);
const error = ref<string | null>(null);
const refreshing = ref(false);

const form = reactive({ number: '', message: '' });
const submitting = ref(false);
const formError = ref<string | null>(null);
const removeTarget = ref<StationRoom | null>(null);

/** 每秒加一, 让倒计时数字动起来(倒计时的真值来自 time + ttl) */
const tick = ref(0);
let timer: ReturnType<typeof setInterval> | null = null;
let refresher: ReturnType<typeof setInterval> | null = null;

function expireAtOf(room: StationRoom): number {
    // 车站文档的 time 单位不统一(秒/毫秒都有), 用服务端给的 ttl 从接收时刻往前推不准,
    // 所以退一步: 用浏览器看到它的时刻 + TTL 估算。误差最多一个刷新周期, 足够用。
    return seenAt.get(room.number) ?? 0;
}

/** 每条房号第一次被这个页面看到的时刻, 用来估算剩余时间 */
const seenAt = new Map<number, number>();

function remaining(room: StationRoom): string {
    void tick.value; // 依赖它触发重算
    const base = expireAtOf(room);
    if (!base) return '';
    return countdown(base);
}

async function load(silent = false): Promise<void> {
    if (!silent) loading.value = true;
    else refreshing.value = true;
    error.value = null;
    try {
        const res = await stationApi.list();
        // 新出现的房号记下"刚看到"的时刻, 用于倒计时
        const now = Date.now();
        for (const r of res.items) {
            if (!seenAt.has(r.number)) seenAt.set(r.number, now + res.ttlSeconds * 1000);
        }
        // 已经被刷掉的清掉记录, 免得 Map 无限增长
        const live = new Set(res.items.map(r => r.number));
        for (const key of [...seenAt.keys()]) if (!live.has(key)) seenAt.delete(key);

        rooms.value = res.items;
        ttl.value = res.ttlSeconds;
    } catch (e) {
        error.value = e instanceof ApiError ? e.message : '加载失败';
    } finally {
        loading.value = false;
        refreshing.value = false;
    }
}

async function submit(): Promise<void> {
    formError.value = null;
    const number = Number(form.number.trim());
    if (!Number.isInteger(number) || number <= 0) {
        formError.value = '请输入有效的房间号（正整数）';
        return;
    }
    submitting.value = true;
    try {
        const res = await stationApi.submit({ number, message: form.message.trim() || undefined });
        const now = Date.now();
        for (const r of res.items) if (!seenAt.has(r.number)) seenAt.set(r.number, now + res.ttlSeconds * 1000);
        rooms.value = res.items;
        ttl.value = res.ttlSeconds;
        form.number = '';
        form.message = '';
        toast.success('房号已发布，两分半内其他人可以看到');
    } catch (e) {
        formError.value = e instanceof ApiError ? e.message : '发布失败';
    } finally {
        submitting.value = false;
    }
}

async function doRemove(): Promise<void> {
    const target = removeTarget.value;
    if (!target) return;
    try {
        await stationApi.remove(target.number, auth.isAdmin);
        removeTarget.value = null;
        seenAt.delete(target.number);
        rooms.value = rooms.value.filter(r => r.number !== target.number);
        toast.success('已撤下房号');
    } catch (e) {
        toast.error(e instanceof ApiError ? e.message : '撤下失败');
    }
}

function isMine(room: StationRoom): boolean {
    return auth.isLoggedIn && room.userId === `web:${auth.user!.id}`;
}

onMounted(() => {
    void load();
    timer = setInterval(() => (tick.value += 1), 1000);
    // TTL 只有两分半, 一分钟拉一次太疏; 30 秒刚好能保证列表里不会有太多过期项。
    // 后台标签页没必要每秒重算 + 每 30 秒发请求（手机上白耗流量电量）——照 notification store 的做法判可见性
    refresher = setInterval(() => {
        if (!document.hidden) void load(true);
    }, 30_000);
});

onBeforeUnmount(() => {
    if (timer) clearInterval(timer);
    if (refresher) clearInterval(refresher);
});

const isEmpty = computed(() => !loading.value && !error.value && rooms.value.length === 0);
</script>

<template>
    <div class="page">
        <div class="page-head">
            <div>
                <h1 class="page-title">车站</h1>
                <p class="page-sub">分享当前的车站房号，一起打活动；房号 {{ ttl }} 秒后自动过期</p>
            </div>
            <BaseButton size="sm" :loading="refreshing" @click="load(true)">
                <NavIcon name="refresh" :size="14" /> 刷新
            </BaseButton>
        </div>

        <!-- 发布房号 -->
        <section class="card">
            <h2 class="card-title">发布房号</h2>

            <div v-if="!auth.isLoggedIn" class="guest">
                <p class="muted small">登录后可以发布自己的车站房号。</p>
                <BaseButton size="sm" variant="primary" @click="$router.push('/login')">去登录</BaseButton>
            </div>

            <form v-else class="form" @submit.prevent="submit">
                <div class="fields">
                    <BaseField label="房间号" required hint="游戏内创建车站后看到的数字">
                        <input v-model="form.number" type="text" inputmode="numeric" placeholder="例如 123456" />
                    </BaseField>
                    <BaseField label="留言" hint="可留空，例如缺什么位置、打什么难度">
                        <input v-model="form.message" type="text" maxlength="400" placeholder="例如 缺一个吉他，打 EX" />
                    </BaseField>
                </div>
                <p v-if="formError" class="error small">{{ formError }}</p>
                <div class="form-actions">
                    <BaseButton type="submit" variant="primary" :loading="submitting">
                        <NavIcon name="plus" :size="15" /> 发布
                    </BaseButton>
                </div>
                <p class="xs mute-2">同一个房号重复提交会刷新有效期；无法覆盖他人已发布的房号。</p>
            </form>
        </section>

        <!-- 当前房间 -->
        <section class="rooms-section">
            <h2 class="section-title">
                当前房号
                <span v-if="rooms.length" class="count">{{ rooms.length }}</span>
            </h2>

            <StateBlock v-if="loading" state="loading" />
            <StateBlock v-else-if="error" state="error" :description="error" retryable @retry="load()" />
            <StateBlock v-else-if="isEmpty" state="empty" title="当前没有车站" description="有新车站在游戏里创建并发布后，这里就会显示" />

            <div v-else class="rooms">
                <article v-for="room in rooms" :key="room.number" class="room" :class="{ mine: isMine(room) }">
                    <div class="room-main">
                        <div class="room-head">
                            <span class="number mono">{{ room.number }}</span>
                            <span class="left xs">{{ remaining(room) }}</span>
                        </div>
                        <p class="message">{{ room.rawMessage }}</p>
                        <div class="room-meta xs">
                            <UserAvatar :name="room.userName" :src="room.avatarUrl" :seed="room.userId" :size="16" />
                            <span>{{ room.userName }}</span>
                            <span v-if="room.origin === 'web'" class="src web">网页</span>
                            <span v-else class="src qq">QQ</span>
                            <span class="dot">·</span>
                            <span>{{ relativeTime(room.time < 1e11 ? room.time * 1000 : room.time) }}</span>
                        </div>
                    </div>
                    <button v-if="isMine(room) || auth.isAdmin" class="remove" title="撤下房号" @click="removeTarget = room">
                        <NavIcon name="trash" :size="15" />
                    </button>
                </article>
            </div>
        </section>

        <ConfirmDialog
            :open="!!removeTarget"
            title="撤下房号"
            :message="`确定要撤下房间 ${removeTarget?.number} 吗？`"
            confirm-text="撤下"
            danger
            @confirm="doRemove"
            @cancel="removeTarget = null"
        />
    </div>
</template>

<style scoped>
.card-title { font-size: var(--text-md); margin-bottom: var(--space-3); }
.guest { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: var(--space-3); }

.fields { display: grid; grid-template-columns: 180px 1fr; gap: var(--space-3); }
@media (max-width: 560px) {
    .fields { grid-template-columns: 1fr; }
}
.form-actions { display: flex; justify-content: flex-end; margin-top: var(--space-3); }
.error { color: var(--danger); }

.rooms-section { margin-top: var(--space-5); }
.section-title {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    font-size: var(--text-lg);
    margin-bottom: var(--space-4);
    padding-left: var(--space-3);
    border-left: 3px solid var(--accent);
    line-height: 1.2;
}
.count {
    font-size: var(--text-xs);
    background: var(--accent-soft);
    color: var(--accent);
    border-radius: var(--radius-pill);
    padding: 1px 8px;
}

.rooms { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: var(--space-3); }

.room {
    display: flex;
    align-items: flex-start;
    gap: var(--space-2);
    padding: var(--space-3) var(--space-4);
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    transition: border-color var(--transition);
}
.room:hover { border-color: var(--border-strong); }
.room.mine { border-color: color-mix(in srgb, var(--accent) 40%, transparent); background: var(--accent-soft); }

.room-main { flex: 1; min-width: 0; }
.room-head { display: flex; align-items: baseline; justify-content: space-between; gap: var(--space-2); }
.number { font-size: var(--text-lg); font-weight: 700; letter-spacing: 0.5px; }
.left { color: var(--warn); flex: none; }
.message { font-size: var(--text-sm); color: var(--text-dim); margin: var(--space-1) 0; word-break: break-word; }

.room-meta { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-1); color: var(--text-mute); }
.dot { opacity: 0.5; }

.src { font-size: 10px; padding: 0 5px; border-radius: var(--radius-sm); font-weight: 600; }
.src.web { background: var(--info-soft); color: var(--accent-2); }
.src.qq { background: var(--bg-elev-3); color: var(--text-mute); }

.remove {
    flex: none;
    background: none;
    border: 0;
    color: var(--text-mute);
    padding: var(--space-1);
    border-radius: var(--radius-sm);
}
.remove:hover { color: var(--danger); background: var(--danger-soft); }
</style>
