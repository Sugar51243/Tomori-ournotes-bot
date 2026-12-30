<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue';
import type { ServerKey } from '@/types/api';
import { masterLookups, type MasterLookups } from '@/accountPackage/analyze';
import { cardThumbUrl, characterIconUrl, supportThumbUrl } from '@/accountPackage/assets';
import { RARITY_OPTIONS, rarityLabel, rarityTone } from '@/accountPackage/labels';
import { text } from '@/accountPackage/master';
import type { MasterBundle } from '@/accountPackage/types';
import BaseButton from '@/components/ui/BaseButton.vue';
import { useScrollLock } from '@/composables/useScrollLock';

/**
 * 编辑器的「选择卡牌 / 角色」弹层。
 *
 * 两种模式：
 *  - `multi`（添加卡牌用）：点格子 = 勾选/取消勾选，底部「添加所选」一次加一批；
 *    带**条件筛选**（稀有度 / 乐团 / 角色 / 属性）与「全选筛选结果」。
 *  - `single`（截图结果里「换卡」用）：点一下直接换掉那一格并关闭。
 *
 * 主数据就百来张卡，筛选在内存里做；bundle 用 shallowRef（大表不进深代理的既有约定）。
 */

export interface PickerItem {
    id: number;
    name: string;
    sub: string;
    src: string;
    rarity: number;
    cardType: number;
    /** 卡的所属角色（留影卡可能不止一位，筛选时任一命中即可） */
    characterIds: number[];
    /** 角色所属乐团（任一命中） */
    bandIds: number[];
}

const props = withDefaults(
    defineProps<{
        kind: 'members' | 'supports' | 'characters';
        bundle: MasterBundle;
        server: ServerKey;
        /** 已经在编辑器里的 id（禁用，避免重复） */
        exclude?: Set<number>;
        mode?: 'single' | 'multi';
    }>(),
    { mode: 'single' }
);

useScrollLock(() => true); // 这个组件只在打开时才被挂载（见调用方的 v-if）
const emit = defineEmits<{ pick: [ids: number[]]; close: [] }>();

const TITLES: Record<'members' | 'supports' | 'characters', string> = {
    members: '添加成员卡',
    supports: '添加留影卡',
    characters: '添加角色',
};

/** 属性（cardType）的中文名 —— 与主数据 1..5 对应 */
const CARD_TYPES: Array<{ value: number; label: string }> = [
    { value: 0, label: '全部属性' },
    { value: 1, label: '红' },
    { value: 2, label: '蓝' },
    { value: 3, label: '绿' },
    { value: 4, label: '黄' },
    { value: 5, label: '紫' },
];
const RARITIES: Array<{ value: number; label: string }> = [
    { value: 0, label: '全部稀有度' },
    ...RARITY_OPTIONS,
];

const lookups = shallowRef<MasterLookups>(masterLookups(props.bundle));

const query = ref('');
const fRarity = ref(0);
const fBand = ref(0);
const fCharacter = ref(0);
const fCardType = ref(0);
/** multi 模式下已勾选的 id */
const selected = ref<Set<number>>(new Set());

// ---- 兜底索引：角色 → 乐团；留影卡 → 角色列表 ----
const charBand = computed(() => new Map(props.bundle.chars.map(c => [c[0], c[2]])));
const supportCharacters = computed(() => new Map(props.bundle.scards.map(s => [s[0], (s[10] ?? []) as number[]])));

const bands = computed(() =>
    props.bundle.bands.map(b => ({ value: b[0], label: text(props.bundle, b[1]) })).sort((a, b) => a.value - b.value)
);
/** 乐团筛完后可选的角色的候选集 */
const characters = computed(() => {
    const list = props.bundle.chars
        .filter(c => fBand.value === 0 || c[2] === fBand.value)
        .map(c => ({ value: c[0], label: text(props.bundle, c[1]) }));
    return list.sort((a, b) => a.value - b.value);
});

const items = computed<PickerItem[]>(() => {
    const lk = lookups.value;
    const cb = charBand.value;
    if (props.kind === 'members') {
        return props.bundle.mcards.map(card => {
            const characterIds = [card[4]];
            return {
                id: card[0],
                name: lk.cardName(card[0]),
                sub: lk.cardCharacter(card[0]),
                src: cardThumbUrl(props.server, card[0]),
                rarity: card[5],
                cardType: card[6],
                characterIds,
                bandIds: characterIds.map(cid => cb.get(cid) ?? 0).filter(Boolean),
            };
        });
    }
    if (props.kind === 'supports') {
        const sc = supportCharacters.value;
        return props.bundle.scards.map(card => {
            const characterIds = sc.get(card[0]) ?? [];
            return {
                id: card[0],
                name: lk.supportName(card[0]),
                sub: lk.supportCharacters(card[0]),
                src: supportThumbUrl(props.server, lk.supportAssetId(card[0])),
                rarity: card[3],
                cardType: card[4],
                characterIds,
                bandIds: characterIds.map(cid => cb.get(cid) ?? 0).filter(Boolean),
            };
        });
    }
    return props.bundle.chars.map(ch => ({
        id: ch[0],
        name: lk.characterName(ch[0]),
        sub: text(props.bundle, props.bundle.bands.find(b => b[0] === ch[2])?.[1] ?? -1),
        src: characterIconUrl(props.server, ch[0]),
        rarity: 0,
        cardType: 0,
        characterIds: [ch[0]],
        bandIds: [ch[2]],
    }));
});

const filtered = computed(() => {
    const q = query.value.trim().toLowerCase();
    return items.value.filter(it => {
        if (props.kind !== 'characters') {
            if (fRarity.value && it.rarity !== fRarity.value) return false;
            if (fCardType.value && it.cardType !== fCardType.value) return false;
            if (fBand.value && !it.bandIds.includes(fBand.value)) return false;
        }
        if (fCharacter.value && !it.characterIds.includes(fCharacter.value)) return false;
        if (q && !(it.name.toLowerCase().includes(q) || it.sub.toLowerCase().includes(q) || String(it.id).includes(q))) return false;
        return true;
    });
});

const shown = computed(() => filtered.value.slice(0, 150));
const moreCount = computed(() => Math.max(0, filtered.value.length - shown.value.length));
/** 筛选结果里可选的（排除已在列表里的） */
const selectable = computed(() => filtered.value.filter(it => !props.exclude?.has(it.id)).map(it => it.id));
const selectedCount = computed(() => selected.value.size);
const allSelected = computed(() => selectable.value.length > 0 && selectable.value.every(id => selected.value.has(id)));

function toggle(it: PickerItem): void {
    if (props.exclude?.has(it.id)) return;
    if (props.mode === 'single') {
        emit('pick', [it.id]);
        return;
    }
    const next = new Set(selected.value);
    if (next.has(it.id)) next.delete(it.id);
    else next.add(it.id);
    selected.value = next;
}

function selectAllFiltered(): void {
    if (allSelected.value) {
        selected.value = new Set();
        return;
    }
    selected.value = new Set(selectable.value);
}

function confirmMulti(): void {
    if (!selectedCount.value) return;
    emit('pick', [...selected.value]);
}

function clearFilters(): void {
    fRarity.value = 0;
    fBand.value = 0;
    fCharacter.value = 0;
    fCardType.value = 0;
    query.value = '';
}

// 换类别/换乐团时清掉不再适用的筛选（角色可能属于别的团）
watch(
    () => props.kind,
    () => {
        clearFilters();
        selected.value = new Set();
    }
);
watch(fBand, () => {
    if (fCharacter.value && !characters.value.some(c => c.value === fCharacter.value)) fCharacter.value = 0;
});
</script>

<template>
    <div class="picker-overlay" @click.self="emit('close')">
        <div class="picker-dialog" role="dialog" :aria-label="TITLES[kind]">
            <header class="picker-head">
                <h3>{{ TITLES[kind] }}<span v-if="mode === 'multi'" class="xs muted">（可多选）</span></h3>
                <BaseButton size="sm" variant="ghost" @click="emit('close')">关闭</BaseButton>
            </header>

            <div class="filters">
                <input v-model="query" class="search" type="search" placeholder="搜名字、角色或 id" autofocus />
                <select v-if="kind !== 'characters'" v-model.number="fRarity">
                    <option v-for="r in RARITIES" :key="r.value" :value="r.value">{{ r.label }}</option>
                </select>
                <select v-model.number="fBand">
                    <option :value="0">全部乐团</option>
                    <option v-for="b in bands" :key="b.value" :value="b.value">{{ b.label }}</option>
                </select>
                <select v-model.number="fCharacter">
                    <option :value="0">全部角色</option>
                    <option v-for="c in characters" :key="c.value" :value="c.value">{{ c.label }}</option>
                </select>
                <select v-if="kind !== 'characters'" v-model.number="fCardType">
                    <option v-for="t in CARD_TYPES" :key="t.value" :value="t.value">{{ t.label }}</option>
                </select>
                <BaseButton size="sm" variant="ghost" @click="clearFilters">重置筛选</BaseButton>
            </div>

            <div class="picker-toolbar">
                <span class="xs muted">
                    共 {{ filtered.length }} 项<template v-if="moreCount">（只显示前 {{ shown.length }} 项，用筛选或搜索缩小范围）</template>
                </span>
                <span class="spacer" />
                <BaseButton v-if="mode === 'multi'" size="sm" variant="ghost" :disabled="!selectable.length" @click="selectAllFiltered">
                    {{ allSelected ? '取消全选' : `全选筛选结果（${selectable.length}）` }}
                </BaseButton>
            </div>

            <div class="picker-grid scroll">
                <button
                    v-for="it in shown"
                    :key="it.id"
                    type="button"
                    class="picker-cell"
                    :class="{ taken: exclude?.has(it.id), chosen: selected.has(it.id) }"
                    :disabled="exclude?.has(it.id)"
                    :title="exclude?.has(it.id) ? '已经在列表里了' : mode === 'multi' ? '点击勾选 / 取消' : `选择 ${it.name}`"
                    @click="toggle(it)"
                >
                    <img v-if="it.src" :src="it.src" :alt="it.name" loading="lazy" />
                    <span v-if="it.rarity" class="cell-rarity" :class="rarityTone(it.rarity)">{{ rarityLabel(it.rarity) }}</span>
                    <span class="cell-name">{{ it.name || `#${it.id}` }}</span>
                    <span v-if="it.sub" class="cell-sub">{{ it.sub }}</span>
                    <span v-if="exclude?.has(it.id)" class="cell-taken">已在列表</span>
                    <span v-else-if="selected.has(it.id)" class="cell-check">✓ 已选</span>
                </button>
                <p v-if="!shown.length" class="muted small">没有匹配的项目，试试放宽筛选。</p>
            </div>

            <footer v-if="mode === 'multi'" class="picker-foot">
                <span class="xs muted">已选 {{ selectedCount }} 张（已在列表里的不能重复选）</span>
                <span class="spacer" />
                <BaseButton size="sm" variant="ghost" :disabled="!selectedCount" @click="selected = new Set()">清空选择</BaseButton>
                <BaseButton size="sm" variant="primary" :disabled="!selectedCount" @click="confirmMulti">
                    添加所选（{{ selectedCount }}）
                </BaseButton>
            </footer>
        </div>
    </div>
</template>

<style scoped>
.picker-overlay {
    position: fixed;
    inset: 0;
    z-index: 60;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: var(--space-4);
    background: rgba(8, 10, 20, 0.55);
}
.picker-dialog {
    width: min(860px, 100%);
    max-height: min(86vh, 820px);
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding: var(--space-4);
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-lg);
}
.picker-head { display: flex; align-items: center; justify-content: space-between; }
.picker-head h3 { font-size: var(--text-lg); }

.filters { display: flex; align-items: center; gap: var(--space-1); flex-wrap: wrap; }
.filters .search {
    flex: 1;
    min-width: 180px;
    height: 30px;
    padding: 0 var(--space-3);
    font-size: var(--text-sm);
    color: var(--text);
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
}
.filters select {
    height: 30px;
    font-size: var(--text-xs);
    color: var(--text);
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
}
.filters .search:focus, .filters select:focus { outline: none; border-color: var(--accent); }

.picker-toolbar { display: flex; align-items: center; gap: var(--space-2); }
.spacer { flex: 1; }

.picker-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(96px, 1fr));
    gap: var(--space-2);
    overflow-y: auto;
    padding-right: var(--space-1);
    flex: 1;
}
.picker-cell {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 2px;
    padding: var(--space-2);
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    cursor: pointer;
    text-align: center;
    position: relative;
}
.picker-cell:hover:not(:disabled) { border-color: var(--accent); background: var(--bg-hover); }
.picker-cell:disabled { opacity: 0.45; cursor: not-allowed; }
.picker-cell.chosen { border-color: var(--accent); background: var(--accent-soft); }
.picker-cell img {
    width: 100%;
    aspect-ratio: 3 / 4;
    object-fit: cover;
    border-radius: var(--radius-sm);
    background: var(--bg-elev-3);
}
.cell-rarity {
    position: absolute;
    top: 4px;
    left: 4px;
    z-index: 1;
    padding: 1px 4px;
    border-radius: var(--radius-sm);
    background: var(--bg-overlay);
    color: var(--text-dim);
    font-size: 10px;
    font-weight: 700;
    line-height: 1.4;
    backdrop-filter: blur(2px);
}
.cell-rarity.ssr { color: var(--accent-3); }
.cell-rarity.sr { color: var(--accent-2); }
.cell-rarity.ex { color: var(--warn); }
.cell-rarity.bd { color: var(--danger); }
.cell-name { font-size: var(--text-xs); color: var(--text); line-height: 1.3; }
.cell-sub { font-size: var(--text-xs); color: var(--text-mute); }
.cell-taken { font-size: var(--text-xs); color: var(--accent); }
.cell-check { font-size: var(--text-xs); color: var(--accent); font-weight: 600; }

.picker-foot { display: flex; align-items: center; gap: var(--space-2); padding-top: var(--space-1); border-top: 1px solid var(--border); }
</style>
