<script setup lang="ts">
import { computed, ref } from 'vue';
import { avatarColor, initialOf } from '@/utils/format';

/** 头像。加载失败或没填地址时退回"首字 + 确定性配色"的占位块。 */
const props = withDefaults(defineProps<{ name: string; src?: string; size?: number; seed?: string }>(), {
    size: 32,
});

const failed = ref(false);
const showImage = computed(() => !!props.src && !failed.value);
const color = computed(() => avatarColor(props.seed ?? props.name ?? '?'));
</script>

<template>
    <span
        class="avatar"
        :style="{ width: `${size}px`, height: `${size}px`, fontSize: `${Math.round(size * 0.42)}px`, '--c': color }"
    >
        <img v-if="showImage" :src="src" :alt="name" loading="lazy" @error="failed = true" />
        <span v-else class="initial">{{ initialOf(name) }}</span>
    </span>
</template>

<style scoped>
.avatar {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    border-radius: var(--radius-pill);
    overflow: hidden;
    background: var(--c);
    color: #fff;
    font-weight: 600;
    user-select: none;
    border: 1px solid var(--border-subtle);
}
.avatar img {
    width: 100%;
    height: 100%;
    object-fit: cover;
}
.initial {
    line-height: 1;
    transform: translateY(1px);
}
</style>
