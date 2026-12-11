<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import { chatApi } from '@/api/game';
import { ApiError } from '@/api/http';
import { useAuthStore } from '@/stores/auth';
import { useToastStore } from '@/stores/toast';
import { SERVER_LABELS, SERVER_LIST, type ChatFunction, type ChatMessage, type ChatOption, type ServerKey } from '@/types/api';
import { formatDate } from '@/utils/format';
import { renderMarkdown } from '@/composables/useMarkdown';
import BaseButton from '@/components/ui/BaseButton.vue';
import StateBlock from '@/components/ui/StateBlock.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import RequireLogin from '@/components/ui/RequireLogin.vue';
import NavIcon from '@/components/layout/NavIcon.vue';
import FunctionPicker from '@/components/chat/FunctionPicker.vue';

/**
 * 沙盒聊天室: 用对话的形式查询游戏数据。
 *
 * 消息真正的来源是后端的 bot 代理, 出图结果按内容哈希落盘, 库里只存文件名 ——
 * 所以刷新页面、换设备都能看到完整历史, 而不会把几十 MB 的 base64 塞进数据库。
 *
 * 功能列表(含说明与参数定义)全部来自服务端, 前端不维护第二份 ——
 * 加个参数只用改 server 的 BOT_ENDPOINTS。
 */
const auth = useAuthStore();
const toast = useToastStore();

const FN_STORAGE_KEY = 'tomori-query-fn';

const roomId = ref<number | null>(null);
const messages = ref<ChatMessage[]>([]);
const functions = ref<ChatFunction[]>([]);
const groups = ref<Record<string, string>>({});
const loading = ref(true);
const loadingMore = ref(false);
const hasMore = ref(false);
const sending = ref(false);
const error = ref<string | null>(null);

const fn = ref<string>(localStorage.getItem(FN_STORAGE_KEY) || 'auto');
const text = ref('');
const server = ref<ServerKey>('tw');
const options = ref<Record<string, string>>({});
const pickerOpen = ref(false);
const clearOpen = ref(false);

const listEl = ref<HTMLElement | null>(null);
const inputEl = ref<HTMLTextAreaElement | null>(null);

const currentFn = computed<ChatFunction | undefined>(() => functions.value.find(f => f.key === fn.value));
const currentOptions = computed<ChatOption[]>(() => currentFn.value?.options ?? []);
/** 自动识别和随机歌曲这类可以不填内容 */
const textOptional = computed(() => fn.value === 'auto' || ['songRandom', 'songMeta'].includes(fn.value));

watch(fn, key => {
    options.value = {};
    localStorage.setItem(FN_STORAGE_KEY, key);
    inputEl.value?.focus();
});

async function scrollToBottom(smooth = false): Promise<void> {
    await nextTick();
    listEl.value?.scrollTo({ top: listEl.value.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
}

async function init(): Promise<void> {
    if (!auth.isLoggedIn) {
        loading.value = false;
        return;
    }
    loading.value = true;
    error.value = null;
    try {
        const [fnRes, roomRes] = await Promise.all([chatApi.functions(), chatApi.rooms()]);
        functions.value = fnRes.items;
        groups.value = fnRes.groups;

        // 存过的功能如果已经不存在了(比如后端删了), 退回自动识别
        if (!fnRes.items.some(f => f.key === fn.value)) fn.value = 'auto';

        const room = roomRes.items[0];
        if (!room) throw new Error('没有可用的房间');
        roomId.value = room.id;

        const msgRes = await chatApi.messages(room.id, { limit: 40 });
        messages.value = msgRes.items;
        server.value = auth.user?.profile?.server ?? 'tw';
        await scrollToBottom();
    } catch (e) {
        error.value = e instanceof ApiError ? e.message : '加载失败';
    } finally {
        loading.value = false;
    }
}

async function loadMore(): Promise<void> {
    if (!roomId.value || loadingMore.value || !messages.value.length) return;
    loadingMore.value = true;
    const el = listEl.value;
    const beforeHeight = el?.scrollHeight ?? 0;
    try {
        const res = await chatApi.messages(roomId.value, { limit: 40, before: messages.value[0].id });
        hasMore.value = res.items.length === 40;
        messages.value = [...res.items, ...messages.value];
        await nextTick();
        if (el) el.scrollTop = el.scrollHeight - beforeHeight;
    } catch (e) {
        toast.error(e instanceof ApiError ? e.message : '加载更早的消息失败');
    } finally {
        loadingMore.value = false;
    }
}

/** 只提交用户真的填了的参数; 空字符串代表"用默认值" */
function buildOptions(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const option of currentOptions.value) {
        const value = options.value[option.key];
        if (value === undefined || value === '') continue;
        if (option.type === 'bool') out[option.key] = value === 'true';
        else if (option.type === 'number') {
            const n = Number(value);
            if (Number.isFinite(n)) out[option.key] = n;
        } else out[option.key] = value;
    }
    return out;
}

async function send(): Promise<void> {
    const content = text.value.trim();
    if (!roomId.value || sending.value) return;
    if (fn.value === 'auto' && !content) return void toast.info('自动识别需要输入查询内容');

    sending.value = true;
    text.value = '';
    try {
        const res = await chatApi.send(roomId.value, {
            fn: fn.value,
            text: content || undefined,
            server: server.value,
            options: buildOptions(),
        });
        messages.value.push(res.userMessage, res.resultMessage);
        await scrollToBottom(true);
    } catch (e) {
        toast.error(e instanceof ApiError ? e.message : '查询失败');
        text.value = content; // 失败了把输入还回去, 别让用户重打一遍
    } finally {
        sending.value = false;
        inputEl.value?.focus();
    }
}

async function doClear(): Promise<void> {
    if (!roomId.value) return;
    try {
        await chatApi.clear(roomId.value);
        messages.value = [];
        hasMore.value = false;
        clearOpen.value = false;
        toast.success('已清空查询记录');
    } catch (e) {
        toast.error(e instanceof ApiError ? e.message : '清空失败');
    }
}

/** 回车发送, Shift+回车换行 */
function onKeydown(e: KeyboardEvent): void {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        void send();
    }
}

/** 把某条历史提问的参数原样带回来, 方便改一改再问 */
function resend(msg: ChatMessage): void {
    text.value = msg.text ?? '';
    if (msg.query?.fn && functions.value.some(f => f.key === msg.query!.fn)) fn.value = msg.query.fn;
    if (msg.query?.server) server.value = msg.query.server;
    const restored: Record<string, string> = {};
    for (const [k, v] of Object.entries(msg.query?.options ?? {})) {
        if (v !== undefined && v !== null) restored[k] = String(v);
    }
    options.value = restored;
    inputEl.value?.focus();
}

/** 查询历史里显示友好一点的功能名 */
function fnLabel(key: string | undefined): string {
    if (!key) return '';
    return functions.value.find(f => f.key === key)?.label ?? key;
}

onMounted(() => void init());
watch(() => auth.isLoggedIn, () => void init());
</script>

<template>
    <div class="page query-page">
        <div class="page-head">
            <div>
                <h1 class="page-title">查询</h1>
                <p class="page-sub">像和机器人聊天一样查询游戏数据；结果与 QQ 机器人完全一致</p>
            </div>
            <BaseButton v-if="auth.isLoggedIn && messages.length" size="sm" @click="clearOpen = true">
                <NavIcon name="trash" :size="14" /> 清空记录
            </BaseButton>
        </div>

        <RequireLogin text="登录后即可使用查询台，历史记录会保存在你的账号下">
            <StateBlock v-if="loading" state="loading" />
            <StateBlock v-else-if="error" state="error" :description="error" retryable @retry="init" />

            <template v-else>
                <!-- 工具栏: 功能入口 + 服务器 -->
                <div class="toolbar">
                    <button class="fn-trigger" @click="pickerOpen = true">
                        <NavIcon name="search" :size="15" />
                        <span class="fn-name">{{ currentFn?.label ?? '自动识别' }}</span>
                        <span class="fn-change xs">更换</span>
                        <NavIcon name="down" :size="13" />
                    </button>

                    <div class="spacer" />

                    <div class="servers">
                        <button v-for="s in SERVER_LIST" :key="s" class="sv" :class="{ on: s === server }" @click="server = s">
                            {{ SERVER_LABELS[s] }}
                        </button>
                    </div>
                </div>

                <!-- 消息流 -->
                <div ref="listEl" class="stream">
                    <div v-if="hasMore || messages.length >= 40" class="load-more">
                        <BaseButton size="sm" :loading="loadingMore" @click="loadMore">加载更早的记录</BaseButton>
                    </div>

                    <StateBlock
                        v-if="!messages.length"
                        state="empty"
                        title="还没有查询记录"
                        description="在下面输入歌名、角色名、活动名，或者一串数字 ID 试试 —— 不确定用哪个功能就用「自动识别」"
                    />

                    <div v-for="msg in messages" :key="msg.id" class="msg" :class="msg.role">
                        <div v-if="msg.role === 'user'" class="bubble user-bubble">
                            <p class="bubble-text">{{ msg.text || '（无输入）' }}</p>
                            <div class="bubble-meta xs">
                                <span class="tag">{{ fnLabel(msg.query?.fn) }}</span>
                                <span v-if="msg.query" class="tag">{{ SERVER_LABELS[msg.query.server] }}</span>
                                <span class="mute-2">{{ formatDate(msg.createdAt) }}</span>
                                <button class="again" title="把这条提问的参数带回来" @click="resend(msg)">
                                    <NavIcon name="refresh" :size="12" /> 再问一次
                                </button>
                            </div>
                        </div>

                        <div v-else class="bubble bot-bubble" :class="{ failed: msg.kind === 'error' }">
                            <template v-for="(item, i) in msg.items ?? []" :key="i">
                                <div v-if="item.type === 'text'" class="md" v-html="renderMarkdown(item.text ?? '')" />
                                <a v-else :href="`/api/chat/attachments/${item.attachment}`" target="_blank" rel="noopener noreferrer" class="shot">
                                    <img :src="`/api/chat/attachments/${item.attachment}`" alt="查询结果" loading="lazy" />
                                    <span class="shot-hint xs"><NavIcon name="external" :size="12" /> 点击查看原图</span>
                                </a>
                            </template>
                            <p v-if="!(msg.items ?? []).length" class="muted small">（没有返回内容）</p>
                        </div>
                    </div>

                    <div v-if="sending" class="msg bot">
                        <div class="bubble bot-bubble thinking">
                            <span class="pulse" /><span class="pulse" /><span class="pulse" />
                            <span class="muted small">正在向查询服务请求…</span>
                        </div>
                    </div>
                </div>

                <!-- 输入区 -->
                <div class="composer">
                    <!-- 当前功能的说明: 用户不用点开选择器就知道这里该填什么 -->
                    <p class="fn-desc xs">
                        <NavIcon name="info" :size="13" />
                        <span>{{ currentFn?.desc || '输入要查询的内容' }}</span>
                    </p>

                    <div v-if="currentOptions.length" class="options">
                        <label v-for="opt in currentOptions" :key="opt.key" class="opt">
                            <span class="opt-label">{{ opt.label }}</span>

                            <select v-if="opt.type === 'select'" v-model="options[opt.key]" class="opt-input">
                                <option value="">默认</option>
                                <option v-for="c in opt.choices" :key="c.value" :value="c.value">{{ c.label }}</option>
                            </select>

                            <select v-else-if="opt.type === 'bool'" v-model="options[opt.key]" class="opt-input">
                                <option value="">默认</option>
                                <option value="true">是</option>
                                <option value="false">否</option>
                            </select>

                            <input
                                v-else
                                v-model="options[opt.key]"
                                class="opt-input"
                                :type="opt.type === 'number' ? 'number' : 'text'"
                                :placeholder="opt.placeholder"
                                :title="opt.hint"
                            />

                            <span v-if="opt.hint" class="opt-hint xs">{{ opt.hint }}</span>
                        </label>
                    </div>

                    <div class="input-row">
                        <textarea
                            ref="inputEl"
                            v-model="text"
                            class="input"
                            rows="2"
                            :placeholder="textOptional ? '可以留空，直接点发送；也可以先输入条件缩小范围' : '输入查询内容，回车发送（Shift+回车换行）'"
                            @keydown="onKeydown"
                        />
                        <BaseButton variant="primary" :loading="sending" @click="send">
                            <NavIcon name="send" :size="16" /> 发送
                        </BaseButton>
                    </div>
                </div>
            </template>
        </RequireLogin>

        <FunctionPicker
            v-model="fn"
            :open="pickerOpen"
            :functions="functions"
            :groups="groups"
            @close="pickerOpen = false"
        />

        <ConfirmDialog
            :open="clearOpen"
            title="清空查询记录"
            message="你在这个查询台里的全部历史消息都会被删除，此操作不可撤销。"
            confirm-text="清空"
            danger
            @confirm="doClear"
            @cancel="clearOpen = false"
        />
    </div>
</template>

<style scoped>
.query-page { display: flex; flex-direction: column; }

.toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-3); margin-bottom: var(--space-3); }

.fn-trigger {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    border: 1px solid var(--accent);
    background: var(--accent-soft);
    color: var(--accent);
    border-radius: var(--radius);
    padding: 6px var(--space-3);
    font-size: var(--text-sm);
    font-weight: 600;
}
.fn-trigger:hover { background: color-mix(in srgb, var(--accent) 20%, transparent); }
.fn-change { color: var(--text-mute); font-weight: 400; }

.servers { display: flex; gap: var(--space-1); }
.sv {
    border: 1px solid var(--border);
    background: var(--bg-elev-2);
    color: var(--text-dim);
    border-radius: var(--radius-pill);
    padding: 3px var(--space-3);
    font-size: var(--text-xs);
    transition: all var(--transition);
}
.sv:hover { color: var(--text); }
.sv.on { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); font-weight: 600; }
/* 触屏：功能胶囊是手机上最常点的一排 */
@media (pointer: coarse) { .sv { min-height: 34px; padding: 6px var(--space-3); } }

.stream {
    flex: 1;
    min-height: 40vh;
    min-height: 40dvh;
    max-height: 58vh;
    max-height: 58dvh;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
    padding: var(--space-4);
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
}
.load-more { display: flex; justify-content: center; }

.msg { display: flex; }
.msg.user { justify-content: flex-end; }

.bubble { max-width: min(760px, 92%); border-radius: var(--radius-lg); padding: var(--space-3) var(--space-4); }
.user-bubble { background: var(--accent-soft); border: 1px solid color-mix(in srgb, var(--accent) 30%, transparent); }
.bot-bubble {
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
}
.bot-bubble.failed { border-color: color-mix(in srgb, var(--danger) 40%, transparent); }
.bot-bubble.failed .md { color: var(--danger); }

.bubble-text { white-space: pre-wrap; word-break: break-word; }
.bubble-meta { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2); margin-top: var(--space-2); color: var(--text-mute); }
.tag { background: var(--bg-elev-3); border-radius: var(--radius-sm); padding: 0 6px; color: var(--text-dim); }
.again {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    background: none;
    border: 0;
    color: var(--text-mute);
    font-size: var(--text-xs);
    padding: 0;
}
.again:hover { color: var(--accent); }

.shot { display: inline-block; border-radius: var(--radius); overflow: hidden; border: 1px solid var(--border); }
.shot img { max-width: 100%; }
.shot-hint {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 3px var(--space-3);
    color: var(--text-mute);
    background: var(--bg-elev-3);
}

.thinking { flex-direction: row; align-items: center; gap: 5px; }
.pulse { width: 6px; height: 6px; border-radius: 50%; background: var(--accent); animation: pulse 1.2s ease-in-out infinite; }
.pulse:nth-child(2) { animation-delay: 0.15s; }
.pulse:nth-child(3) { animation-delay: 0.3s; margin-right: var(--space-2); }
@keyframes pulse {
    0%, 100% { opacity: 0.3; transform: scale(0.8); }
    50% { opacity: 1; transform: scale(1); }
}

.composer {
    margin-top: var(--space-3);
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding: var(--space-3) var(--space-4);
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
}

.fn-desc {
    display: flex;
    align-items: flex-start;
    gap: var(--space-2);
    color: var(--text-dim);
    line-height: 1.6;
}
.fn-desc svg { flex: none; margin-top: 2px; color: var(--accent-2); }

.options {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-3);
    padding: var(--space-3) 0 0;
    border-top: 1px dashed var(--border);
}
.opt { display: flex; align-items: center; gap: var(--space-2); font-size: var(--text-xs); color: var(--text-dim); }
.opt-label { white-space: nowrap; }
.opt-input {
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    height: 28px;
    padding: 0 var(--space-2);
    font-size: var(--text-xs);
    color: var(--text);
    max-width: 190px;
}
.opt-input:focus { outline: none; border-color: var(--accent); }
.opt-hint { color: var(--text-mute); }

.input-row { display: flex; gap: var(--space-2); align-items: flex-end; }
.input {
    flex: 1;
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: var(--space-2) var(--space-3);
    line-height: 1.6;
    resize: vertical;
    min-height: 58px;
    max-height: 180px;
    color: var(--text);
}
.input:focus { outline: none; border-color: var(--accent); box-shadow: var(--shadow-focus); }

@media (max-width: 620px) {
    .stream { max-height: 46vh; max-height: 46dvh; }
    .opt-hint { display: none; }
}
</style>
