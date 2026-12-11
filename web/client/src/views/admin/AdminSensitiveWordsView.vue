<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { adminApi } from '@/api/admin';
import { ApiError } from '@/api/http';
import { useToastStore } from '@/stores/toast';
import BaseButton from '@/components/ui/BaseButton.vue';
import StateBlock from '@/components/ui/StateBlock.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import NavIcon from '@/components/layout/NavIcon.vue';

/**
 * 敏感词库管理(仅高级管理员)。
 *
 * 词库本身还是那个文本文件 —— 这里只是改写它。所以保存之后手改文件依旧生效,
 * 反过来手改文件再刷新这里也能看到, 不存在"两套数据谁是准的"的问题。
 */
const toast = useToastStore();

const loading = ref(true);
const error = ref<string | null>(null);
const saving = ref(false);
const words = ref<string[]>([]);
/** 打开时的快照, 用来判断有没有改动 */
const original = ref<string[]>([]);
const inlineWords = ref<string[]>([]);
const filePath = ref('');

const newWord = ref('');
const bulkMode = ref(false);
const bulkText = ref('');
const confirmClear = ref(false);

const dirty = computed(() => {
    if (bulkMode.value) return normalizeList(bulkText.value.split(/\r?\n/)).join('\n') !== original.value.join('\n');
    return words.value.join('\n') !== original.value.join('\n');
});

function normalizeList(list: string[]): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of list) {
        const w = raw.trim();
        if (!w || seen.has(w)) continue;
        seen.add(w);
        out.push(w);
    }
    return out;
}

async function load(): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
        const res = await adminApi.sensitiveWords();
        words.value = [...res.fileWords];
        original.value = [...res.fileWords];
        inlineWords.value = res.inlineWords;
        filePath.value = res.file;
        bulkText.value = res.fileWords.join('\n');
    } catch (e) {
        error.value = e instanceof ApiError ? e.message : '加载失败';
    } finally {
        loading.value = false;
    }
}

function addWord(): void {
    const w = newWord.value.trim();
    if (!w) return;
    if (words.value.includes(w)) {
        toast.info('这个词已经在词库里了');
        newWord.value = '';
        return;
    }
    words.value.push(w);
    newWord.value = '';
}

function removeWord(index: number): void {
    words.value.splice(index, 1);
}

function toggleBulk(): void {
    if (!bulkMode.value) {
        // 进批量模式时把当前词表铺进去
        bulkText.value = words.value.join('\n');
    } else {
        // 退出时把编辑结果收回来
        words.value = normalizeList(bulkText.value.split(/\r?\n/));
    }
    bulkMode.value = !bulkMode.value;
}

async function save(): Promise<void> {
    const list = bulkMode.value ? normalizeList(bulkText.value.split(/\r?\n/)) : normalizeList(words.value);
    saving.value = true;
    try {
        const res = await adminApi.saveSensitiveWords(list);
        words.value = list;
        original.value = [...list];
        bulkText.value = list.join('\n');
        toast.success(`已保存，词库现有 ${res.count} 条（立即生效）`);
    } catch (e) {
        toast.error(e instanceof ApiError ? e.message : '保存失败');
    } finally {
        saving.value = false;
    }
}

function doClear(): void {
    words.value = [];
    bulkText.value = '';
    confirmClear.value = false;
}

onMounted(() => void load());
</script>

<template>
    <div class="page">
        <div class="page-head">
            <div>
                <h1 class="page-title">敏感词库</h1>
                <p class="page-sub">
                    社区内容的写入点都会过一遍这个词库。保存后立即生效，不用重启服务。
                </p>
            </div>
            <BaseButton variant="primary" :disabled="!dirty" :loading="saving" @click="save">
                <NavIcon name="check" :size="15" /> 保存
            </BaseButton>
        </div>

        <StateBlock v-if="loading" state="loading" />
        <StateBlock v-else-if="error" state="error" :description="error" retryable @retry="load" />

        <template v-else>
            <!-- 词库文件 -->
            <section class="card">
                <header class="card-head">
                    <h2>词条 <span class="count">{{ words.length }}</span></h2>
                    <span class="spacer" />
                    <BaseButton size="sm" @click="toggleBulk">
                        {{ bulkMode ? '逐条编辑' : '批量编辑' }}
                    </BaseButton>
                    <BaseButton v-if="words.length" size="sm" variant="danger" @click="confirmClear = true">清空</BaseButton>
                </header>

                <p class="hint xs muted">
                    匹配时会忽略大小写、全角半角，以及词中间插入的空格与符号 ——
                    写了「广告」之后，「广 告」「广-告」这类写法同样会被拦下，<strong>不用</strong>把各种变体都列一遍。
                </p>

                <!-- 逐条 -->
                <template v-if="!bulkMode">
                    <div class="add-row">
                        <input
                            v-model="newWord"
                            class="add-input"
                            type="text"
                            maxlength="64"
                            placeholder="输入一个词，回车添加"
                            @keydown.enter.prevent="addWord"
                        />
                        <BaseButton :disabled="!newWord.trim()" @click="addWord">
                            <NavIcon name="plus" :size="15" /> 添加
                        </BaseButton>
                    </div>

                    <div v-if="words.length" class="tags">
                        <span v-for="(w, i) in words" :key="`${w}-${i}`" class="tag">
                            {{ w }}
                            <button class="tag-x" :aria-label="`删除 ${w}`" @click="removeWord(i)">
                                <NavIcon name="close" :size="12" />
                            </button>
                        </span>
                    </div>
                    <p v-else class="empty-hint muted small">词库还是空的 —— 上面输入框加词，或切到「批量编辑」粘贴一整份。</p>
                </template>

                <!-- 批量 -->
                <template v-else>
                    <textarea
                        v-model="bulkText"
                        class="bulk"
                        rows="14"
                        spellcheck="false"
                        placeholder="一行一个词；空行会被忽略，重复的会自动去掉"
                    />
                    <p class="xs muted">一行一个词。保存时会自动去掉空行与重复项。</p>
                </template>
            </section>

            <!-- .env 里追加的词: 只读 -->
            <section v-if="inlineWords.length" class="card">
                <h2 class="card-title">来自 .env 的词</h2>
                <p class="xs muted">
                    这些是通过 <code>WEB_SENSITIVE_WORDS</code> 配置的，不能在界面上改 ——
                    要增删请去改 <code>web/server/.env</code> 后重启服务。
                </p>
                <div class="tags">
                    <span v-for="w in inlineWords" :key="w" class="tag readonly">{{ w }}</span>
                </div>
            </section>

            <p class="path xs mute-2">
                词库文件：<code>{{ filePath }}</code>（也可以直接编辑这个文件，保存即生效）
            </p>
        </template>

        <ConfirmDialog
            :open="confirmClear"
            title="清空词库"
            message="确定要清空所有词条吗？保存后社区将不再做敏感词拦截。"
            confirm-text="清空"
            danger
            @confirm="doClear"
            @cancel="confirmClear = false"
        />
    </div>
</template>

<style scoped>
.card-head { display: flex; align-items: center; gap: var(--space-3); margin-bottom: var(--space-3); }
.card-head h2 { font-size: var(--text-md); }
.count {
    font-size: var(--text-xs);
    background: var(--accent-soft);
    color: var(--accent);
    border-radius: var(--radius-pill);
    padding: 1px 8px;
    margin-left: var(--space-1);
}
.card-title { font-size: var(--text-md); margin-bottom: var(--space-2); }
.hint { margin-bottom: var(--space-3); line-height: 1.7; }

.add-row { display: flex; gap: var(--space-2); margin-bottom: var(--space-3); }
.add-input {
    flex: 1;
    max-width: 320px;
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    height: 36px;
    padding: 0 var(--space-3);
    color: var(--text);
}
.add-input:focus { outline: none; border-color: var(--accent); box-shadow: var(--shadow-focus); }

.tags { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.tag {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-pill);
    padding: 2px var(--space-2) 2px var(--space-3);
    font-size: var(--text-sm);
    color: var(--text-dim);
}
.tag.readonly { padding-right: var(--space-3); opacity: 0.8; }
.tag-x {
    display: inline-flex;
    background: none;
    border: 0;
    padding: 2px;
    border-radius: var(--radius-pill);
    color: var(--text-mute);
}
.tag-x:hover { background: var(--danger-soft); color: var(--danger); }

.bulk {
    width: 100%;
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: var(--space-3);
    font-family: var(--font-mono);
    font-size: var(--text-sm);
    line-height: 1.8;
    color: var(--text);
    resize: vertical;
}
.bulk:focus { outline: none; border-color: var(--accent); box-shadow: var(--shadow-focus); }

.empty-hint { padding: var(--space-4) 0; }
.path { margin-top: var(--space-4); }
.path code { background: var(--bg-elev-2); padding: 1px 6px; border-radius: var(--radius-sm); }
</style>
