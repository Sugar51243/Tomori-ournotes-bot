<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';
import { customChartApi } from '@/api/chart';
import type { ChartEditor } from './useChartEditor';

/**
 * Sonolus 兼容性（校验页签里的一节）。
 *
 * 不重复服务端的映射表 —— 直接问 `/sonolus-check`（规则单一事实源在服务端），
 * 谱面改动后 debounce 再问。只提示、不阻断保存/发布：网页播放器不受这些限制。
 */
const props = defineProps<{ editor: ChartEditor; chartId: number }>();
const ed = props.editor;

type CheckIssue = { level: 'error' | 'warn'; message: string; noteIds?: number[] };
const result = ref<{ playable: boolean; listed: boolean; issues: CheckIssue[] } | null>(null);
const loading = ref(false);
const failed = ref(false);
let timer: ReturnType<typeof setTimeout> | null = null;
let seq = 0;

async function run(): Promise<void> {
    const id = props.chartId;
    if (!id) return;
    loading.value = true;
    failed.value = false;
    const mine = ++seq;
    try {
        const res = await customChartApi.sonolusCheck(id);
        if (mine !== seq) return; // 只认最后一次请求的结果
        result.value = res;
    } catch {
        if (mine === seq) {
            failed.value = true;
            result.value = null;
        }
    } finally {
        if (mine === seq) loading.value = false;
    }
}

function schedule(): void {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void run(), 800);
}

// 谱面改动（autosave 之后服务端才看得到新内容）→ debounce 重新检查
watch(() => ed.saveState.value.status, status => {
    if (status === 'saved') schedule();
});
watch(() => ed.dirty.value, schedule);
void run();

onBeforeUnmount(() => {
    if (timer) clearTimeout(timer);
});

function focus(ids?: number[]): void {
    if (!ids?.length) return;
    ed.setSelection(ids);
    const first = ed.chart.value.notes.find(n => n.id === ids[0]);
    if (first) ed.playheadMs.value = first.timeMs;
}
</script>

<template>
    <section class="sonolus">
        <div class="head xs">
            Sonolus 兼容性
            <span v-if="loading" class="mute-2">检查中…</span>
        </div>

        <p v-if="failed" class="xs mute-2">检查失败（网络或未保存）——保存后会自动重试。</p>
        <template v-else-if="result">
            <p class="xs" :class="result.playable ? 'ok' : 'bad'">
                {{ result.playable ? (result.listed ? '✓ 已上架 Sonolus（发布后可在客户端里玩到）' : '✓ 可以上架（发布后出现在 Sonolus）') : '✗ 不会出现在 Sonolus（引擎跑不了或会缺判定）' }}
            </p>
            <ul v-if="result.issues.length">
                <li v-for="(issue, i) in result.issues" :key="i" :class="issue.level">
                    <button class="issue" @click="focus(issue.noteIds)">
                        <span class="badge">{{ issue.level === 'error' ? '不可上架' : '提示' }}</span>
                        <span class="msg">{{ issue.message }}</span>
                    </button>
                </li>
            </ul>
        </template>
    </section>
</template>

<style scoped>
.sonolus { border-top: 1px solid var(--border-subtle); padding-top: var(--space-2); display: flex; flex-direction: column; gap: 4px; }
.head { color: var(--text-dim); display: flex; gap: 6px; align-items: baseline; }
.ok { color: var(--ok); }
.bad { color: var(--danger); }
ul { display: flex; flex-direction: column; gap: 3px; }
.issue { display: flex; gap: 6px; align-items: baseline; width: 100%; text-align: left; background: none; border: 0; padding: 0; color: var(--text-dim); }
li.error .issue { color: var(--danger); }
.badge { font-size: 10px; border-radius: var(--radius-sm); padding: 0 4px; background: var(--bg-elev-3); flex: none; }
.msg { font-size: var(--text-xs); }
</style>
