<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { chartApi } from '@/api/chart';
import { ApiError } from '@/api/http';
import { puzzleApi, type PuzzleLevel } from '@/api/puzzle';
import { SERVER_LIST, SERVER_LABELS, type ServerKey } from '@/types/api';
import type { SongSummary } from '@/types/chart';
import {
    applyMoves,
    describeMove,
    isSolved,
    isSolvable,
    randomBoard,
    solve,
    type Move,
} from '@/utils/slidingPuzzle';
import { decodeMovePath, encodeMovePath, MAX_REPLAY_MOVES } from '@/utils/puzzleReplay';
import { useAuthStore } from '@/stores/auth';
import { useToastStore } from '@/stores/toast';
import { useTitle } from '@/composables/useTitle';
import { fileToSquareDataUrl } from '@/utils/image';
import BaseButton from '@/components/ui/BaseButton.vue';
import BaseField from '@/components/ui/BaseField.vue';
import StateBlock from '@/components/ui/StateBlock.vue';
import SongPickerModal from '@/components/puzzle/SongPickerModal.vue';
import CustomBoardEditor from '@/components/puzzle/CustomBoardEditor.vue';
import PublishPuzzleModal from '@/components/puzzle/PublishPuzzleModal.vue';
import PuzzleShareModal from '@/components/puzzle/PuzzleShareModal.vue';

/**
 * 以曲绘 / 本机图片为底的数字华容道。
 *
 * 玩法与联动：
 *  - 换一题：`randomBoard` 做逆序数判定，出题永远可解；
 *  - 自选曲目 / 上传图片：只换底图，不动棋盘；
 *  - 自定义关卡：玩家拖动图块摆盘，点「应用到棋盘」前才判定可解性，无解会提示并拒绝应用；
 *  - 论坛关卡：自定义关卡可以发布为论坛帖子，别人点帖子直接来本页游玩（?level=<id>）；
 *  - 通关录制：从初始盘面记录每一步操作，通关后可复制回放链接（?level=&replay=）
 *    或直接回复到关卡帖子。
 *
 * 解答由 `slidingPuzzle.ts` 给出，能力边界见那个文件顶部的说明 —— 一句话：
 * 只有 3×3（和部分 4×4）的最优解是可在浏览器里证明的，5×5 往上只能给一个保证
 * 能还原的构造解，界面上如实标注。
 */

/** 难度 1..7 → 边长 3..9 */
const MAX_LEVEL = 7;
const level = ref(1);
const n = computed(() => level.value + 2);

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const toast = useToastStore();

const server = ref<ServerKey>('tw');
/** 随机池：首页拉一页带封面的歌，够随机挑了 */
const songs = ref<SongSummary[]>([]);
const song = ref<SongSummary | null>(null);
/** 用户自选的曲目；null = 随机 */
const pickedSong = ref<SongSummary | null>(null);
const loadingSongs = ref(false);
const loadError = ref<string | null>(null);
const pickerOpen = ref(false);

type ImageSource = 'song' | 'upload';
const imageSource = ref<ImageSource>('song');
const customImageUrl = ref<string | null>(null);
const uploadName = ref('');
const imageError = ref<string | null>(null);
const imageInput = ref<HTMLInputElement | null>(null);

const board = ref<number[]>([]);
const moveCount = ref(0);
const solved = ref(false);

/** 从起始排列到当前盘面的每一步操作（通关回放用） */
const moveHistory = ref<Move[]>([]);
/** 玩家亲手还原（不是自动演示/观看回放） */
const playerCleared = ref(false);
/** 演示类型：解答演示 / 通关回放 */
const demoKind = ref<'solve' | 'replay' | null>(null);

/** 自定义关卡是否已应用到棋盘（决定能否发布到论坛） */
const customOpen = ref(false);
const customApplied = ref(false);
const publishOpen = ref(false);
const shareOpen = ref(false);
const repliedToPost = ref(false);

/** 从论坛打开的共享关卡 */
const sharedLevel = ref<PuzzleLevel | null>(null);
const levelLoading = ref(false);
const levelError = ref<string | null>(null);

/** 解答演示 */
const solution = ref<Move[]>([]);
const solutionOptimal = ref(false);
const solutionMs = ref(0);
const playIndex = ref(0);
const playing = ref(false);
const speedMs = ref(160);
let timer: number | null = null;

const log = ref<string[]>([]);

useTitle(() => (sharedLevel.value ? sharedLevel.value.title : null));

const imageUrl = computed<string | null>(() => {
    if (sharedLevel.value) return sharedLevel.value.imageUrl ?? null;
    return imageSource.value === 'upload' ? customImageUrl.value : song.value?.jacketUrl ?? null;
});

const replayStepCount = computed(() => moveHistory.value.length);

/** 通关分享链接：带着关卡与完整回放 token */
const shareLink = computed(() => {
    const lv = sharedLevel.value;
    if (!lv || !moveHistory.value.length || moveHistory.value.length > MAX_REPLAY_MOVES) return '';
    try {
        const token = encodeMovePath(moveHistory.value, lv.size);
        const href = router.resolve({
            name: 'puzzle',
            query: { level: String(lv.id), replay: token },
        }).href;
        return new URL(href, window.location.origin).href;
    } catch {
        return '';
    }
});

/** 每块的底图定位：n×n 网格里第 i 块的取景窗 */
function tileStyle(index: number): Record<string, string> {
    const url = imageUrl.value;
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

function randomSong(): SongSummary | null {
    if (!songs.value.length) return null;
    return songs.value[Math.floor(Math.random() * songs.value.length)];
}

/** 重置一局：棋盘、步数、录制与解题演示状态全部归零 */
function resetSession(start: readonly number[]): void {
    stopPlay();
    board.value = start.slice();
    moveCount.value = 0;
    solved.value = isSolved(start);
    playerCleared.value = false;
    solution.value = [];
    solutionOptimal.value = false;
    solutionMs.value = 0;
    playIndex.value = 0;
    log.value = [];
    moveHistory.value = [];
    demoKind.value = null;
    repliedToPost.value = false;
}

function newPuzzle(keepSong = false): void {
    resetSession(randomBoard(n.value));
    customApplied.value = false;
    if (imageSource.value === 'song') {
        if (pickedSong.value) {
            song.value = pickedSong.value;
        } else if (!keepSong || !song.value) {
            song.value = randomSong();
        }
    }
}

// ---------------------------------------------------------------- 底图

function switchToSong(): void {
    imageError.value = null;
    imageSource.value = 'song';
    if (!song.value) song.value = pickedSong.value ?? randomSong();
}

function switchToUpload(): void {
    if (customImageUrl.value) {
        imageSource.value = 'upload';
        return;
    }
    imageInput.value?.click();
}

async function pickImageFile(e: Event): Promise<void> {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    imageError.value = null;
    try {
        // 居中裁成方形并压成 webp；1024 边长足够 9×9 每块取景
        const url = await fileToSquareDataUrl(file, 1024);
        customImageUrl.value = url;
        uploadName.value = file.name;
        imageSource.value = 'upload';
    } catch (err) {
        const msg = err instanceof Error ? err.message : '这张图片读取失败，换一张试试';
        imageError.value = msg;
        toast.error(msg);
    }
}

function onPickSong(picked: SongSummary, srv: ServerKey): void {
    pickerOpen.value = false;
    if (srv !== server.value) {
        server.value = srv;
        void loadSongs();
    }
    pickedSong.value = picked;
    song.value = picked;
    imageSource.value = 'song';
}

async function onPickRandom(srv: ServerKey): Promise<void> {
    pickerOpen.value = false;
    if (srv !== server.value || !songs.value.length) {
        server.value = srv;
        await loadSongs();
    }
    pickedSong.value = null;
    imageSource.value = 'song';
    song.value = randomSong() ?? song.value;
}

// ---------------------------------------------------------------- 自定义关卡

function openCustom(): void {
    if (sharedLevel.value) return;
    stopPlay();
    customOpen.value = true;
}

function onApplyCustom(next: number[]): void {
    if (sharedLevel.value) return;
    resetSession(next);
    customApplied.value = true;
    customOpen.value = false;
}

// ---------------------------------------------------------------- 论坛关卡

function parseSharedLevel(lv: PuzzleLevel): string | null {
    if (!Number.isInteger(lv.size) || lv.size < 3 || lv.size > 9) return '关卡尺寸不合法';
    if (!Array.isArray(lv.board) || lv.board.length !== lv.size * lv.size) return '关卡盘面不完整';
    if (!lv.board.every(v => typeof v === 'number' && Number.isInteger(v))) return '关卡盘面不合法';
    const sorted = [...lv.board].sort((a, b) => a - b);
    for (let i = 0; i < sorted.length; i++) {
        if (sorted[i] !== i) return '关卡盘面不合法';
    }
    if (!isSolvable(lv.board, lv.size)) return '关卡排列无解';
    return null;
}

async function loadSharedLevel(id: number): Promise<void> {
    levelLoading.value = true;
    levelError.value = null;
    try {
        const { level: lv } = await puzzleApi.get(id);
        const invalid = parseSharedLevel(lv);
        if (invalid) throw new Error(invalid);

        sharedLevel.value = lv;
        level.value = lv.size - 2;
        resetSession(lv.board);

        const token = typeof route.query.replay === 'string' ? route.query.replay : '';
        if (token) {
            const moves = decodeMovePath(token, lv.size, lv.board);
            if (!moves || !moves.length || !isSolved(applyMoves(lv.board, moves))) {
                toast.warn('通关回放链接无效或已损坏');
                void router.replace({ path: route.path, query: { level: String(id) } });
            } else {
                solution.value = moves;
                solutionOptimal.value = false;
                solutionMs.value = 0;
                playIndex.value = 0;
                log.value = [];
                demoKind.value = 'replay';
                playing.value = true;
                step();
            }
        }
    } catch (e) {
        levelError.value = e instanceof ApiError ? e.message : e instanceof Error ? e.message : '关卡加载失败';
        sharedLevel.value = null;
    } finally {
        levelLoading.value = false;
    }
}

function retrySharedLevel(): void {
    const id = Number(route.query.level);
    if (Number.isInteger(id) && id > 0) void loadSharedLevel(id);
}

function restartShared(): void {
    const lv = sharedLevel.value;
    if (!lv) return;
    resetSession(lv.board);
    if (route.query.replay) void router.replace({ path: route.path, query: { level: String(lv.id) } });
}

function exitShared(): void {
    sharedLevel.value = null;
    levelError.value = null;
    void router.replace({ path: route.path });
    newPuzzle();
}

// ---------------------------------------------------------------- 发布到论坛

const PUBLISH_DRAFT_KEY = 'tomori:puzzle:publish-draft';

interface PublishDraft {
    level: number;
    board: number[];
    imageSource: ImageSource;
    customImageUrl: string | null;
    uploadName: string;
    song: SongSummary | null;
    pickedSong: SongSummary | null;
}

function savePublishDraft(): void {
    try {
        const draft: PublishDraft = {
            level: level.value,
            board: board.value.slice(),
            imageSource: imageSource.value,
            customImageUrl: customImageUrl.value,
            uploadName: uploadName.value,
            song: song.value,
            pickedSong: pickedSong.value,
        };
        sessionStorage.setItem(PUBLISH_DRAFT_KEY, JSON.stringify(draft));
    } catch {
        /* 存储不可用或容量不足：最坏情况就是登录后要重新摆盘 */
    }
}

function readPublishDraft(): PublishDraft | null {
    try {
        const raw = sessionStorage.getItem(PUBLISH_DRAFT_KEY);
        if (!raw) return null;
        return JSON.parse(raw) as PublishDraft;
    } catch {
        return null;
    }
}

function clearPublishDraft(): void {
    try {
        sessionStorage.removeItem(PUBLISH_DRAFT_KEY);
    } catch {
        /* ignore */
    }
}

/** 恢复登录前的自定义关卡草稿；数据不合法就返回 false 走普通流程 */
function restorePublishDraft(draft: PublishDraft): boolean {
    if (!draft || typeof draft !== 'object') return false;
    const lvl = Number(draft.level);
    if (!Number.isInteger(lvl) || lvl < 1 || lvl > MAX_LEVEL) return false;
    const size = lvl + 2;
    if (!Array.isArray(draft.board) || draft.board.length !== size * size) return false;
    if (!draft.board.every(v => typeof v === 'number' && Number.isInteger(v))) return false;
    const sorted = [...draft.board].sort((a, b) => a - b);
    for (let i = 0; i < sorted.length; i++) {
        if (sorted[i] !== i) return false;
    }
    if (!isSolvable(draft.board, size)) return false;

    level.value = lvl;
    imageSource.value = draft.imageSource === 'upload' ? 'upload' : 'song';
    customImageUrl.value = typeof draft.customImageUrl === 'string' ? draft.customImageUrl : null;
    uploadName.value = typeof draft.uploadName === 'string' ? draft.uploadName : '';
    song.value = draft.song && typeof draft.song === 'object' ? draft.song : null;
    pickedSong.value = draft.pickedSong && typeof draft.pickedSong === 'object' ? draft.pickedSong : null;
    if (imageSource.value === 'song' && !song.value) song.value = pickedSong.value ?? randomSong();

    resetSession(draft.board);
    customApplied.value = true;
    return true;
}

function openPublish(): void {
    if (!customApplied.value || sharedLevel.value) return;
    if (!auth.isLoggedIn) {
        savePublishDraft();
        void router.push({ path: '/login', query: { next: '/game/puzzle?resumePublish=1' } });
        return;
    }
    publishOpen.value = true;
}

function onPublishClose(): void {
    publishOpen.value = false;
    clearPublishDraft();
}

function onPublished(res: { level: PuzzleLevel; postId: number }): void {
    publishOpen.value = false;
    clearPublishDraft();
    toast.success('关卡已发布到论坛');
    void router.push(`/community/forum/post/${res.postId}`);
}

// ---------------------------------------------------------------- 游玩与求解

/** 点一块：与空格同行或同列时，把中间那些块整体推过去（比一格一格点顺手得多） */
function clickTile(index: number): void {
    if (playing.value || solved.value || levelLoading.value) return;
    const b = board.value.slice();
    const size = n.value;
    const blank = b.indexOf(0);
    const br = Math.floor(blank / size);
    const bc = blank % size;
    const tr = Math.floor(index / size);
    const tc = index % size;
    if (br !== tr && bc !== tc) return;

    // 一步一步把空格挪到点击处，每一步都是一次真实滑动
    const applied: Move[] = [];
    let cursor = blank;
    const stepTo = (next: number): void => {
        applied.push({ tile: b[next], from: next, to: cursor });
        b[cursor] = b[next];
        b[next] = 0;
        cursor = next;
        moveCount.value++;
    };
    if (br === tr) {
        const dir = tc > bc ? 1 : -1;
        for (let c = bc + dir; ; c += dir) {
            stepTo(tr * size + c);
            if (c === tc) break;
        }
    } else {
        const dir = tr > br ? 1 : -1;
        for (let r = br + dir; ; r += dir) {
            stepTo(r * size + tc);
            if (r === tr) break;
        }
    }
    board.value = b;
    if (applied.length) moveHistory.value.push(...applied);
    solved.value = isSolved(b);
    if (solved.value) playerCleared.value = true;
}

/** 求解并演示 */
function runSolve(): void {
    stopPlay();
    demoKind.value = null;
    if (!isSolvable(board.value, n.value)) {
        solution.value = [];
        solutionOptimal.value = false;
        solutionMs.value = 0;
        playIndex.value = 0;
        log.value = ['当前排列无解：无论怎么滑动都无法还原成顺序排列。'];
        return;
    }

    let result;
    try {
        result = solve(board.value, n.value);
    } catch (e) {
        solution.value = [];
        solutionOptimal.value = false;
        solutionMs.value = 0;
        log.value = [e instanceof Error ? e.message : '求解失败了，请重试。'];
        return;
    }
    solution.value = result.moves;
    solutionOptimal.value = result.optimal;
    solutionMs.value = Math.round(result.ms);
    playIndex.value = 0;
    log.value = [];

    if (!result.moves.length) {
        log.value = ['已经是还原状态，不需要解。'];
        return;
    }
    demoKind.value = 'solve';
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
    // 演示/回放走过的步子也计入操作历史，这样中途停下改手动时录制依然完整
    moveHistory.value.push(move);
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
    if (sharedLevel.value) return;
    newPuzzle(true);
}

async function onServerChange(): Promise<void> {
    pickedSong.value = null;
    await loadSongs();
    newPuzzle();
}

onUnmounted(stopPlay);

// 首屏：先看是不是论坛关卡 / 登录后回来的发布草稿，否则正常随机出题
async function boot(): Promise<void> {
    const levelId = Number(route.query.level);
    if (Number.isInteger(levelId) && levelId > 0) {
        await loadSharedLevel(levelId);
        void loadSongs();
        return;
    }

    await loadSongs();

    if (route.query.resumePublish === '1') {
        const draft = readPublishDraft();
        const restored = draft ? restorePublishDraft(draft) : false;
        void router.replace({ path: route.path });
        if (restored) {
            if (auth.isLoggedIn) publishOpen.value = true;
            else toast.info('登录后点击「发布到论坛」即可继续发布');
            return;
        }
        clearPublishDraft();
    }

    newPuzzle();
    if (route.query.custom === '1') {
        openCustom();
        void router.replace({ path: route.path });
    }
}

// 数据加载放到挂载之后：先把页面切过来、内容可见，再建请求/后台任务刷新内容
onMounted(() => void boot());
</script>

<template>
    <div class="page">
        <div class="page-head">
            <div>
                <h1 class="page-title">华容道</h1>
                <p class="page-sub">
                    以曲绘或本机图片为底的滑块拼图 · 可自选曲目、上传图片、自定义关卡并发布到论坛，通关可录制回放
                </p>
                <RouterLink to="/community/forum/board/puzzle" class="forum-entry xs">
                    去论坛「华容道」板块挑战别人的关卡 →
                </RouterLink>
            </div>
        </div>

        <StateBlock v-if="levelLoading" state="loading" />

        <div v-else-if="levelError" class="card">
            <StateBlock state="error" title="关卡加载失败" :description="levelError" retryable @retry="retrySharedLevel" />
            <div class="center-actions">
                <BaseButton @click="exitShared">返回自由模式</BaseButton>
            </div>
        </div>

        <template v-else>
            <section class="card controls">
                <div class="row-wrap">
                    <BaseField label="难度" :hint="`${n}×${n}`">
                        <select v-model.number="level" :disabled="playing || !!sharedLevel" @change="onLevelChange">
                            <option v-for="l in MAX_LEVEL" :key="l" :value="l">难度 {{ l }}（{{ l + 2 }}×{{ l + 2 }}）</option>
                        </select>
                    </BaseField>
                    <BaseField label="服务器" hint="决定取哪个区的曲绘">
                        <select v-model="server" :disabled="playing || !!sharedLevel" @change="onServerChange">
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

                <div v-if="!sharedLevel" class="row-wrap">
                    <BaseField label="底图" as="div" hint="曲绘或本机图片">
                        <div class="seg">
                            <button
                                type="button"
                                class="seg-btn"
                                :class="{ on: imageSource === 'song' }"
                                :disabled="playing"
                                @click="switchToSong"
                            >
                                曲绘
                            </button>
                            <button
                                type="button"
                                class="seg-btn"
                                :class="{ on: imageSource === 'upload' }"
                                :disabled="playing"
                                @click="switchToUpload"
                            >
                                上传图片
                            </button>
                        </div>
                    </BaseField>

                    <BaseField
                        v-if="imageSource === 'song'"
                        label="曲目"
                        as="div"
                        :hint="pickedSong ? '已自选曲目，换一题会继续用它' : '随机抽取'"
                    >
                        <div class="media-row">
                            <span class="thumb">
                                <img v-if="song?.jacketUrl" :src="song.jacketUrl" alt="" />
                            </span>
                            <span class="media-name">
                                <template v-if="song">
                                    <b>{{ song.title }}</b><span class="muted"> · {{ song.bandName }}</span>
                                </template>
                                <template v-else>—</template>
                            </span>
                            <BaseButton size="sm" :disabled="playing" @click="pickerOpen = true">选择曲目</BaseButton>
                        </div>
                    </BaseField>

                    <BaseField v-else label="本机图片" as="div" hint="图片只在本机浏览器内使用，发布关卡时才会传到论坛">
                        <div class="media-row">
                            <span class="thumb">
                                <img v-if="customImageUrl" :src="customImageUrl" alt="" />
                            </span>
                            <span class="media-name">{{ uploadName || '已上传' }}</span>
                            <BaseButton size="sm" :disabled="playing" @click="imageInput?.click()">换一张</BaseButton>
                        </div>
                    </BaseField>
                </div>

                <input
                    ref="imageInput"
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/gif"
                    class="sr-only"
                    @change="pickImageFile"
                />
                <p v-if="imageError" class="error">{{ imageError }}</p>

                <div class="actions">
                    <template v-if="sharedLevel">
                        <BaseButton :disabled="playing || levelLoading" @click="restartShared">重玩本关</BaseButton>
                        <BaseButton variant="primary" :disabled="playing || solved || levelLoading" @click="runSolve">解答</BaseButton>
                        <BaseButton v-if="playing" variant="ghost" @click="stopPlay">停止演示</BaseButton>
                    </template>
                    <template v-else>
                        <BaseButton :disabled="playing || loadingSongs" @click="newPuzzle()">换一题</BaseButton>
                        <BaseButton :disabled="!board.length" @click="openCustom">自定义关卡</BaseButton>
                        <BaseButton v-if="customApplied" :disabled="playing || !board.length" @click="openPublish">
                            发布到论坛
                        </BaseButton>
                        <BaseButton variant="primary" :disabled="playing || solved || loadingSongs" @click="runSolve">解答</BaseButton>
                        <BaseButton v-if="playing" variant="ghost" @click="stopPlay">停止演示</BaseButton>
                    </template>
                    <span class="stat">步数 <b>{{ moveCount }}</b></span>
                    <span v-if="playerCleared || (solved && !sharedLevel)" class="ok">已还原 ✓</span>
                    <span v-if="sharedLevel && solved && !playerCleared && demoKind === 'replay'" class="ok">回放结束</span>
                </div>
                <p v-if="loadError" class="error">{{ loadError }}</p>
            </section>

            <section v-if="sharedLevel" class="card shared-card">
                <div class="shared-main">
                    <span class="badge">论坛关卡</span>
                    <h2 class="shared-title">{{ sharedLevel.title }}</h2>
                    <p v-if="sharedLevel.description" class="shared-desc">{{ sharedLevel.description }}</p>
                    <p class="xs muted">
                        {{ sharedLevel.size }}×{{ sharedLevel.size }} · 作者 {{ sharedLevel.author.nickname }} ·
                        <RouterLink :to="`/community/forum/post/${sharedLevel.postId}`">查看原帖与评论</RouterLink>
                    </p>
                </div>
                <div class="actions">
                    <BaseButton size="sm" variant="ghost" @click="exitShared">退出关卡</BaseButton>
                </div>
            </section>

            <StateBlock v-if="loadingSongs && !board.length" state="loading" />

            <template v-else-if="board.length">
                <section class="card play">
                    <p v-if="sharedLevel" class="song xs muted">
                        底图：<b>{{ sharedLevel.imageUrl ? '关卡自带' : '无（纯数字方块）' }}</b>
                    </p>
                    <p v-else-if="imageSource === 'upload'" class="song xs muted">
                        底图：<b>{{ uploadName || '本机图片' }}</b>
                    </p>
                    <p v-else-if="song" class="song xs muted">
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
                                :class="{ hint: playing && solution[playIndex]?.from === i, plain: !imageUrl }"
                                :style="tileStyle(tile - 1)"
                                :aria-label="`${tile} 号块`"
                                @click="clickTile(i)"
                            >
                                <span v-if="!imageUrl" class="tile-num">{{ tile }}</span>
                            </button>
                        </template>
                    </div>
                    <p class="xs muted tip">
                        点击与空格同行或同列的方块即可滑动（中间的会一起推过去）。
                    </p>
                </section>

                <section v-if="sharedLevel && playerCleared && solved" class="card clear-card">
                    <h2 class="card-title">🎉 通关成功</h2>
                    <p class="card-sub">
                        你用 <b>{{ replayStepCount }}</b> 步还原了《{{ sharedLevel.title }}》。
                        通关操作已在本机录制，可以分享回放链接，或直接回复到关卡帖子。
                    </p>
                    <div class="actions">
                        <BaseButton variant="primary" @click="shareOpen = true">分享通关记录</BaseButton>
                        <RouterLink
                            v-if="repliedToPost"
                            :to="`/community/forum/post/${sharedLevel.postId}`"
                            class="replied-link"
                        >
                            已回复原帖 · 查看
                        </RouterLink>
                        <span v-else class="xs muted">
                            也可以
                            <RouterLink :to="`/community/forum/post/${sharedLevel.postId}#composer`">去原帖直接回复</RouterLink>
                        </span>
                    </div>
                </section>

                <section v-if="log.length || solution.length" class="card">
                    <h2 class="card-title">{{ demoKind === 'replay' ? '通关回放' : '解法' }}</h2>
                    <p class="card-sub">
                        <template v-if="demoKind === 'replay'">
                            这是录制的<b>通关回放</b>，共 {{ solution.length }} 步。想自己挑战就点上面的「重玩本关」。
                        </template>
                        <template v-else-if="solutionOptimal">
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
        </template>

        <SongPickerModal
            :open="pickerOpen"
            :server="server"
            :current-id="song?.musicId ?? null"
            @close="pickerOpen = false"
            @pick="onPickSong"
            @random="onPickRandom"
        />

        <CustomBoardEditor
            :open="customOpen"
            :board="board"
            :n="n"
            :image-url="imageUrl"
            @close="customOpen = false"
            @apply="onApplyCustom"
        />

        <PublishPuzzleModal
            :open="publishOpen"
            :level-size="n"
            :board="board"
            :image-url="imageUrl"
            @close="onPublishClose"
            @published="onPublished"
        />

        <PuzzleShareModal
            :open="shareOpen"
            :level-title="sharedLevel?.title ?? ''"
            :post-id="sharedLevel?.postId ?? 0"
            :steps="replayStepCount"
            :replay-link="shareLink"
            @close="shareOpen = false"
            @replied="repliedToPost = true"
        />
    </div>
</template>

<style scoped>
.forum-entry { display: inline-block; margin-top: var(--space-1); color: var(--accent-2); }
.forum-entry:hover { text-decoration: underline; }

.controls { display: flex; flex-direction: column; gap: var(--space-3); }
/* ⚠ 必须显式写 align-items: flex-start —— 全局 base.css 的 .row-wrap 是 center，
   本行的字段说明行数不一（「演示速度」没有说明行），居中对齐会把它整块往下顶，
   标签与下拉框就和「难度 / 服务器」错开了（踩过，DeckBuilder 同一处坑）。 */
.controls .row-wrap { display: flex; gap: var(--space-4); flex-wrap: wrap; align-items: flex-start; }
.controls .row-wrap > * { min-width: 150px; flex: 1; }

.seg {
    display: flex;
    height: 36px;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    overflow: hidden;
}
.seg-btn {
    flex: 1;
    border: 0;
    background: var(--bg-elev-2);
    color: var(--text-dim);
    font-size: var(--text-sm);
    padding: 0 var(--space-3);
    cursor: pointer;
    transition: background var(--transition), color var(--transition);
}
.seg-btn + .seg-btn { border-left: 1px solid var(--border); }
.seg-btn.on { background: var(--accent-soft); color: var(--accent); font-weight: 600; }
.seg-btn:disabled { opacity: 0.6; cursor: not-allowed; }

.media-row { display: flex; align-items: center; gap: var(--space-2); height: 36px; min-width: 0; }
.thumb {
    width: 32px;
    height: 32px;
    flex: none;
    border-radius: var(--radius-sm);
    overflow: hidden;
    background: var(--bg-elev-3);
}
.thumb img { display: block; width: 100%; height: 100%; object-fit: cover; }
.media-name {
    flex: 1;
    min-width: 0;
    font-size: var(--text-sm);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.media-name b { color: var(--text); font-weight: 600; }
.media-name .muted { color: var(--text-mute); }

.actions { display: flex; align-items: center; gap: var(--space-3); flex-wrap: wrap; }
.stat { font-size: var(--text-sm); color: var(--text-mute); }
.stat b { color: var(--text); font-size: var(--text-md); }
.ok { font-size: var(--text-sm); color: var(--ok); font-weight: 600; }

.center-actions { display: flex; justify-content: center; padding-bottom: var(--space-4); }

.shared-card {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--space-3);
    margin-top: var(--space-4);
}
.shared-main { min-width: 0; display: flex; flex-direction: column; gap: var(--space-1); }
.badge {
    align-self: flex-start;
    font-size: var(--text-xs);
    font-weight: 700;
    color: var(--accent);
    background: var(--accent-soft);
    border: 1px solid color-mix(in srgb, var(--accent) 30%, transparent);
    border-radius: var(--radius-pill);
    padding: 1px 8px;
}
.shared-title { font-size: var(--text-lg); }
.shared-desc { font-size: var(--text-sm); color: var(--text-dim); line-height: 1.6; white-space: pre-wrap; word-break: break-word; }

.card + .card { margin-top: var(--space-4); }
.card-title { font-size: var(--text-md); }
.card-sub { font-size: var(--text-sm); color: var(--text-mute); margin-bottom: var(--space-3); line-height: 1.8; }
.card-sub b { color: var(--text-dim); }

.clear-card { border-color: color-mix(in srgb, var(--ok) 40%, var(--border)); }
.replied-link { font-size: var(--text-sm); color: var(--ok); font-weight: 600; }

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
.tile.plain { display: flex; align-items: center; justify-content: center; }
.tile-num { font-size: var(--text-sm); font-weight: 700; color: var(--text-mute); }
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
