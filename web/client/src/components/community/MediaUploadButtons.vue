<script setup lang="ts">
import { ref } from 'vue';
import { forumMediaApi } from '@/api/forum';
import { ApiError } from '@/api/http';
import { ImageError, assertVideoFile, fileToMediaDataUrl } from '@/utils/image';
import { useToastStore } from '@/stores/toast';
import BaseButton from '@/components/ui/BaseButton.vue';
import NavIcon from '@/components/layout/NavIcon.vue';

/**
 * 正文/评论框的「图片 / 视频」上传按钮。
 * 传完只往外 emit 一段可插入的文本 —— 插到哪儿(光标处还是结尾)由各个编辑框自己决定。
 *
 * 图片在浏览器里先压到最长边 1920 再传 data URL(GIF 原样保留动图);
 * 视频裸流直传、不转码, 所以有上传进度 —— 上百 MB 的东西没进度条用户会以为卡死了。
 */
defineProps<{ disabled?: boolean }>();
const emit = defineEmits<{ insert: [text: string] }>();

const toast = useToastStore();
const imageInput = ref<HTMLInputElement | null>(null);
const videoInput = ref<HTMLInputElement | null>(null);
const busy = ref<'image' | 'video' | null>(null);
const videoPercent = ref(0);

function fail(e: unknown, fallback: string): void {
    if (e instanceof ImageError || e instanceof ApiError) toast.error(e.message);
    else toast.error(fallback);
}

/** 选完清掉 input 的值, 否则连着选同一个文件不会再触发 change */
function reset(input: HTMLInputElement | null): void {
    if (input) input.value = '';
}

async function onImagePicked(e: Event): Promise<void> {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    reset(input);
    if (!file || busy.value) return;

    busy.value = 'image';
    try {
        const dataUrl = await fileToMediaDataUrl(file);
        const { media } = await forumMediaApi.uploadImage(dataUrl);
        emit('insert', `![图片](${media.url})`);
        toast.success('图片已插入');
    } catch (err) {
        fail(err, '图片上传失败，请稍后再试');
    } finally {
        busy.value = null;
    }
}

async function onVideoPicked(e: Event): Promise<void> {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    reset(input);
    if (!file || busy.value) return;

    busy.value = 'video';
    videoPercent.value = 0;
    try {
        assertVideoFile(file);
        const { media } = await forumMediaApi.uploadVideo(file, p => (videoPercent.value = p));
        emit('insert', `<video src="${media.url}" controls></video>`);
        toast.success('视频已插入，发布前可以先在「预览」里看一眼');
    } catch (err) {
        fail(err, '视频上传失败，请稍后再试');
    } finally {
        busy.value = null;
    }
}
</script>

<template>
    <div class="media-buttons">
        <BaseButton size="sm" :disabled="disabled || busy !== null" @click="imageInput?.click()">
            <NavIcon name="image" :size="14" /> {{ busy === 'image' ? '上传中…' : '图片' }}
        </BaseButton>
        <BaseButton size="sm" :disabled="disabled || busy !== null" @click="videoInput?.click()">
            <NavIcon name="video" :size="14" />
            {{ busy === 'video' ? `上传中 ${videoPercent}%` : '视频' }}
        </BaseButton>

        <input ref="imageInput" type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden @change="onImagePicked" />
        <input ref="videoInput" type="file" accept="video/mp4,video/webm,.mp4,.webm" hidden @change="onVideoPicked" />
    </div>
</template>

<style scoped>
.media-buttons {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
}
</style>
