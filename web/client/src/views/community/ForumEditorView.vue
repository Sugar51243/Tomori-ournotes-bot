<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { forumApi } from '@/api/forum';
import { ApiError } from '@/api/http';
import { useAuthStore } from '@/stores/auth';
import { useToastStore } from '@/stores/toast';
import { renderMarkdown } from '@/composables/useMarkdown';
import type { Board } from '@/types/api';
import BaseButton from '@/components/ui/BaseButton.vue';
import BaseField from '@/components/ui/BaseField.vue';
import StateBlock from '@/components/ui/StateBlock.vue';
import BaseTabs from '@/components/ui/BaseTabs.vue';
import NavIcon from '@/components/layout/NavIcon.vue';
import MediaUploadButtons from '@/components/community/MediaUploadButtons.vue';
import MarkdownMediaEditor from '@/components/community/MarkdownMediaEditor.vue';
import { useDirtyGuard } from '@/composables/useDirtyGuard';

/** 发帖 / 编辑, 同一个组件 —— 两者的表单完全一样, 分两份只会让校验规则各自漂移 */
const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const toast = useToastStore();

const editId = computed(() => (route.name === 'forum-edit' ? Number(route.params.id) : null));
const isEdit = computed(() => editId.value !== null);

const boards = ref<Board[]>([]);
const form = reactive({ board: String(route.query.board ?? ''), title: '', content: '' });
const loading = ref(false);
const saving = ref(false);
const error = ref<string | null>(null);
const tab = ref<'write' | 'preview'>('write');

/*
 * 写了半天的帖子不能因为点一下「取消」或误触返回就没了：
 * 提交过（submitted）之前，只要表单里有内容，离开就拦一下。
 */
const submitted = ref(false);
useDirtyGuard({
    isDirty: () => !submitted.value && (form.title.trim().length > 0 || form.content.trim().length > 0),
    message: '还在编辑的帖子不会保存，确定离开吗？',
});

const rendered = computed(() => renderMarkdown(form.content));

const canSubmit = computed(() => !!form.board && form.title.trim().length > 0 && form.content.trim().length > 0);

async function loadBoards(): Promise<void> {
    try {
        const res = await forumApi.boards();
        boards.value = res.items;
        if (!form.board && res.items.length) form.board = res.items[0].slug;
    } catch (e) {
        error.value = e instanceof ApiError ? e.message : '板块列表加载失败';
    }
}

async function loadPost(): Promise<void> {
    if (editId.value === null) return;
    loading.value = true;
    try {
        const res = await forumApi.post(editId.value);
        // 只能改自己的帖子 —— 后端也会校验, 这里只是别让用户白填一通
        if (auth.user && res.post.author.id !== auth.user.id) {
            error.value = '只能编辑自己发布的帖子';
            return;
        }
        form.board = res.post.boardSlug;
        form.title = res.post.title;
        form.content = res.post.content;
    } catch (e) {
        error.value = e instanceof ApiError ? e.message : '帖子加载失败';
    } finally {
        loading.value = false;
    }
}

async function submit(): Promise<void> {
    if (!canSubmit.value || saving.value) return;
    saving.value = true;
    error.value = null;
    try {
        if (isEdit.value && editId.value !== null) {
            await forumApi.updatePost(editId.value, { title: form.title.trim(), content: form.content });
            submitted.value = true;
            toast.success('帖子已更新');
            router.push(`/community/forum/post/${editId.value}`);
        } else {
            const res = await forumApi.createPost({
                board: form.board,
                title: form.title.trim(),
                content: form.content,
            });
            submitted.value = true;
            toast.success('发布成功');
            router.push(`/community/forum/post/${res.post.id}`);
        }
    } catch (e) {
        error.value = e instanceof ApiError ? e.message : '保存失败';
    } finally {
        saving.value = false;
    }
}

/**
 * 正文编辑框。上传按钮给的是**正文串**（`![图片](…)` / `<video …>`），
 * 交给编辑框插到光标处 —— 它会把媒体渲染成预览块，而不是留一串文字。
 */
const contentEl = ref<InstanceType<typeof MarkdownMediaEditor> | null>(null);
const insertSnippet = (text: string): void => contentEl.value?.insertText(text);

/**
 * Ctrl/Cmd + Enter 直接发布。
 *
 * 正文框自己的那份由 MarkdownMediaEditor 处理（它得先让开输入法组字的回车），
 * 这里留着是给**标题栏**用的 —— 在标题里按 Ctrl+Enter 也该发得出去。
 */
function onKeydown(e: KeyboardEvent): void {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        void submit();
    }
}

watch(() => route.query.board, v => {
    if (typeof v === 'string' && v) form.board = v;
});

onMounted(async () => {
    await loadBoards();
    await loadPost();
});
</script>

<template>
    <div class="page">
        <div class="page-head">
            <div>
                <h1 class="page-title">{{ isEdit ? '编辑帖子' : '发布新帖' }}</h1>
                <p class="page-sub">支持 Markdown 语法，图片 / 视频可直接上传；正文会经过安全净化后再显示</p>
            </div>
        </div>

        <StateBlock v-if="loading" state="loading" />
        <StateBlock v-else-if="error && !boards.length" state="error" :description="error" retryable @retry="loadBoards" />

        <template v-else>
            <div class="card">
                <div class="top-fields">
                    <BaseField label="板块" required>
                        <select v-model="form.board" :disabled="isEdit">
                            <option v-for="b in boards" :key="b.slug" :value="b.slug" :disabled="b.locked">
                                {{ b.name }}{{ b.locked ? '（已锁定）' : '' }}
                            </option>
                        </select>
                    </BaseField>

                    <BaseField label="标题" required hint="最多 120 字">
                        <input v-model="form.title" type="text" maxlength="120" placeholder="一句话说清你要聊什么" @keydown="onKeydown" />
                    </BaseField>
                </div>

                <div class="editor">
                    <BaseTabs v-model="tab" :tabs="[{ key: 'write', label: '编辑' }, { key: 'preview', label: '预览' }]" />

                    <div v-if="tab === 'write'" class="write-bar">
                        <span class="xs mute-2">图片 / 视频会传到本站，插入到光标处</span>
                        <MediaUploadButtons @insert="insertSnippet" />
                    </div>

                    <MarkdownMediaEditor
                        v-if="tab === 'write'"
                        ref="contentEl"
                        v-model="form.content"
                        class="content"
                        :rows="16"
                        :maxlength="20000"
                        placeholder="正文…&#10;&#10;支持 **粗体**、*斜体*、`代码`、列表、引用、链接与图片；打 @ 可以艾特别人"
                        @submit="submit"
                    />
                    <div v-else class="preview">
                        <div v-if="!form.content.trim()" class="muted small">还没有内容可预览</div>
                        <div v-else class="md" v-html="rendered" />
                    </div>
                </div>

                <p v-if="error" class="error small">{{ error }}</p>

                <div class="actions">
                    <span class="xs mute-2">{{ form.content.length }} / 20000 · Ctrl+Enter 发布</span>
                    <div class="spacer" />
                    <BaseButton @click="router.back()">取消</BaseButton>
                    <BaseButton variant="primary" :loading="saving" :disabled="!canSubmit" @click="submit">
                        <NavIcon name="send" :size="15" /> {{ isEdit ? '保存修改' : '发布' }}
                    </BaseButton>
                </div>
            </div>
        </template>
    </div>
</template>

<style scoped>
.top-fields {
    display: grid;
    grid-template-columns: 200px 1fr;
    gap: var(--space-3);
    margin-bottom: var(--space-4);
}
@media (max-width: 640px) {
    .top-fields { grid-template-columns: 1fr; }
}

.editor { display: flex; flex-direction: column; gap: var(--space-3); }

.write-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: var(--space-2);
    margin-bottom: calc(-1 * var(--space-2));
}

.content {
    width: 100%;
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: var(--space-3);
    line-height: 1.7;
    resize: vertical;
    min-height: 320px;
    color: var(--text);
    font-family: var(--font-sans);
}
.content:focus { outline: none; border-color: var(--accent); box-shadow: var(--shadow-focus); }

.preview {
    min-height: 320px;
    padding: var(--space-4);
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius);
}

.actions { display: flex; align-items: center; gap: var(--space-2); margin-top: var(--space-4); }
.error { color: var(--danger); margin-top: var(--space-3); }
</style>
