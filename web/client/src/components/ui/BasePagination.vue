<script setup lang="ts">
import { computed } from 'vue';
import BaseButton from './BaseButton.vue';

/**
 * 分页。两种形态：
 *  - 默认：页码条（列表页）。
 *  - `mode="load-more"`：一个"加载更多"按钮（通知、查询台这类一次只要一屏的场景）。
 *    `loading` 用来显示按钮转圈（请求中别让用户连点）。
 *
 * 总数默认显示；页面自己已经写了"共 N 首"时传 `hide-total`，别重复两遍。
 */
const props = withDefaults(
    defineProps<{
        page: number;
        pageSize: number;
        total: number;
        mode?: 'pages' | 'load-more';
        hideTotal?: boolean;
        /** load-more 模式下正在请求 */
        loading?: boolean;
    }>(),
    { mode: 'pages', hideTotal: false, loading: false }
);
const emit = defineEmits<{ 'update:page': [number] }>();

const pages = computed(() => Math.max(1, Math.ceil(props.total / props.pageSize)));
const canPrev = computed(() => props.page > 1);
const canNext = computed(() => props.page < pages.value);
/** load-more：已经到最后一页了就不显示按钮 */
const hasMore = computed(() => props.total > props.page * props.pageSize);

/** 只显示当前页附近的页码, 免得总页数一多就铺满一行 */
const window = computed(() => {
    const total = pages.value;
    const current = props.page;
    if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
    const out = new Set<number>([1, total, current]);
    for (let d = 1; d <= 2; d++) {
        if (current - d > 1) out.add(current - d);
        if (current + d < total) out.add(current + d);
    }
    return [...out].sort((a, b) => a - b);
});
</script>

<template>
    <!-- 加载更多：一屏一屏往下接（通知、查询台） -->
    <nav v-if="props.mode === 'load-more'" class="pager" aria-label="分页">
        <BaseButton v-if="hasMore" size="sm" :loading="props.loading" @click="emit('update:page', page + 1)">加载更多</BaseButton>
        <span v-else class="muted small">没有更多了</span>
        <span v-if="!props.hideTotal" class="total muted small">共 {{ total }} 条</span>
    </nav>

    <nav v-else-if="pages > 1" class="pager" aria-label="分页">
        <BaseButton size="sm" :disabled="!canPrev" @click="emit('update:page', page - 1)">上一页</BaseButton>

        <template v-for="(p, i) in window" :key="p">
            <span v-if="i > 0 && p - window[i - 1] > 1" class="gap">…</span>
            <button class="num" :class="{ on: p === page }" :aria-current="p === page ? 'page' : undefined" @click="emit('update:page', p)">
                {{ p }}
            </button>
        </template>

        <BaseButton size="sm" :disabled="!canNext" @click="emit('update:page', page + 1)">下一页</BaseButton>
        <span v-if="!props.hideTotal" class="total muted small">共 {{ total }} 条</span>
    </nav>
</template>

<style scoped>
.pager {
    display: flex;
    align-items: center;
    justify-content: center;
    flex-wrap: wrap;
    gap: var(--space-2);
    margin-top: var(--space-5);
}
.num {
    min-width: 30px;
    height: 28px;
    padding: 0 6px;
    border: 1px solid transparent;
    border-radius: var(--radius-sm);
    background: none;
    color: var(--text-dim);
    font-size: var(--text-sm);
}
.num:hover { background: var(--bg-hover); color: var(--text); }
.num.on {
    color: var(--accent);
    background: var(--accent-soft);
    border-color: color-mix(in srgb, var(--accent) 35%, transparent);
    font-weight: 600;
}
.gap { color: var(--text-mute); }
.total { margin-left: var(--space-2); }

/* 触屏：翻页数字是最常点的小目标之一，抬到 36（放在基础规则之后才盖得住） */
@media (pointer: coarse) {
    .num { min-width: 36px; height: 36px; }
}
</style>
