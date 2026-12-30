<script setup lang="ts">
import { ref, watch } from 'vue';
import { puzzleApi, type PuzzleLevel } from '@/api/puzzle';
import { forumMediaApi } from '@/api/forum';
import { ApiError } from '@/api/http';
import BaseButton from '@/components/ui/BaseButton.vue';
import BaseField from '@/components/ui/BaseField.vue';
import Modal from '@/components/ui/Modal.vue';

/**
 * 把当前自定义关卡发布到论坛「华容道」板块。
 * 底图若是本机上传的图片(data URL)，会先传到论坛媒体拿到 /api/forum/media/... 地址，
 * 再随关卡一起发布 —— 外链曲绘直接用原地址。
 */
const props = defineProps<{
    open: boolean;
    levelSize: number;
    board: readonly number[];
    imageUrl: string | null;
}>();

const emit = defineEmits<{
    close: [];
    published: [result: { level: PuzzleLevel; postId: number }];
}>();

const title = ref('');
const description = ref('');
const error = ref<string | null>(null);
const busy = ref<'image' | 'publish' | null>(null);

watch(
    () => props.open,
    open => {
        if (!open) return;
        title.value = '';
        description.value = '';
        error.value = null;
        busy.value = null;
    }
);

function tileStyle(index: number): Record<string, string> {
    if (!props.imageUrl) return {};
    const row = Math.floor(index / props.levelSize);
    const col = index % props.levelSize;
    const denom = props.levelSize - 1 || 1;
    return {
        backgroundImage: `url("${props.imageUrl}")`,
        backgroundSize: `${props.levelSize * 100}% ${props.levelSize * 100}%`,
        backgroundPosition: `${(col / denom) * 100}% ${(row / denom) * 100}%`,
    };
}

async function submit(): Promise<void> {
    if (busy.value) return;
    const t = title.value.trim();
    if (!t) {
        error.value = '先给关卡起个标题';
        return;
    }
    error.value = null;
    try {
        let imageUrl = props.imageUrl ?? undefined;
        if (imageUrl && imageUrl.startsWith('data:')) {
            busy.value = 'image';
            const { media } = await forumMediaApi.uploadImage(imageUrl);
            imageUrl = media.url;
        }
        busy.value = 'publish';
        const res = await puzzleApi.publish({
            title: t,
            description: description.value.trim() || undefined,
            size: props.levelSize,
            board: props.board.slice(),
            imageUrl,
        });
        emit('published', res);
    } catch (e) {
        error.value = e instanceof ApiError ? e.message : '发布失败，请稍后再试';
    } finally {
        busy.value = null;
    }
}
</script>

<template>
    <Modal :open="open" title="发布关卡到论坛" width="540px" :closable="busy === null" @close="emit('close')">
        <h2 class="title">发布关卡到论坛</h2>
        <p class="xs muted sub">
            发布后会在论坛「华容道」板块生成一篇对应帖子，其他玩家点开帖子就能直接游玩，也可以在帖子下回复你的通关记录。
        </p>

        <div class="preview-row">
            <div
                class="preview-board"
                :style="{ gridTemplateColumns: `repeat(${levelSize}, 1fr)` }"
                :aria-label="`${levelSize}×${levelSize} 关卡预览`"
            >
                <span
                    v-for="(tile, i) in board"
                    :key="i"
                    class="preview-cell"
                    :class="{ blank: tile === 0 }"
                    :style="tile ? tileStyle(tile - 1) : {}"
                >
                    <span v-if="tile" class="num">{{ tile }}</span>
                </span>
            </div>
            <div class="preview-info">
                <p><b>{{ levelSize }}×{{ levelSize }}</b> 滑块拼图 · 已确认可解</p>
                <p class="xs muted">
                    {{ imageUrl ? '当前底图会随关卡一起发布' : '当前没有底图，将显示为纯数字方块' }}
                </p>
                <p class="xs muted">通关记录在本机录制：玩家通关后可以分享回放链接，或直接回复这篇帖子。</p>
            </div>
        </div>

        <BaseField label="关卡标题" required hint="最多 60 字；帖子里会显示为「【华容道】标题」">
            <input v-model="title" type="text" maxlength="60" placeholder="例如：星之鼓动 4×4 挑战" :disabled="busy !== null" />
        </BaseField>

        <BaseField label="关卡简介" hint="可选，最多 1000 字，支持 Markdown / @ 提及">
            <textarea
                v-model="description"
                rows="3"
                maxlength="1000"
                placeholder="给挑战者留句话…"
                :disabled="busy !== null"
            />
        </BaseField>

        <p v-if="error" class="error" role="alert">{{ error }}</p>

        <div class="actions">
            <span class="xs muted">{{ description.length }} / 1000</span>
            <span class="spacer" />
            <BaseButton :disabled="busy !== null" @click="emit('close')">取消</BaseButton>
            <BaseButton variant="primary" :loading="busy !== null" @click="submit">
                {{ busy === 'image' ? '上传底图中…' : busy === 'publish' ? '发布中…' : '发布到论坛' }}
            </BaseButton>
        </div>
    </Modal>
</template>

<style scoped>
.title { font-size: var(--text-md); padding-right: 36px; }
.sub { margin: var(--space-1) 0 var(--space-3); line-height: 1.6; }

.preview-row {
    display: flex;
    gap: var(--space-3);
    align-items: center;
    padding: var(--space-3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-elev-2);
    margin-bottom: var(--space-4);
}
.preview-board {
    display: grid;
    gap: 1px;
    width: 112px;
    aspect-ratio: 1;
    flex: none;
    border-radius: var(--radius-sm);
    overflow: hidden;
    background: var(--border);
}
.preview-cell {
    position: relative;
    background-color: var(--bg-elev-3);
    background-repeat: no-repeat;
}
.preview-cell.blank { background: var(--bg-elev-1); }
.num {
    position: absolute;
    left: 1px;
    top: 1px;
    font-size: 7px;
    line-height: 1.4;
    padding: 0 2px;
    border-radius: 2px;
    background: rgba(0, 0, 0, 0.55);
    color: #fff;
    font-weight: 700;
}
.preview-info { display: flex; flex-direction: column; gap: 4px; font-size: var(--text-sm); min-width: 0; }
.preview-info p { margin: 0; line-height: 1.5; }

.field + .field { margin-top: var(--space-3); }
.error {
    margin-top: var(--space-3);
    padding: var(--space-2) var(--space-3);
    border-radius: var(--radius);
    background: var(--danger-soft);
    color: var(--danger);
    font-size: var(--text-sm);
}
.actions { display: flex; align-items: center; gap: var(--space-2); margin-top: var(--space-4); }
.spacer { flex: 1; }
</style>
