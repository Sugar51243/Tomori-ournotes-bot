<script setup lang="ts">
export interface TabItem {
    key: string;
    label: string;
    count?: number;
}

defineProps<{ tabs: TabItem[]; modelValue: string }>();
const emit = defineEmits<{ 'update:modelValue': [string] }>();
</script>

<template>
    <div class="tabs" role="tablist">
        <button
            v-for="tab in tabs"
            :key="tab.key"
            class="tab"
            role="tab"
            :class="{ on: tab.key === modelValue }"
            :aria-selected="tab.key === modelValue"
            @click="emit('update:modelValue', tab.key)"
        >
            {{ tab.label }}
            <span v-if="tab.count !== undefined" class="count">{{ tab.count }}</span>
        </button>
    </div>
</template>

<style scoped>
.tabs {
    display: flex;
    gap: var(--space-1);
    border-bottom: 1px solid var(--border);
    overflow-x: auto;
    scrollbar-width: none;
}
.tabs::-webkit-scrollbar { display: none; }

.tab {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    background: none;
    border: 0;
    border-bottom: 2px solid transparent;
    padding: var(--space-3) var(--space-4);
    color: var(--text-dim);
    font-size: var(--text-base);
    white-space: nowrap;
    transition: color var(--transition), border-color var(--transition);
}
.tab:hover { color: var(--text); }
.tab.on {
    color: var(--accent);
    border-bottom-color: var(--accent);
    font-weight: 600;
}
.count {
    font-size: var(--text-xs);
    color: var(--text-mute);
    background: var(--bg-elev-3);
    border-radius: var(--radius-pill);
    padding: 0 6px;
    min-width: 18px;
    text-align: center;
}
.tab.on .count { color: var(--accent); background: var(--accent-soft); }
</style>
