<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import type { NoteSkinPack } from '@/types/chart';
import { drawBrushIcon, type NoteSkinImage } from './noteSkinDraw';

/**
 * 工具栏画笔图标：用官方音符素材（加载到的皮肤精灵）画一颗小音符，
 * 拿不到皮肤时退回同色系的色块/箭头/菱形（与画布上的画法一致）。
 */
const props = withDefaults(
    defineProps<{
        op: number;
        skin?: NoteSkinPack | null;
        skinImage?: NoteSkinImage | null;
        width?: number;
        height?: number;
    }>(),
    { skin: null, skinImage: null, width: 30, height: 20 }
);

const canvas = ref<HTMLCanvasElement | null>(null);

function render(): void {
    const el = canvas.value;
    if (!el) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = props.width;
    const h = props.height;
    el.width = Math.round(w * dpr);
    el.height = Math.round(h * dpr);
    el.style.width = `${w}px`;
    el.style.height = `${h}px`;
    const ctx = el.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawBrushIcon(ctx, props.op, props.skin, props.skinImage, w, h);
}

onMounted(render);
watch(() => [props.op, props.skin, props.skinImage, props.width, props.height], render);
</script>

<template>
    <canvas ref="canvas" class="brush-icon" aria-hidden="true" />
</template>

<style scoped>
.brush-icon {
    display: block;
    flex: none;
}
</style>
