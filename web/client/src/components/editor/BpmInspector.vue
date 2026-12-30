<script setup lang="ts">
import { computed } from 'vue';
import { clampNum } from './chartMath';
import type { ChartEditor } from './useChartEditor';
import NavIcon from '@/components/layout/NavIcon.vue';

/**
 * 变速点面板（BPM 画笔的"数值部分"）。
 *
 * 画布上点一下就把点放好了，这里负责改它的**小节**与 **BPM**；下面的列表是全部变速点，
 * 点一行等于在画布上选中它。第 0 小节那条是基准速度（它就是全曲的起始 BPM），
 * 只能改数值、不能删也不能挪走 —— 那两件事在 useChartEditor 里被挡住。
 */
const props = defineProps<{ editor: ChartEditor }>();
/** 改完要立刻落库（和外层「时间点」表格一个规矩：变速是离散操作，不等自动保存） */
const emit = defineEmits<{ (e: 'changed'): void }>();
const ed = props.editor;

const points = computed(() => {
    void ed.dirty.value; // chart 是 shallowRef，就地改动不会自己触发
    return ed.bpmPoints();
});
const current = computed(() => points.value.find(p => p.bar === ed.selectedBpmBar.value) ?? null);

function setBpm(raw: string): void {
    const p = current.value;
    if (!p) return;
    const v = Math.round(clampNum(Number(raw), 1, 1000, p.bpm));
    if (v === p.bpm) return;
    ed.setBpmValue(p.bar, v);
    emit('changed');
}

function setBar(raw: string): void {
    const p = current.value;
    if (!p || p.bar === 0) return;
    const v = Math.round(clampNum(Number(raw), 1, 100_000, p.bar));
    if (v === p.bar) return;
    ed.moveBpmPoint(p.bar, v);
    emit('changed');
}

function remove(): void {
    const p = current.value;
    if (!p) return;
    ed.removeBpmPoint(p.bar);
    emit('changed');
}

function select(bar: number): void {
    ed.selectedBpmBar.value = bar;
}
</script>

<template>
    <div class="inspector">
        <p v-if="!points.length" class="muted small">
            这份谱面还没读到时序信息。用工具栏的「BPM」画笔在画布上点一下就能加变速点。
        </p>
        <template v-else>
            <p class="muted small">
                画布上：<b>点空白</b> = 加变速点 · <b>拖标记</b> = 换小节 · <b>右键扫</b> = 删掉。
            </p>

            <template v-if="current">
                <div class="head xs">
                    <span v-if="current.bar === 0">基准速度（第 0 小节，改它就是改全曲 BPM）</span>
                    <span v-else>第 {{ current.bar }} 小节的变速点</span>
                </div>
                <div class="grid2">
                    <label class="field">
                        <span class="lbl">小节</span>
                        <input
                            type="number"
                            min="1"
                            :disabled="current.bar === 0"
                            :value="current.bar"
                            @change="setBar(($event.target as HTMLInputElement).value)"
                        />
                    </label>
                    <label class="field">
                        <span class="lbl">BPM</span>
                        <input
                            type="number"
                            min="1"
                            max="1000"
                            :value="current.bpm"
                            @change="setBpm(($event.target as HTMLInputElement).value)"
                        />
                    </label>
                </div>
                <div class="actions">
                    <button class="mini-btn" :disabled="current.bar === 0" @click="remove"><NavIcon name="trash" :size="12" /> 删掉这个变速点</button>
                </div>
            </template>
            <p v-else class="muted small">在画布上点一个变速点，或从下面的列表里选一个。</p>

            <div class="list">
                <button
                    v-for="p in points"
                    :key="p.bar"
                    class="row"
                    :class="{ on: ed.selectedBpmBar.value === p.bar }"
                    @click="select(p.bar)"
                >
                    <span class="bar">{{ p.bar === 0 ? '起始' : `第 ${p.bar} 小节` }}</span>
                    <span class="bpm mono">{{ p.bpm }} BPM</span>
                </button>
            </div>
        </template>
    </div>
</template>

<style scoped>
.inspector { display: flex; flex-direction: column; gap: var(--space-2); }
.head { color: var(--text-dim); }
.field { display: flex; flex-direction: column; gap: 2px; }
.lbl { font-size: 11px; color: var(--text-mute); }
input {
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text);
    padding: 3px 6px;
    font-size: var(--text-xs);
    width: 100%;
}
input:disabled { opacity: 0.55; }
.grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: var(--space-2); }
.actions { display: flex; gap: var(--space-2); }
.mini-btn {
    flex: 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 4px;
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text-dim);
    padding: 4px;
    font-size: var(--text-xs);
}
.mini-btn:hover:not(:disabled) { color: var(--danger); border-color: var(--danger); }
.mini-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.list { display: flex; flex-direction: column; gap: 2px; border-top: 1px solid var(--border-subtle); padding-top: var(--space-2); }
.row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: var(--space-2);
    background: none;
    border: 1px solid transparent;
    border-radius: var(--radius-sm);
    color: var(--text-dim);
    padding: 3px 6px;
    font-size: var(--text-xs);
    text-align: left;
}
.row:hover { background: var(--bg-hover); color: var(--text); }
.row.on { border-color: var(--warn); color: var(--warn); background: var(--warn-soft); }
.bpm { color: inherit; }
</style>
