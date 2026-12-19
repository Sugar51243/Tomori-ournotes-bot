<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, watch } from 'vue';
import { chartApi } from '@/api/chart';
import { useAsync } from '@/composables/useAsync';
import { SERVER_LABELS, SERVER_LIST, type ServerKey } from '@/types/api';
import type { SongSummary } from '@/types/chart';
import BaseButton from '@/components/ui/BaseButton.vue';
import Modal from '@/components/ui/Modal.vue';
import StateBlock from '@/components/ui/StateBlock.vue';
import NavIcon from '@/components/layout/NavIcon.vue';

/**
 * 华容道的曲目选择器。按服务器 + 关键词翻页查歌，点一首就用它的曲绘当拼图底图。
 * `random` 表示放弃自选、回到随机抽取（随机池由父页面维护）。
 */
const props = defineProps<{
    open: boolean;
    server: ServerKey;
    currentId?: number | null;
}>();

const emit = defineEmits<{
    close: [];
    pick: [song: SongSummary, server: ServerKey];
    random: [server: ServerKey];
}>();

const srv = ref<ServerKey>(props.server);
const text = ref('');
const page = ref(1);
const pageSize = 12;

const list = useAsync(() =>
    chartApi.songs({
        server: srv.value,
        q: text.value.trim() || undefined,
        page: page.value,
        pageSize,
    })
);

const items = computed(() => (list.data.value?.items ?? []).filter(s => !!s.jacketUrl));
const total = computed(() => list.data.value?.total ?? 0);
const pages = computed(() => Math.max(1, Math.ceil(total.value / pageSize)));

let timer: ReturnType<typeof setTimeout> | null = null;
/** 打开弹窗时重置搜索词不算「用户输入」，别再多发一次请求 */
let resetting = false;

watch(
    () => props.open,
    open => {
        if (!open) return;
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
        resetting = true;
        srv.value = props.server;
        text.value = '';
        page.value = 1;
        void list.run();
        void nextTick(() => {
            resetting = false;
        });
    },
    { immediate: true }
);

watch(text, () => {
    if (!props.open || resetting) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
        timer = null;
        page.value = 1;
        void list.run();
    }, 300);
});

function changePage(next: number): void {
    if (next < 1 || next > pages.value || next === page.value) return;
    page.value = next;
    void list.run();
}

function chooseServer(s: ServerKey): void {
    if (srv.value === s) return;
    if (timer) {
        clearTimeout(timer);
        timer = null;
    }
    srv.value = s;
    page.value = 1;
    void list.run();
}

function pick(song: SongSummary): void {
    emit('pick', song, srv.value);
}

onUnmounted(() => {
    if (timer) clearTimeout(timer);
});
</script>

<template>
    <Modal :open="open" title="选择曲目" width="560px" @close="emit('close')">
        <h2 class="title">选择曲目</h2>
        <p class="xs muted sub">选一首歌，用它的曲绘作为拼图底图。</p>

        <div class="toolbar">
            <div class="servers">
                <button
                    v-for="s in SERVER_LIST"
                    :key="s"
                    type="button"
                    class="sv"
                    :class="{ on: s === srv }"
                    @click="chooseServer(s)"
                >
                    {{ SERVER_LABELS[s] }}
                </button>
            </div>
            <div class="search">
                <NavIcon name="search" :size="15" />
                <input v-model="text" type="search" placeholder="搜索曲名或乐团…" />
            </div>
        </div>

        <StateBlock v-if="list.loading.value && !list.data.value" state="loading" />
        <StateBlock
            v-else-if="list.error.value"
            state="error"
            :description="list.error.value"
            retryable
            @retry="list.run()"
        />
        <StateBlock v-else-if="!items.length" state="empty" title="没有匹配的曲目（或都没有曲绘）" />

        <ul v-else class="song-list">
            <li v-for="song in items" :key="song.musicId">
                <button
                    type="button"
                    class="song"
                    :class="{ on: currentId === song.musicId }"
                    @click="pick(song)"
                >
                    <span class="cover">
                        <img v-if="song.jacketUrl" :src="song.jacketUrl" :alt="song.title" loading="lazy" />
                    </span>
                    <span class="song-meta">
                        <span class="song-title">{{ song.title }}</span>
                        <span class="xs muted">{{ song.bandName }}</span>
                    </span>
                    <span class="lv-row">
                        <span v-for="d in song.difficulties" :key="d.key" class="lv" :class="d.key">
                            {{ d.displayLevel }}
                        </span>
                    </span>
                </button>
            </li>
        </ul>

        <div v-if="total > pageSize" class="pager">
            <BaseButton size="sm" :disabled="page <= 1" @click="changePage(page - 1)">上一页</BaseButton>
            <span class="xs muted">{{ page }} / {{ pages }}</span>
            <BaseButton size="sm" :disabled="page >= pages" @click="changePage(page + 1)">下一页</BaseButton>
        </div>

        <div class="footer">
            <BaseButton size="sm" variant="ghost" @click="emit('random', srv)">随机一首</BaseButton>
            <BaseButton size="sm" @click="emit('close')">关闭</BaseButton>
        </div>
    </Modal>
</template>

<style scoped>
.title { font-size: var(--text-md); padding-right: 36px; }
.sub { margin: var(--space-1) 0 var(--space-3); }

.toolbar { display: flex; flex-wrap: wrap; gap: var(--space-2); margin-bottom: var(--space-3); }
.servers { display: flex; gap: var(--space-1); }
.sv {
    border: 1px solid var(--border);
    background: var(--bg-elev-2);
    color: var(--text-dim);
    border-radius: var(--radius-pill);
    padding: 3px var(--space-3);
    font-size: var(--text-xs);
}
.sv.on { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); font-weight: 600; }

.search {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    flex: 1;
    min-width: 140px;
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    height: 30px;
    padding: 0 var(--space-2);
    color: var(--text-mute);
}
.search input {
    flex: 1;
    min-width: 0;
    background: none;
    border: 0;
    outline: none;
    color: var(--text);
    font-size: var(--text-sm);
}

.song-list { display: flex; flex-direction: column; gap: 4px; max-height: 420px; overflow-y: auto; }
.song {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    width: 100%;
    text-align: left;
    padding: 6px;
    border: 1px solid transparent;
    border-radius: var(--radius);
    background: none;
    color: var(--text);
}
.song:hover { background: var(--bg-hover); }
.song.on { border-color: var(--accent); background: var(--accent-soft); }
.cover { width: 34px; height: 34px; flex: none; border-radius: var(--radius-sm); overflow: hidden; background: var(--bg-elev-3); }
.cover img { width: 100%; height: 100%; object-fit: cover; }
.song-meta { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.song-title { font-size: var(--text-sm); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.lv-row { display: flex; gap: 3px; }
.lv { font-size: 10px; font-weight: 700; padding: 1px 4px; border-radius: var(--radius-sm); background: var(--bg-elev-3); color: var(--text-dim); }
.lv.easy { color: #6ecb7a; }
.lv.normal { color: #57c8f5; }
.lv.hard { color: #ffb454; }
.lv.expert { color: #ff6b9d; }

.pager { display: flex; align-items: center; justify-content: center; gap: var(--space-3); margin-top: var(--space-3); }

.footer { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); margin-top: var(--space-4); }
</style>
