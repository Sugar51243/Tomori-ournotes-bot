<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { isSolvable, randomBoard } from '@/utils/slidingPuzzle';
import { useToastStore } from '@/stores/toast';
import BaseButton from '@/components/ui/BaseButton.vue';
import Modal from '@/components/ui/Modal.vue';

/**
 * 自定义关卡编辑器：把当前排列拿出来，玩家拖动/点击交换任意两块来摆盘。
 *
 * 可解性（`isSolvable` 逆序数判据）**只在点「应用到棋盘」时判定一次**：
 * 摆盘/拖动过程中不判、不提示，免得来回拖块时不断闪「无解」；
 * 无解时拒绝应用并说明原因，交换任意两块非空格块即可变为可解。
 */
const props = defineProps<{
    open: boolean;
    board: readonly number[];
    n: number;
    imageUrl: string | null;
}>();

const emit = defineEmits<{
    close: [];
    apply: [board: number[]];
}>();

const toast = useToastStore();

const draft = ref<number[]>([]);
const selected = ref<number | null>(null);
const boardEl = ref<HTMLElement | null>(null);
/** 上一次点「应用到棋盘」时发现无解的原因；改动棋盘或重新打开后清空 */
const applyError = ref('');

function clearApplyError(): void {
    applyError.value = '';
}

/** 按**块号归属的格下标**取景（块 1 的图块就是下标 0 那一格），不随它当前所在的格子变化 */
function tileStyle(homeIndex: number): Record<string, string> {
    if (!props.imageUrl) return {};
    const row = Math.floor(homeIndex / props.n);
    const col = homeIndex % props.n;
    const denom = props.n - 1 || 1;
    return {
        backgroundImage: `url("${props.imageUrl}")`,
        backgroundSize: `${props.n * 100}% ${props.n * 100}%`,
        backgroundPosition: `${(col / denom) * 100}% ${(row / denom) * 100}%`,
    };
}

// ---------------------------------------------------------------- 打乱 / 交换

function swap(a: number, b: number): void {
    if (a === b) return;
    const next = draft.value.slice();
    [next[a], next[b]] = [next[b], next[a]];
    draft.value = next;
    clearApplyError();
}

function shuffle(): void {
    draft.value = randomBoard(props.n);
    selected.value = null;
    clearApplyError();
}

function resetOrder(): void {
    const size = props.n * props.n;
    draft.value = Array.from({ length: size }, (_, i) => (i === size - 1 ? 0 : i + 1));
    selected.value = null;
    clearApplyError();
}

/**
 * 交换任意**两个非空格块**会翻转逆序数奇偶性，一定能把无解变成可解。
 * （不能拿空格去换：空格不参与逆序数，奇数阶盘面上和空格交换不改变可解性。）
 */
function fixSolvable(): void {
    const cells = draft.value.map((v, i) => (v !== 0 ? i : -1)).filter(i => i >= 0);
    if (cells.length >= 2) swap(cells[0], cells[1]);
    selected.value = null;
}

function apply(): void {
    if (draft.value.length !== props.n * props.n || !isSolvable(draft.value, props.n)) {
        applyError.value = '当前排列无法还原成顺序排列。交换任意两块图块（不含空格）即可变成可解，或点下方「修正为可解」。';
        toast.warn('当前排列无解，无法应用到棋盘');
        return;
    }
    applyError.value = '';
    emit('apply', draft.value.slice());
}

// ---------------------------------------------------------------- 点击交换

let suppressClick = false;
let suppressTimer: ReturnType<typeof setTimeout> | null = null;

function onCellClick(index: number): void {
    if (suppressClick) return;
    const sel = selected.value;
    if (sel === null) {
        // 空格不能当「起点」，但可以作为第二下点击的落点
        if (draft.value[index] === 0) return;
        selected.value = index;
        return;
    }
    if (sel === index) {
        selected.value = null;
        return;
    }
    swap(sel, index);
    selected.value = null;
}

// ---------------------------------------------------------------- 拖动交换

interface DragState {
    from: number;
    num: number;
    startX: number;
    startY: number;
    active: boolean;
    x: number;
    y: number;
    width: number;
    height: number;
    style: Record<string, string>;
    over: number | null;
}

const drag = shallowRef<DragState | null>(null);

function cellAt(x: number, y: number): number | null {
    const el = document.elementFromPoint(x, y)?.closest('[data-cell]') as HTMLElement | null;
    if (!el || !boardEl.value?.contains(el)) return null;
    const idx = Number(el.dataset.cell);
    return Number.isInteger(idx) && idx >= 0 && idx < draft.value.length ? idx : null;
}

function onPointerDown(e: PointerEvent, index: number): void {
    if (drag.value) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (draft.value[index] === 0) return; // 空格本身不能拖

    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const num = draft.value[index];
    drag.value = {
        from: index,
        num,
        startX: e.clientX,
        startY: e.clientY,
        active: false,
        x: e.clientX,
        y: e.clientY,
        width: rect.width,
        height: rect.height,
        style: { ...tileStyle(num - 1) },
        over: null,
    };
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
}

function onPointerMove(e: PointerEvent): void {
    const d = drag.value;
    if (!d) return;
    if (!d.active && Math.hypot(e.clientX - d.startX, e.clientY - d.startY) <= 5) return;
    drag.value = {
        ...d,
        active: true,
        x: e.clientX,
        y: e.clientY,
        over: cellAt(e.clientX, e.clientY),
    };
}

function detachListeners(): void {
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerUp);
    window.removeEventListener('pointercancel', onPointerCancel);
}

function stopDrag(): void {
    detachListeners();
    drag.value = null;
}

function onPointerUp(e: PointerEvent): void {
    const d = drag.value;
    detachListeners();
    if (!d) return;
    if (!d.active) {
        drag.value = null;
        return;
    }
    const target = cellAt(e.clientX, e.clientY);
    drag.value = null;
    selected.value = null;
    if (target !== null && target !== d.from) swap(d.from, target);
    // 拖动结束时浏览器可能还会补一个 click，别让它误触成「点击交换」
    suppressClick = true;
    if (suppressTimer) clearTimeout(suppressTimer);
    suppressTimer = setTimeout(() => {
        suppressClick = false;
        suppressTimer = null;
    }, 120);
}

function onPointerCancel(): void {
    stopDrag();
}

const ghostStyle = computed<Record<string, string>>(() => {
    const d = drag.value;
    if (!d) return {};
    return {
        ...d.style,
        left: `${d.x}px`,
        top: `${d.y}px`,
        width: `${d.width}px`,
        height: `${d.height}px`,
    };
});

// ---------------------------------------------------------------- 生命周期

watch(
    () => props.open,
    open => {
        if (open) {
            stopDrag();
            draft.value = props.board.slice();
            selected.value = null;
            clearApplyError();
        } else {
            stopDrag();
        }
    },
    { immediate: true }
);

onBeforeUnmount(() => {
    stopDrag();
    if (suppressTimer) clearTimeout(suppressTimer);
});
</script>

<template>
    <Modal :open="open" title="自定义关卡" width="560px" @close="emit('close')">
        <h2 class="title">自定义关卡</h2>
        <p class="xs muted sub">
            拖动任意两块交换位置，或先点一块再点另一块交换；空格也可以作为落点。
        </p>

        <div
            ref="boardEl"
            class="board"
            :style="{ gridTemplateColumns: `repeat(${n}, 1fr)` }"
        >
            <button
                v-for="(tile, i) in draft"
                :key="i"
                type="button"
                class="cell"
                :class="{
                    blank: tile === 0,
                    selected: selected === i,
                    dragging: drag?.active && drag.from === i,
                    over: drag?.active && drag.over === i && drag.from !== i,
                }"
                :data-cell="i"
                :style="tile ? tileStyle(tile - 1) : {}"
                :aria-label="tile ? `${tile} 号块` : '空格'"
                @pointerdown="onPointerDown($event, i)"
                @click="onCellClick(i)"
            >
                <span v-if="tile" class="num">{{ tile }}</span>
            </button>
        </div>

        <div v-if="applyError" class="status bad" role="status">
            <b>✗ 当前排列无解</b> —— {{ applyError }}
        </div>

        <div class="tools">
            <BaseButton size="sm" @click="shuffle">打乱</BaseButton>
            <BaseButton size="sm" @click="resetOrder">顺序排列</BaseButton>
            <BaseButton v-if="applyError" size="sm" @click="fixSolvable">修正为可解</BaseButton>
            <span class="spacer" />
            <BaseButton size="sm" @click="emit('close')">关闭</BaseButton>
            <BaseButton size="sm" variant="primary" @click="apply">应用到棋盘</BaseButton>
        </div>

        <Teleport to="body">
            <div v-if="drag?.active" class="drag-ghost" :style="ghostStyle">
                <span class="num">{{ drag.num }}</span>
            </div>
        </Teleport>
    </Modal>
</template>

<style scoped>
.title { font-size: var(--text-md); padding-right: 36px; }
.sub { margin: var(--space-1) 0 var(--space-3); line-height: 1.6; }

.board {
    display: grid;
    gap: 2px;
    aspect-ratio: 1;
    width: min(100%, 420px);
    margin: 0 auto var(--space-3);
    touch-action: none;
    user-select: none;
}
.cell {
    position: relative;
    padding: 0;
    border: none;
    border-radius: 3px;
    background-color: var(--bg-elev-3);
    background-repeat: no-repeat;
    cursor: grab;
    touch-action: none;
    transition: box-shadow var(--transition), opacity var(--transition);
}
.cell.blank { background: transparent; box-shadow: inset 0 0 0 1px var(--border); cursor: pointer; }
.cell.selected { box-shadow: inset 0 0 0 3px var(--accent); }
.cell.over { box-shadow: inset 0 0 0 3px var(--accent-2); }
.cell.dragging { opacity: 0.35; }

.num {
    position: absolute;
    left: 3px;
    top: 3px;
    padding: 0 4px;
    border-radius: 3px;
    background: rgba(0, 0, 0, 0.55);
    color: #fff;
    font-size: 10px;
    font-weight: 700;
    line-height: 1.5;
    pointer-events: none;
}

.status {
    border-radius: var(--radius);
    padding: var(--space-2) var(--space-3);
    font-size: var(--text-sm);
    line-height: 1.7;
    margin-bottom: var(--space-3);
}
.status.ok { background: color-mix(in srgb, var(--ok) 14%, transparent); color: var(--text-dim); }
.status.bad { background: var(--danger-soft); color: var(--danger); }
.status b { font-weight: 700; }
.status.ok b { color: var(--ok); }

.tools { display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap; }
.spacer { flex: 1; }

.drag-ghost {
    position: fixed;
    z-index: calc(var(--z-modal) + 10);
    transform: translate(-50%, -50%) scale(1.04);
    border-radius: 4px;
    background-color: var(--bg-elev-3);
    background-repeat: no-repeat;
    box-shadow: var(--shadow-lg);
    opacity: 0.9;
    pointer-events: none;
}
</style>
