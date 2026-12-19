<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue';
import { gameAccountApi, type StarmoeStatus } from '@/api/gameAccount';
import { apiErrorMessage } from '@/utils/errorState';
import { useToastStore } from '@/stores/toast';
import {
    SERVER_LABELS,
    SERVER_LIST,
    type GameAccountSummary,
    type ServerKey,
} from '@/types/api';
import { analyzeAccount } from '@/accountPackage/analyze';
import { parsePlayerJson } from '@/accountPackage/decode';
import { importChangesText } from '@/accountPackage/importText';
import type { AnalyzedAccount, RawPlayer } from '@/accountPackage/types';
import BaseButton from '@/components/ui/BaseButton.vue';
import BaseField from '@/components/ui/BaseField.vue';

/**
 * 「StarMoe 云存档」导入面板（需要服务端配置好 StarMoe 开放平台应用）。
 *
 * Our Notes 1.3.1 起存档在应用私有目录里，官方推荐用 StarMoe Box 读取并上传到 StarMoe 账号；
 * 用户把存档授权给本站后，服务端凭开放平台 Secret 下载 gzip 存档并解压出原始 `_player`，
 * 再交给浏览器本地换算（与本地存档导入同一条 analyze → 预览 → 确认入库链路）。
 *
 * 「上传」与「授权」是两件事：
 *  - 上传：用 StarMoe Box 按官方指引扫描本机、上传存档；
 *  - 授权：打开带 `?invite=<clientID>` 的 StarMoe 账号页，勾选要授权的存档并确认。
 */
const props = defineProps<{ status: StarmoeStatus }>();
const emit = defineEmits<{ imported: [account: GameAccountSummary | null] }>();

const toast = useToastStore();

const server = ref<ServerKey>('tw');
const accountId = ref('');
const label = ref('');
const busy = ref(false);
const statusText = ref('');
const error = ref<string | null>(null);
const preview = ref<AnalyzedAccount | null>(null);
const lastRaw = shallowRef<RawPlayer | null>(null);

const INT64_MAX = 9223372036854775807n;
const accountIdOk = computed(() => {
    const v = accountId.value.trim();
    if (!/^[1-9]\d{0,18}$/.test(v)) return false;
    try {
        return BigInt(v) <= INT64_MAX;
    } catch {
        return false;
    }
});

const unknownCardList = computed(() => [
    ...(preview.value?.summary.unknownMemberIds ?? []),
    ...(preview.value?.summary.unknownSupportIds ?? []),
]);
const unknownCardCount = computed(() => unknownCardList.value.length);

const previewSourceLabel = computed(() => {
    const raw = lastRaw.value;
    if (!raw) return '';
    return raw.serverHint === 'jp' ? 'StarMoe 云存档（日服）' : 'StarMoe 云存档（国际服）';
});

function resetPreview(): void {
    preview.value = null;
    lastRaw.value = null;
    error.value = null;
    statusText.value = '';
}

async function analyzeRaw(raw: RawPlayer): Promise<AnalyzedAccount> {
    statusText.value = '正在准备游戏数据…';
    const result = await analyzeAccount(raw, server.value, m => (statusText.value = m));
    return result;
}

async function fetchSave(): Promise<void> {
    if (busy.value || !accountIdOk.value) return;
    busy.value = true;
    error.value = null;
    preview.value = null;
    lastRaw.value = null;
    statusText.value = '正在从 StarMoe 读取云端存档…';
    try {
        const res = await gameAccountApi.fetchStarmoeSave({ server: server.value, accountId: accountId.value.trim() });
        statusText.value = '正在解析存档…';
        const raw = parsePlayerJson(res.text);
        raw.serverHint = res.saveServer;
        raw._sourceLabel = `StarMoe 云存档（${res.saveServer === 'jp' ? '日服' : '国际服'}）`;
        raw._importNote = `已从 StarMoe 云存档读取（${res.saveServer === 'jp' ? '日服' : '国际服'}存档 · 玩家 ID ${res.accountId}）。`;
        lastRaw.value = raw;
        preview.value = await analyzeRaw(raw);
        statusText.value = '';
    } catch (e) {
        error.value = e instanceof Error ? e.message : '读取存档失败';
        statusText.value = '';
    } finally {
        busy.value = false;
    }
}

/** 服务器在下拉里改过之后要重算 —— 不同服的谱面等级/卡名不一样 */
async function onServerChange(): Promise<void> {
    if (!lastRaw.value || busy.value) return;
    busy.value = true;
    error.value = null;
    preview.value = null;
    try {
        preview.value = await analyzeRaw(lastRaw.value);
        statusText.value = '';
    } catch (e) {
        error.value = e instanceof Error ? e.message : '解析失败';
        statusText.value = '';
    } finally {
        busy.value = false;
    }
}

async function confirmImport(): Promise<void> {
    const data = preview.value;
    if (!data || busy.value) return;
    busy.value = true;
    error.value = null;
    try {
        statusText.value = '正在上传换算结果…';
        const res = await gameAccountApi.create({
            ...data,
            player: { ...data.player, server: server.value },
            ...(label.value.trim() ? { label: label.value.trim() } : {}),
        });
        if (res.changes) {
            const prefix = res.created ? '本次导入新建记录' : '本次导入更新';
            const detail = importChangesText(res.changes);
            const message = res.changes.total
                ? `${prefix}：${res.created ? '写入' : '更改'} ${res.changes.total} 项（${detail}）`
                : `${prefix}：数据没有变化`;
            toast.push(message, 'success', 10_000);
        } else {
            toast.success(res.created ? '账号包已导入' : '账号包已更新');
        }
        emit('imported', res.account);
        resetPreview();
        label.value = '';
    } catch (e) {
        error.value = apiErrorMessage(e, '上传失败');
    } finally {
        statusText.value = '';
        busy.value = false;
    }
}
</script>

<template>
    <div class="cloud">
        <p class="note">
            Our Notes 1.3.1 起存档在应用私有目录里，需要用 <b>StarMoe Box</b> 读取并上传到你的 StarMoe 账号；
            再把它授权给本站，这里就能直接读取并存成账号包。授权只针对你勾选的那份存档，随时可以在 StarMoe 账号页撤销。
        </p>

        <div class="downloads">
            <a class="dl primary" :href="status.guideUrl" target="_blank" rel="noopener noreferrer">
                <span class="dl-title">① 读取 / 上传指引</span>
                <span class="dl-sub">Android 虚拟机教程 · 免 Root</span>
            </a>
            <a class="dl" :href="status.boxDownloadUrl" target="_blank" rel="noopener noreferrer">
                <span class="dl-title">② StarMoe Box（v0.1.5+）</span>
                <span class="dl-sub">安卓 App · 读取并上传存档</span>
            </a>
            <a v-if="status.inviteUrl" class="dl primary" :href="status.inviteUrl" target="_blank" rel="noopener noreferrer">
                <span class="dl-title">③ 授权存档给本站</span>
                <span class="dl-sub">在 StarMoe 账号页勾选并确认</span>
            </a>
        </div>

        <ol class="steps">
            <li>按指引在已 Root 的手机或 Android 虚拟机里用 StarMoe Box 扫描本机并<b>上传存档</b>。</li>
            <li>点上面的<b>「③ 授权存档给本站」</b>，登录 StarMoe 账号，勾选要授权的存档并确认。</li>
            <li>在下面选好游戏服务器、填游戏内<b>玩家 ID</b>（即存档里的 <code>_profileId</code>，StarMoe Box 扫描结果里能看到），点「读取存档」。</li>
            <li>核对识别结果后再确认导入 —— 换算全部在你自己的浏览器里完成。</li>
        </ol>

        <div class="query-row">
            <BaseField label="所属服务器" hint="日服走日服存档；港澳台 / 国际 / 韩服共用国际服存档">
                <select v-model="server" :disabled="busy" @change="onServerChange">
                    <option v-for="s in SERVER_LIST" :key="s" :value="s">{{ SERVER_LABELS[s] }}</option>
                </select>
            </BaseField>
            <BaseField label="玩家 ID（存档 accountID）" hint="游戏内公开 ID，1~19 位数字">
                <input
                    v-model="accountId"
                    type="text"
                    inputmode="numeric"
                    autocomplete="off"
                    spellcheck="false"
                    placeholder="例如 21991452251"
                    :disabled="busy"
                    @keydown.enter="fetchSave"
                />
            </BaseField>
            <BaseButton class="query-btn" :disabled="!accountIdOk || busy" :loading="busy && !preview" @click="fetchSave">
                读取存档
            </BaseButton>
        </div>

        <p v-if="statusText" class="status">{{ statusText }}</p>
        <p v-if="error" class="error">{{ error }}</p>

        <div v-if="preview" class="preview">
            <h4>识别结果</h4>
            <dl class="facts">
                <div><dt>游戏昵称</dt><dd>{{ preview.player.name || '（未命名）' }}</dd></div>
                <div><dt>游戏 UID</dt><dd class="mono">{{ preview.player.uid ?? '存档里没有' }}</dd></div>
                <div><dt>来源</dt><dd>{{ previewSourceLabel }}</dd></div>
                <div><dt>成员卡</dt><dd>{{ preview.summary.members }} 张</dd></div>
                <div><dt>留影卡</dt><dd>{{ preview.summary.supports }} 张</dd></div>
                <div><dt>角色</dt><dd>{{ preview.summary.characters }} 位</dd></div>
                <div><dt>道具</dt><dd>{{ preview.summary.items }} 种</dd></div>
                <div>
                    <dt>歌曲</dt>
                    <dd>{{ preview.summary.songs }} 首有记录 · FC {{ preview.summary.fc }} · AP {{ preview.summary.ap }}</dd>
                </div>
                <div v-if="preview.summary.b25Count">
                    <dt>B25</dt>
                    <dd>{{ preview.summary.b25Count }} 首 · Rating {{ preview.summary.b25RatingAvg }}</dd>
                </div>
            </dl>

            <p v-if="preview.sourceNote" class="source-note xs">{{ preview.sourceNote }}</p>

            <p v-if="unknownCardCount" class="warn">
                有 <b>{{ unknownCardCount }}</b> 张卡不在所选服务器（{{ SERVER_LABELS[server] }}）的主数据里：
                {{ unknownCardList.map(id => `#${id}`).join('、') }}。
                这通常是<b>选错了服务器</b> —— 换成正确的服务器再解析一次即可（导入后也能在「导入记录」里改）。
            </p>

            <BaseField label="备注名" hint="可选，只给你自己看，用来区分多个账号（如「主号」「小号」）">
                <input v-model="label" type="text" maxlength="32" placeholder="主号" />
            </BaseField>

            <div class="actions">
                <BaseButton variant="primary" :loading="busy" @click="confirmImport">确认导入</BaseButton>
                <BaseButton variant="ghost" :disabled="busy" @click="resetPreview">取消</BaseButton>
            </div>
        </div>
    </div>
</template>

<style scoped>
.cloud { display: flex; flex-direction: column; gap: var(--space-3); }
.note { font-size: var(--text-xs); color: var(--text-mute); line-height: 1.7; }
.note code, .steps code {
    background: var(--bg-elev-2);
    border-radius: var(--radius-sm);
    padding: 0 4px;
    font-size: var(--text-xs);
}

.downloads {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
    gap: var(--space-2);
}
.dl {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: var(--space-2) var(--space-3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-elev-2);
    text-decoration: none;
    transition: border-color var(--transition), background var(--transition);
}
.dl:hover { border-color: var(--accent); background: var(--bg-hover); }
.dl.primary { border-color: var(--accent); }
.dl-title { font-size: var(--text-sm); font-weight: 600; color: var(--text); }
.dl-sub { font-size: var(--text-xs); color: var(--text-mute); }

.steps {
    margin: 0;
    padding-left: 1.3em;
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    font-size: var(--text-sm);
    color: var(--text-dim);
    line-height: 1.7;
}

.query-row { display: flex; align-items: flex-end; gap: var(--space-2); flex-wrap: wrap; }
.query-row > :nth-child(1) { min-width: 150px; flex: 0 1 170px; }
.query-row > :nth-child(2) { flex: 1 1 240px; min-width: 200px; }
.query-btn { flex: none; }

.status { font-size: var(--text-sm); color: var(--text-dim); }
.error {
    font-size: var(--text-sm);
    color: var(--danger);
    background: var(--danger-soft);
    border-radius: var(--radius);
    padding: var(--space-2) var(--space-3);
}
.warn {
    font-size: var(--text-xs);
    color: var(--warn);
    background: var(--warn-soft);
    border-radius: var(--radius);
    padding: var(--space-2) var(--space-3);
}
.source-note {
    line-height: 1.7;
    color: var(--text-dim);
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: var(--space-2) var(--space-3);
}

.preview {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
    padding: var(--space-3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-elev-2);
}
.preview h4 { font-size: var(--text-sm); }

.facts { display: flex; flex-direction: column; gap: var(--space-1); margin: 0; }
.facts > div { display: flex; justify-content: space-between; font-size: var(--text-sm); gap: var(--space-3); }
.facts dt { color: var(--text-mute); flex: none; }
.facts dd { margin: 0; color: var(--text-dim); text-align: right; min-width: 0; }

.actions { display: flex; gap: var(--space-2); justify-content: flex-end; }
</style>
