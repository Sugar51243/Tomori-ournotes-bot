<script setup lang="ts">
import { reactive, ref, watch } from 'vue';
import { noticeApi } from '@/api/announcement';
import { ApiError } from '@/api/http';
import { useToastStore } from '@/stores/toast';
import { renderMarkdown } from '@/composables/useMarkdown';
import { useScrollLock } from '@/composables/useScrollLock';
import type { Notice } from '@/types/api';
import BaseButton from '@/components/ui/BaseButton.vue';
import BaseField from '@/components/ui/BaseField.vue';
import NavIcon from '@/components/layout/NavIcon.vue';

/**
 * 网页公告的编辑器。
 * 管理后台和公告页共用同一个组件 —— 两处各写一套表单的话, 校验规则迟早会不一样。
 */
const props = defineProps<{
    open: boolean;
    /** null 表示新建 */
    notice: Notice | null;
}>();

const emit = defineEmits<{ close: []; saved: [Notice | null] }>();

// 编辑浮层打开时锁住背景滚动
useScrollLock(() => props.open);

const toast = useToastStore();

const form = reactive({ title: '', content: '', publish: true, pinned: false });
const saving = ref(false);
const formError = ref<string | null>(null);
const previewOpen = ref(false);

watch(
    () => props.open,
    isOpen => {
        if (!isOpen) return;
        previewOpen.value = false;
        formError.value = null;
        form.title = props.notice?.title ?? '';
        form.content = props.notice?.content ?? '';
        form.publish = props.notice?.published ?? true;
        form.pinned = props.notice?.pinned ?? false;
    }
);

async function save(): Promise<void> {
    formError.value = null;
    if (!form.title.trim()) return void (formError.value = '请填写标题');
    if (!form.content.trim()) return void (formError.value = '请填写正文');

    saving.value = true;
    try {
        const payload = { title: form.title.trim(), content: form.content, publish: form.publish, pinned: form.pinned };
        if (props.notice) {
            await noticeApi.update(props.notice.id, payload);
            toast.success('公告已更新');
        } else {
            await noticeApi.create(payload);
            toast.success(form.publish ? '公告已发布' : '草稿已保存');
        }
        emit('saved', props.notice ? { ...props.notice, ...payload } : null);
        emit('close');
    } catch (e) {
        formError.value = e instanceof ApiError ? e.message : '保存失败';
    } finally {
        saving.value = false;
    }
}
</script>

<template>
    <Transition name="fade">
        <div v-if="open" class="overlay" @click.self="emit('close')">
            <div class="dialog" role="dialog" aria-modal="true">
                <header class="head">
                    <h3>{{ notice ? '编辑公告' : '新建公告' }}</h3>
                    <button class="close" aria-label="关闭" @click="emit('close')">
                        <NavIcon name="close" :size="18" />
                    </button>
                </header>

                <BaseField label="标题" required>
                    <input v-model="form.title" type="text" maxlength="120" placeholder="公告标题" />
                </BaseField>

                <BaseField label="正文" required hint="支持 Markdown；渲染时会做安全净化">
                    <textarea v-model="form.content" rows="12" maxlength="20000" placeholder="公告内容…" />
                </BaseField>

                <div class="toggles">
                    <label class="check"><input v-model="form.publish" type="checkbox" /> 立即发布（取消则存为草稿）</label>
                    <label class="check"><input v-model="form.pinned" type="checkbox" /> 置顶</label>
                    <button class="preview-toggle" type="button" @click="previewOpen = !previewOpen">
                        {{ previewOpen ? '收起预览' : '预览' }}
                    </button>
                </div>

                <div v-if="previewOpen" class="preview">
                    <div v-if="!form.content.trim()" class="muted small">还没有内容可预览</div>
                    <div v-else class="md" v-html="renderMarkdown(form.content)" />
                </div>

                <p v-if="formError" class="error small">{{ formError }}</p>

                <div class="actions">
                    <BaseButton @click="emit('close')">取消</BaseButton>
                    <BaseButton variant="primary" :loading="saving" @click="save">
                        {{ form.publish ? '保存并发布' : '存为草稿' }}
                    </BaseButton>
                </div>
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
    align-items: center;
    justify-content: center;
    padding: var(--space-4);
    backdrop-filter: blur(2px);
}
.dialog {
    width: min(680px, 100%);
    max-height: 88vh;
    max-height: 88dvh;
    overflow-y: auto;
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-lg);
    padding: var(--space-5);
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
}
.head { display: flex; align-items: center; justify-content: space-between; }
.head h3 { font-size: var(--text-lg); }
.close {
    background: none;
    border: 0;
    color: var(--text-mute);
    padding: var(--space-1);
    border-radius: var(--radius-sm);
}
.close:hover { background: var(--bg-hover); color: var(--text); }

.toggles { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-4); }
.check { display: inline-flex; align-items: center; gap: var(--space-2); font-size: var(--text-sm); color: var(--text-dim); cursor: pointer; }
.preview-toggle {
    margin-left: auto;
    background: none;
    border: 0;
    color: var(--accent-2);
    font-size: var(--text-sm);
    padding: 0;
}
.preview-toggle:hover { color: var(--accent); }

.preview {
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: var(--space-4);
    max-height: 300px;
    overflow-y: auto;
}

.actions { display: flex; justify-content: flex-end; gap: var(--space-2); margin-top: var(--space-1); }
.error { color: var(--danger); }
</style>
