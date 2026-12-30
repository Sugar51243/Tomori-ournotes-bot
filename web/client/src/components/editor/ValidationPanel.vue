<script setup lang="ts">
import NavIcon from '@/components/layout/NavIcon.vue';
import type { ChartEditor } from './useChartEditor';

/** 校验结果：错误会挡住发布，警告只提示。点一条就跳到相关音符上 */
const props = defineProps<{ editor: ChartEditor }>();
const ed = props.editor;

function focus(ids?: number[]): void {
    if (!ids?.length) return;
    ed.setSelection(ids);
    const first = ed.chart.value.notes.find(n => n.id === ids[0]);
    if (first) ed.playheadMs.value = first.timeMs;
}
</script>

<template>
    <div class="validation">
        <p v-if="!ed.issues.value.length" class="ok xs">✓ 没有发现问题</p>
        <ul v-else>
            <li v-for="(issue, i) in ed.issues.value" :key="i" :class="issue.level">
                <button class="issue" @click="focus(issue.noteIds)">
                    <span class="badge">{{ issue.level === 'error' ? '错误' : '提示' }}</span>
                    <span class="msg">{{ issue.message }}</span>
                </button>
            </li>
        </ul>
        <button v-if="ed.issues.value.some(i => i.message.includes('时间与小节位置'))" class="fix" @click="ed.recomputeTiming()">
            <NavIcon name="refresh" :size="12" /> 一键按小节位置重算时间
        </button>
    </div>
</template>

<style scoped>
.validation { display: flex; flex-direction: column; gap: var(--space-2); }
.ok { color: var(--ok); }
ul { display: flex; flex-direction: column; gap: 3px; }
.issue { display: flex; gap: 6px; align-items: baseline; width: 100%; text-align: left; background: none; border: 0; padding: 0; color: var(--text-dim); }
li.error .issue { color: var(--danger); }
li.warn .issue { color: var(--text-dim); }
.badge { font-size: 10px; border-radius: var(--radius-sm); padding: 0 4px; background: var(--bg-elev-3); flex: none; }
.msg { font-size: var(--text-xs); }
.fix {
    align-self: flex-start;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text);
    padding: 3px 8px;
    font-size: var(--text-xs);
}
</style>
