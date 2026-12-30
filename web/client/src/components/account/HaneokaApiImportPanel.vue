<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { SERVER_LABELS, type GameAccountSummary } from '@/types/api';
import { loadMasterBundle } from '@/accountPackage/master';
import {
    HANEOKA_API_PACKAGE_ID,
    HaneokaApiError,
    fetchHaneokaData,
    parseHaneokaTeamData,
    type HaneokaBoxParseResult,
    type HaneokaFetchResult,
    type HaneokaGameAccount,
} from '@/accountPackage/haneokaApi';
import { setHaneokaToken } from '@/accountPackage/haneokaToken';
import { formatDate } from '@/utils/format';
import BaseButton from '@/components/ui/BaseButton.vue';
import BaseField from '@/components/ui/BaseField.vue';
import AccountEditor from './AccountEditor.vue';

/**
 * haneoka API 导入（替代旧的 haneoka JSON 导入）。
 *
 * 用户在 haneoka.org 创建 API 令牌（需要 team:read + games:read），粘贴到这里后，
 * 浏览器直接调用 haneoka.org 的开放平台接口读取：
 *  - 绑定的游戏账号（玩家 ID / 昵称 / 区服 / Rank / Rating）
 *  - 对应服务器的 Box（成员卡、留影卡、角色评级、乐队道具、T.G.W 等级）
 * 再交给 AccountEditor 核对后入库。
 *
 * 令牌只保存在本机浏览器（localStorage，按记录 id 储存），不经过本站服务器 ——
 * haneoka 文档也要求令牌留在用户设备上。导入成功后「导入记录」里可以用「更新」按钮
 * 以上次保存的令牌（或新输入的令牌）重新取得数据并更新记录。
 */

const emit = defineEmits<{ imported: [account: GameAccountSummary | null] }>();

const token = ref('');
const busy = ref(false);
const error = ref<string | null>(null);
/** 令牌读取结果：多账号待选时只有 accounts，选中后带 account / box */
const result = ref<HaneokaFetchResult | null>(null);
/** 已换算的 Box 草稿（等等同于「可以进编辑器了」） */
const parsed = ref<HaneokaBoxParseResult | null>(null);
/** 编辑器重挂载用：重新读取后草稿要整个换掉 */
const editorKey = ref(0);

watch(token, () => {
    if (busy.value) return;
    if (result.value || parsed.value || error.value) {
        result.value = null;
        parsed.value = null;
        error.value = null;
    }
});

const bandBuiltCount = computed(() => parsed.value?.draft.bandItems.filter(([, level]) => level > 0).length ?? 0);

const tokenLabel = computed(() => {
    const info = result.value?.token;
    if (!info) return '';
    const parts = [info.name || '（未命名令牌）'];
    if (info.expiresAt !== null) {
        const expired = info.expiresAt < Date.now();
        parts.push(`${formatDate(info.expiresAt)}${expired ? '（已过期）' : ' 到期'}`);
    }
    return parts.join(' · ');
});

const profileLabel = computed(() => {
    const profile = result.value?.profile;
    if (!profile) return '（令牌没有 profile:read 权限）';
    const name = profile.displayName || profile.handle || (profile.uid !== null ? `UID ${profile.uid}` : '（未命名）');
    return profile.handle ? `${name}（@${profile.handle}）` : name;
});

function accountLabel(acc: HaneokaGameAccount): string {
    const name = acc.displayName || acc.playerUid;
    const extras: string[] = [];
    if (acc.rank !== null) extras.push(`Rank ${acc.rank}`);
    if (acc.rating !== null) extras.push(`Rating ${acc.rating}`);
    return `${name}（${acc.playerUid}${extras.length ? ` · ${extras.join(' · ')}` : ''}）`;
}

const selectedAccountLabel = computed(() => {
    const acc = result.value?.account;
    return acc ? accountLabel(acc) : '';
});

async function loadForToken(accountId?: string): Promise<void> {
    if (busy.value) return;
    const value = token.value.trim();
    if (!value) {
        error.value = '请先输入 haneoka API 令牌。';
        return;
    }
    busy.value = true;
    error.value = null;
    result.value = null;
    parsed.value = null;
    try {
        const res = await fetchHaneokaData(value, { accountId });
        if (!res.account || !res.box || !res.server) {
            // 令牌绑定了多个游戏账号：让用户选一个后再请求 Box
            result.value = res;
            return;
        }
        const bundle = await loadMasterBundle(res.server);
        const next = parseHaneokaTeamData(res.box, {
            server: res.server,
            bundle,
            account: res.account,
            profile: res.profile,
        });
        if (next.revision === 0) {
            throw new HaneokaApiError(
                'haneoka 上还没有保存这个服务器的 Box（revision 0）。请先在 haneoka.org 组队工具里保存卡库后再导入。'
            );
        }
        result.value = res;
        parsed.value = next;
        editorKey.value += 1;
    } catch (e) {
        error.value = e instanceof Error ? e.message : '读取 haneoka 数据失败';
    } finally {
        busy.value = false;
    }
}

function selectAccount(acc: HaneokaGameAccount): void {
    void loadForToken(acc.playerUid);
}

function reset(): void {
    token.value = '';
    result.value = null;
    parsed.value = null;
    error.value = null;
}

function onSaved(account: GameAccountSummary | null): void {
    // 令牌保存在本机浏览器，按新建/覆盖后的记录 id 存；之后「导入记录」里的「更新」会用它
    if (account) setHaneokaToken(account.id, token.value);
    reset();
    emit('imported', account);
}
</script>

<template>
    <div class="haneoka-api">
        <p class="xs muted note">
            在
            <a href="https://haneoka.org/account" target="_blank" rel="noopener noreferrer">haneoka.org「账号 → 登录与安全 → API 令牌」</a>
            创建一个令牌（勾选 <code>team:read</code> 读取 Box 与 <code>games:read</code> 读取游戏账号），粘贴到下面即可读取
            haneoka 上的 Box 与绑定的游戏账号资料。详见
            <a href="https://docs.haneoka.org/zh-cn/guides/team-data/" target="_blank" rel="noopener noreferrer">haneoka 开放平台文档</a>。
            令牌只保存在这台设备的浏览器里（本站服务器不保存），导入后可在「导入记录」里点「更新」快速刷新。
        </p>

        <div class="field-row">
            <BaseField
                label="haneoka API 令牌"
                hint="以 hnk_ 开头；需要 team:read（Box）与 games:read（游戏账号）权限"
            >
                <input
                    v-model="token"
                    type="password"
                    autocomplete="off"
                    spellcheck="false"
                    placeholder="hnk_…"
                    :disabled="busy"
                    @keydown.enter="loadForToken()"
                />
            </BaseField>
            <BaseButton :disabled="!token.trim() || busy" :loading="busy" @click="loadForToken()">读取 haneoka 数据</BaseButton>
        </div>

        <p v-if="error" class="error">{{ error }}</p>

        <!-- 一个令牌绑定多个游戏账号：先选一个再读 Box -->
        <div v-if="result && !result.account && result.accounts.length > 1" class="picker">
            <h4>选择要导入的游戏账号</h4>
            <p class="xs muted">这个 haneoka 账号绑定了多个游戏账号，请选择这次要导入的那一个：</p>
            <ul class="acc-list">
                <li v-for="acc in result.accounts" :key="`${acc.server}:${acc.playerUid}`" class="acc-item">
                    <div class="acc-main">
                        <b>{{ acc.displayName || acc.playerUid }}</b>
                        <span class="mono xs">{{ acc.playerUid }}</span>
                        <span class="chip">{{ SERVER_LABELS[acc.server] }}</span>
                        <span v-if="acc.rank !== null" class="xs muted">Rank {{ acc.rank }}</span>
                        <span v-if="acc.rating !== null" class="xs muted">Rating {{ acc.rating }}</span>
                    </div>
                    <BaseButton size="sm" :disabled="busy" @click="selectAccount(acc)">选择这个账号</BaseButton>
                </li>
            </ul>
        </div>

        <!-- 已选中账号并读到 Box：预览后进编辑器核对 -->
        <div v-if="parsed && result?.account && result.server" class="preview">
            <h4>读取结果（在下方编辑器里核对）</h4>
            <dl class="facts">
                <div><dt>游戏账号</dt><dd>{{ selectedAccountLabel }}</dd></div>
                <div><dt>服务器</dt><dd>{{ SERVER_LABELS[result.server] }}</dd></div>
                <div><dt>haneoka 账号</dt><dd>{{ profileLabel }}</dd></div>
                <div><dt>Box 版本</dt><dd class="mono">{{ parsed.revision }}</dd></div>
                <div><dt>成员卡</dt><dd>{{ parsed.draft.members.length }} 张</dd></div>
                <div><dt>留影卡</dt><dd>{{ parsed.draft.supports.length }} 张</dd></div>
                <div><dt>角色评级</dt><dd>{{ parsed.draft.characters.length }} 位</dd></div>
                <div><dt>乐队道具</dt><dd>{{ bandBuiltCount }} 件升过级</dd></div>
                <div v-if="tokenLabel"><dt>令牌</dt><dd>{{ tokenLabel }}</dd></div>
            </dl>

            <ul v-if="parsed.warnings.length" class="warns">
                <li v-for="(w, i) in parsed.warnings" :key="i">{{ w }}</li>
            </ul>

            <p class="xs muted">
                haneoka API 不提供歌曲成绩，导入后「歌曲完成状态」默认不公开；haneoka 的 team-data 只返回 Box 里参与组队的卡牌，
                被排除的卡不会包含在内。核对无误后点编辑器里的「创建记录」；令牌会保存在本机浏览器，
                之后可在「导入记录」里用「更新」按键刷新资料。
            </p>

            <AccountEditor
                :key="editorKey"
                :draft="parsed.draft"
                :server="result.server"
                :uid="result.account.playerUid"
                :package-id="HANEOKA_API_PACKAGE_ID"
                :lock-server="true"
                @saved="onSaved"
                @cancel="reset"
            />
        </div>
    </div>
</template>

<style scoped>
.haneoka-api { display: flex; flex-direction: column; gap: var(--space-3); }
.note { line-height: 1.7; }
.note code {
    background: var(--bg-elev-2);
    border-radius: var(--radius-sm);
    padding: 0 4px;
    font-size: var(--text-xs);
}
.note a { color: var(--accent-2); }

.field-row > :last-child { flex: 0 0 auto; min-width: 0; }

.error {
    font-size: var(--text-sm);
    color: var(--danger);
    background: var(--danger-soft);
    border-radius: var(--radius);
    padding: var(--space-2) var(--space-3);
}

.picker {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding: var(--space-3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-elev-2);
}
.picker h4 { font-size: var(--text-sm); }
.acc-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: var(--space-2); }
.acc-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    flex-wrap: wrap;
    padding: var(--space-2) var(--space-3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-elev-1);
}
.acc-main { display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap; }
.chip {
    font-size: var(--text-xs);
    color: var(--text-dim);
    background: var(--bg-elev-3);
    border-radius: var(--radius-pill);
    padding: 1px var(--space-2);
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
.warns {
    margin: 0;
    padding: var(--space-2) var(--space-3) var(--space-2) 2em;
    font-size: var(--text-xs);
    color: var(--warn);
    background: var(--warn-soft);
    border-radius: var(--radius);
}
</style>
