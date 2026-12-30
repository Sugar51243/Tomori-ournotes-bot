<script setup lang="ts">
import { computed, ref } from 'vue';
import { PRIMARY_BRUSHES, RARE_BRUSHES, SNAP_OPTIONS } from './chartMath';
import type { ChartEditor } from './useChartEditor';
import type { NoteSkinPack } from '@/types/chart';
import NavIcon from '@/components/layout/NavIcon.vue';
import NoteBrushIcon from './NoteBrushIcon.vue';
import type { NoteSkinImage } from './noteSkinDraw';

/**
 * 工具栏只留**常用**的东西：
 *  第一行：四个工具（选择 / 长条 / 拖时间 / 变速）+ 五个常用画笔（变体靠点键循环）
 *  第二行：分格、显示开关、视图、缩放、撤销重做、批量（对齐/镜像/删除/清空）
 * 冷门操作码不占按钮 —— 属性面板的操作码下拉里全都有。
 *
 * 按钮统一成**等宽**的胶囊（参考 haneoka 谱面编辑器的工具栏）：
 * 画笔图标直接用加载到的官方音符素材画（拿不到皮肤退回同色系色块）。
 */
const props = defineProps<{
    editor: ChartEditor;
    waveformLoading?: boolean;
    /** 官方音符皮肤：拉取中 / 这首歌的谱面没带皮肤（拿不到就用色块画法） */
    skinLoading?: boolean;
    skinUnavailable?: boolean;
    skin?: NoteSkinPack | null;
    skinImage?: NoteSkinImage | null;
}>();
/** 清空是破坏性操作，交给上层弹确认框 */
const emit = defineEmits<{ (e: 'clear'): void }>();
const ed = props.editor;

const snaps = SNAP_OPTIONS;
const showMore = ref(false);

const zoomPct = computed(() => Math.round(ed.view.value.pxPerMs * 1000) / 10);
const selectedCount = computed(() => ed.selection.value.size);
const rareLabel = computed(() => {
    const cur = RARE_BRUSHES.find(o => o.op === ed.tool.value.op);
    return ed.tool.value.mode === 'note' && cur ? cur.label : '更多画笔';
});

function zoom(factor: number): void {
    const center = ed.playheadMs.value;
    ed.view.value.pxPerMs = Math.max(0.005, Math.min(2, ed.view.value.pxPerMs * factor));
    ed.view.value.topMs = Math.max(0, center - 300 / ed.view.value.pxPerMs);
}

function setMode(m: 'select' | 'slide' | 'pan' | 'bpm'): void {
    ed.tool.value.mode = m;
}

function pickOp(op: number): void {
    ed.tool.value.mode = 'note';
    ed.tool.value.op = op;
    showMore.value = false;
}
</script>

<template>
    <div class="toolbar">
        <div class="row">
            <button
                class="tool fixed"
                :class="{ on: ed.tool.value.mode === 'select' }"
                title="选择（V）：点选 / 框选 / 拖动 / 点已选中的键换形态"
                @click="setMode('select')"
            >
                <NavIcon name="cursor" :size="14" /> 选择
            </button>
            <button
                class="tool fixed"
                :class="{ on: ed.tool.value.mode === 'slide' }"
                title="长条（S）：按住拖出一头一尾（不自动铺路径点）；点长条带子可插中继节点，要自动铺点用「长条 / 轨迹」面板的「重算插值」"
                @click="setMode('slide')"
            >
                <NoteBrushIcon :op="20" :skin="skin" :skin-image="skinImage" :width="24" :height="16" /> 长条
            </button>
            <button
                class="tool fixed"
                :class="{ on: ed.tool.value.mode === 'pan' }"
                title="拖时间（H）：按住谱面上下拖动定位时间；任何工具下按住鼠标中键也能拖"
                @click="setMode('pan')"
            >
                <NavIcon name="hand" :size="14" /> 拖时间
            </button>
            <button
                class="tool fixed g-变速"
                :class="{ on: ed.tool.value.mode === 'bpm' }"
                title="变速（P）：在画布上点一下加一个 BPM 变速点；拖标记换小节；右键扫掉。数值在右侧「变速」页签里改"
                @click="setMode('bpm')"
            >
                <NavIcon name="tempo" :size="14" /> 变速
            </button>

            <span class="sep" />
            <button
                v-for="t in PRIMARY_BRUSHES"
                :key="t.op"
                class="tool fixed"
                :class="[`g-${t.group}`, { on: ed.tool.value.mode === 'note' && ed.tool.value.op === t.op }]"
                :title="`${t.label}（${t.name} · ${t.op}）— ${t.hint}`"
                @click="pickOp(t.op)"
            >
                <NoteBrushIcon :op="t.op" :skin="skin" :skin-image="skinImage" :width="28" :height="18" />
                {{ t.label }}
            </button>

            <div v-if="RARE_BRUSHES.length" class="more">
                <button class="tool fixed" :class="{ on: RARE_BRUSHES.some(o => o.op === ed.tool.value.op) && ed.tool.value.mode === 'note' }" title="不常用的画笔" @click="showMore = !showMore">
                    {{ rareLabel }} <NavIcon name="down" :size="12" />
                </button>
                <div v-if="showMore" class="menu">
                    <button v-for="t in RARE_BRUSHES" :key="t.op" class="mi" :class="{ on: ed.tool.value.op === t.op && ed.tool.value.mode === 'note' }" @click="pickOp(t.op)">
                        <NoteBrushIcon :op="t.op" :skin="skin" :skin-image="skinImage" :width="28" :height="18" />
                        <span class="mi-text">
                            <b>{{ t.label }}</b>
                            <span class="xs mute-2">{{ t.name }} · {{ t.op }} — {{ t.hint }}</span>
                        </span>
                    </button>
                </div>
            </div>

            <span class="hint xs mute-2">按 <kbd>?</kbd> 查看操作指南</span>
        </div>

        <div class="row">
            <select v-model="ed.tool.value.snap" class="mini" title="分格（吸附粒度）：从整小节一路细到 1 tick —— 复现官方谱面时用「整 tick」">
                <option v-for="s in snaps" :key="s.key" :value="s.key" :title="s.hint">{{ s.label }}</option>
            </select>

            <!-- 画笔占轨宽度：与右侧「音符」面板同一个值（面板里选中音符会把宽度带过来） -->
            <label class="brush-w" title="画笔占轨：点画布放下的音符就是这个宽度（横向拖一下则按拖出来的范围）。选中音符时右侧面板会把它的宽度带到这里">
                占轨
                <input
                    class="mini num"
                    type="number"
                    min="0.25"
                    max="24"
                    step="0.25"
                    :value="ed.tool.value.width"
                    @change="ed.setBrushWidth(Number(($event.target as HTMLInputElement).value))"
                />
            </label>

            <details class="pop">
                <summary class="tool"><NavIcon name="eye" :size="14" /> 显示 <NavIcon name="down" :size="12" /></summary>
                <div class="menu pad">
                    <label class="opt"><input v-model="ed.tool.value.showHidden" type="checkbox" /> 辅助点</label>
                    <label class="opt"><input v-model="ed.tool.value.showLines" type="checkbox" /> 长条线</label>
                    <label class="opt">
                        <input v-model="ed.tool.value.showWaveform" type="checkbox" /> 波形
                        <span v-if="waveformLoading" class="xs mute-2">解码中…</span>
                    </label>
                    <label class="opt" title="音符套官方皮肤精灵（游戏里长什么样就画什么样）；关掉退回色块画法">
                        <input v-model="ed.tool.value.showSkin" type="checkbox" /> 官方皮肤
                        <span v-if="skinLoading" class="xs mute-2">载入中…</span>
                        <span v-else-if="skinUnavailable" class="xs mute-2">没拿到皮肤，用色块画</span>
                    </label>
                </div>
            </details>

            <div class="seg" role="group" aria-label="视图">
                <button class="tool seg-btn" :class="{ on: ed.view.value.mode === 'fall' }" title="下落视图：谱面朝判定线掉落（滚轮 = 拖时间）" @click="ed.view.value.mode = 'fall'">
                    <NavIcon name="down" :size="14" /> 下落
                </button>
                <button class="tool seg-btn" :class="{ on: ed.view.value.mode === 'roll' }" title="卷帘视图：整首铺开，适合看全局" @click="ed.view.value.mode = 'roll'">
                    <NavIcon name="list" :size="14" /> 卷帘
                </button>
            </div>

            <button class="tool sq" title="缩小（[）" @click="zoom(1 / 1.4)"><NavIcon name="zoomOut" :size="14" /></button>
            <span class="xs mute-2 mono nowrap zoom-pct">{{ zoomPct }}×</span>
            <button class="tool sq" title="放大（]）" @click="zoom(1.4)"><NavIcon name="zoomIn" :size="14" /></button>

            <span class="sep" />
            <button class="tool" :disabled="!ed.canUndo.value" title="撤销（Ctrl+Z）" @click="ed.undo()"><NavIcon name="undo" :size="14" /> 撤销</button>
            <button class="tool" :disabled="!ed.canRedo.value" title="重做（Ctrl+Shift+Z）" @click="ed.redo()"><NavIcon name="redo" :size="14" /> 重做</button>

            <span class="sep" />
            <button class="tool" :disabled="!selectedCount" title="把选中的音符对齐到当前分格" @click="ed.quantizeSelection()">
                <NavIcon name="magnet" :size="14" /> 对齐
            </button>
            <button class="tool" :disabled="!ed.chart.value.notes.length" title="左右镜像：轨道 0↔23 对称翻转（没选中就整谱）" @click="ed.mirrorSelection()">
                <NavIcon name="flip" :size="14" /> 镜像
            </button>
            <button class="tool danger" :disabled="!selectedCount" :title="`删除选中的 ${selectedCount} 个音符（Delete）`" @click="ed.deleteSelection()">
                <NavIcon name="trash" :size="14" /> 删除{{ selectedCount ? `（${selectedCount}）` : '' }}
            </button>
            <button class="tool danger" :disabled="!ed.chart.value.notes.length" title="清空整张谱：删掉全部音符与长条，保留时间轴与素材模板（可撤销）" @click="emit('clear')">
                <NavIcon name="eraser" :size="14" /> 清空
            </button>
        </div>
    </div>
</template>

<style scoped>
.toolbar { display: flex; flex-direction: column; gap: 6px; }
.row { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.sep { width: 1px; height: 18px; background: var(--border); margin: 0 3px; }
.tool {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 4px;
    height: 26px;
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text-dim);
    padding: 0 var(--space-2);
    font-size: var(--text-xs);
    white-space: nowrap;
    cursor: pointer;
}
/*
 * 第一行的工具 / 画笔按钮统一等宽 —— 以前按文字长短各自撑开（"选择" 52px、"拖时间" 68px、
 * "BPM" 46px），同一排按钮长度参差不齐。
 */
.tool.fixed { width: 84px; padding: 0 6px; }
.tool.sq { width: 26px; padding: 0; }
.tool:hover:not(:disabled) { color: var(--text); border-color: var(--border-strong); }
.tool.on { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); font-weight: 600; }
.tool:disabled { opacity: 0.4; cursor: not-allowed; }
.tool.danger:not(:disabled) { border-color: var(--danger); color: var(--danger); }
.tool.danger:hover:not(:disabled) { background: var(--danger-soft); }
.tool.g-判定.on { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }
.tool.g-长条.on { border-color: var(--accent-2); color: var(--accent-2); background: var(--info-soft); }
.tool.g-连线.on { border-color: var(--accent-2); color: var(--accent-2); background: var(--info-soft); }
.tool.g-轨迹.on { border-color: var(--accent-3); color: var(--accent-3); background: var(--bg-elev-3); }
.tool.g-辅助.on { border-color: var(--text-mute); color: var(--text); background: var(--bg-elev-3); }
.tool.g-路径.on { border-color: var(--warn); color: var(--warn); background: var(--warn-soft); }
.tool.g-变速.on { border-color: var(--warn); color: var(--warn); background: var(--warn-soft); }
.hint { margin-left: auto; }
.hint kbd {
    background: var(--bg-elev-3);
    border: 1px solid var(--border);
    border-radius: 4px;
    padding: 0 4px;
    font-family: var(--font-mono);
    font-size: 10px;
}

.seg { display: inline-flex; }
.seg .seg-btn { border-radius: 0; }
.seg .seg-btn:first-child { border-radius: var(--radius-sm) 0 0 var(--radius-sm); }
.seg .seg-btn:last-child { border-radius: 0 var(--radius-sm) var(--radius-sm) 0; margin-left: -1px; }
.seg .seg-btn.on { position: relative; z-index: 1; }
.zoom-pct { min-width: 34px; text-align: center; }

.mini {
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text);
    height: 26px;
    padding: 0 4px;
    font-size: var(--text-xs);
}

/* 触屏：工具栏是编辑器里最密的一片小按钮（鼠标 26px 高，手指点不中） */
@media (pointer: coarse) {
    .tool { height: 34px; padding: 0 10px; }
    .tool.sq { width: 34px; padding: 0; }
    .mini { height: 30px; }
}
.opt { display: inline-flex; align-items: center; gap: 4px; font-size: var(--text-xs); color: var(--text-dim); cursor: pointer; }
.brush-w { display: inline-flex; align-items: center; gap: 4px; font-size: var(--text-xs); color: var(--text-dim); }
.brush-w .num { width: 52px; }

/* 「更多」与「显示」的小浮层 */
.more, .pop { position: relative; }
.pop > summary { list-style: none; }
.pop > summary::-webkit-details-marker { display: none; }
.menu {
    position: absolute;
    top: calc(100% + 4px);
    left: 0;
    z-index: var(--z-dropdown);
    min-width: 240px;
    background: var(--bg-overlay);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    box-shadow: var(--shadow-lg);
    padding: 4px;
    display: flex;
    flex-direction: column;
    gap: 2px;
}
.menu.pad { padding: var(--space-2); min-width: 120px; }
.mi {
    display: flex;
    align-items: center;
    gap: 6px;
    background: none;
    border: 0;
    border-radius: var(--radius-sm);
    color: var(--text-dim);
    padding: 4px 8px;
    font-size: var(--text-xs);
    text-align: left;
}
.mi-text { display: flex; flex-direction: column; align-items: flex-start; gap: 1px; }
.mi:hover { background: var(--bg-hover); color: var(--text); }
.mi.on { color: var(--accent); background: var(--accent-soft); }
</style>
