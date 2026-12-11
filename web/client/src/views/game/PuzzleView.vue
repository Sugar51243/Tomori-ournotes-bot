<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue';
import { chartApi } from '@/api/chart';
import { ApiError } from '@/api/http';
import { SERVER_LIST, SERVER_LABELS, type ServerKey } from '@/types/api';
import type { SongSummary } from '@/types/chart';
import {
    applyMoves,
    describeMove,
    isSolved,
    randomBoard,
    solve,
    type Move,
} from '@/utils/slidingPuzzle';
import BaseButton from '@/components/ui/BaseButton.vue';
import BaseField from '@/components/ui/BaseField.vue';
import StateBlock from '@/components/ui/StateBlock.vue';

/**
 * 以曲绘为底的数字华容道。
 *
 * 出题永远可解（`randomBoard` 会做一次逆序数判定），解答由 `slidingPuzzle.ts` 给出。
 * 求解的**能力边界**见那个文件顶部的说明 —— 一句话：只有 3×3（和部分 4×4）的最优解
 * 是可在浏览器里证明的，5×5 往上只能给一个合法的短解，界面上如实标注。
 */

/** 难度 1..7 → 边长 3..9 */
const MAX_LEVEL = 7;
const level = ref(1);
const n = computed(() => level.value + 2);

const server = ref<ServerKey>('tw');
const songs = ref<SongSummary[]>([]);
const song = ref<SongSummary | null>(null);
const loadingSongs = ref(false);
const loadError = ref<string | null>(null);

const board = ref<number[]>([]);
const moveCount = ref(0);
const solved = ref(false);

/** 解答演示 */
const solution = ref<Move[]>([]);
const solutionOptimal = ref(false);
const solutionMs = ref(0);
const playIndex = ref(0);
const playing = ref(false);
const speedMs = ref(160);
let timer: number | null = null;

const log = ref<string[]>([]);

/** 每块的底图定位：n×n 网格里第 i 块的取景窗 */
function tileStyle(index: number): Record<string, string> {
    const url = song.value?.jacketUrl;
    if (!url) return {};
    const row = Math.floor(index / n.value);
    const col = index % n.value;
    const denom = n.value - 1 || 1;
    return {
        backgroundImage: `url("${url}")`,
        backgroundSize: `${n.value * 100}% ${n.value * 100}%`,
        backgroundPosition: `${(col / denom) * 100}% ${(row / denom) * 100}%`,
    };
}

async function loadSongs(): Promise<void> {
    loadingSongs.value = true;
    loadError.value = null;
    try {
        // 只取一页，够随机挑了；没有封面的歌跳过（没图就没法当拼图底）
        const res = await chartApi.songs({ server: server.value, page: 1, pageSize: 60 });
        songs.value = res.items.filter((s: SongSummary) => !!s.jacketUrl);
        if (!songs.value.length) loadError.value = '这个服务器暂时取不到带封面的歌曲。';
    } catch (e) {
        loadError.value = e instanceof ApiError ? e.message : '歌曲列表加载失败';
    } finally {
        loadingSongs.value = false;
    }
}

function newPuzzle(keepSong = false): void {
    stopPlay();
    board.value = randomBoard(n.value);
    moveCount.value = 0;
    solved.value = false;
    solution.value = [];
    playIndex.value = 0;
    log.value = [];
    if (!keepSong || !song.value) {
        song.value = songs.value.length ? songs.value[Math.floor(Math.random() * songs.value.length)] : null;
    }
}

/** 点一块：与空格同行或同列时，把中间那些块整体推过去（比一格一格点顺手得多） */
function clickTile(index: number): void {
    if (playing.value || solved.value) return;
    const b = board.value.slice();
    const blank = b.indexOf(0);
    const br = Math.floor(blank / n.value);
    const bc = blank % n.value;
    const tr = Math.floor(index / n.value);
    const tc = index % n.value;
    if (br !== tr && bc !== tc) return;

    // 一步一步把空格挪到点击处，每一步都是一次真实滑动
    let cursor = blank;
    const stepTo = (next: number): void => {
        b[cursor] = b[next];
        b[next] = 0;
        cursor = next;
        moveCount.value++;
    };
    if (br === tr) {
        const dir = tc > bc ? 1 : -1;
        for (let c = bc + dir; ; c += dir) {
            stepTo(tr * n.value + c);
            if (c === tc) break;
        }
    } else {
        const dir = tr > br ? 1 : -1;
        for (let r = br + dir; ; r += dir) {
            stepTo(r * n.value + tc);
            if (r === tr) break;
        }
    }
    board.value = b;
    solved.value = isSolved(b);
}

/** 求解并演示 */
function runSolve(): void {
    stopPlay();
    const result = solve(board.value, n.value);
    solution.value = result.moves;
    solutionOptimal.value = result.optimal;
    solutionMs.value = Math.round(result.ms);
    playIndex.value = 0;
    log.value = [];

    if (!result.moves.length) {
        log.value = ['已经是还原状态，不需要解。'];
        return;
    }
    playing.value = true;
    step();
}

function step(): void {
    if (playIndex.value >= solution.value.length) {
        playing.value = false;
        solved.value = isSolved(board.value);
        return;
    }
    const move = solution.value[playIndex.value];
    board.value = applyMoves(board.value, [move]);
    moveCount.value++;
    log.value.push(`${playIndex.value + 1}. ${describeMove(move, n.value)}`);
    playIndex.value++;
    timer = window.setTimeout(step, speedMs.value);
}

function stopPlay(): void {
    if (timer !== null) {
        clearTimeout(timer);
        timer = null;
    }
    playing.value = false;
}

function onLevelChange(): void {
    newPuzzle(true);
}

async function onServerChange(): Promise<void> {
    await loadSongs();
    newPuzzle();
}

onUnmounted(stopPlay);

// 首屏：先把歌拉回来再出题
void (async () => {
    await loadSongs();
    newPuzzle();
})();
</script>

<template>
    <div class="page">
        <div class="page-head">
            <div>
                <h1 class="page-title">华容道</h1>
                <p class="page-sub">以曲绘为底的滑块拼图 · 出题必可解，可一键演示解法</p>
            </div>
        </div>

        <section class="card controls">
            <div class="row-wrap">
                <BaseField label="难度" :hint="`${n}×${n}`">
                    <select v-model.number="level" :disabled="playing" @change="onLevelChange">
                        <option v-for="l in MAX_LEVEL" :key="l" :value="l">难度 {{ l }}（{{ l + 2 }}×{{ l + 2 }}）</option>
                    </select>
                </BaseField>
                <BaseField label="服务器" hint="决定取哪个区的曲绘">
                    <select v-model="server" :disabled="playing" @change="onServerChange">
                        <option v-for="s in SERVER_LIST" :key="s" :value="s">{{ SERVER_LABELS[s] }}</option>
                    </select>
                </BaseField>
                <BaseField label="演示速度">
                    <select v-model.number="speedMs" :disabled="!playing">
                        <option :value="320">慢</option>
                        <option :value="160">中</option>
                        <option :value="60">快</option>
                        <option :value="0">瞬间</option>
                    </select>
                </BaseField>
            </div>
            <div class="actions">
                <BaseButton :disabled="playing || loadingSongs" @click="newPuzzle()">换一题</BaseButton>
                <BaseButton variant="primary" :disabled="playing || solved || loadingSongs" @click="runSolve">解答</BaseButton>
                <BaseButton v-if="playing" variant="ghost" @click="stopPlay">停止演示</BaseButton>
                <span class="stat">步数 <b>{{ moveCount }}</b></span>
                <span v-if="solved" class="ok">已还原 ✓</span>
            </div>
            <p v-if="loadError" class="error">{{ loadError }}</p>
        </section>

        <StateBlock v-if="loadingSongs && !board.length" state="loading" />

        <template v-else-if="board.length">
            <section class="card play">
                <p v-if="song" class="song xs muted">
                    曲绘：<b>{{ song.title }}</b>
                    <template v-if="song.bandName"> · {{ song.bandName }}</template>
                </p>
                <div
                    class="board"
                    :style="{ gridTemplateColumns: `repeat(${n}, 1fr)`, width: `min(100%, ${n * 62}px)` }"
                >
                    <template v-for="(tile, i) in board" :key="i">
                        <!-- 空格留白 -->
                        <span v-if="tile === 0" class="tile blank" />
                        <button
                            v-else
                            type="button"
                            class="tile"
                            :class="{ hint: playing && solution[playIndex]?.from === i }"
                            :style="tileStyle(tile - 1)"
                            :aria-label="`${tile} 号块`"
                            @click="clickTile(i)"
                        />
                    </template>
                </div>
                <p class="xs muted tip">
                    点击与空格同行或同列的方块即可滑动（中间的会一起推过去）。
                </p>
            </section>

            <section v-if="log.length || solution.length" class="card">
                <h2 class="card-title">解法</h2>
                <p class="card-sub">
                    <template v-if="solutionOptimal">
                        这次给出的是<b>可证明的最优解</b>（IDA* 搜完并证明没有更短的），共 {{ solution.length }} 步，求解 {{ solutionMs }}ms。
                    </template>
                    <template v-else-if="solution.length">
                        共 {{ solution.length }} 步，求解 {{ solutionMs }}ms。
                        <b>这不是最优解</b> —— 只有 3×3（以及部分 4×4）能在浏览器里证出最优，
                        更大的盘面（5×5 起）最优求解在数学上就是不现实的，这里给的是一个保证能还原的短解。
                    </template>
                </p>
                <ol class="log">
                    <li v-for="(line, i) in log" :key="i" :class="{ current: i === playIndex - 1 }">{{ line }}</li>
                </ol>
            </section>
        </template>
    </div>
</template>

<style scoped>
.controls { display: flex; flex-direction: column; gap: var(--space-3); }
/* ⚠ 必须显式写 align-items: flex-start —— 全局 base.css 的 .row-wrap 是 center，
   本行的字段说明行数不一（「演示速度」没有说明行），居中对齐会把它整块往下顶，
   标签与下拉框就和「难度 / 服务器」错开了（踩过，DeckBuilder 同一处坑）。 */
.controls .row-wrap { display: flex; gap: var(--space-4); flex-wrap: wrap; align-items: flex-start; }
.controls .row-wrap > * { min-width: 150px; flex: 1; }
.actions { display: flex; align-items: center; gap: var(--space-3); flex-wrap: wrap; }
.stat { font-size: var(--text-sm); color: var(--text-mute); }
.stat b { color: var(--text); font-size: var(--text-md); }
.ok { font-size: var(--text-sm); color: var(--ok); font-weight: 600; }

.card + .card { margin-top: var(--space-4); }
.card-title { font-size: var(--text-md); }
.card-sub { font-size: var(--text-sm); color: var(--text-mute); margin-bottom: var(--space-3); line-height: 1.8; }

.play { display: flex; flex-direction: column; align-items: center; gap: var(--space-3); }
.song { text-align: center; }
.song b { color: var(--text-dim); }

.board {
    display: grid;
    gap: 2px;
    aspect-ratio: 1;
    margin: 0 auto;
}
.tile {
    padding: 0;
    border: none;
    border-radius: 3px;
    background-color: var(--bg-elev-3);
    background-repeat: no-repeat;
    cursor: pointer;
    transition: transform var(--transition), box-shadow var(--transition);
}
.tile:not(.blank):hover { box-shadow: inset 0 0 0 2px var(--accent); }
.tile.blank { background: transparent; cursor: default; }
.tile.hint { box-shadow: inset 0 0 0 2px var(--accent-2); }

.tip { text-align: center; }

.log {
    margin: 0;
    padding-left: 1.6em;
    max-height: 260px;
    overflow: auto;
    font-size: var(--text-sm);
    color: var(--text-dim);
    font-family: var(--font-mono);
    line-height: 1.8;
}
.log li.current { color: var(--accent); font-weight: 600; }

.error {
    font-size: var(--text-sm);
    color: var(--danger);
    background: var(--danger-soft);
    border-radius: var(--radius);
    padding: var(--space-2) var(--space-3);
}
</style>
