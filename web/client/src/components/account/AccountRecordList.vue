<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { downloadHaneokaJson, gameAccountApi } from '@/api/gameAccount';
import { apiErrorMessage } from '@/utils/errorState';
import { useToastStore } from '@/stores/toast';
import { useScrollLock } from '@/composables/useScrollLock';
import { copyText, downloadText } from '@/utils/download';
import { loadMasterBundle } from '@/accountPackage/master';
import {
    HANEOKA_API_PACKAGE_ID,
    fetchHaneokaData,
    parseHaneokaTeamData,
} from '@/accountPackage/haneokaApi';
import { clearHaneokaToken, getHaneokaToken, setHaneokaToken } from '@/accountPackage/haneokaToken';
import { draftCards, validateDraft } from '@/accountPackage/edit';
import {
    GAME_ACCOUNT_CATEGORIES,
    GAME_ACCOUNT_CATEGORY_LABELS,
    SERVER_LABELS,
    SERVER_LIST,
    type ServerKey,
    type GameAccountCategory,
    type GameAccountSummary,
} from '@/types/api';
import { formatDate } from '@/utils/format';
import BaseButton from '@/components/ui/BaseButton.vue';
import BaseSwitch from '@/components/ui/BaseSwitch.vue';
import BasePagination from '@/components/ui/BasePagination.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import AccountDataView from './AccountDataView.vue';
import AccountEditor from './AccountEditor.vue';

const props = defineProps<{ items: GameAccountSummary[]; boundId: number | null; loading?: boolean }>();

/**
 * 分页。
 *
 * 每条记录的明细里有成百上千张图（卡面/图标/封面），一屏铺开几条就会很卡，
 * 所以默认**一条记录一页**。想看快一点可以调成 3/5 条。
 */
const page = ref(1);
const pageSize = ref(1);
const paged = computed(() => props.items.slice((page.value - 1) * pageSize.value, page.value * pageSize.value));

// 记录被删掉/换服后条数会变，把页码夹回合法范围
watch(
    () => props.items.length,
    () => {
        const maxPage = Math.max(1, Math.ceil(props.items.length / pageSize.value));
        if (page.value > maxPage) page.value = maxPage;
    }
);
watch(pageSize, () => {
    page.value = 1;
});
const emit = defineEmits<{
    changed: [payload: { items: GameAccountSummary[]; boundId: number | null }];
    bindChanged: [];
    /** 服务器改过之后，外面展示的卡名/卡面要跟着重查 */
    serverChanged: [];
}>();

const toast = useToastStore();

/** haneoka API 记录每条的「新令牌」输入草稿（留空 = 用本机已储存的令牌） */
const haneokaTokenDrafts = reactive<Record<number, string>>({});
/** 本机是否存着这条记录的令牌（只用于输入框提示，不展示令牌本身） */
const haneokaHasStored = reactive<Record<number, boolean>>({});
watch(
    () => props.items,
    items => {
        for (const it of items) {
            if (it.packageId === HANEOKA_API_PACKAGE_ID) haneokaHasStored[it.id] = !!getHaneokaToken(it.id);
        }
    },
    { immediate: true }
);

// 账号编辑/绑定码浮层打开时锁住背景滚动（手机上滑动会把背后的列表一起滚走）
useScrollLock(() => !!editing.value || !!bindCodeFor.value);
const busyId = ref<number | null>(null);
const pendingDelete = ref<GameAccountSummary | null>(null);

/** 玩家 ID 的逐条草稿（保存按钮按"草稿与现值是否一致"禁用） */
const pidDrafts = reactive<Record<number, string>>({});
watch(
    () => props.items,
    items => {
        for (const it of items) if (pidDrafts[it.id] === undefined) pidDrafts[it.id] = it.playerId ?? '';
    },
    { immediate: true }
);

/**
 * 保存（或清空）这条账号包的玩家公开 ID。
 * 存档里读不到它（aid 是另一套），所以由用户自己填；bot 的「查玩家/b25/组卡/绑定」都靠它对上号。
 *
 * 只有带游戏账号身份的记录（gameUid 非空：存档包 / haneoka API）才给输入框，服务端同样会拒——手动/截图等来源
 * 没有可核对的账号身份，`value` 传空串用于清掉历史遗留的误填（撤回认领不伤人）。
 */
async function savePlayerId(item: GameAccountSummary, value?: string): Promise<void> {
    const next = (value ?? pidDrafts[item.id] ?? '').trim();
    if (next === (item.playerId ?? '')) return;
    busyId.value = item.id;
    try {
        const res = await gameAccountApi.patch(item.id, { playerId: next });
        replaceItem(res.account);
        if (pidDrafts[item.id] !== undefined) pidDrafts[item.id] = next;
        toast.success(next ? '玩家 ID 已保存' : '玩家 ID 已清除');
    } catch (e) {
        toast.error(apiErrorMessage(e, '保存失败'));
    } finally {
        busyId.value = null;
    }
}

/** bot 绑定码：生成后弹窗展示，用户发到 QQ 里兑换 */
const bindCodeFor = ref<{ item: GameAccountSummary; code: string; expiresAt: number } | null>(null);
async function makeBindCode(item: GameAccountSummary): Promise<void> {
    busyId.value = item.id;
    try {
        const res = await gameAccountApi.bindCode(item.id);
        bindCodeFor.value = { item, code: res.code, expiresAt: res.expiresAt };
    } catch (e) {
        toast.error(apiErrorMessage(e, '生成失败'));
    } finally {
        busyId.value = null;
    }
}
async function copyBindCode(): Promise<void> {
    const code = bindCodeFor.value?.code;
    if (!code) return;
    // 走共用件：失败会弹 prompt 让人手抄，而不是让用户以为"已复制"（以前这里静默吞掉）
    const ok = await copyText(code);
    if (ok) toast.success('已复制');
}

function replaceItem(updated: GameAccountSummary | null): void {
    if (!updated) return;
    const next = props.items.map(i => (i.id === updated.id ? updated : i));
    emit('changed', { items: next, boundId: props.boundId });
}

// ---------------------------------------------------------------- 编辑 / 导出

/** 正在编辑的记录（编辑器覆盖层）；保存后 replaceItem，明细靠 updatedAt 换 key 重拉 */
const editing = ref<GameAccountSummary | null>(null);

function onEdited(account: GameAccountSummary | null): void {
    replaceItem(account);
    editing.value = null;
}

/**
 * 用 haneoka API 刷新一条通过 haneoka API 导入的记录。
 *
 * 令牌优先用输入框里新填的；留空则用本机浏览器储存的上次令牌（haneokaToken.ts）。
 * 新令牌只有在校验通过、数据更新成功后才会覆盖已储存的令牌 —— 输错不会把原来能用的令牌顶掉。
 */
async function refreshHaneoka(item: GameAccountSummary): Promise<void> {
    if (busyId.value !== null) return;
    if (!item.gameUid) {
        toast.error('这条记录没有游戏账号 UID，无法从 haneoka 更新');
        return;
    }
    const typed = (haneokaTokenDrafts[item.id] ?? '').trim();
    const token = typed || getHaneokaToken(item.id);
    if (!token) {
        toast.error('本机没有储存这条记录的 haneoka 令牌，请先在输入框里粘贴令牌再点「更新」');
        return;
    }
    busyId.value = item.id;
    try {
        const bundle = await loadMasterBundle(item.server);
        const res = await fetchHaneokaData(token, { accountId: item.gameUid, server: item.server });
        if (!res.account || !res.box || !res.server) throw new Error('haneoka 没有返回这个游戏账号的 Box 数据');
        const next = parseHaneokaTeamData(res.box, {
            server: res.server,
            bundle,
            account: res.account,
            profile: res.profile,
        });
        if (next.revision === 0) throw new Error('haneoka 上这个服务器的 Box 还没有保存（revision 0），记录没有改动');
        const draft = next.draft;
        // haneoka 没记录 TGW / 昵称 / 玩家 ID 时保留记录里现有的值，不拿空值覆盖
        if (next.vipRank === null) draft.tgwCardRank = item.tgwCardRank;
        if (!draft.playerName) draft.playerName = item.playerName;
        if (!draft.playerId) draft.playerId = item.playerId ?? '';

        const issues = validateDraft(bundle, draft, { skipPlayerId: false });
        if (issues.length) {
            throw new Error(
                `更新后的数据没有通过校验：${issues[0]!.message}${issues.length > 1 ? `（还有 ${issues.length - 1} 处）` : ''}`
            );
        }
        const saved = await gameAccountApi.patch(item.id, {
            cards: draftCards(draft),
            // 只覆盖乐队道具：haneoka API 不提供一般道具库存，不传 items 保住记录里已有的库存
            items: { bandItems: draft.bandItems },
            playerName: draft.playerName,
            playerId: draft.playerId,
            tgwCardRank: draft.tgwCardRank,
        });
        if (typed) {
            setHaneokaToken(item.id, token);
            haneokaHasStored[item.id] = true;
        }
        haneokaTokenDrafts[item.id] = '';
        replaceItem(saved.account);
        toast.success(
            `已从 haneoka 更新：成员卡 ${draft.members.length} 张、留影卡 ${draft.supports.length} 张、角色 ${draft.characters.length} 位`
        );
    } catch (e) {
        toast.error(e instanceof Error ? e.message : '从 haneoka 更新失败');
    } finally {
        busyId.value = null;
    }
}

/** 导出成 haneoka 组队工具的卡库 JSON（服务端生成，客户端只负责存文件） */
async function exportHaneoka(item: GameAccountSummary): Promise<void> {
    busyId.value = item.id;
    try {
        const payload = await gameAccountApi.exportHaneoka(item.id);
        downloadHaneokaJson(payload);
        toast.success(`已导出 haneoka 卡库 JSON（${payload.server} 区）`);
    } catch (e) {
        toast.error(apiErrorMessage(e, '导出失败'));
    } finally {
        busyId.value = null;
    }
}

/** 导出成 StarMoe Box 的本地备份 JSON（`starmoe-{intl|jp}-{profileId}.json`），可在 StarMoe Box 里重新导入 */
async function exportStarmoeBox(item: GameAccountSummary): Promise<void> {
    busyId.value = item.id;
    try {
        const payload = await gameAccountApi.exportStarmoeBox(item.id);
        downloadText(payload.text, payload.fileName);
        toast.success(`已导出 StarMoe Box JSON（${payload.saveServer === 'jp' ? '日服' : '国际服'}）`);
    } catch (e) {
        toast.error(apiErrorMessage(e, '导出失败'));
    } finally {
        busyId.value = null;
    }
}

async function toggle(item: GameAccountSummary, category: GameAccountCategory, value: boolean): Promise<void> {
    // 改之前先动本地状态, 开关不会卡手; 失败再回滚
    const optimistic: GameAccountSummary = { ...item, visible: { ...item.visible, [category]: value } };
    replaceItem(optimistic);
    try {
        const res = await gameAccountApi.patch(item.id, { visibility: { [category]: value } });
        replaceItem(res.account);
    } catch (e) {
        replaceItem(item);
        toast.error(apiErrorMessage(e, '保存失败'));
    }
}

/**
 * 改这条记录的服务器。
 *
 * 存下来的明细是 master id + 数值，本身与服务器无关，所以换个服务器就能修好
 * 「导入时选错了服、卡名与卡面全查不到」的问题，不用重新导入。
 * 唯一会残留偏差的是 B25 里已解析的谱面等级，界面上会提示重新导入一次更准。
 */
async function changeServer(item: GameAccountSummary, server: ServerKey): Promise<void> {
    if (server === item.server) return;
    const optimistic = { ...item, server };
    replaceItem(optimistic);
    try {
        const res = await gameAccountApi.patch(item.id, { server });
        replaceItem(res.account);
        emit('serverChanged');
        if (res.merged) {
            // 同账号同服的另一条被并进来了（常见于「导入时认错服 → 改回正确服」）。
            // 列表少了一条（被并掉的那条可能正是界面上看不到的已删除记录），重新拉一次；
            // 绑定若原指在被并掉的那条上，也一并纠正。
            const fresh = await gameAccountApi.mine().catch(() => null);
            if (fresh) emit('changed', fresh);
            const label = res.merged.label ? `（备注「${res.merged.label}」）` : '';
            toast.success(`服务器已更新：同账号原在${SERVER_LABELS[res.merged.server]}的那条记录${label}已并入本条`);
        } else {
            // B25 里已经解析好的谱面等级是导入时按旧服务器算的，换服后可能对不上 —— 如实提一句
            toast.success('服务器已更新，卡名与卡面已按新服务器重新解析；B25 的谱面等级若要精确，重新导入一次');
        }
    } catch (e) {
        replaceItem(item);
        toast.error(apiErrorMessage(e, '修改失败'));
    }
}

async function bind(item: GameAccountSummary): Promise<void> {
    busyId.value = item.id;
    try {
        const res = await gameAccountApi.bind(item.id);
        emit('changed', { items: res.items, boundId: res.boundId });
        emit('bindChanged');
        toast.success('已绑定这个游戏账号');
    } catch (e) {
        toast.error(apiErrorMessage(e, '绑定失败'));
    } finally {
        busyId.value = null;
    }
}

async function unbind(): Promise<void> {
    busyId.value = -1;
    try {
        await gameAccountApi.unbind();
        emit('changed', { items: props.items, boundId: null });
        emit('bindChanged');
        toast.success('已解绑');
    } catch (e) {
        toast.error(apiErrorMessage(e, '解绑失败'));
    } finally {
        busyId.value = null;
    }
}

async function doDelete(): Promise<void> {
    const item = pendingDelete.value;
    if (!item) return;
    busyId.value = item.id;
    try {
        await gameAccountApi.remove(item.id);
        if (item.packageId === HANEOKA_API_PACKAGE_ID) clearHaneokaToken(item.id);
        const res = await gameAccountApi.mine();
        emit('changed', res);
        emit('bindChanged');
        toast.success('已删除该记录');
    } catch (e) {
        toast.error(apiErrorMessage(e, '删除失败'));
    } finally {
        busyId.value = null;
        pendingDelete.value = null;
    }
}
</script>

<template>
    <div class="list">
        <p v-if="loading" class="muted small">正在读取…</p>
        <p v-else-if="!items.length" class="muted small">
            还没有导入过账号包。导入后可以在这里管理多个账号的记录与公开范围。
        </p>

        <!-- v-if / v-else 与 v-for 不能落在同一个元素上(Vue 3 里 v-if 优先级更高), 所以包一层 template -->
        <template v-else>
        <div v-if="items.length > 1" class="list-head">
            <span class="xs muted">共 {{ items.length }} 条记录</span>
            <label class="xs muted">
                每页
                <select v-model.number="pageSize">
                    <option :value="1">1 条</option>
                    <option :value="3">3 条</option>
                    <option :value="5">5 条</option>
                </select>
            </label>
        </div>

        <!--
            展示格式与公开主页（UserProfileView）**保持一致**：同样的卡片、同样的头部、同样的
            AccountDataView 直接铺开。区别只在于这里每条记录多了一排管理控件（公开开关 / 绑定 / 删除）。
        -->
        <article v-for="item in paged" :key="item.id" class="card account-card">
            <header class="acc-head">
                <div class="who">
                    <b>{{ item.label || item.playerName || '（未命名）' }}</b>
                    <span v-if="item.id === boundId" class="chip bound-chip">已绑定</span>
                    <!-- 服务器可改：导入时选错服会让港澳台独有的卡查不到名字与卡面 -->
                    <select
                        class="chip server-select"
                        :value="item.server"
                        :disabled="busyId === item.id"
                        title="选错了服会导致部分卡查不到名字与卡面"
                        @change="changeServer(item, ($event.target as HTMLSelectElement).value as ServerKey)"
                    >
                        <option v-for="s in SERVER_LIST" :key="s" :value="s">{{ SERVER_LABELS[s] }}</option>
                    </select>
                </div>
                <div class="meta mono xs">
                    <template v-if="item.gameUid">UID {{ item.gameUid }} · </template>
                    更新于 {{ formatDate(item.updatedAt) }}
                </div>
            </header>

            <!-- 管理控件：公开主页没有这一块 -->
            <div class="controls">
                <div class="toggles">
                    <BaseSwitch
                        v-for="cat in GAME_ACCOUNT_CATEGORIES"
                        :key="cat"
                        :model-value="item.visible[cat]"
                        :label="GAME_ACCOUNT_CATEGORY_LABELS[cat]"
                        @update:model-value="v => toggle(item, cat, v)"
                    />
                </div>
                <div class="actions">
                    <BaseButton
                        v-if="item.id !== boundId"
                        size="sm"
                        :loading="busyId === item.id"
                        :disabled="!item.gameUid"
                        :title="item.gameUid ? '' : '这条记录没有游戏 UID（手动 / 截图等来源），绑不了号；要在 bot 里用这个账号，请导入一次账号包或 haneoka API 账号'"
                        @click="bind(item)"
                    >
                        绑定为我的游戏账号
                    </BaseButton>
                    <BaseButton v-else size="sm" variant="ghost" :loading="busyId === -1" @click="unbind">
                        解绑
                    </BaseButton>
                    <BaseButton size="sm" variant="ghost" :disabled="busyId === item.id" @click="editing = item">
                        编辑
                    </BaseButton>
                    <BaseButton
                        size="sm"
                        variant="ghost"
                        :disabled="busyId === item.id || !item.gameUid"
                        :title="item.gameUid ? '' : '「bot 绑定码」要按玩家 ID 对号，只有账号包导入的记录能签'"
                        @click="makeBindCode(item)"
                    >
                        bot 绑定码
                    </BaseButton>
                    <BaseButton
                        size="sm"
                        variant="ghost"
                        :disabled="busyId === item.id || !item.gameUid"
                        :title="item.gameUid ? '导出 StarMoe Box 可重新导入的本地备份 JSON（starmoe-{intl|jp}-{玩家ID}.json）' : '这条记录没有游戏账号 UID（手动 / 截图等来源），导不了 StarMoe Box 备份；请先导入一次账号包或 haneoka API 账号'"
                        @click="exportStarmoeBox(item)"
                    >
                        导出 StarMoe Box JSON
                    </BaseButton>
                    <BaseButton size="sm" variant="ghost" :disabled="busyId === item.id" @click="exportHaneoka(item)">
                        导出 haneoka JSON
                    </BaseButton>
                    <BaseButton size="sm" variant="ghost" :disabled="busyId === item.id" @click="pendingDelete = item">
                        删除
                    </BaseButton>
                </div>
            </div>

            <!-- 玩家 ID: bot 侧靠它把「查玩家 / b25 / 组卡 / 绑定」对上号; 存档里读不到, 由用户按账号填。
                 只有带游戏账号身份的记录（gameUid 非空：存档包 / haneoka API）能填: 手动 / 截图等来源没有可核对的账号身份,
                 放任填 ID 就会认领到别人的查档记录（服务端同样拦）。遗留的误填只留一个「清除」。 -->
            <div class="pid-row">
                <span class="xs muted">玩家 ID（bot 绑定与查档用）</span>
                <template v-if="item.gameUid">
                    <input
                        v-model="pidDrafts[item.id]"
                        class="pid-input mono"
                        inputmode="numeric"
                        placeholder="游戏内的公开 ID，例如 21991452251"
                        :disabled="busyId === item.id"
                        @keydown.enter="savePlayerId(item)"
                    />
                    <BaseButton
                        size="sm"
                        variant="ghost"
                        :disabled="busyId === item.id || (pidDrafts[item.id] ?? '').trim() === (item.playerId ?? '')"
                        @click="savePlayerId(item)"
                    >
                        保存
                    </BaseButton>
                </template>
                <template v-else>
                    <span class="xs mono muted">{{ item.playerId || '未填' }}</span>
                    <span class="xs muted">手动 / 截图等来源填不了 —— 没有可核对的游戏账号；要按玩家 ID 查档或绑到 QQ，请导入一次账号包或 haneoka API 账号</span>
                    <BaseButton
                        v-if="item.playerId"
                        size="sm"
                        variant="ghost"
                        :disabled="busyId === item.id"
                        title="清掉这条误填的玩家 ID（撤回认领，不会影响别人）"
                        @click="savePlayerId(item, '')"
                    >
                        清除
                    </BaseButton>
                </template>
            </div>

            <!-- haneoka API 记录的快捷更新：留空使用本机已储存的令牌，或输入新令牌覆盖已储存的令牌再更新 -->
            <div v-if="item.packageId === HANEOKA_API_PACKAGE_ID" class="haneoka-row">
                <span class="xs muted">haneoka API 更新</span>
                <input
                    v-model="haneokaTokenDrafts[item.id]"
                    class="pid-input mono"
                    type="password"
                    autocomplete="off"
                    spellcheck="false"
                    :placeholder="haneokaHasStored[item.id] ? '留空使用本机已储存的令牌，或输入新令牌' : '本机没有储存令牌，请粘贴新令牌（hnk_…）'"
                    :disabled="busyId === item.id"
                    @keydown.enter="refreshHaneoka(item)"
                />
                <BaseButton size="sm" :loading="busyId === item.id" :disabled="busyId === item.id" @click="refreshHaneoka(item)">
                    更新
                </BaseButton>
                <span class="xs muted">令牌只保存在本机浏览器，不上传本站服务器</span>
            </div>

            <!-- key 带上 updatedAt：编辑/换服后明细要整个重拉（AccountDataView 自己按实例缓存） -->
            <AccountDataView :key="`${item.id}:${item.updatedAt}`" :account="item" />
        </article>

        <BasePagination :page="page" :page-size="pageSize" :total="items.length" @update:page="page = $event" />
        </template>

        <!-- bot 绑定码: 一次性、15 分钟有效; 只证明归属, 不解锁群内展示的隐藏数据 -->
        <div v-if="bindCodeFor" class="code-overlay" @click.self="bindCodeFor = null">
            <div class="code-dialog">
                <h3 class="code-title">bot 绑定码 · {{ bindCodeFor.item.label || bindCodeFor.item.playerName }}</h3>
                <p class="code-value mono">{{ bindCodeFor.code }}</p>
                <p class="xs muted">
                    在 QQ 里发给机器人：<b class="mono">绑定 {{ bindCodeFor.code }}</b><br />
                    {{ formatDate(bindCodeFor.expiresAt) }} 前有效，只用一次；绑定只证明账号归属，群里的展示仍按上面的公开开关来。
                </p>
                <div class="code-actions">
                    <BaseButton size="sm" @click="copyBindCode">复制绑定码</BaseButton>
                    <BaseButton size="sm" variant="ghost" @click="bindCodeFor = null">关闭</BaseButton>
                </div>
            </div>
        </div>

        <!-- 编辑器覆盖层：卡库/道具/玩家信息的编辑都在这里做完 -->
        <div v-if="editing" class="editor-overlay" @click.self="editing = null">
            <div class="editor-dialog">
                <header class="editor-head">
                    <h3>编辑「{{ editing.label || editing.playerName || '未命名记录' }}」</h3>
                    <BaseButton size="sm" variant="ghost" @click="editing = null">关闭</BaseButton>
                </header>
                <div class="editor-scroll">
                    <AccountEditor :key="editing.id" :record="editing" @saved="onEdited" @cancel="editing = null" />
                </div>
            </div>
        </div>

        <ConfirmDialog
            :open="!!pendingDelete"
            title="删除导入记录"
            :message="`将删除「${pendingDelete?.label || pendingDelete?.playerName || '这条记录'}」的全部数据；如果它正是当前绑定的账号，绑定也会一并解除。重新导入即可恢复。`"
            confirm-text="确认删除"
            danger
            :loading="busyId === pendingDelete?.id"
            @confirm="doDelete"
            @cancel="pendingDelete = null"
        />
    </div>
</template>

<style scoped>
.list { display: flex; flex-direction: column; gap: var(--space-3); }

/* 卡片与头部布局跟公开主页的 .account-card / .acc-head 对齐，两边看起来是同一个东西 */
.account-card { display: flex; flex-direction: column; gap: var(--space-3); }
.acc-head {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: var(--space-3);
    flex-wrap: wrap;
}
.who { display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap; }
.chip {
    font-size: var(--text-xs);
    color: var(--text-dim);
    background: var(--bg-elev-3);
    border-radius: var(--radius-pill);
    padding: 1px var(--space-2);
}
.bound-chip { color: var(--accent); background: var(--accent-soft); }
.meta { color: var(--text-mute); }

/* 服务器选择器做成 chip 的样子，和公开主页那个只读 chip 视觉一致 */
.server-select {
    height: 20px;
    font-family: inherit;
    border: 1px solid var(--border);
    cursor: pointer;
}
.server-select:focus { outline: none; border-color: var(--accent); }

/* 玩家 ID 行: 输入框 + 保存 */
.pid-row { display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap; }
.haneoka-row { display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap; }
.haneoka-row .pid-input { min-width: 240px; }
.pid-input {
    flex: 1;
    min-width: 200px;
    height: 28px;
    padding: 0 var(--space-3);
    font-size: var(--text-sm);
    color: var(--text);
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
}
.pid-input:focus { outline: none; border-color: var(--accent); }

/* 编辑器覆盖层：内容高、占满屏，里面自己滚 */
.editor-overlay {
    position: fixed;
    inset: 0;
    z-index: 55;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: var(--space-4);
    background: rgba(8, 10, 20, 0.55);
}
.editor-dialog {
    width: min(1000px, 100%);
    max-height: 92vh;
    max-height: 92dvh;
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding: var(--space-4);
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-lg);
}
.editor-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); }
.editor-head h3 { font-size: var(--text-lg); }
.editor-scroll { overflow-y: auto; padding-right: var(--space-1); }

/* bot 绑定码弹窗 */
.code-overlay {
    position: fixed;
    inset: 0;
    z-index: 50;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: var(--space-4);
    background: rgba(8, 10, 20, 0.55);
}
.code-dialog {
    width: min(420px, 100%);
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
    padding: var(--space-5);
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-lg);
}
.code-title { font-size: var(--text-lg); }
.code-value {
    font-size: 28px;
    letter-spacing: 4px;
    text-align: center;
    color: var(--accent);
    background: var(--accent-soft);
    border-radius: var(--radius);
    padding: var(--space-3);
    user-select: all;
}
.code-actions { display: flex; justify-content: flex-end; gap: var(--space-2); }

/* 管理控件（公开主页没有这一块）与下面的数据之间用一条分隔线断开 */
.controls {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    flex-wrap: wrap;
    padding-bottom: var(--space-3);
    border-bottom: 1px solid var(--border);
}
.toggles { display: flex; flex-wrap: wrap; gap: var(--space-4); }
.actions { display: flex; gap: var(--space-2); flex-wrap: wrap; }

.list-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); }
.list-head select {
    height: 22px;
    font-size: var(--text-xs);
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text);
    margin-left: var(--space-1);
}
</style>
