<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { isComboOp, opLabel, type RawNote } from '@/types/chart';
import { SNAP_OPTIONS, groupSelectionRows, lineKindOf, type SnapKey } from './chartMath';
import type { ChartEditor } from './useChartEditor';
import NavIcon from '@/components/layout/NavIcon.vue';

/**
 * 长条 / 轨迹线面板：把选中的键连成长条、在「长条 ↔ 轨迹」之间整条转换、重算插值、删整条。
 * **路径点（Combo）不自动铺**：编辑器只在「重算插值」时按面板上的粒度铺满一条线，
 * 平时带子按节点连线走 —— 中间点想要几个、放在哪，由用户自己决定。
 * 想让某个路径点变成 Hidden 辅助点，选中它在音符面板里改 op 即可。
 */
const props = defineProps<{ editor: ChartEditor }>();
const ed = props.editor;
const step = ref<SnapKey>('beat4');
/** 长条背景的占轨宽度 / 偏移（轨） */
const bandWidth = ref(1);
const bandOffset = ref(0);

function applyBandWidth(): void {
    if (line.value) ed.setBandWidth(line.value.lineId, Number(bandWidth.value));
}

function applyBandOffset(): void {
    const off = Number(bandOffset.value);
    if (line.value && Number.isFinite(off) && off !== 0) {
        ed.shiftBand(line.value.lineId, off);
        bandOffset.value = 0; // 应用完归零，下一次再输入相对位移
    }
}

// 都读一遍 dirty：谱面是 shallowRef，就地改动（节点移动、插值重算）不会触发 computed
const line = computed(() => {
    void ed.dirty.value;
    return (ed.chart.value.lines ?? []).find(l => l.lineId === ed.selectedLineId.value) ?? null;
});
const byId = computed(() => {
    void ed.dirty.value;
    return new Map(ed.chart.value.notes.map(n => [n.id, n]));
});

/**
 * 换线时把占轨读数同步成这条线当前的路径点宽度。
 * **必须写在 line / byId 声明之后**：`immediate` 会在 setup 里立刻跑一遍 getter 和回调，
 * 放前面就是在它们还没初始化时读它们（TDZ），报 `Cannot access 'line' before initialization`,
 * 整个面板挂不上，而且这条 watcher 此后每动一下谱面都会再抛一次。
 */
watch(
    () => line.value?.lineId,
    () => {
        const l = line.value;
        const first = l?.comboIds?.[0];
        const n = first !== undefined ? byId.value.get(first) : undefined;
        bandWidth.value = n ? Math.round((n.laneEndFloat - n.laneStartFloat + 1) * 4) / 4 : 1;
        bandOffset.value = 0;
    },
    { immediate: true }
);
const nodes = computed<RawNote[]>(() => {
    void ed.dirty.value;
    return (line.value?.noteIds ?? []).map(id => byId.value.get(id)).filter((n): n is RawNote => !!n);
});
const comboCount = computed(() => {
    void ed.dirty.value;
    return line.value?.comboIds.length ?? 0;
});
/** 这条线现在是长条还是轨迹（按首点判断，与引擎同口径） */
const kind = computed<'long' | 'guide' | null>(() => {
    void ed.dirty.value;
    const l = line.value;
    return l ? lineKindOf(l, ed.chart.value.notes) : null;
});

/**
 * 整条线转成轨迹 / 转回长条。
 * 转换会按官方轨迹线的写法逐点换 op（头 100、中继 63、尾 103、路径点 121…），
 * 所以按钮的说明里要讲清楚"键跟着换成什么" —— 尤其是共用节点会影响另一条线。
 */
function convert(): void {
    const l = line.value;
    if (!l || !kind.value) return;
    ed.convertLineKind(l.lineId, kind.value === 'guide' ? 'long' : 'guide');
}
/**
 * 选区按「行」列出来（同一时刻的键归一行）—— 既是"我选了哪几个"的显示，
 * 也是「连成滑条」会怎么分组的预告：行宽就是会连出几条线。
 */
const selectedRows = computed(() => {
    void ed.dirty.value;
    return groupSelectionRows(ed.selectedNotes.value.filter(n => !isComboOp(n.op)));
});

/** 连成滑条至少要跨两行（只有同一行的键连不成滑条） */
const selectionReady = computed(() => selectedRows.value.length >= 2);

function connect(): void {
    ed.connectSelection();
}

/** 选中的那段连接（画布上点带子选中的）是这条线的第几段（1 起；不在这条线上返回 -1） */
const segmentIndex = computed(() => {
    const seg = ed.selectedSegment.value;
    const l = line.value;
    if (!seg || !l || l.lineId !== seg.lineId) return -1;
    const ns = nodes.value;
    for (let i = 0; i < ns.length - 1; i++) {
        if (seg.ms >= ns[i].timeMs - 1e-6 && seg.ms <= ns[i + 1].timeMs + 1e-6) return i + 1;
    }
    return -1;
});
</script>

<template>
    <div class="line-inspector">
        <div class="head xs">长条 / 轨迹</div>

        <!-- 选区清单：按行列出来，连成长条时会怎么分组一看便知 -->
        <div v-if="selectedRows.length" class="picked">
            <div class="xs mute-2">
                已选中 {{ ed.selectedNotes.value.length }} 个键 · {{ selectedRows.length }} 行 ·
                {{ selectedRows.map(r => r.length).join('-') }}
            </div>
            <div v-for="(row, ri) in selectedRows" :key="ri" class="pick-row xs">
                <span class="at mono">{{ (row[0].timeMs / 1000).toFixed(2) }}s</span>
                <button
                    v-for="n in row"
                    :key="n.id"
                    class="pick"
                    :class="{ on: ed.selection.value.has(n.id) }"
                    title="点一下只选中它（想接着多选：按住 Shift 在画布上点）"
                    @click="ed.setSelection([n.id])"
                >#{{ n.id }} {{ opLabel(n.op) }}</button>
            </div>
            <p v-if="!selectionReady" class="xs mute-2">同一行的键连不成一条：长条要跨行（比如 2-1-2 是两头合一再分两尾）。</p>
        </div>

        <p v-if="!line && !selectedRows.length" class="muted small">
            选中两个以上判定键就能「连成长条」；同一行的键会被分到不同的线上（分叉/汇聚）。
            已经在长条上的键，点一下它就能在这里编辑。
        </p>

        <template v-if="line">
            <div class="xs mono">
                #{{ line.lineId }} · {{ kind === 'guide' ? '轨迹线' : '长条' }} · 节点 {{ nodes.length }} · 插值点 {{ comboCount }}
            </div>
            <ol class="nodes">
                <li v-for="n in nodes" :key="n.id">
                    <button class="node" :class="{ on: ed.selection.value.has(n.id) }" @click="ed.setSelection([n.id])">
                        #{{ n.id }} {{ opLabel(n.op) }} · {{ (n.timeMs / 1000).toFixed(2) }}s
                    </button>
                </li>
            </ol>
        </template>

        <label class="field">
            <span class="lbl">插值粒度（「重算插值」按它铺路径点，与分格同一套音乐概念）</span>
            <select v-model="step">
                <option v-for="s in SNAP_OPTIONS.filter(o => o.key !== 'off')" :key="s.key" :value="s.key" :title="s.hint">
                    {{ s.label }}
                </option>
            </select>
        </label>

        <template v-if="line">
            <div class="band-head xs">长条背景（占轨 / 偏移）</div>
            <div class="band-row">
                <label class="mini-field" title="整条长条带的宽度（改的是看不见的路径点，不影响头尾这些键）">
                    占轨 <input v-model.number="bandWidth" type="number" step="0.5" min="0.5" @change="applyBandWidth" />
                </label>
                <label class="mini-field" title="整条长条带左右平移几轨">
                    偏移 <input v-model.number="bandOffset" type="number" step="0.25" @change="applyBandOffset" />
                </label>
            </div>
            <p class="xs mute-2">
                头尾这些<b>键</b>的占轨在「音符」页单独调；这里是长条<b>背景</b>的占轨与偏移（路径点边界决定带子的形状）。
            </p>
        </template>

        <!-- 画布上点带子选中的那一段：Delete（或这个按钮）断开 -->
        <div v-if="segmentIndex > 0" class="seg">
            <span class="xs">已选中第 {{ segmentIndex }} 段连接</span>
            <button class="mini-btn danger" @click="ed.breakSegment()"><NavIcon name="unlink" :size="12" /> 断开这一段</button>
        </div>

        <div class="actions">
            <button class="mini-btn" :disabled="!selectionReady && !line" @click="connect">
                <NavIcon name="link" :size="12" /> {{ line ? '重连选中音符' : '连成长条' }}
            </button>
            <button
                class="mini-btn"
                :disabled="!line || !ed.selection.value.size"
                title="把选中的键并进这条线当节点：多做几次就能拼出多头单尾 / 单头多尾 / 重叠；再把节点的 op 改成 长条头/长条尾 即可"
                @click="line && ed.mergeIntoLine(line.lineId)"
            >
                <NavIcon name="plus" :size="12" /> 并入选中
            </button>
            <button
                class="mini-btn"
                :disabled="!line"
                :title="
                    kind === 'guide'
                        ? '整条转回长条：轨迹头/尾回到长条头/尾（判定键恢复），连线回到可见中继，跳过点回到路径点'
                        : '整条转成轨迹（不判定的装饰线）：头/尾换 轨迹头/轨迹尾、中继换 长条中继·连线、路径点换成不计连击的跳过点；共用的节点会连带影响另一条线'
                "
                @click="convert"
            >
                <NavIcon name="flip" :size="12" /> {{ kind === 'guide' ? '转回长条' : '转成轨迹' }}
            </button>
            <button class="mini-btn" :disabled="!line" @click="line && ed.reinterpolate(line.lineId, step)"><NavIcon name="refresh" :size="12" /> 重算插值</button>
            <button class="mini-btn danger" :disabled="!line" @click="line && ed.deleteLine(line.lineId)"><NavIcon name="trash" :size="12" /> 删除整条</button>
        </div>
    </div>
</template>

<style scoped>
.line-inspector { display: flex; flex-direction: column; gap: var(--space-2); }
.head { color: var(--text-dim); }
.field { display: flex; flex-direction: column; gap: 2px; }
.lbl { font-size: 11px; color: var(--text-mute); }
select {
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text);
    padding: 3px 6px;
    font-size: var(--text-xs);
}
.picked { display: flex; flex-direction: column; gap: 3px; }
.pick-row { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.at { color: var(--text-mute); min-width: 46px; }
.pick {
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text-dim);
    padding: 1px 5px;
    font-size: 11px;
}
.pick.on { border-color: var(--accent); color: var(--accent); }
.seg {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    border: 1px solid var(--accent-2);
    border-radius: var(--radius-sm);
    padding: 4px 6px;
    color: var(--accent-2);
}
.seg .mini-btn { flex: 0 0 auto; }
.nodes { display: flex; flex-direction: column; gap: 2px; max-height: 140px; overflow-y: auto; }
.node {
    width: 100%;
    text-align: left;
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text-dim);
    padding: 2px 6px;
    font-size: var(--text-xs);
}
.node.on { border-color: var(--accent); color: var(--accent); }
.band-head { color: var(--text-mute); border-top: 1px solid var(--border-subtle); padding-top: var(--space-2); }
.band-row { display: flex; gap: var(--space-2); }
.mini-field { display: flex; align-items: center; gap: 4px; font-size: 11px; color: var(--text-mute); }
.mini-field input {
    width: 62px;
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text);
    padding: 2px 4px;
    font-size: var(--text-xs);
}
.actions { display: flex; gap: var(--space-2); flex-wrap: wrap; }
.mini-btn {
    flex: 1;
    min-width: 80px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 3px;
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text-dim);
    padding: 4px;
    font-size: var(--text-xs);
    white-space: nowrap;
}
.mini-btn:disabled { opacity: 0.4; cursor: not-allowed; }
.mini-btn.danger:hover:not(:disabled) { color: var(--danger); border-color: var(--danger); }
</style>
