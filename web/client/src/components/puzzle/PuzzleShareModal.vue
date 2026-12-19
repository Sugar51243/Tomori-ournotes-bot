<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { forumApi } from '@/api/forum';
import { ApiError } from '@/api/http';
import { useAuthStore } from '@/stores/auth';
import { useToastStore } from '@/stores/toast';
import { copyText } from '@/utils/download';
import BaseButton from '@/components/ui/BaseButton.vue';
import BaseField from '@/components/ui/BaseField.vue';
import Modal from '@/components/ui/Modal.vue';

/**
 * 通关分享对话框：
 *  - 复制回放链接（打开就能看到逐步通关回放）；
 *  - 直接作为评论回复到关卡帖子（留言 + 回放 Markdown 链接）。
 */
const props = defineProps<{
    open: boolean;
    levelTitle: string;
    postId: number;
    steps: number;
    replayLink: string;
}>();

const emit = defineEmits<{
    close: [];
    replied: [];
}>();

const router = useRouter();
const auth = useAuthStore();
const toast = useToastStore();

const message = ref('');
const error = ref<string | null>(null);
const sending = ref(false);
const copied = ref(false);

const COMMENT_MAX = 2000;

const commentContent = computed(() => {
    const text = message.value.trim() || `我用 ${props.steps} 步通关了《${props.levelTitle}》！`;
    return `${text}\n\n[▶ 观看我的通关回放（${props.steps} 步）](${props.replayLink})`;
});

watch(
    () => props.open,
    open => {
        if (!open) return;
        message.value = `🎉 我用 ${props.steps} 步通关了《${props.levelTitle}》！`;
        error.value = null;
        sending.value = false;
        copied.value = false;
    }
);

function selectText(e: FocusEvent): void {
    (e.target as HTMLInputElement).select();
}

async function copyLink(): Promise<void> {
    if (!props.replayLink) return;
    const ok = await copyText(props.replayLink);
    if (ok) {
        copied.value = true;
        toast.success('回放链接已复制');
    }
}

async function replyToPost(): Promise<void> {
    if (sending.value) return;
    if (!props.replayLink) {
        error.value = '回放链接生成失败，请关闭后重玩本关再试';
        return;
    }
    if (!auth.isLoggedIn) {
        emit('close');
        void router.push({ path: '/login', query: { next: router.currentRoute.value.fullPath } });
        return;
    }
    const content = commentContent.value;
    if (content.length > COMMENT_MAX) {
        error.value = `留言太长了（加上回放链接最多 ${COMMENT_MAX} 字），请缩短一些`;
        return;
    }
    sending.value = true;
    error.value = null;
    try {
        await forumApi.createComment(props.postId, { content });
        toast.success('已回复到关卡帖子');
        emit('replied');
        emit('close');
    } catch (e) {
        error.value = e instanceof ApiError ? e.message : '回复失败，请稍后再试';
    } finally {
        sending.value = false;
    }
}
</script>

<template>
    <Modal :open="open" title="分享通关记录" width="540px" @close="emit('close')">
        <h2 class="title">分享通关记录</h2>
        <p class="xs muted sub">
            《{{ levelTitle }}》 · {{ steps }} 步通关。回放链接会完整记录你的每一步操作，其他人点开可以逐步观看。
        </p>

        <BaseField label="回放链接">
            <div class="link-row">
                <input class="link" :value="replayLink" readonly @focus="selectText" />
                <BaseButton size="sm" :disabled="!replayLink" @click="copyLink">{{ copied ? '已复制' : '复制链接' }}</BaseButton>
            </div>
        </BaseField>

        <BaseField label="留言" hint="发布评论时会自动附上回放链接">
            <textarea v-model="message" rows="3" maxlength="500" placeholder="说点什么…" :disabled="sending" />
        </BaseField>

        <p class="xs muted preview">
            评论内容预览：{{ message.trim() || `我用 ${steps} 步通关了《${levelTitle}》！` }}
            <br />[▶ 观看我的通关回放（{{ steps }} 步）](链接)
        </p>

        <p v-if="!auth.isLoggedIn" class="login-hint xs">
            回复帖子需要先登录；也可以直接复制上面的链接分享给别人。
        </p>
        <p v-if="error" class="error" role="alert">{{ error }}</p>

        <div class="actions">
            <RouterLink
                :to="`/community/forum/post/${postId}#composer`"
                class="direct-link xs"
                @click="emit('close')"
            >
                去原帖直接回复
            </RouterLink>
            <span class="spacer" />
            <BaseButton :disabled="sending" @click="emit('close')">关闭</BaseButton>
            <BaseButton variant="primary" :loading="sending" @click="replyToPost">回复到关卡帖子</BaseButton>
        </div>
    </Modal>
</template>

<style scoped>
.title { font-size: var(--text-md); padding-right: 36px; }
.sub { margin: var(--space-1) 0 var(--space-3); line-height: 1.6; }

.field + .field { margin-top: var(--space-3); }
.link-row { display: flex; gap: var(--space-2); align-items: center; }
.link-row .link { flex: 1; min-width: 0; font-size: var(--text-xs); font-family: var(--font-mono); }

.preview {
    margin-top: var(--space-2);
    padding: var(--space-2) var(--space-3);
    border-radius: var(--radius);
    background: var(--bg-elev-2);
    line-height: 1.6;
    word-break: break-all;
}
.login-hint { margin-top: var(--space-2); color: var(--accent-2); }
.error {
    margin-top: var(--space-2);
    padding: var(--space-2) var(--space-3);
    border-radius: var(--radius);
    background: var(--danger-soft);
    color: var(--danger);
    font-size: var(--text-sm);
}
.actions { display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap; margin-top: var(--space-4); }
.direct-link { color: var(--text-mute); text-decoration: underline; }
.direct-link:hover { color: var(--accent-2); }
.spacer { flex: 1; }
</style>
