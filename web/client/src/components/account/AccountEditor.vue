<script setup lang="ts">
import { computed, onMounted, reactive, ref, shallowRef, watch } from 'vue';
import { gameAccountApi } from '@/api/gameAccount';
import { apiErrorMessage } from '@/utils/errorState';
import { useToastStore } from '@/stores/toast';
import {
    SERVER_LABELS,
    SERVER_LIST,
    type CharacterEntry,
    type GameAccountCardsData,
    type GameAccountItemsData,
    type GameAccountSummary,
    type MemberCardEntry,
    type ServerKey,
    type SupportCardEntry,
} from '@/types/api';
import { loadMasterBundle, text } from '@/accountPackage/master';
import { masterLookups, type MasterLookups } from '@/accountPackage/analyze';
import { bandSmallIconUrl, cardThumbUrl, characterIconUrl, supportThumbUrl } from '@/accountPackage/assets';
import {
    BAND_ITEM_LEVEL_CAP,
    MAX_CHARACTER_RANK,
    bandItemLevelCap,
    draftCards,
    draftItems,
    emptyDraft,
    maxCharacterRank,
    memberCap,
    newMemberEntry,
    newSupportEntry,
    supportLevelCap,
    validateDraft,
    type AccountDraft,
    type DraftFlags,
} from '@/accountPackage/edit';
import { RARITY_OPTIONS, rarityLabel, rarityTone } from '@/accountPackage/labels';
import type { MasterBundle } from '@/accountPackage/types';
import BaseButton from '@/components/ui/BaseButton.vue';
import BaseField from '@/components/ui/BaseField.vue';
import BaseSwitch from '@/components/ui/BaseSwitch.vue';
import StateBlock from '@/components/ui/StateBlock.vue';
import EditorCardPicker from './EditorCardPicker.vue';

/**
 * 卡库编辑器 —— 几个入口共用：
 *  1. 手动添加（新建一条记录）
 *  2. 截图识别的校对
 *  3. haneoka API 导入的校对
 *  4. 编辑已有的导入记录
 *
 * 所有数值在**前端先按主数据校验一遍**（即时反馈），服务端保存时还会严格再校验一遍。
 * 主数据（bundle）与组卡器同一套：shallowRef 持有、只读，绝不进深代理。
 *
 * 已知口径（都写在区块提示里，用户看得到）：
 *  - 每一类里同一张卡只能有一条记录；
 *  - 等级不能超过这张卡自身的上限（按特训/限界突破决定）；
 *  - 没填的角色在组卡时按 0 级算 —— 填多少得多少。
 */

const props = defineProps<{
    /** 编辑已有记录（给了它就不再需要 draft / server） */
    record?: GameAccountSummary | null;
    /** 新记录的初始草稿（截图识别 / haneoka API / 存档预填） */
    draft?: AccountDraft | null;
    /** 新记录没给草稿时用的服务器 */
    server?: ServerKey;
    /** 低置信 / 多图冲突的字段标记（截图识别会带） */
    flags?: DraftFlags | null;
    /** 新建记录的游戏账号 UID（haneoka API 导入带已绑定的游戏账号；普通来源为 null） */
    uid?: string | null;
    /** 新建记录写入的来源包名（haneoka API 用 `haneoka-api`；普通来源为空） */
    packageId?: string;
    /** 锁定服务器（haneoka API 的服务器由游戏账号地区决定，编辑器里不让再改） */
    lockServer?: boolean;
}>();

const emit = defineEmits<{ saved: [account: GameAccountSummary | null]; cancel: [] }>();

const toast = useToastStore();

const bundle = shallowRef<MasterBundle | null>(null);
const lookups = shallowRef<MasterLookups | null>(null);
const form = ref<AccountDraft | null>(null);
const loading = ref(true);
const loadError = ref<string | null>(null);
const saving = ref(false);
const saveError = ref<string | null>(null);
const flags = computed<DraftFlags>(() => props.flags ?? {});

const isEdit = computed(() => !!props.record);

/**
 * 玩家 ID 只对**有可核对游戏账号**的记录开放：已有的记录看 gameUid，
 * 新建时看 uid（haneoka API 游戏账号导入会带 UID）；手动 / 截图等没有账号身份，
 * 新建时也不给填（服务端同样会拒）。
 */
const canEditPlayerId = computed(() => (props.record ? !!props.record.gameUid : !!props.uid));

// ---------------------------------------------------------------- 载入

async function init(): Promise<void> {
    loading.value = true;
    loadError.value = null;
    try {
        const record = props.record ?? null;
        const server: ServerKey = record ? record.server : props.draft?.server ?? props.server ?? 'tw';
        const b = await loadMasterBundle(server);
        bundle.value = b;
        lookups.value = masterLookups(b);

        if (record) {
            // 明细按类别拉（主人视角不受可见性开关限制）；没有明细的类别回 null
            const [cardsRes, itemsRes] = await Promise.all([
                gameAccountApi.detail(record.id, 'cards'),
                gameAccountApi.detail(record.id, 'items'),
            ]);
            const cards = (cardsRes.data ?? null) as GameAccountCardsData | null;
            const items = (itemsRes.data ?? null) as GameAccountItemsData | null;
            const knownBand = new Set(b.bandItems.map(([id]) => id));
            form.value = {
                playerName: record.playerName ?? '',
                playerId: record.playerId ?? '',
                tgwCardRank: record.tgwCardRank || 1,
                label: record.label ?? '',
                server: record.server,
                visibility: { ...record.visible },
                members: (cards?.members ?? []).map(m => [...m] as MemberCardEntry),
                supports: (cards?.supports ?? []).map(s => [...s] as SupportCardEntry),
                characters: (cards?.characters ?? []).map(c => [...c] as CharacterEntry),
                // 主数据全量表 + 库里多出来的（游戏数据刚更新时可能有）都保留
                bandItems: [
                    ...b.bandItems.map(([id]) => {
                        const hit = (items?.bandItems ?? []).find(([bid]) => bid === id);
                        return [id, hit ? hit[1] : 0] as [number, number];
                    }),
                    ...(items?.bandItems ?? []).filter(([id]) => !knownBand.has(id)),
                ],
                items: (items?.items ?? []).map(([id, n]) => [id, n]),
            };
        } else if (props.draft) {
            // 深拷贝一份：编辑器直接改草稿内容，不能回头污染调用方的对象
            form.value = {
                ...props.draft,
                visibility: { ...props.draft.visibility },
                members: props.draft.members.map(m => [...m]),
                supports: props.draft.supports.map(s => [...s]),
                characters: props.draft.characters.map(c => [...c]),
                bandItems: props.draft.bandItems.map(([id, lv]) => [id, lv]),
                items: props.draft.items.map(([id, n]) => [id, n]),
            };
        } else {
            form.value = emptyDraft(b, props.server ?? 'tw');
        }
    } catch (e) {
        loadError.value = apiErrorMessage(e, '游戏数据加载失败，请刷新重试');
    } finally {
        loading.value = false;
    }
}

onMounted(init);

/** 新建模式切服务器：主数据要换一份（卡名/上限按服不同），已有行保留、由校验标出对不上的 */
async function changeServer(next: ServerKey): Promise<void> {
    if (!form.value || next === form.value.server) return;
    form.value.server = next;
    loading.value = true;
    try {
        const b = await loadMasterBundle(next);
        bundle.value = b;
        lookups.value = masterLookups(b);
    } catch {
        toast.error('游戏数据加载失败，请稍后再试');
    } finally {
        loading.value = false;
    }
}

// ---------------------------------------------------------------- 校验

const issues = computed(() =>
    bundle.value && form.value ? validateDraft(bundle.value, form.value, { skipPlayerId: !canEditPlayerId.value }) : []
);
const generalIssues = computed(() => issues.value.filter(i => !i.key));
const hasIssues = computed(() => issues.value.length > 0);

/** 某一行的问题（取第一条，够提示用了） */
function rowIssue(key: string): string | null {
    return issues.value.find(i => i.key === key)?.message ?? null;
}

/** 截图识别低置信/冲突字段的高亮 */
function flagClass(key: string): string {
    const f = flags.value[key];
    return f ? `flagged flag-${f}` : '';
}
function flagTitle(key: string): string | undefined {
    const f = flags.value[key];
    if (!f) return undefined;
    if (f === 'conflict') return '多张截图里这个值不一样，请核对';
    if (f === 'inferred') return '按等级推定的最低值（不一定是实际养成），请核对';
    return '识别把握不大（或没读出来，填了兜底值），请核对';
}

// ---------------------------------------------------------------- 选择 + 批量

const selected = reactive(new Set<string>());
function toggleSelect(key: string, on: boolean): void {
    if (on) selected.add(key);
    else selected.delete(key);
}
function clearSelection(): void {
    selected.clear();
}
const seenIds = computed(() => ({
    members: new Set(form.value?.members.map(m => m[0]) ?? []),
    supports: new Set(form.value?.supports.map(s => s[0]) ?? []),
    characters: new Set(form.value?.characters.map(c => c[0]) ?? []),
}));

/** 各区块的选中数（批量栏只在**本区块**有选中时出现，别串区） */
const selMembers = computed(() => (form.value?.members ?? []).filter(m => selected.has(`member:${m[0]}`)).length);
const selSupports = computed(() => (form.value?.supports ?? []).filter(s => selected.has(`support:${s[0]}`)).length);
const selCharacters = computed(() => (form.value?.characters ?? []).filter(c => selected.has(`character:${c[0]}`)).length);
const selBandItems = computed(() => (form.value?.bandItems ?? []).filter(b => selected.has(`bandItem:${b[0]}`)).length);

// ---------------------------------------------------------------- 各区显示筛选 + 「全选当前显示」

/**
 * 四个数据区各自带一套轻量筛选；**「全选」只作用于当前显示（筛选后）的行** ——
 * 选完直接落到选中集合上，再走各区已有的批量操作。
 */
const filterMember = reactive({ q: '', rarity: 0, band: 0, character: 0, cardType: 0 });
const filterSupport = reactive({ q: '', rarity: 0, band: 0, character: 0, cardType: 0 });
const filterRole = reactive({ q: '', band: 0 });
const filterBandItem = reactive({ band: 0 });

const RARITY_FILTERS: Array<{ value: number; label: string }> = [
    { value: 0, label: '全部稀有度' },
    ...RARITY_OPTIONS,
];
const TYPE_FILTERS: Array<{ value: number; label: string }> = [
    { value: 0, label: '全部属性' },
    { value: 1, label: '红' },
    { value: 2, label: '蓝' },
    { value: 3, label: '绿' },
    { value: 4, label: '黄' },
    { value: 5, label: '紫' },
];

const bandOptions = computed(() => (bundle.value?.bands ?? []).map(b => ({ value: b[0], label: text(bundle.value!, b[1]) })));
/** 角色下拉跟着乐团筛：选了团只列该团角色 */
function roleOptionsInBand(band: number): Array<{ value: number; label: string }> {
    return (bundle.value?.chars ?? [])
        .filter(c => band === 0 || c[2] === band)
        .map(c => ({ value: c[0], label: text(bundle.value!, c[1]) }));
}

const cardMeta = computed(() =>
    new Map((bundle.value?.mcards ?? []).map(c => [c[0], { rarity: c[5], cardType: c[6], characterIds: [c[4]] as number[] }]))
);
const supportMeta = computed(() =>
    new Map((bundle.value?.scards ?? []).map(c => [c[0], { rarity: c[3], cardType: c[4], characterIds: (c[10] ?? []) as number[] }]))
);

function matchesCardFilters(
    name: string,
    id: number,
    meta: { rarity: number; cardType: number; characterIds: number[] } | undefined,
    f: { q: string; rarity: number; band: number; character: number; cardType: number }
): boolean {
    // 主数据里没有的卡不参与筛选（否则会从列表里消失，无法删除）
    if (!meta) return true;
    if (f.rarity && meta.rarity !== f.rarity) return false;
    if (f.cardType && meta.cardType !== f.cardType) return false;
    if (f.character && !meta.characterIds.includes(f.character)) return false;
    if (f.band) {
        const lk = lookups.value;
        if (!lk || !meta.characterIds.some(cid => lk.characterBandId(cid) === f.band)) return false;
    }
    const q = f.q.trim().toLowerCase();
    if (q && !(name.toLowerCase().includes(q) || String(id).includes(q))) return false;
    return true;
}

const filteredMembers = computed(() =>
    (form.value?.members ?? []).filter(([id]) =>
        matchesCardFilters(
            `${lookups.value?.cardName(id) ?? ''} ${lookups.value?.cardCharacter(id) ?? ''}`,
            id,
            cardMeta.value.get(id),
            filterMember
        )
    )
);
const filteredSupports = computed(() =>
    (form.value?.supports ?? []).filter(([id]) =>
        matchesCardFilters(
            `${lookups.value?.supportName(id) ?? ''} ${lookups.value?.supportCharacters(id) ?? ''}`,
            id,
            supportMeta.value.get(id),
            filterSupport
        )
    )
);
const filteredRoles = computed(() => {
    const q = filterRole.q.trim().toLowerCase();
    return (form.value?.characters ?? []).filter(([id]) => {
        if (filterRole.band && (lookups.value?.characterBandId(id) ?? 0) !== filterRole.band) return false;
        if (q) {
            const name = lookups.value?.characterName(id) ?? '';
            if (!name.toLowerCase().includes(q) && !String(id).includes(q)) return false;
        }
        return true;
    });
});
const filteredBandItems = computed(() =>
    (form.value?.bandItems ?? []).filter(([id]) => filterBandItem.band === 0 || (lookups.value?.bandItemBandId(id) ?? 0) === filterBandItem.band)
);

/** 全选/取消全选「当前显示」：全都选上了就整体取消，否则并入选择 */
function toggleAllVisible(keys: string[]): void {
    if (!keys.length) return;
    const all = keys.every(k => selected.has(k));
    for (const k of keys) {
        if (all) selected.delete(k);
        else selected.add(k);
    }
}
const visibleMemberKeys = computed(() => filteredMembers.value.map(([id]) => `member:${id}`));
const visibleSupportKeys = computed(() => filteredSupports.value.map(([id]) => `support:${id}`));
const visibleRoleKeys = computed(() => filteredRoles.value.map(([id]) => `character:${id}`));
const visibleBandItemKeys = computed(() => filteredBandItems.value.map(([id]) => `bandItem:${id}`));

// 换乐团后把不再适用的角色筛选清掉
watch(() => filterMember.band, () => {
    if (filterMember.character && !roleOptionsInBand(filterMember.band).some(c => c.value === filterMember.character)) filterMember.character = 0;
});
watch(() => filterSupport.band, () => {
    if (filterSupport.character && !roleOptionsInBand(filterSupport.band).some(c => c.value === filterSupport.character)) filterSupport.character = 0;
});

const picker = ref<'members' | 'supports' | 'characters' | null>(null);
/** 弹层回调：成员/留影是多选（一次推一批），角色是单选 */
function onPick(ids: number[]): void {
    if (!form.value || !picker.value) return;
    const target = picker.value;
    for (const id of ids) {
        if (target === 'members') {
            if (!form.value.members.some(m => m[0] === id)) form.value.members.push(newMemberEntry(id));
        } else if (target === 'supports') {
            if (!form.value.supports.some(s => s[0] === id)) form.value.supports.push(newSupportEntry(id));
        } else if (!form.value.characters.some(c => c[0] === id)) {
            form.value.characters.push([id, 1]);
        }
    }
    picker.value = null;
}

function removeMember(cardId: number): void {
    if (!form.value) return;
    form.value.members = form.value.members.filter(m => m[0] !== cardId);
    selected.delete(`member:${cardId}`);
}
function removeSupport(cardId: number): void {
    if (!form.value) return;
    form.value.supports = form.value.supports.filter(s => s[0] !== cardId);
    selected.delete(`support:${cardId}`);
}
function removeCharacter(charId: number): void {
    if (!form.value) return;
    form.value.characters = form.value.characters.filter(c => c[0] !== charId);
    selected.delete(`character:${charId}`);
}

/** 批量输入框：空串 = 该项不动 */
const bulkMember = reactive({ level: '', training: '', awakening: '', liveSkill: '', gekisoSkill: '' });
const bulkSupport = reactive({ level: '', limitBreak: '' });
const bulkCharacter = reactive({ rank: '' });
const bulkBand = reactive({ level: '' });

function intOrNull(s: string): number | null {
    const t = s.trim();
    if (!t) return null;
    const n = Number(t);
    return Number.isFinite(n) ? Math.trunc(n) : null;
}

function applyMemberBulk(): void {
    if (!form.value || !bundle.value) return;
    const t = intOrNull(bulkMember.training);
    const a = intOrNull(bulkMember.awakening);
    const ls = intOrNull(bulkMember.liveSkill);
    const gs = intOrNull(bulkMember.gekisoSkill);
    const lv = intOrNull(bulkMember.level);
    let clamped = 0;
    for (const m of form.value.members) {
        if (!selected.has(`member:${m[0]}`)) continue;
        if (t !== null) m[2] = Math.min(4, Math.max(0, t));
        if (a !== null) m[3] = Math.min(4, Math.max(0, a));
        if (ls !== null) m[4] = Math.min(5, Math.max(1, ls));
        if (gs !== null) m[5] = Math.min(5, Math.max(1, gs));
        if (lv !== null) {
            const cap = memberCap(bundle.value, m[0], m[2]);
            const next = cap > 0 ? Math.min(lv, cap) : lv;
            if (next !== lv) clamped += 1;
            m[1] = Math.max(1, next);
        }
    }
    if (clamped) toast.warn(`${clamped} 张卡因自身等级上限被调低，请核对`);
}
function fullLevelMembers(): void {
    if (!form.value || !bundle.value) return;
    for (const m of form.value.members) {
        if (!selected.has(`member:${m[0]}`)) continue;
        const cap = memberCap(bundle.value, m[0], m[2]);
        if (cap > 0) m[1] = cap;
    }
}

function applySupportBulk(): void {
    if (!form.value || !bundle.value) return;
    const lb = intOrNull(bulkSupport.limitBreak);
    const lv = intOrNull(bulkSupport.level);
    let clamped = 0;
    for (const s of form.value.supports) {
        if (!selected.has(`support:${s[0]}`)) continue;
        if (lb !== null) s[2] = Math.min(4, Math.max(0, lb));
        if (lv !== null) {
            const cap = supportLevelCap(bundle.value, s[0], s[2]);
            const next = cap > 0 ? Math.min(lv, cap) : lv;
            if (next !== lv) clamped += 1;
            s[1] = Math.max(1, next);
        }
    }
    if (clamped) toast.warn(`${clamped} 张留影卡因自身等级上限被调低，请核对`);
}
function fullLevelSupports(): void {
    if (!form.value || !bundle.value) return;
    for (const s of form.value.supports) {
        if (!selected.has(`support:${s[0]}`)) continue;
        const cap = supportLevelCap(bundle.value, s[0], s[2]);
        if (cap > 0) s[1] = cap;
    }
}

function applyCharacterBulk(): void {
    if (!form.value || !bundle.value) return;
    const rank = intOrNull(bulkCharacter.rank);
    if (rank === null) return;
    const max = maxCharacterRank(bundle.value);
    for (const c of form.value.characters) {
        if (!selected.has(`character:${c[0]}`)) continue;
        c[1] = Math.min(max, Math.max(1, rank));
    }
}

function applyBandBulk(): void {
    if (!form.value || !bundle.value) return;
    const level = intOrNull(bulkBand.level);
    if (level === null) return;
    let clamped = 0;
    for (const row of form.value.bandItems) {
        if (!selected.has(`bandItem:${row[0]}`)) continue;
        const cap = bandItemLevelCap(bundle.value, row[0]);
        const next = Math.min(level, cap);
        if (next !== level) clamped += 1;
        row[1] = Math.max(0, next);
    }
    if (clamped) toast.warn(`${clamped} 件道具因自身等级上限被调低，请核对`);
}
function fullLevelBands(): void {
    if (!form.value || !bundle.value) return;
    for (const row of form.value.bandItems) {
        if (!selected.has(`bandItem:${row[0]}`)) continue;
        row[1] = bandItemLevelCap(bundle.value, row[0]);
    }
}

// ---------------------------------------------------------------- 保存

async function save(): Promise<void> {
    const f = form.value;
    const b = bundle.value;
    if (!f || !b || saving.value) return;
    if (hasIssues.value) {
        saveError.value = `还有 ${issues.value.length} 处需要修改（见下方标红的行）`;
        return;
    }
    saving.value = true;
    saveError.value = null;
    try {
        const playerName = f.playerName.trim();
        const playerId = f.playerId.trim();
        const label = f.label.trim();
        if (props.record) {
            const res = await gameAccountApi.patch(props.record.id, {
                cards: draftCards(f),
                items: draftItems(f),
                playerName,
                // 玩家 ID 只随账号包记录提交：其它来源服务端会拒，不带也就不会把历史遗留的误填再提交一遍
                ...(canEditPlayerId.value ? { playerId } : {}),
                label,
                tgwCardRank: f.tgwCardRank,
                visibility: { ...f.visibility },
            });
            toast.success('已保存');
            emit('saved', res.account);
        } else {
            const res = await gameAccountApi.create({
                player: {
                    name: playerName,
                    uid: props.uid ?? null,
                    packageId: props.packageId ?? '',
                    server: f.server,
                    masterVersion: b.v,
                    tgwCardRank: f.tgwCardRank,
                },
                cards: draftCards(f),
                items: draftItems(f),
                songs: { results: [], b25: { top: [], totalRating: 0 } },
                ...(props.uid ? { playerId } : {}),
                ...(label ? { label } : {}),
                visibility: { ...f.visibility },
                // 编辑器里手改的数据走与 PATCH 相同的严格校验（存档导入路径不经过这里）
                strict: true,
            });
            toast.success(res.created ? '已创建账号包记录' : '账号包已更新');
            emit('saved', res.account);
        }
    } catch (e) {
        saveError.value = apiErrorMessage(e, '保存失败');
    } finally {
        saving.value = false;
    }
}

// ---------------------------------------------------------------- 展示辅助

const memberCapHint = (cardId: number, training: number): string => {
    const cap = bundle.value ? memberCap(bundle.value, cardId, training) : 0;
    return cap > 0 ? `上限 ${cap}` : '';
};
const supportCapHint = (cardId: number, limitBreak: number): string => {
    const cap = bundle.value ? supportLevelCap(bundle.value, cardId, limitBreak) : 0;
    return cap > 0 ? `上限 ${cap}` : '';
};
const charRankMax = computed(() => (bundle.value ? maxCharacterRank(bundle.value) : MAX_CHARACTER_RANK));
const bandItemCap = (id: number): number => (bundle.value ? bandItemLevelCap(bundle.value, id) : BAND_ITEM_LEVEL_CAP);

const memberKey = (cardId: number): string => `member:${cardId}`;
</script>

<template>
    <div class="editor">
        <StateBlock v-if="loading" state="loading" title="正在准备编辑器…" />
        <StateBlock v-else-if="loadError" state="error" :description="loadError" retryable @retry="init" />

        <template v-else-if="form && bundle">
            <!-- 问题汇总：逐条列出，比只给一个数字好排查 -->
            <div v-if="hasIssues || saveError" class="issues" role="alert">
                <p v-if="saveError" class="issue-title">{{ saveError }}</p>
                <template v-else>
                    <p class="issue-title">还有 {{ issues.length }} 处需要修改：</p>
                    <ul>
                        <li v-for="(iss, i) in issues.slice(0, 8)" :key="i">{{ iss.message }}</li>
                        <li v-if="issues.length > 8">……还有 {{ issues.length - 8 }} 条</li>
                    </ul>
                </template>
            </div>

            <!-- 玩家信息 -->
            <section class="block">
                <h4>玩家信息</h4>
                <div class="field-grid">
                    <BaseField v-if="!isEdit && !lockServer" label="所属服务器" hint="卡名/卡面/等级上限都按它查；选错了部分卡会标红">
                        <select :value="form.server" :disabled="saving" @change="changeServer(($event.target as HTMLSelectElement).value as ServerKey)">
                            <option v-for="s in SERVER_LIST" :key="s" :value="s">{{ SERVER_LABELS[s] }}</option>
                        </select>
                    </BaseField>
                    <BaseField v-else-if="!isEdit && lockServer" label="所属服务器" hint="由 haneoka 游戏账号的地区自动识别">
                        <input :value="SERVER_LABELS[form.server]" type="text" disabled />
                    </BaseField>
                    <BaseField label="游戏昵称" hint="可以留空；公开主页与 bot 侧会显示它">
                        <input v-model="form.playerName" type="text" maxlength="64" placeholder="游戏里的名字" />
                    </BaseField>
                    <BaseField
                        v-if="canEditPlayerId"
                        label="玩家 ID"
                        hint="游戏里的公开 ID（1~15 位数字）；bot 绑定与查档用"
                    >
                        <input v-model="form.playerId" type="text" inputmode="numeric" maxlength="15" placeholder="例如 21991452251" />
                    </BaseField>
                    <!-- 手动 / 截图等没有可核对的游戏账号：填了也无处可存（服务端会拒） -->
                    <BaseField
                        v-else
                        label="玩家 ID"
                        hint="只有带游戏账号的来源（存档包 / haneoka API）能填；手动 / 截图等来源没有可核对的账号身份。要按玩家 ID 查档或绑到 QQ，请导入一次账号包"
                    >
                        <input :value="form.playerId || '未填'" type="text" disabled />
                    </BaseField>
                    <BaseField label="T.G.W CARD 等级" :hint="`1~21；1 = 没订阅、没有加成`">
                        <input v-model.number="form.tgwCardRank" type="number" min="1" max="21" step="1" />
                    </BaseField>
                    <BaseField label="备注名" hint="只给自己看，用来区分多个账号（≤32 字）">
                        <input v-model="form.label" type="text" maxlength="32" placeholder="主号 / 小号" />
                    </BaseField>
                </div>
                <div class="shop-row">
                    <span class="xs muted">公开范围（关掉的类别在公开主页与 bot 侧都看不到）：</span>
                    <BaseSwitch v-model="form.visibility.cards" label="卡库" />
                    <BaseSwitch v-model="form.visibility.items" label="道具" />
                    <BaseSwitch v-model="form.visibility.songs" label="歌曲完成状态" />
                    <span class="xs muted">手动/截图/haneoka API 来源没有成绩数据，歌曲默认关闭即可</span>
                </div>
            </section>

            <!-- 成员卡 -->
            <section class="block">
                <header class="block-head">
                    <h4>成员卡 <span class="xs muted">{{ form.members.length }} 张 · 同一张卡只能有一条</span></h4>
                    <BaseButton size="sm" @click="picker = 'members'">添加成员卡</BaseButton>
                </header>

                <div class="filters xs">
                    <input v-model="filterMember.q" class="q" type="search" placeholder="搜卡名、角色或 id" />
                    <select v-model.number="filterMember.rarity"><option v-for="r in RARITY_FILTERS" :key="r.value" :value="r.value">{{ r.label }}</option></select>
                    <select v-model.number="filterMember.band"><option :value="0">全部乐团</option><option v-for="b in bandOptions" :key="b.value" :value="b.value">{{ b.label }}</option></select>
                    <select v-model.number="filterMember.character"><option :value="0">全部角色</option><option v-for="c in roleOptionsInBand(filterMember.band)" :key="c.value" :value="c.value">{{ c.label }}</option></select>
                    <select v-model.number="filterMember.cardType"><option v-for="t in TYPE_FILTERS" :key="t.value" :value="t.value">{{ t.label }}</option></select>
                    <span class="muted">显示 {{ filteredMembers.length }}/{{ form.members.length }}</span>
                    <BaseButton size="sm" variant="ghost" :disabled="!filteredMembers.length" @click="toggleAllVisible(visibleMemberKeys)">全选当前显示</BaseButton>
                </div>

                <div v-if="selMembers" class="bulk">
                    <span class="xs muted">已选 {{ selMembers }} 张：</span>
                    <label class="xs">等级 <input v-model="bulkMember.level" type="number" min="1" class="tiny" placeholder="—" /></label>
                    <label class="xs">特训
                        <select v-model="bulkMember.training" class="tiny">
                            <option value="">—</option><option v-for="n in 5" :key="n" :value="String(n - 1)">{{ n - 1 }}</option>
                        </select>
                    </label>
                    <label class="xs">觉醒
                        <select v-model="bulkMember.awakening" class="tiny">
                            <option value="">—</option><option v-for="n in 5" :key="n" :value="String(n - 1)">{{ n }}</option>
                        </select>
                    </label>
                    <label class="xs">Live 技能
                        <select v-model="bulkMember.liveSkill" class="tiny">
                            <option value="">—</option><option v-for="n in 5" :key="n" :value="String(n)">{{ n }}</option>
                        </select>
                    </label>
                    <label class="xs">演出技能
                        <select v-model="bulkMember.gekisoSkill" class="tiny">
                            <option value="">—</option><option v-for="n in 5" :key="n" :value="String(n)">{{ n }}</option>
                        </select>
                    </label>
                    <BaseButton size="sm" variant="ghost" @click="applyMemberBulk">应用</BaseButton>
                    <BaseButton size="sm" variant="ghost" @click="fullLevelMembers">批量满级</BaseButton>
                    <BaseButton size="sm" variant="ghost" @click="clearSelection">清空选择</BaseButton>
                </div>

                <p v-if="!form.members.length" class="muted small">
                    还没有成员卡。点「添加成员卡」从卡库里选，或改用截图识别 / haneoka API 导入。
                </p>
                <p v-else-if="!filteredMembers.length" class="muted small">当前筛选没有匹配的成员卡。</p>
                <div v-else class="rows">
                    <div
                        v-for="m in filteredMembers"
                        :key="m[0]"
                        class="row"
                        :class="{ bad: !!rowIssue(memberKey(m[0])) }"
                    >
                        <input
                            type="checkbox"
                            class="pick"
                            :checked="selected.has(memberKey(m[0]))"
                            @change="toggleSelect(memberKey(m[0]), ($event.target as HTMLInputElement).checked)"
                        />
                        <img v-if="lookups?.cardName(m[0])" class="thumb" :src="cardThumbUrl(form.server, m[0])" :alt="lookups?.cardName(m[0])" loading="lazy" />
                        <span v-else class="thumb thumb-miss">?</span>
                        <div class="what">
                            <b>
                                <span
                                    v-if="lookups?.cardRarity(m[0])"
                                    class="rarity"
                                    :class="rarityTone(lookups?.cardRarity(m[0]) ?? 0)"
                                >{{ rarityLabel(lookups?.cardRarity(m[0]) ?? 0) }}</span>
                                {{ lookups?.cardName(m[0]) || `未知成员卡 #${m[0]}` }}
                            </b>
                            <span class="xs muted">{{ lookups?.cardCharacter(m[0]) || '' }}</span>
                        </div>
                        <label class="cell">等级
                            <input v-model.number="m[1]" type="number" min="1" class="num" :class="flagClass(`member:${m[0]}:level`)" :title="flagTitle(`member:${m[0]}:level`)" />
                            <span class="cap xs muted">{{ memberCapHint(m[0], m[2]) }}</span>
                        </label>
                        <label class="cell">特训
                            <select v-model.number="m[2]" class="num">
                                <option v-for="n in 5" :key="n" :value="n - 1">{{ n - 1 }}</option>
                            </select>
                        </label>
                        <label class="cell">觉醒
                            <select v-model.number="m[3]" class="num">
                                <option v-for="n in 5" :key="n" :value="n - 1">{{ n }}</option>
                            </select>
                        </label>
                        <label class="cell">Live 技能
                            <select v-model.number="m[4]" class="num" :class="flagClass(`member:${m[0]}:liveSkill`)" :title="flagTitle(`member:${m[0]}:liveSkill`)">
                                <option v-for="n in 5" :key="n" :value="n">{{ n }}</option>
                            </select>
                        </label>
                        <label class="cell">演出技能
                            <select v-model.number="m[5]" class="num" :class="flagClass(`member:${m[0]}:gekisoSkill`)" :title="flagTitle(`member:${m[0]}:gekisoSkill`)">
                                <option v-for="n in 5" :key="n" :value="n">{{ n }}</option>
                            </select>
                        </label>
                        <BaseButton size="sm" variant="ghost" @click="m[1] = memberCap(bundle, m[0], m[2]) || m[1]">满级</BaseButton>
                        <BaseButton size="sm" variant="ghost" @click="removeMember(m[0])">删除</BaseButton>
                    </div>
                </div>
            </section>

            <!-- 留影卡 -->
            <section class="block">
                <header class="block-head">
                    <h4>留影卡 <span class="xs muted">{{ form.supports.length }} 张 · 同一张卡只能有一条</span></h4>
                    <BaseButton size="sm" @click="picker = 'supports'">添加留影卡</BaseButton>
                </header>

                <div class="filters xs">
                    <input v-model="filterSupport.q" class="q" type="search" placeholder="搜卡名、角色或 id" />
                    <select v-model.number="filterSupport.rarity"><option v-for="r in RARITY_FILTERS" :key="r.value" :value="r.value">{{ r.label }}</option></select>
                    <select v-model.number="filterSupport.band"><option :value="0">全部乐团</option><option v-for="b in bandOptions" :key="b.value" :value="b.value">{{ b.label }}</option></select>
                    <select v-model.number="filterSupport.character"><option :value="0">全部角色</option><option v-for="c in roleOptionsInBand(filterSupport.band)" :key="c.value" :value="c.value">{{ c.label }}</option></select>
                    <select v-model.number="filterSupport.cardType"><option v-for="t in TYPE_FILTERS" :key="t.value" :value="t.value">{{ t.label }}</option></select>
                    <span class="muted">显示 {{ filteredSupports.length }}/{{ form.supports.length }}</span>
                    <BaseButton size="sm" variant="ghost" :disabled="!filteredSupports.length" @click="toggleAllVisible(visibleSupportKeys)">全选当前显示</BaseButton>
                </div>

                <div v-if="selSupports" class="bulk">
                    <span class="xs muted">已选 {{ selSupports }} 张：</span>
                    <label class="xs">等级 <input v-model="bulkSupport.level" type="number" min="1" class="tiny" placeholder="—" /></label>
                    <label class="xs">限界突破
                        <select v-model="bulkSupport.limitBreak" class="tiny">
                            <option value="">—</option><option v-for="n in 5" :key="n" :value="String(n - 1)">{{ n }}</option>
                        </select>
                    </label>
                    <BaseButton size="sm" variant="ghost" @click="applySupportBulk">应用</BaseButton>
                    <BaseButton size="sm" variant="ghost" @click="fullLevelSupports">批量满级</BaseButton>
                    <BaseButton size="sm" variant="ghost" @click="clearSelection">清空选择</BaseButton>
                </div>

                <p v-if="!form.supports.length" class="muted small">还没有留影卡。</p>
                <p v-else-if="!filteredSupports.length" class="muted small">当前筛选没有匹配的留影卡。</p>
                <div v-else class="rows">
                    <div v-for="s in filteredSupports" :key="s[0]" class="row" :class="{ bad: !!rowIssue(`support:${s[0]}`) }">
                        <input
                            type="checkbox"
                            class="pick"
                            :checked="selected.has(`support:${s[0]}`)"
                            @change="toggleSelect(`support:${s[0]}`, ($event.target as HTMLInputElement).checked)"
                        />
                        <img
                            v-if="lookups?.supportName(s[0])"
                            class="thumb wide"
                            :src="supportThumbUrl(form.server, lookups?.supportAssetId(s[0]) ?? 0)"
                            :alt="lookups?.supportName(s[0])"
                            loading="lazy"
                        />
                        <span v-else class="thumb thumb-miss">?</span>
                        <div class="what">
                            <b>
                                <span
                                    v-if="lookups?.supportRarity(s[0])"
                                    class="rarity"
                                    :class="rarityTone(lookups?.supportRarity(s[0]) ?? 0)"
                                >{{ rarityLabel(lookups?.supportRarity(s[0]) ?? 0) }}</span>
                                {{ lookups?.supportName(s[0]) || `未知留影卡 #${s[0]}` }}
                            </b>
                            <span class="xs muted">{{ lookups?.supportCharacters(s[0]) || '' }}</span>
                        </div>
                        <label class="cell">等级
                            <input v-model.number="s[1]" type="number" min="1" class="num" :class="flagClass(`support:${s[0]}:level`)" :title="flagTitle(`support:${s[0]}:level`)" />
                            <span class="cap xs muted">{{ supportCapHint(s[0], s[2]) }}</span>
                        </label>
                        <label class="cell">限界突破
                            <select v-model.number="s[2]" class="num">
                                <option v-for="n in 5" :key="n" :value="n - 1">{{ n }}</option>
                            </select>
                        </label>
                        <BaseButton size="sm" variant="ghost" @click="s[1] = supportLevelCap(bundle, s[0], s[2]) || s[1]">满级</BaseButton>
                        <BaseButton size="sm" variant="ghost" @click="removeSupport(s[0])">删除</BaseButton>
                    </div>
                </div>
            </section>

            <!-- 角色评级 -->
            <section class="block">
                <header class="block-head">
                    <h4>角色评级 <span class="xs muted">{{ form.characters.length }} 位 · 1~{{ charRankMax }}；没填的角色在组卡时按 0 级算</span></h4>
                    <BaseButton size="sm" @click="picker = 'characters'">添加角色</BaseButton>
                </header>

                <div class="filters xs">
                    <input v-model="filterRole.q" class="q" type="search" placeholder="搜角色名或 id" />
                    <select v-model.number="filterRole.band"><option :value="0">全部乐团</option><option v-for="b in bandOptions" :key="b.value" :value="b.value">{{ b.label }}</option></select>
                    <span class="muted">显示 {{ filteredRoles.length }}/{{ form.characters.length }}</span>
                    <BaseButton size="sm" variant="ghost" :disabled="!filteredRoles.length" @click="toggleAllVisible(visibleRoleKeys)">全选当前显示</BaseButton>
                </div>

                <div v-if="selCharacters" class="bulk">
                    <span class="xs muted">已选 {{ selCharacters }} 位：</span>
                    <label class="xs">评级 <input v-model="bulkCharacter.rank" type="number" min="1" :max="charRankMax" class="tiny" placeholder="—" /></label>
                    <BaseButton size="sm" variant="ghost" @click="applyCharacterBulk">应用</BaseButton>
                    <BaseButton size="sm" variant="ghost" @click="clearSelection">清空选择</BaseButton>
                </div>

                <p v-if="!form.characters.length" class="muted small">还没有角色评级。</p>
                <p v-else-if="!filteredRoles.length" class="muted small">当前筛选没有匹配的角色。</p>
                <div v-else class="rows chars">
                    <div v-for="c in filteredRoles" :key="c[0]" class="row" :class="{ bad: !!rowIssue(`character:${c[0]}`) }">
                        <input
                            type="checkbox"
                            class="pick"
                            :checked="selected.has(`character:${c[0]}`)"
                            @change="toggleSelect(`character:${c[0]}`, ($event.target as HTMLInputElement).checked)"
                        />
                        <img v-if="lookups?.characterName(c[0])" class="thumb round" :src="characterIconUrl(form.server, c[0])" :alt="lookups?.characterName(c[0])" loading="lazy" />
                        <span v-else class="thumb thumb-miss">?</span>
                        <div class="what"><b>{{ lookups?.characterName(c[0]) || `未知角色 #${c[0]}` }}</b></div>
                        <label class="cell">评级
                            <input v-model.number="c[1]" type="number" min="1" :max="charRankMax" class="num" />
                        </label>
                        <BaseButton size="sm" variant="ghost" @click="c[1] = charRankMax">满级</BaseButton>
                        <BaseButton size="sm" variant="ghost" @click="removeCharacter(c[0])">删除</BaseButton>
                    </div>
                </div>
            </section>

            <!-- 乐队道具 -->
            <section class="block">
                <header class="block-head">
                    <h4>乐队道具等级 <span class="xs muted">0 = 未解锁；同一件只能有一条</span></h4>
                </header>

                <div class="filters xs">
                    <select v-model.number="filterBandItem.band"><option :value="0">全部乐团</option><option v-for="b in bandOptions" :key="b.value" :value="b.value">{{ b.label }}</option></select>
                    <span class="muted">显示 {{ filteredBandItems.length }}/{{ form.bandItems.length }}</span>
                    <BaseButton size="sm" variant="ghost" :disabled="!filteredBandItems.length" @click="toggleAllVisible(visibleBandItemKeys)">全选当前显示</BaseButton>
                </div>

                <div v-if="selBandItems" class="bulk">
                    <span class="xs muted">已选 {{ selBandItems }} 件：</span>
                    <label class="xs">等级 <input v-model="bulkBand.level" type="number" min="0" class="tiny" placeholder="—" /></label>
                    <BaseButton size="sm" variant="ghost" @click="applyBandBulk">应用</BaseButton>
                    <BaseButton size="sm" variant="ghost" @click="fullLevelBands">批量满级</BaseButton>
                    <BaseButton size="sm" variant="ghost" @click="clearSelection">清空选择</BaseButton>
                </div>

                <p v-if="!filteredBandItems.length" class="muted small">当前筛选没有匹配的乐队道具。</p>
                <div v-else class="rows">
                    <div v-for="b in filteredBandItems" :key="b[0]" class="row" :class="{ bad: !!rowIssue(`bandItem:${b[0]}`) }">
                        <input
                            type="checkbox"
                            class="pick"
                            :checked="selected.has(`bandItem:${b[0]}`)"
                            @change="toggleSelect(`bandItem:${b[0]}`, ($event.target as HTMLInputElement).checked)"
                        />
                        <img class="thumb round" :src="bandSmallIconUrl(form.server, lookups?.bandItemBandId(b[0]) ?? 0)" :alt="lookups?.bandItemName(b[0]) ?? ''" loading="lazy" />
                        <div class="what"><b>{{ lookups?.bandItemName(b[0]) || `未知乐队道具 #${b[0]}` }}</b></div>
                        <label class="cell">等级
                            <input v-model.number="b[1]" type="number" min="0" :max="bandItemCap(b[0])" class="num" />
                            <span class="cap xs muted">上限 {{ bandItemCap(b[0]) }}</span>
                        </label>
                        <BaseButton size="sm" variant="ghost" @click="b[1] = bandItemCap(b[0])">满级</BaseButton>
                    </div>
                </div>
            </section>

            <!-- 保存栏 -->
            <div class="save-bar">
                <BaseButton variant="primary" :loading="saving" :disabled="hasIssues" @click="save">
                    {{ isEdit ? '保存修改' : '创建记录' }}
                </BaseButton>
                <BaseButton variant="ghost" :disabled="saving" @click="emit('cancel')">取消</BaseButton>
                <span v-if="hasIssues" class="xs warn-text">还有 {{ issues.length }} 处需要修改（上面标红的行）</span>
                <span v-else-if="generalIssues.length" class="xs warn-text">{{ generalIssues[0].message }}</span>
                <span v-else class="xs muted">保存后会刷新「导入记录」里的这条数据</span>
            </div>
        </template>

        <EditorCardPicker
            v-if="picker && bundle"
            :kind="picker"
            :bundle="bundle"
            :server="form?.server ?? 'tw'"
            :mode="picker === 'characters' ? 'single' : 'multi'"
            :exclude="picker === 'members' ? seenIds.members : picker === 'supports' ? seenIds.supports : seenIds.characters"
            @pick="onPick"
            @close="picker = null"
        />
    </div>
</template>

<style scoped>
.editor { display: flex; flex-direction: column; gap: var(--space-4); }

.issues {
    font-size: var(--text-sm);
    color: var(--danger);
    background: var(--danger-soft);
    border-radius: var(--radius);
    padding: var(--space-2) var(--space-3);
}
.issue-title { font-weight: 600; margin-bottom: var(--space-1); }
.issues ul { margin: 0; padding-left: 1.2em; }

.block {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding: var(--space-3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-elev-1);
}
.block-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); flex-wrap: wrap; }
.block h4 { font-size: var(--text-sm); }

.field-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
    gap: var(--space-2) var(--space-3);
}
.shop-row { display: flex; align-items: center; gap: var(--space-3); flex-wrap: wrap; }

.filters {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    flex-wrap: wrap;
}
.filters .q {
    flex: 1;
    min-width: 140px;
    height: 26px;
    padding: 0 var(--space-2);
    font-size: var(--text-xs);
    color: var(--text);
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
}
.filters select {
    height: 26px;
    font-size: var(--text-xs);
    color: var(--text);
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
}
.filters .q:focus, .filters select:focus { outline: none; border-color: var(--accent); }

.bulk {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    flex-wrap: wrap;
    padding: var(--space-2);
    border: 1px dashed var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg-elev-2);
}
.bulk .tiny { width: 56px; }

.rows { display: flex; flex-direction: column; gap: var(--space-1); max-height: 420px; overflow-y: auto; }
.rows.chars { max-height: 300px; }
.row {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-1) var(--space-2);
    border: 1px solid transparent;
    border-radius: var(--radius-sm);
    /*
     * 一行是 勾选 + 缩略图 + 名称 + 5 个属性格 + 两个按钮 ≈ 800px：
     * 窄屏上会横向溢出（fixed 弹窗不裁剪，右侧输入框与「删除」直接跑到视口外点不到）。
     */
    flex-wrap: wrap;
}
.row:nth-child(odd) { background: var(--bg-elev-2); }
.row.bad { border-color: var(--danger); background: var(--danger-soft); }

.thumb {
    width: 32px;
    height: 42px;
    object-fit: cover;
    border-radius: var(--radius-sm);
    background: var(--bg-elev-3);
    flex: none;
}
.thumb.wide { width: 56px; height: 32px; }
.thumb.round { width: 32px; height: 32px; border-radius: 50%; }
.thumb-miss {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--text-mute);
    font-size: var(--text-sm);
}

.what { display: flex; flex-direction: column; min-width: 120px; flex: 1 1 120px; }
.what b { font-size: var(--text-sm); font-weight: 600; }
.rarity {
    display: inline-block;
    margin-right: 4px;
    padding: 0 4px;
    border-radius: var(--radius-sm);
    background: var(--bg-elev-3);
    font-size: 10px;
    font-weight: 700;
    line-height: 1.5;
    vertical-align: 1px;
    color: var(--text-dim);
}
.rarity.ssr { color: var(--accent-3); }
.rarity.sr { color: var(--accent-2); }
.rarity.ex { color: var(--warn); }
.rarity.bd { color: var(--danger); }

.cell { display: flex; align-items: center; gap: var(--space-1); font-size: var(--text-xs); color: var(--text-mute); }
.cell .num { width: 62px; }
.cell .cap { white-space: nowrap; }
.pick { flex: none; }

/* 手机：属性格改成两行网格铺开（不是只让它"不溢出"，而是真的能编辑） */
@media (max-width: 640px) {
    .row { align-items: flex-start; }
    .what { flex-basis: 100%; }
    .row .cell { flex: 1 1 88px; }
}

.num, .tiny {
    height: 26px;
    padding: 0 var(--space-1);
    font-size: var(--text-sm);
    color: var(--text);
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
}
select.num { width: auto; }
.num:focus, .tiny:focus { outline: none; border-color: var(--accent); }
.num.flagged { border-color: var(--warn); background: var(--warn-soft); }
.num.flag-conflict { border-color: var(--danger); background: var(--danger-soft); }

.save-bar {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    flex-wrap: wrap;
    position: sticky;
    bottom: 0;
    padding: var(--space-3);
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius);
}
.warn-text { color: var(--warn); }
</style>
