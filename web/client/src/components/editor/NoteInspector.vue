<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { CHART_OPS, isComboOp, opLabel, opOf, type RawNote } from '@/types/chart';
import { clampNum } from './chartMath';
import { noteTick, sigSegments } from './chartMath';
import type { ChartEditor } from './useChartEditor';
import NavIcon from '@/components/layout/NavIcon.vue';

/**
 * 全属性面板。单选时逐字段编辑；多选时显示公共值、改动批量应用。
 * 派生字段（tick/width/laneWidth…）只读展示 —— 它们由保存流程统一重算。
 */
const props = defineProps<{ editor: ChartEditor }>();
const ed = props.editor;

const notes = computed(() => ed.selectedNotes.value);
const first = computed<RawNote | null>(() => notes.value[0] ?? null);
const multi = computed(() => notes.value.length > 1);

/** 多选时的公共值：全部一致才有值，否则 undefined */
function common<K extends keyof RawNote>(key: K): RawNote[K] | undefined {
    const list = notes.value;
    if (!list.length) return undefined;
    const v = list[0][key];
    return list.every(n => n[key] === v) ? v : undefined;
}

function patch(p: Partial<RawNote>): void {
    ed.patchNotes(p);
}

// 依赖 dirty：谱面是 shallowRef，就地改动不会触发 computed
const tickOf = computed(() => {
    void ed.dirty.value;
    return first.value ? Math.round(noteTick(first.value, sigSegments(ed.chart.value))) : 0;
});

/** 改 bar/rhythm 时同步重算 timeMs（保持 tick 为真值）；输入一律夹到合规范围 */
function setPos(field: 'bar' | 'rhythm', raw: string): void {
    const n = first.value;
    if (!n) return;
    const v = Number(raw);
    const value =
        field === 'bar'
            ? Math.round(clampNum(v, 0, 100_000, n.bar))
            : Math.round(clampNum(v, 0, Math.max(1, n.rhythmicUnit - 1), n.rhythm));
    if (value === n[field]) return;
    ed.patchNotes({ [field]: value } as Partial<RawNote>);
    ed.recomputeTiming();
}

function setLane(field: 'laneStartFloat' | 'laneEndFloat', raw: string): void {
    const n = first.value;
    if (!n) return;
    const laneCount = ed.chart.value.laneCount;
    const v = clampNum(Number(raw), -laneCount, laneCount * 2 - 1, n[field] as number);
    const width = Math.max(1, n.laneEndFloat - n.laneStartFloat + 1);
    if (field === 'laneStartFloat') {
        // 起点顶过终点就把终点推开（保住宽度），而不是把用户填的值夹回去
        const end = v > n.laneEndFloat ? v + width - 1 : n.laneEndFloat;
        ed.patchNotes({ laneStartFloat: v, laneEndFloat: end });
    } else {
        const start = v < n.laneStartFloat ? v - width + 1 : n.laneStartFloat;
        ed.patchNotes({ laneStartFloat: start, laneEndFloat: v });
    }
}

/**
 * 占轨宽度：按输入的轨数改宽度（起点不动），夹在 0.25 ~ 整个轨道的合理范围内。
 * **同时记进画笔**（顶部工具栏那个「占轨」/画布上的幽灵预览）—— 这是面板与工具栏的默认联动：
 * 你在这里调出一个宽度，接下来点出来的音符就是这个宽度。
 */
function setWidth(raw: string | number): void {
    const laneCount = ed.chart.value.laneCount;
    const w = clampNum(Number(raw), 0.25, laneCount * 2, 1);
    ed.setSelectionWidth(w);
    ed.setBrushWidth(w);
}

/** 画笔占轨（不选中音符时也能改）：决定"下一个点出来的音符多宽" */
function pickBrush(raw: string | number): void {
    ed.setBrushWidth(Number(raw));
}

/** 批量操作的入参：平移毫秒 / 时间缩放倍率 */
const shiftMs = ref(0);
const scaleFactor = ref(1);

const rawJson = ref('');
watch(
    first,
    n => {
        rawJson.value = n ? JSON.stringify(n, null, 2) : '';
    },
    { immediate: true }
);

function applyRaw(): void {
    if (!first.value) return;
    try {
        const parsed = JSON.parse(rawJson.value) as RawNote;
        ed.patchNotes(parsed, [first.value.id]);
    } catch {
        /* 解析不了就不应用，用户继续改 */
    }
}
</script>

<template>
    <div class="inspector">
        <p v-if="!notes.length" class="muted small">选中一个音符后在这里改属性。<br />按住 Shift 点选可多选，空白处拖拽框选。</p>

        <template v-else>
            <div class="head xs">
                <span v-if="multi">已选中 {{ notes.length }} 个音符（显示公共值）</span>
                <span v-else>音符 #{{ first?.id }} · {{ first ? opLabel(first.op) : '' }}</span>
            </div>

            <label class="field">
                <span class="lbl">操作码（种类）</span>
                <select
                    :value="common('op') ?? ''"
                    :title="first ? opOf(first.op)?.hint : ''"
                    @change="first && ed.changeOp(first.id, Number(($event.target as HTMLSelectElement).value))"
                >
                    <option v-if="common('op') === undefined" value="">（多个值）</option>
                    <option v-for="o in CHART_OPS" :key="o.op" :value="o.op">{{ o.label }}（{{ o.name }} · {{ o.op }}）</option>
                </select>
            </label>

            <div class="grid2">
                <label class="field"><span class="lbl">小节</span>
                    <input type="number" :value="common('bar') ?? ''" @change="setPos('bar', ($event.target as HTMLInputElement).value)" />
                </label>
                <label class="field"><span class="lbl">rhythm</span>
                    <input type="number" :value="common('rhythm') ?? ''" @change="setPos('rhythm', ($event.target as HTMLInputElement).value)" />
                </label>
                <label class="field"><span class="lbl">轨道起 (浮点)</span>
                    <input type="number" step="0.25" :value="common('laneStartFloat') ?? ''" @change="setLane('laneStartFloat', ($event.target as HTMLInputElement).value)" />
                </label>
                <label class="field"><span class="lbl">轨道止 (浮点)</span>
                    <input type="number" step="0.25" :value="common('laneEndFloat') ?? ''" @change="setLane('laneEndFloat', ($event.target as HTMLInputElement).value)" />
                </label>
            </div>

            <label class="field">
                <span class="lbl">占轨宽度（轨）· 每个键可以不一样 · 会记为画笔宽度</span>
                <input type="number" step="0.25" min="0.25" :value="common('width') ?? ''" @change="setWidth(($event.target as HTMLInputElement).value)" />
            </label>
            <div class="quick">
                <button v-for="w in [1, 2, 3, 4, 6, 8]" :key="w" class="q" :title="`设成 ${w} 轨宽`" @click="setWidth(w)">
                    {{ w }}
                </button>
                <span class="xs mute-2">快捷宽度（保持各自起点）</span>
            </div>

            <div class="readonly xs mono">
                tick {{ tickOf }} · time {{ first?.timeMs }}ms
                <template v-if="first && !isComboOp(first.op)"> · width {{ first.width }} · laneWidth {{ first.laneWidth }}</template>
            </div>

            <div class="checks">
                <label><input type="checkbox" :checked="common('critical') === true" @change="patch({ critical: ($event.target as HTMLInputElement).checked })" /> critical</label>
                <label><input type="checkbox" :checked="common('flick') === true" @change="patch({ flick: ($event.target as HTMLInputElement).checked })" /> flick</label>
                <label><input type="checkbox" :checked="common('judgement') !== false" @change="patch({ judgement: ($event.target as HTMLInputElement).checked })" /> 判定</label>
                <label><input type="checkbox" :checked="common('visible') !== false" @change="patch({ visible: ($event.target as HTMLInputElement).checked })" /> 可见</label>
                <label><input type="checkbox" :checked="common('slideAlong') === true" @change="patch({ slideAlong: ($event.target as HTMLInputElement).checked })" /> slideAlong</label>
            </div>

            <div class="grid2">
                <label class="field"><span class="lbl">方向</span>
                    <select :value="common('direction') ?? 'Normal'" @change="patch({ direction: ($event.target as HTMLSelectElement).value as RawNote['direction'] })">
                        <option value="Normal">Normal</option>
                        <option value="Left">Left</option>
                        <option value="Right">Right</option>
                    </select>
                </label>
                <label class="field"><span class="lbl">fever</span>
                    <select :value="String(common('fever') ?? '')" @change="patch({ fever: ($event.target as HTMLSelectElement).value === '' ? null : Number(($event.target as HTMLSelectElement).value) })">
                        <option value="">（空）</option>
                        <option value="0">0</option>
                        <option value="1">1</option>
                        <option value="2">2</option>
                    </select>
                </label>
            </div>

            <details class="adv">
                <summary class="xs">高级（引擎字段）</summary>
                <label class="field"><span class="lbl">judgementType</span>
                    <input :value="common('judgementType') ?? ''" @change="patch({ judgementType: ($event.target as HTMLInputElement).value })" />
                </label>
                <label class="field"><span class="lbl">judgementAreaOffset</span>
                    <input :value="common('judgementAreaOffset') ?? ''" @change="patch({ judgementAreaOffset: ($event.target as HTMLInputElement).value })" />
                </label>
                <label class="field"><span class="lbl">alpha</span>
                    <input :value="common('alpha') ?? ''" @change="patch({ alpha: ($event.target as HTMLInputElement).value })" />
                </label>
                <label class="field"><span class="lbl">lineEase</span>
                    <select :value="common('lineEase') ?? 'Linear'" @change="patch({ lineEase: ($event.target as HTMLSelectElement).value })">
                        <option>Linear</option>
                        <option>EaseIn</option>
                        <option>EaseOut</option>
                    </select>
                </label>
                <div class="xs mute-2">
                    src: {{ JSON.stringify(common('src') ?? first?.src ?? []) }} · lineIds: {{ JSON.stringify(first?.lineIds ?? []) }}
                    · pair: {{ first?.pairNoteId ?? 0 }}
                </div>
            </details>

            <details v-if="!multi" class="adv">
                <summary class="xs">原始 JSON（改完失焦生效）</summary>
                <textarea v-model="rawJson" rows="8" class="mono" @blur="applyRaw" />
            </details>

            <p class="xs mute-2">画布上再点一下这个键就在形态链里循环（单键→上/左/右划→连线；长条头尾→连线→隐藏→轨迹头尾；中继→连线→辅助点）。</p>

            <details class="batch">
                <summary class="batch-head xs">批量操作（对选中的 {{ notes.length }} 个）</summary>
                <div class="quick">
                    <button class="q" title="选中同类型的全部音符" @click="ed.selectSameOp()"><NavIcon name="list" :size="12" /> 同类型</button>
                    <button class="q" title="选中轨道有重叠的全部音符" @click="ed.selectSameLane()"><NavIcon name="grid" :size="12" /> 同轨道</button>
                    <button class="q" title="左右镜像（轨道 0↔23）" @click="ed.mirrorSelection()"><NavIcon name="flip" :size="12" /> 镜像</button>
                </div>
                <div class="quick">
                    <input v-model.number="shiftMs" class="mini-num" type="number" step="50" title="整体平移的毫秒数（正数往后）" />
                    <button class="q" title="把选区整体平移这么多毫秒" @click="ed.shiftSelectionTime(Number(shiftMs) || 0)"><NavIcon name="hand" :size="12" /> 平移</button>
                    <input v-model.number="scaleFactor" class="mini-num" type="number" step="0.05" min="0.1" title="时间缩放倍率" />
                    <button class="q" title="以选区最早音符为基准，把时间按倍率拉开/压缩" @click="ed.scaleSelectionTime(Number(scaleFactor) || 1)"><NavIcon name="zoomIn" :size="12" /> 缩放</button>
                </div>
            </details>

            <div class="actions">
                <button class="mini-btn" @click="ed.copy()"><NavIcon name="copy" :size="12" /> 复制</button>
                <button class="mini-btn" @click="ed.duplicate()"><NavIcon name="plus" :size="12" /> 原地复制</button>
                <button v-if="!multi" class="mini-btn" title="选中同一时刻的全部音符（多押）" @click="first && ed.selectSameTime(first.id)">
                    <NavIcon name="clock" :size="12" /> 同时刻
                </button>
                <button class="mini-btn danger" @click="ed.deleteSelection()"><NavIcon name="trash" :size="12" /> 删除</button>
            </div>
        </template>

        <!--
            画笔（与顶部工具栏同一个值）：决定"下一个点出来的音符多宽"。
            选中音符时上面改宽度会带过来，这里改了工具栏/画布幽灵预览立刻跟着变。
        -->
        <div class="brush">
            <div class="lbl">画笔占轨（放下一个音符时用）</div>
            <div class="quick">
                <button
                    v-for="w in [1, 2, 3, 4, 6, 8]"
                    :key="w"
                    class="q"
                    :class="{ on: ed.tool.value.width === w }"
                    :title="`画笔设成 ${w} 轨宽`"
                    @click="pickBrush(w)"
                >
                    {{ w }}
                </button>
                <input
                    class="mini-num"
                    type="number"
                    min="0.25"
                    max="24"
                    step="0.25"
                    title="画笔占轨宽度（0.25 轨一档）"
                    :value="ed.tool.value.width"
                    @change="pickBrush(($event.target as HTMLInputElement).value)"
                />
                <span class="xs mute-2">轨</span>
            </div>
            <p class="xs mute-2">点画布 = 放下这个宽度的音符；横向拖一下则按拖出来的范围。选中音符会把它的宽度带过来。</p>
        </div>
    </div>
</template>

<style scoped>
.inspector { display: flex; flex-direction: column; gap: var(--space-2); }
.head { color: var(--text-dim); }
.field { display: flex; flex-direction: column; gap: 2px; }
.lbl { font-size: 11px; color: var(--text-mute); }
input, select, textarea {
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text);
    padding: 3px 6px;
    font-size: var(--text-xs);
    width: 100%;
}
.grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: var(--space-2); }
.quick { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.q {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 3px;
    min-width: 26px;
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text-dim);
    padding: 2px 6px;
    font-size: var(--text-xs);
    white-space: nowrap;
}
.q:hover { color: var(--accent); border-color: var(--accent); }
.q.on { color: var(--accent); border-color: var(--accent); background: var(--accent-soft); }
/* 画笔占轨：和顶部工具栏共用同一个值，放在面板最下面 */
.brush {
    display: flex;
    flex-direction: column;
    gap: 4px;
    border-top: 1px solid var(--border-subtle);
    padding-top: var(--space-2);
}
.batch { border-top: 1px solid var(--border-subtle); padding-top: var(--space-2); display: flex; flex-direction: column; gap: 4px; }
.batch-head { color: var(--text-mute); }
.mini-num {
    width: 66px;
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text);
    padding: 2px 4px;
    font-size: var(--text-xs);
}
.readonly { color: var(--text-mute); }
/* 复选框排成等宽三列：以前 flex-wrap 会把「判定」「可见」挤成两行（"判 / 定"） */
.checks { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 4px 6px; }
.checks label { display: inline-flex; align-items: center; gap: 3px; font-size: var(--text-xs); color: var(--text-dim); white-space: nowrap; min-width: 0; }
.checks input { width: auto; flex: none; }
.adv { border-top: 1px solid var(--border-subtle); padding-top: var(--space-2); display: flex; flex-direction: column; gap: var(--space-2); }
.adv summary { cursor: pointer; color: var(--text-mute); }
.actions { display: flex; gap: var(--space-2); flex-wrap: wrap; }
.mini-btn {
    flex: 1;
    min-width: 62px;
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
.mini-btn:hover { color: var(--text); }
.mini-btn.danger:hover { color: var(--danger); border-color: var(--danger); }
</style>
