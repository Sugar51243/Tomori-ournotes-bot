<script setup lang="ts">
import { computed, ref } from 'vue';
import { SERVER_LABELS, SERVER_LIST, type GameAccountSummary, type ServerKey } from '@/types/api';
import { loadMasterBundle } from '@/accountPackage/master';
import { HaneokaJsonError, parseHaneokaInventory } from '@/accountPackage/haneokaJson';
import type { AccountDraft } from '@/accountPackage/edit';
import BaseButton from '@/components/ui/BaseButton.vue';
import BaseField from '@/components/ui/BaseField.vue';
import AccountEditor from './AccountEditor.vue';

/**
 * haneoka JSON 导入。
 *
 * 来源是 haneoka.org 组队工具里「导出原始卡库」下载的 `haneoka-team-box-<区服>.json`
 * （`haneoka-team-inventory-v1/v2`）。它只有卡库/道具/角色评级与 T.G.W 等级，
 * **没有昵称、玩家 ID 与成绩** —— 解析后直接在下面开编辑器，昵称与 ID 顺手填一下。
 *
 * 区服映射：haneoka 只有 jp 与 intl 两份数据 —— 文件写 jp 就自动选日服；
 * 写 intl 时让用户自己选实际玩的是哪个（tw/en/kr 卡池不同）。
 */

const emit = defineEmits<{ imported: [account: GameAccountSummary | null] }>();

const text = ref('');
const server = ref<ServerKey>('tw');
const busy = ref(false);
const error = ref<string | null>(null);
const preview = ref<{ haneokaServer: string; releaseId: string | null; draft: AccountDraft; warnings: string[] } | null>(null);
const fileEl = ref<HTMLInputElement | null>(null);
/** 编辑器重挂载用：重新解析后草稿要整个换掉（不能把旧编辑混进来） */
const editorKey = ref(0);

const counts = computed(() => {
    const d = preview.value?.draft;
    if (!d) return null;
    return {
        members: d.members.length,
        supports: d.supports.length,
        characters: d.characters.length,
        bandItems: d.bandItems.filter(([, lv]) => lv > 0).length,
    };
});

/** 先粗看一眼 JSON 里声明的区服，好在完整解析前把默认服务器选对 */
function sniffHaneokaServer(raw: string): string {
    try {
        const j = JSON.parse(raw) as { server?: unknown };
        return typeof j?.server === 'string' ? j.server : '';
    } catch {
        return '';
    }
}

async function run(raw: string): Promise<void> {
    if (busy.value || !raw.trim()) return;
    busy.value = true;
    error.value = null;
    // 首次解析才按文件里的区服自动选（jp→日服；intl 猜不了，保持用户当前选择）
    const firstParse = preview.value === null;
    preview.value = null;
    try {
        const sniffed = sniffHaneokaServer(raw);
        if (firstParse && sniffed === 'jp') server.value = 'jp';
        const bundle = await loadMasterBundle(server.value);
        const result = parseHaneokaInventory(raw, bundle, server.value);
        preview.value = result;
        editorKey.value += 1;
    } catch (e) {
        error.value =
            e instanceof HaneokaJsonError || e instanceof Error ? e.message : '解析失败';
    } finally {
        busy.value = false;
    }
}

async function onPickFile(e: Event): Promise<void> {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    if (file.size > 4 * 1024 * 1024) {
        error.value = `文件太大了（${(file.size / 1024 / 1024).toFixed(1)}MB），卡库 JSON 通常不到 1MB`;
        return;
    }
    text.value = await file.text();
    await run(text.value);
}

/** 服务器换了要重新解析（卡名与道具全量表按服不同；编辑器里未保存的改动会重来） */
async function onServerChange(): Promise<void> {
    if (text.value.trim()) await run(text.value);
}

function reset(): void {
    text.value = '';
    preview.value = null;
    error.value = null;
}

function onSaved(account: GameAccountSummary | null): void {
    reset();
    emit('imported', account);
}
</script>

<template>
    <div class="haneoka">
        <p class="xs muted note">
            从 haneoka.org 组队工具的「导出原始卡库」拿到的
            <code>haneoka-team-box-*.json</code> 可以直接选文件或粘贴进来。它不含昵称、玩家 ID 与成绩，
            解析后会进下方的编辑器让你核对与补齐。
        </p>

        <div class="field-row">
            <input ref="fileEl" type="file" accept=".json,application/json" class="sr-only" @change="onPickFile" />
            <BaseButton size="sm" :disabled="busy" @click="fileEl?.click()">选择 JSON 文件</BaseButton>
            <BaseField label="按哪个服务器解析" hint="haneoka 只有日服与国际两份；写 intl 的请选你实际玩的服">
                <select v-model="server" :disabled="busy" @change="onServerChange">
                    <option v-for="s in SERVER_LIST" :key="s" :value="s">{{ SERVER_LABELS[s] }}</option>
                </select>
            </BaseField>
        </div>

        <BaseField label="或者直接粘贴 JSON 内容">
            <textarea v-model="text" rows="3" spellcheck="false" placeholder='{"schema":"haneoka-team-inventory-v2",…}' />
        </BaseField>
        <div class="row actions-row">
            <BaseButton :disabled="!text.trim() || busy" :loading="busy" @click="run(text)">解析</BaseButton>
            <BaseButton v-if="preview" variant="ghost" :disabled="busy" @click="reset">重新开始</BaseButton>
        </div>

        <p v-if="error" class="error">{{ error }}</p>

        <div v-if="preview" class="preview">
            <h4>解析结果（在下方编辑器里核对）</h4>
            <dl class="facts">
                <div><dt>文件声明的区服</dt><dd>{{ preview.haneokaServer || '（未声明）' }}</dd></div>
                <div><dt>数据版本</dt><dd class="mono">{{ preview.releaseId || '（未带）' }}</dd></div>
                <div><dt>成员卡</dt><dd>{{ counts?.members }} 张</dd></div>
                <div><dt>留影卡</dt><dd>{{ counts?.supports }} 张</dd></div>
                <div><dt>角色评级</dt><dd>{{ counts?.characters }} 位</dd></div>
                <div><dt>乐队道具</dt><dd>{{ counts?.bandItems }} 件升过级</dd></div>
            </dl>

            <ul v-if="preview.warnings.length" class="warns">
                <li v-for="(w, i) in preview.warnings" :key="i">{{ w }}</li>
            </ul>

            <p class="xs muted">
                别忘在「玩家信息」里填<b>游戏昵称</b>与<b>玩家 ID</b>（文件里没有这两项），
                核对无误后点「创建记录」。
            </p>
        </div>

        <AccountEditor
            v-if="preview"
            :key="editorKey"
            :draft="preview.draft"
            :server="server"
            @saved="onSaved"
            @cancel="reset"
        />
    </div>
</template>

<style scoped>
.haneoka { display: flex; flex-direction: column; gap: var(--space-3); }
.note { line-height: 1.7; }
.note code { background: var(--bg-elev-2); border-radius: var(--radius-sm); padding: 0 4px; font-size: var(--text-xs); }
/* 对齐规则在 base.css 的 .field-row（按钮对齐字段的控件行，不跟说明行走） */
.field-row > :last-child { flex: 1; min-width: 180px; }
.actions-row { display: flex; align-items: center; gap: var(--space-3); flex-wrap: wrap; justify-content: flex-start; }
.actions-row > :last-child { flex: 0; min-width: 0; }

.error {
    font-size: var(--text-sm);
    color: var(--danger);
    background: var(--danger-soft);
    border-radius: var(--radius);
    padding: var(--space-2) var(--space-3);
}
.preview {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding: var(--space-3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-elev-2);
}
.preview h4 { font-size: var(--text-sm); }
.facts { display: flex; flex-direction: column; gap: var(--space-1); margin: 0; }
.facts > div { display: flex; justify-content: space-between; font-size: var(--text-sm); gap: var(--space-3); }
.facts dt { color: var(--text-mute); }
.facts dd { margin: 0; color: var(--text-dim); text-align: right; }
.warns {
    margin: 0;
    padding: var(--space-2) var(--space-3) var(--space-2) 2em;
    font-size: var(--text-xs);
    color: var(--warn);
    background: var(--warn-soft);
    border-radius: var(--radius);
}
</style>
