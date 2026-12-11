<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { searchApi } from '@/api/search';
import { buildMention } from '@/utils/mention';
import type { PublicUser } from '@/types/api';
import MentionPicker from './MentionPicker.vue';
import {
    buildNodes,
    findNextMedia,
    mediaText,
    serialize,
    type MediaPiece,
} from './markdownMedia';

/**
 * 带**媒体内嵌预览**与 **@ 选人**的 Markdown 编辑框（发帖与评论共用）。
 *
 * 为什么不用 textarea：上传完图片/视频之后，框里躺的是
 * `![图片](/api/forum/media/…)` 和 `<video src="…" controls></video>` 这两串**文字** ——
 * 发出去之前根本看不出它长什么样，只能切到「预览」页签瞄一眼。
 * 这里把编辑面换成 contenteditable：媒体在正文里直接就是预览块（图是缩略图、
 * 视频是小播放器），光标绕着它走、退格能删。
 *
 * **存的东西一个字都没变** —— 进出仍是同一串 Markdown/HTML。这是刻意的：
 * 服务端判断「这条媒体还有没有人引用」靠的是**扫正文里的文件名**（forumMedia 的清理任务），
 * 渲染侧的 embedBareMedia 也认这串。所以这里只改「怎么编辑」，不改「存什么」。
 *
 * 中文输入法（IME）是这类组件最容易翻车的地方，两个坑都在下面标了：
 * 组字过程中的按键不能当命令、组字过程中的输入不能拦。
 */

const props = withDefaults(
    defineProps<{
        modelValue: string;
        placeholder?: string;
        maxlength?: number;
        disabled?: boolean;
        /** 编辑区最小高度（行数感，跟原来的 textarea rows 对齐） */
        rows?: number;
    }>(),
    { placeholder: '', maxlength: undefined, disabled: false, rows: 8 }
);

const emit = defineEmits<{ 'update:modelValue': [value: string]; submit: [] }>();

export interface MediaPayload {
    kind: 'image' | 'video';
    url: string;
}

// ---------------------------------------------------------------- 组件

const root = ref<HTMLElement | null>(null);
/** 我们这边认定的当前正文 —— 用来认出「这次 modelValue 变化是不是自己刚发出去的」 */
let current = '';
/** DOM 已经是空的（决定要不要显示 placeholder） */
const empty = ref(true);

function refreshEmpty(): void {
    empty.value = (root.value?.textContent ?? '') === '' && !root.value?.querySelector('.md-media');
}

function syncFromDom(): void {
    const el = root.value;
    if (!el) return;
    current = serialize(el);
    refreshEmpty();
    emit('update:modelValue', current);
}

function render(value: string): void {
    const el = root.value;
    if (!el) return;
    closeMention();
    el.replaceChildren(...buildNodes(value));
    refreshEmpty();
}

onMounted(() => {
    current = props.modelValue;
    render(current);
});

watch(
    () => props.modelValue,
    value => {
        // 自己 emit 出去的那次会绕回来：再渲染一遍会把光标顶掉，认出来直接跳过
        if (value === current) return;
        current = value;
        render(value);
    }
);

// ---------------------------------------------------------------- @ 选人器

/** 触发中的 @：落在哪个文字节点、在节点的哪个下标 */
interface MentionAnchor {
    node: Text;
    at: number;
}

const mentionAnchor = ref<MentionAnchor | null>(null);
const mentionQuery = ref('');
const mentionItems = ref<PublicUser[]>([]);
const mentionActive = ref(0);
const mentionLoading = ref(false);
const mentionSearched = ref(false);
const mentionRect = ref<{ top: number; left: number } | null>(null);
let searchTimer: ReturnType<typeof setTimeout> | null = null;
let searchCtl: AbortController | null = null;

const MENTION_DEBOUNCE_MS = 300;
const MENTION_MAX_QUERY = 20;
const PICKER_W = 220;
const PICKER_H = 260;

function closeMention(): void {
    mentionAnchor.value = null;
    mentionItems.value = [];
    mentionQuery.value = '';
    mentionSearched.value = false;
    mentionRect.value = null;
    if (searchTimer) {
        clearTimeout(searchTimer);
        searchTimer = null;
    }
    searchCtl?.abort();
    searchCtl = null;
}

/** 光标处的视口坐标；量不到就退到编辑框左下角（空行、行首、组件刚挂载时都会量不到） */
function caretRect(): DOMRect | null {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0).cloneRange();
    let rect = range.getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height)) rect = range.getClientRects()[0] ?? rect;
    if (!rect || (!rect.width && !rect.height)) {
        const parent = sel.anchorNode?.parentElement;
        if (parent) rect = parent.getBoundingClientRect();
    }
    return rect && (rect.width || rect.height) ? rect : null;
}

function positionMention(): void {
    const el = root.value;
    if (!el) return;
    const caret = caretRect();
    const box = el.getBoundingClientRect();
    const top = (caret ? caret.bottom : box.bottom) + 4;
    const left = Math.max(6, Math.min(caret ? caret.left : box.left + 8, window.innerWidth - PICKER_W - 6));
    mentionRect.value = { top: top + PICKER_H > window.innerHeight ? Math.max(6, top - PICKER_H - 28) : top, left };
}

async function runSearch(q: string): Promise<void> {
    searchCtl?.abort();
    const ctl = new AbortController();
    searchCtl = ctl;
    mentionLoading.value = true;
    try {
        const res = await searchApi.users(q, 6, ctl.signal);
        if (ctl.signal.aborted) return;
        // 空分组会被服务端丢掉，所以得**按 type 找**那一组，不能按下标取
        const group = res.groups.find(g => g.type === 'user');
        mentionItems.value = group && group.type === 'user' ? group.items : [];
        mentionActive.value = 0;
    } catch {
        if (!ctl.signal.aborted) mentionItems.value = [];
    } finally {
        if (!ctl.signal.aborted) {
            mentionLoading.value = false;
            mentionSearched.value = true;
        }
    }
}

function scheduleSearch(): void {
    if (searchTimer) clearTimeout(searchTimer);
    searchCtl?.abort();
    const q = mentionQuery.value.trim();
    if (!q) {
        mentionItems.value = [];
        mentionSearched.value = false;
        return;
    }
    searchTimer = setTimeout(() => void runSearch(q), MENTION_DEBOUNCE_MS);
}

function openMention(node: Text, at: number): void {
    mentionAnchor.value = { node, at };
    mentionQuery.value = '';
    mentionItems.value = [];
    mentionActive.value = 0;
    mentionSearched.value = false;
    positionMention();
    scheduleSearch();
}

/** 刚打出一个 @：记下它落在哪个文字节点的哪个位置，之后靠它算查询词 */
function maybeStartMention(): void {
    const el = root.value;
    const sel = window.getSelection();
    const node = sel?.anchorNode;
    if (!el || !sel || !node || node.nodeType !== Node.TEXT_NODE || !el.contains(node)) return;
    const text = node as Text;
    const at = sel.anchorOffset - 1;
    if (at < 0) return;
    // 前面紧挨着字母数字就别弹：邮箱、@handle 这类写法不该被当成艾特
    const prev = text.data[at - 1];
    if (prev && !/\s/.test(prev)) return;
    openMention(text, at);
}

/** 每次输入后重新算查询词；光标一旦离开那个节点（或节点被重渲染换掉）就收起 */
function refreshMention(): void {
    const anchor = mentionAnchor.value;
    if (!anchor) return;
    const sel = window.getSelection();
    if (!sel || sel.anchorNode !== anchor.node || !anchor.node.isConnected) {
        closeMention();
        return;
    }
    const caret = sel.anchorOffset;
    if (caret <= anchor.at) {
        closeMention();
        return;
    }
    const query = anchor.node.data.slice(anchor.at + 1, caret);
    if (/[\s\n]/.test(query) || query.length > MENTION_MAX_QUERY) {
        closeMention();
        return;
    }
    mentionQuery.value = query;
    positionMention();
    scheduleSearch();
}

function moveMention(step: number): void {
    const n = mentionItems.value.length;
    if (!n) return;
    mentionActive.value = (mentionActive.value + step + n) % n;
}

function chooseMention(user: PublicUser): void {
    const anchor = mentionAnchor.value;
    const sel = window.getSelection();
    if (!anchor || !sel || sel.anchorNode !== anchor.node) {
        closeMention();
        return;
    }
    // 把「@ + 已经敲的查询词」整段选中再替换，否则 @ 后面会留下半截查询词
    const range = document.createRange();
    range.setStart(anchor.node, anchor.at);
    range.setEnd(anchor.node, sel.anchorOffset);
    sel.removeAllRanges();
    sel.addRange(range);
    // 走浏览器自己的插入：能进撤销栈。手改 DOM 的话 Ctrl+Z 会撤掉更早的一次输入，
    // 用户会觉得"怎么把我刚打的字删了"。
    document.execCommand('insertText', false, `${buildMention(user.id, user.nickname)} `);
    closeMention();
    syncFromDom();
}

// ---------------------------------------------------------------- 对外插入

/** 把一段正文插到光标处；含媒体时只能自己动手（媒体块没法交给浏览器插） */
function insertSourceAtCaret(source: string): void {
    const el = root.value;
    if (!el || props.disabled) return;
    el.focus();
    const sel = window.getSelection();
    let range: Range;
    if (sel && sel.rangeCount > 0 && el.contains(sel.anchorNode)) {
        range = sel.getRangeAt(0);
    } else {
        range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
    }
    range.deleteContents();
    const nodes = buildNodes(source);
    const frag = document.createDocumentFragment();
    for (const node of nodes) frag.appendChild(node);
    const last = frag.lastChild;
    range.insertNode(frag);
    if (last) {
        // 光标落到插入内容之后，方便接着打字
        const after = document.createRange();
        after.setStartAfter(last);
        after.collapse(true);
        sel?.removeAllRanges();
        sel?.addRange(after);
    }
    syncFromDom();
}

/** 插入一段正文（上传按钮给的就是正文串）；带媒体的串会自动变成预览块 */
function insertText(source: string): void {
    insertSourceAtCaret(source);
}

/** 上传完调它：把媒体作为预览块插到光标处 */
function insertMedia(payload: MediaPayload): void {
    const piece: MediaPiece =
        payload.kind === 'image'
            ? { kind: 'image', src: payload.url, alt: '图片' }
            : { kind: 'video', src: payload.url, alt: '' };
    insertSourceAtCaret(mediaText(piece));
}

function focus(): void {
    root.value?.focus();
}

defineExpose({ insertText, insertMedia, focus });

// ---------------------------------------------------------------- 输入事件

/** 超出上限就别再让它长了：contenteditable 没有 maxlength，只能自己拦 */
function overLimit(extra: number): boolean {
    return props.maxlength !== undefined && current.length + extra > props.maxlength;
}

function onBeforeInput(e: InputEvent): void {
    if (props.disabled) {
        e.preventDefault();
        return;
    }
    // 输入法组字过程中的输入**一律不拦**：把 insertCompositionText 掉会让中文打不出来，
    // 或者变成一个个蹦字的"毛刺"。字数上限交给提交那一步兜底（服务端也有校验）。
    if (e.inputType === 'insertCompositionText') return;
    if (e.inputType === 'insertText' && overLimit((e.data ?? '').length)) e.preventDefault();
    if ((e.inputType === 'insertFromPaste' || e.inputType === 'insertFromDrop') && overLimit(0)) e.preventDefault();
}

function onKeydown(e: KeyboardEvent): void {
    if (props.disabled) {
        e.preventDefault();
        return;
    }
    // 输入法正在组字时的回车是"确认候选词"，不是"换行"，更不是"选中下拉项"。
    // 少了这一条，中文用户打拼音按回车会平白多出一个换行。
    if (e.isComposing || e.keyCode === 229) return;

    if (mentionRect.value) {
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            moveMention(1);
            return;
        }
        if (e.key === 'ArrowUp') {
            e.preventDefault();
            moveMention(-1);
            return;
        }
        if (e.key === 'Escape') {
            e.preventDefault();
            closeMention();
            return;
        }
        if ((e.key === 'Enter' || e.key === 'Tab') && mentionItems.value.length) {
            e.preventDefault();
            chooseMention(mentionItems.value[mentionActive.value]);
            return;
        }
    }

    // Ctrl/Cmd + Enter 直接发布（与原来 textarea 上的行为一致）
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        emit('submit');
        return;
    }

    if (e.key === 'Enter') {
        // 自己插换行：交给浏览器的默认行为会造出 div/p，还得在序列化时再猜一遍
        e.preventDefault();
        document.execCommand('insertLineBreak');
        syncFromDom();
    }
}

function onPaste(e: ClipboardEvent): void {
    if (props.disabled) return;
    e.preventDefault();
    const text = e.clipboardData?.getData('text/plain') ?? '';
    if (!text) return;
    // 纯文字走浏览器自己的插入（能进撤销栈）；带媒体的才自己来
    if (!findNextMedia(text, 0)) {
        document.execCommand('insertText', false, text);
        syncFromDom();
        return;
    }
    insertSourceAtCaret(text);
}

function onInput(e: Event): void {
    syncFromDom();
    const ie = e as InputEvent;
    if (ie.inputType === 'insertText' && (ie.data === '@' || ie.data === '＠')) {
        maybeStartMention();
        return;
    }
    if (mentionAnchor.value) refreshMention();
}

/** 拖进来的图片/视频文件不在这里处理（要上传），交给外层的拖放区；这里只挡掉默认的「插个链接」 */
function onDrop(e: DragEvent): void {
    e.preventDefault();
}

onBeforeUnmount(() => {
    closeMention();
});
</script>

<template>
    <div class="md-editor" :class="{ disabled }">
        <div
            ref="root"
            class="surface md"
            :contenteditable="!disabled"
            :data-placeholder="placeholder"
            :class="{ empty }"
            :style="{ minHeight: `${rows * 1.6}em` }"
            spellcheck="false"
            @input="onInput"
            @keydown="onKeydown"
            @paste="onPaste"
            @drop="onDrop"
            @beforeinput="onBeforeInput"
            @blur="closeMention"
        />
        <MentionPicker
            :items="mentionItems"
            :active="mentionActive"
            :loading="mentionLoading"
            :searched="mentionSearched"
            :query="mentionQuery"
            :rect="mentionRect"
            @select="chooseMention"
            @hover="i => (mentionActive = i)"
        />
    </div>
</template>

<style scoped>
.md-editor {
    position: relative;
}

.surface {
    padding: var(--space-3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-elev-2);
    color: var(--text);
    font-size: var(--text-sm);
    line-height: 1.6;
    /* 换行靠 \n 本身，不靠 <br>：这样序列化回正文串才是一字不差 */
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    overflow-y: auto;
    max-height: 60vh;
    max-height: 60dvh;
    transition: border-color var(--transition);
}
.surface:focus {
    outline: none;
    border-color: var(--accent);
}
.md-editor.disabled .surface {
    opacity: 0.6;
}

/* 空的时候把 placeholder 顶出来（contenteditable 没有原生 placeholder） */
.surface.empty::before {
    content: attr(data-placeholder);
    color: var(--text-mute);
    pointer-events: none;
}

/* 媒体预览块：整块不可编辑，光标绕过它走 */
.surface :deep(.md-media) {
    display: block;
    margin: var(--space-2) 0;
    position: relative;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: #000;
    overflow: hidden;
    max-width: 100%;
}
.surface :deep(.md-media[data-kind='image'] img) {
    display: block;
    max-width: 100%;
    max-height: 40vh;
    object-fit: contain;
    margin: 0 auto;
}
.surface :deep(.md-media[data-kind='video'] video) {
    display: block;
    width: 100%;
    max-height: 40vh;
}
</style>
