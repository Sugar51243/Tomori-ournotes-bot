<script setup lang="ts">
import UserAvatar from '@/components/ui/UserAvatar.vue';
import type { PublicUser } from '@/types/api';

/**
 * `@` 选人器的下拉。
 *
 * **Teleport 到 body + fixed 定位**：编辑框自己是 `overflow-y: auto` 的滚动区，
 * 下拉留在里面会被裁掉（跟在 AssetTile 里踩到的是同一个坑）。
 *
 * 每一项都挂 `@mousedown.prevent` —— 一按就把焦点从编辑框抢走的话，
 * 异步搜索结果回来时光标位置已经丢了，插入的位置就错了。
 * 所以这里从头到尾不拿焦点，键盘操作全部交给编辑框处理（它才知道光标在哪）。
 */
const props = defineProps<{
    items: PublicUser[];
    /** 高亮第几项（键盘上下键控制） */
    active: number;
    loading: boolean;
    /** 已经搜过一次 —— 用来区分「正在搜」和「没搜到」 */
    searched: boolean;
    /** 当前查询词；空的时候不该显示「没找到」 */
    query: string;
    /** 视口坐标，由编辑框按光标位置算好 */
    rect: { top: number; left: number } | null;
}>();

const emit = defineEmits<{ select: [user: PublicUser]; hover: [index: number] }>();
</script>

<template>
    <Teleport to="body">
        <div
            v-if="rect"
            class="mention-picker"
            :style="{ top: `${rect.top}px`, left: `${rect.left}px` }"
            role="listbox"
        >
            <div v-if="!query" class="hint">继续输入名字找人</div>
            <div v-else-if="loading && !items.length" class="hint">正在找人…</div>
            <div v-else-if="searched && !items.length" class="hint">没有找到这个人</div>
            <template v-else>
                <button
                    v-for="(u, i) in items"
                    :key="u.id"
                    type="button"
                    class="item"
                    :class="{ on: i === active }"
                    role="option"
                    :aria-selected="i === active"
                    @mousedown.prevent
                    @click="emit('select', u)"
                    @mouseenter="emit('hover', i)"
                >
                    <UserAvatar :name="u.nickname" :src="u.avatarUrl" :seed="u.username" :size="24" />
                    <span class="nick">{{ u.nickname }}</span>
                    <span class="handle">@{{ u.username }}</span>
                </button>
            </template>
        </div>
    </Teleport>
</template>

<style scoped>
.mention-picker {
    position: fixed;
    z-index: var(--z-dropdown);
    /* 极窄屏（320px）也不能溢出：宽度取 220 与"视口减边距"的小者 */
    width: min(220px, calc(100vw - 12px));
    max-height: 260px;
    overflow-y: auto;
    padding: var(--space-1);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    background: var(--bg-elev-3);
    box-shadow: var(--shadow);
}

.hint {
    padding: var(--space-2) var(--space-3);
    font-size: var(--text-xs);
    color: var(--text-mute);
}

.item {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    width: 100%;
    padding: var(--space-1) var(--space-2);
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    color: var(--text);
    text-align: left;
    cursor: pointer;
}
.item.on { background: var(--accent-soft); }

.nick {
    font-size: var(--text-sm);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.handle {
    margin-left: auto;
    font-size: var(--text-xs);
    color: var(--text-mute);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
</style>
