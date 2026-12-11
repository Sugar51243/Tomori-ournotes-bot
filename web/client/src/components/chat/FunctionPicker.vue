<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { ChatFunction } from '@/types/api';
import NavIcon from '@/components/layout/NavIcon.vue';
import { useScrollLock } from '@/composables/useScrollLock';

/**
 * 查询功能选择器。
 *
 * 之前是一个平铺 22 个按钮的下拉面板 —— 既看不出每个功能是干什么的, 找起来也要一行行扫。
 * 现在改成命令面板: 带搜索、按类别分组、每一项都带一句说明, 并且能键盘操作。
 */
const props = defineProps<{
    open: boolean;
    functions: ChatFunction[];
    groups: Record<string, string>;
    modelValue: string;
}>();

const emit = defineEmits<{ 'update:modelValue': [string]; close: [] }>();

const query = ref('');
const searchEl = ref<HTMLInputElement | null>(null);
const activeIndex = ref(0);

/** "自动识别" 单独提到最前面 —— 它是大多数时候该选的那个 */
const autoFn = computed(() => props.functions.find(f => f.key === 'auto'));
const rest = computed(() => props.functions.filter(f => f.key !== 'auto'));

const matched = computed(() => {
    const q = query.value.trim().toLowerCase();
    if (!q) return rest.value;
    return rest.value.filter(
        f =>
            f.label.toLowerCase().includes(q) ||
            f.desc.toLowerCase().includes(q) ||
            (props.groups[f.group] ?? '').toLowerCase().includes(q)
    );
});

/** 按类别分组, 顺序跟服务端给的一致 */
const grouped = computed(() => {
    const order: string[] = [];
    const map = new Map<string, ChatFunction[]>();
    for (const f of matched.value) {
        if (!map.has(f.group)) {
            map.set(f.group, []);
            order.push(f.group);
        }
        map.get(f.group)!.push(f);
    }
    return order.map(key => ({ key, label: props.groups[key] ?? key, items: map.get(key)! }));
});

/** 键盘上下键要遍历的扁平列表 */
const flat = computed<ChatFunction[]>(() => [
    ...(autoFn.value && (!query.value.trim() || autoFn.value.label.includes(query.value.trim())) ? [autoFn.value] : []),
    ...grouped.value.flatMap(g => g.items),
]);

watch(flat, () => {
    activeIndex.value = Math.max(0, flat.value.findIndex(f => f.key === props.modelValue));
});

watch(
    () => props.open,
    async isOpen => {
        if (!isOpen) return;
        query.value = '';
        await nextTick();
        searchEl.value?.focus();
        activeIndex.value = Math.max(0, flat.value.findIndex(f => f.key === props.modelValue));
    }
);

function pick(fn: ChatFunction): void {
    emit('update:modelValue', fn.key);
    emit('close');
}

// 选择浮层打开时锁住背景滚动
useScrollLock(() => props.open);

function onKeydown(e: KeyboardEvent): void {
    /*
     * 这份监听挂在 document 上、一直活着：面板关着的时候绝不能再吃按键。
     * 以前没这道门控 —— 查询页用鼠标选完功能、在输入框按回车发消息时，
     * 事件冒泡到这里会用**过期的 activeIndex** 再 emit 一次，把刚选的功能改回去；
     * 方向键、Esc 也会被无差别 preventDefault 吞掉。
     */
    if (!props.open) return;
    if (e.key === 'Escape') {
        e.preventDefault();
        emit('close');
        return;
    }
    if (e.key === 'ArrowDown') {
        e.preventDefault();
        activeIndex.value = Math.min(activeIndex.value + 1, flat.value.length - 1);
    } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        activeIndex.value = Math.max(activeIndex.value - 1, 0);
    } else if (e.key === 'Enter') {
        e.preventDefault();
        const target = flat.value[activeIndex.value];
        if (target) pick(target);
    }
}

/** 键盘选中项滚动进视野 */
watch(activeIndex, async () => {
    await nextTick();
    document.querySelector('.picker-item.active')?.scrollIntoView({ block: 'nearest' });
});

onMounted(() => document.addEventListener('keydown', onKeydown));
onBeforeUnmount(() => document.removeEventListener('keydown', onKeydown));

function indexOf(fn: ChatFunction): number {
    return flat.value.indexOf(fn);
}
</script>

<template>
    <Transition name="fade">
        <div v-if="open" class="overlay" @click.self="emit('close')">
            <div class="picker" role="dialog" aria-modal="true" aria-label="选择查询功能">
                <header class="head">
                    <NavIcon name="search" :size="16" />
                    <input
                        ref="searchEl"
                        v-model="query"
                        class="search"
                        type="text"
                        placeholder="搜索功能，或直接用方向键选择…"
                        @keydown.stop="onKeydown"
                    />
                    <button class="close" aria-label="关闭" @click="emit('close')">
                        <NavIcon name="close" :size="18" />
                    </button>
                </header>

                <div class="list">
                    <!-- 自动识别单独置顶 -->
                    <button
                        v-if="autoFn && flat.includes(autoFn)"
                        class="item auto"
                        :class="{ active: indexOf(autoFn) === activeIndex, on: autoFn.key === modelValue }"
                        @click="pick(autoFn)"
                        @mouseenter="activeIndex = indexOf(autoFn)"
                    >
                        <span class="item-main">
                            <span class="item-label">
                                {{ autoFn.label }}
                                <span class="badge">推荐</span>
                            </span>
                            <span class="item-desc">{{ autoFn.desc }}</span>
                        </span>
                        <NavIcon v-if="autoFn.key === modelValue" name="check" :size="16" class="tick" />
                    </button>

                    <template v-for="group in grouped" :key="group.key">
                        <div class="group-title">{{ group.label }}</div>
                        <button
                            v-for="fn in group.items"
                            :key="fn.key"
                            class="item"
                            :class="{ active: indexOf(fn) === activeIndex, on: fn.key === modelValue }"
                            @click="pick(fn)"
                            @mouseenter="activeIndex = indexOf(fn)"
                        >
                            <span class="item-main">
                                <span class="item-label">
                                    {{ fn.label }}
                                    <span v-if="fn.kind === 'json'" class="badge subtle">返回数据</span>
                                </span>
                                <span class="item-desc">{{ fn.desc }}</span>
                            </span>
                            <NavIcon v-if="fn.key === modelValue" name="check" :size="16" class="tick" />
                        </button>
                    </template>

                    <p v-if="!flat.length" class="empty">没有匹配的功能，换个词试试</p>
                </div>

                <footer class="foot xs">
                    <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
                    <span><kbd>Enter</kbd> 确定</span>
                    <span><kbd>Esc</kbd> 关闭</span>
                </footer>
            </div>
        </div>
    </Transition>
</template>

<style scoped>
.overlay {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal);
    background: var(--bg-overlay);
    display: flex;
    align-items: flex-start;
    justify-content: center;
    padding: 12vh var(--space-4) var(--space-4);
    backdrop-filter: blur(2px);
}
.picker {
    width: min(620px, 100%);
    max-height: 70vh;
    display: flex;
    flex-direction: column;
    background: var(--bg-elev-1);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-lg);
    overflow: hidden;
}

.head {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-3) var(--space-4);
    border-bottom: 1px solid var(--border);
    color: var(--text-mute);
    flex: none;
}
.search {
    flex: 1;
    background: none;
    border: 0;
    font-size: var(--text-md);
    color: var(--text);
    outline: none;
}
.search::placeholder { color: var(--text-mute); }
.close {
    background: none;
    border: 0;
    color: var(--text-mute);
    padding: var(--space-1);
    border-radius: var(--radius-sm);
}
.close:hover { background: var(--bg-hover); color: var(--text); }

.list { overflow-y: auto; padding: var(--space-2); flex: 1; }

.group-title {
    font-size: var(--text-xs);
    color: var(--text-mute);
    padding: var(--space-2) var(--space-3) var(--space-1);
    position: sticky;
    top: 0;
    background: var(--bg-elev-1);
}

.item {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    width: 100%;
    text-align: left;
    background: none;
    border: 0;
    border-radius: var(--radius);
    padding: var(--space-2) var(--space-3);
    color: var(--text-dim);
    transition: background var(--transition);
}
.item.active { background: var(--bg-hover); }
.item.on { color: var(--accent); }
.item.auto { border: 1px solid var(--accent-soft); background: var(--accent-soft); margin-bottom: var(--space-1); }
.item.auto.active { background: color-mix(in srgb, var(--accent) 22%, transparent); }

.item-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.item-label { display: flex; align-items: center; gap: var(--space-2); font-weight: 500; color: var(--text); }
.item.on .item-label { color: var(--accent); }
.item-desc { font-size: var(--text-xs); color: var(--text-mute); line-height: 1.5; }
.tick { flex: none; color: var(--accent); }

.badge {
    font-size: 10px;
    padding: 0 5px;
    border-radius: var(--radius-sm);
    background: var(--accent);
    color: var(--on-accent);
    font-weight: 600;
}
.badge.subtle { background: var(--bg-elev-3); color: var(--text-mute); }

.empty { padding: var(--space-6); text-align: center; color: var(--text-mute); font-size: var(--text-sm); }

.foot {
    display: flex;
    gap: var(--space-4);
    padding: var(--space-2) var(--space-4);
    border-top: 1px solid var(--border);
    color: var(--text-mute);
    flex: none;
}
kbd {
    display: inline-block;
    min-width: 18px;
    text-align: center;
    padding: 0 4px;
    margin-right: 2px;
    border: 1px solid var(--border-strong);
    border-radius: 4px;
    background: var(--bg-elev-2);
    font-size: 10px;
}
</style>
