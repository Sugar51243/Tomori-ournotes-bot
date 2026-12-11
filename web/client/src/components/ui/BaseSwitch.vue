<script setup lang="ts">
/** 开关。导入记录的每个可见性类别各一个。 */
withDefaults(defineProps<{ modelValue: boolean; label?: string; disabled?: boolean }>(), {
    label: '',
    disabled: false,
});

const emit = defineEmits<{ 'update:modelValue': [value: boolean] }>();

function toggle(event: Event): void {
    emit('update:modelValue', (event.target as HTMLInputElement).checked);
}
</script>

<template>
    <label class="switch" :class="{ disabled }">
        <input
            type="checkbox"
            role="switch"
            :checked="modelValue"
            :disabled="disabled"
            :aria-checked="modelValue"
            @change="toggle"
        />
        <span class="track" aria-hidden="true"><span class="knob" /></span>
        <span v-if="label" class="text">{{ label }}</span>
    </label>
</template>

<style scoped>
.switch {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    cursor: pointer;
    user-select: none;
}
.switch.disabled { cursor: not-allowed; opacity: 0.55; }

/* 真 input 藏起来但保留可聚焦性, 键盘用户照样能 Tab 过来 */
input {
    position: absolute;
    width: 1px;
    height: 1px;
    opacity: 0;
    margin: 0;
}
.track {
    position: relative;
    width: 34px;
    height: 20px;
    border-radius: var(--radius-pill);
    background: var(--bg-elev-3);
    border: 1px solid var(--border);
    transition: background var(--transition), border-color var(--transition);
    flex: none;
}
.knob {
    position: absolute;
    top: 2px;
    left: 2px;
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: var(--text-mute);
    transition: transform var(--transition), background var(--transition);
}
input:checked + .track {
    background: var(--accent);
    border-color: var(--accent);
}
input:checked + .track .knob {
    transform: translateX(14px);
    background: var(--on-accent);
}
input:focus-visible + .track {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
}
.text { font-size: var(--text-xs); color: var(--text-dim); }
</style>
