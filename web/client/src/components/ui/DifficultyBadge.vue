<script setup lang="ts">
import { computed } from 'vue';
import { DIFFICULTY_LABELS, type ChartDifficulty } from '@/types/chart';

/**
 * 难度徽章。以前 5 个页面各写一份 `.diff-badge` 的 CSS（四色 `#6ecb7a/#57c8f5/#ffb454/#ff6b9d`
 * 逐字复写），改一处就得改五处。
 */
const props = defineProps<{
    difficulty: ChartDifficulty;
    /** 难度等级数字（作者填的 Lv.），有就跟着显示 */
    level?: number | null;
    /** 紧凑模式：只有难度字母，不带 Lv. */
    compact?: boolean;
}>();

const label = computed(() => DIFFICULTY_LABELS[props.difficulty] ?? props.difficulty);
const showLevel = computed(() => !props.compact && props.level !== undefined && props.level !== null);
</script>

<template>
    <span class="diff-badge" :class="props.difficulty">
        {{ label }}<template v-if="showLevel"> · Lv.{{ props.level }}</template>
    </span>
</template>

<style scoped>
.diff-badge {
    display: inline-flex;
    align-items: center;
    padding: 1px 7px;
    border-radius: var(--radius-sm);
    font-size: var(--text-xs);
    font-weight: 700;
    letter-spacing: 0.3px;
    white-space: nowrap;
    border: 1px solid currentColor;
}
.diff-badge.easy { color: #6ecb7a; }
.diff-badge.normal { color: #57c8f5; }
.diff-badge.hard { color: #ffb454; }
.diff-badge.expert { color: #ff6b9d; }
</style>
