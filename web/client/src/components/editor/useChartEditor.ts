import { computed, ref, shallowRef, watch } from 'vue';
import { customChartApi } from '@/api/chart';
import { ApiError } from '@/api/http';
import { OP_ENGINE_FIELDS, isComboOp, opOf, type CustomChartDetail, type RawChart, type RawLine, type RawNote } from '@/types/chart';
import {
    SNAP_OPTIONS,
    applyOpShape,
    applyTick,
    bpmPointsOf,
    bpmSegments,
    clampNum,
    GUIDE_HEAD_OPS,
    TO_GUIDE,
    TO_LONG,
    connectPaths,
    gridTicksOf,
    groupSelectionRows,
    interpolateLine,
    lineKindOf,
    makeNote,
    maxLineId,
    maxNoteId,
    nextTypeOf,
    noteTick,
    rebuildTimeline,
    sharedNodeIds,
    sigPointsOf,
    sigSegments,
    sigSegmentsFromPoints,
    snapTick,
    type BpmPoint,
    type FlickDir,
    type SigPoint,
    type SnapKey,
    syncDerived,
    timingInfo,
    validateChart,
    type Issue,
} from './chartMath';

/**
 * 编辑器的状态中枢：一份可变谱面 + 选区 + 视口 + 历史 + 保存。
 *
 * 几个刻意的选择：
 *  - chart 用 shallowRef —— 上千个音符做深层响应式是纯亏；改动后手动 `dirty++` 触发重绘/保存。
 *  - 所有改动走 `mutate()`（快照→改→归一化→排序→入历史），拖拽期间用 beginGesture/endGesture
 *    合并成一步撤销。
 *  - 自动保存 3 秒防抖 + expectedUpdatedAt 乐观锁；撞车就停在 conflict，不覆盖别人的改动。
 */

export interface EditorTool {
    /**
     * 当前工具：
     *  - select 选择（框选/拖动）
     *  - note   画笔（左键放置 op 指定的音符）
     *  - slide  滑条（左键按下拖出：一头一尾；路径点手动加，「重算插值」可一次铺满）
     *  - pan    拖时间（按住画布拖动 = 拖时间轴，像拖视频进度）
     *  - bpm    变速点（在画布上点一下加一个变速点，拖动改位置，右键扫掉）
     */
    mode: 'select' | 'note' | 'slide' | 'pan' | 'bpm';
    /** 画笔的操作码（mode==='note' 时有效） */
    op: number;
    /**
     * 画笔的**占轨宽度**（轨）。工具栏与右侧「音符」面板共用这一个值：
     * 点击放置音符时就用它，选中已有音符会把它的宽度带过来。
     */
    width: number;
    /** 分格（吸附粒度），见 SNAP_OPTIONS：从整小节一路到 1 tick */
    snap: SnapKey;
    showHidden: boolean;
    showLines: boolean;
    /** 在谱面背景画音频波形 */
    showWaveform: boolean;
    /** 音符套官方皮肤精灵（游戏里长什么样就画什么样）；关掉退回色块画法 */
    showSkin: boolean;
}

export interface SaveState {
    status: 'saved' | 'dirty' | 'saving' | 'error' | 'conflict';
    at?: number;
    message?: string;
}

const HISTORY_LIMIT = 30;
const AUTOSAVE_MS = 3000;

interface Snapshot {
    label: string;
    data: string;
}

export function useChartEditor(opts: {
    id: number;
    initial: RawChart;
    updatedAt: number;
    /** 保存成功后回填新的 updatedAt / 状态 */
    onSaved?: (detail: CustomChartDetail) => void;
}) {
    const chart = shallowRef<RawChart>(opts.initial);
    const dirty = ref(0);
    const selection = ref<Set<number>>(new Set());
    const selectedLineId = ref<number | null>(null);
    /** 选中的变速点（按小节号标识）：BPM 画笔放/拖的点，属性浮层里编辑它 */
    const selectedBpmBar = ref<number | null>(null);
    // 分格 / 显示开关记住上次的选择（换谱面也不丢）。
    // 隐私模式下 localStorage 会直接抛异常 —— 编辑器不能因为"记不住偏好"就打不开
    const pref = (key: string): string | null => {
        try {
            return localStorage.getItem(key);
        } catch {
            return null;
        }
    };
    const savedSnap = pref('tomori-chart-snap');
    const snapKeys = SNAP_OPTIONS.map(o => o.key) as string[];
    const tool = ref<EditorTool>({
        mode: 'note',
        op: 1,
        // 画笔占轨宽度也跟着记住：做整张谱时多半一直是同一个宽度
        width: Math.round(clampNum(Number(pref('tomori-chart-brush-width') ?? 1), 0.25, 24, 1) * 4) / 4,
        snap: (savedSnap && snapKeys.includes(savedSnap) ? savedSnap : 'beat4') as SnapKey,
        showHidden: pref('tomori-chart-show-hidden') !== '0',
        showLines: pref('tomori-chart-show-lines') !== '0',
        showWaveform: pref('tomori-chart-show-waveform') === '1',
        // 默认开：音符一眼能认出是什么类型；拿不到皮肤时画布会自动退回色块
        showSkin: pref('tomori-chart-show-skin') !== '0',
    });
    watch(
        tool,
        t => {
            // 存不下就存不下（隐私模式），别让一个偏好把编辑器带崩
            try {
                localStorage.setItem('tomori-chart-snap', String(t.snap));
                localStorage.setItem('tomori-chart-brush-width', String(t.width));
                localStorage.setItem('tomori-chart-show-hidden', t.showHidden ? '1' : '0');
                localStorage.setItem('tomori-chart-show-lines', t.showLines ? '1' : '0');
                localStorage.setItem('tomori-chart-show-waveform', t.showWaveform ? '1' : '0');
                localStorage.setItem('tomori-chart-show-skin', t.showSkin ? '1' : '0');
            } catch {
                /* 忽略 */
            }
        },
        { deep: true }
    );
    // fall = 下落视图（判定线固定、谱面往下掉，像游戏）；roll = 卷帘视图（整首铺开）
    const view = ref<{ mode: 'fall' | 'roll'; topMs: number; pxPerMs: number; follow: boolean }>({
        mode: 'fall',
        topMs: 0,
        pxPerMs: 0.06,
        follow: true,
    });
    const playheadMs = ref(0);
    const issues = ref<Issue[]>([]);
    const saveState = ref<SaveState>({ status: 'saved' });
    /** 一步操作的即时反馈（被拒绝的放置、量化结果…），编辑器角落显示几秒 */
    const lastAction = ref('');
    let updatedAt = opts.updatedAt;

    // ---- 历史 ----
    const past = shallowRef<Snapshot[]>([]);
    const future = shallowRef<Snapshot[]>([]);
    const canUndo = computed(() => past.value.length > 0);
    const canRedo = computed(() => future.value.length > 0);

    function snapshot(label: string): Snapshot {
        return { label, data: JSON.stringify(chart.value) };
    }

    let gesture: Snapshot | null = null;
    /**
     * 用户真的动过这份谱面吗？
     * `dirty` 是"要重绘"的信号（构造末尾的 refresh 也会 +1），**自动保存只认这个标志** ——
     * 否则打开编辑器什么都不做，3 秒后也会平白 PUT 一次。
     */
    let touched = false;

    function refresh(): void {
        syncDerived(chart.value);
        issues.value = validateChart(chart.value);
        dirty.value++;
    }

    /** 一步不可分割的改动：快照 → 应用 → 归一化 → 入历史 */
    function mutate(label: string, fn: (c: RawChart) => void): void {
        touched = true;
        const before = gesture ? null : snapshot(label);
        fn(chart.value);
        refresh();
        if (before) {
            past.value = [...past.value.slice(-(HISTORY_LIMIT - 1)), before];
            future.value = [];
        }
    }

    /** 拖拽开始；期间的所有 mutate 合并成一步撤销 */
    function beginGesture(label: string): void {
        gesture ??= snapshot(label);
        saveState.value = { status: 'dirty' };
    }

    function endGesture(): void {
        if (!gesture) return;
        const before = gesture;
        gesture = null;
        past.value = [...past.value.slice(-(HISTORY_LIMIT - 1)), before];
        future.value = [];
        saveState.value = { status: 'dirty' };
    }

    function applySnapshot(s: Snapshot): void {
        chart.value = JSON.parse(s.data) as RawChart;
        selection.value = new Set();
        selectedLineId.value = null;
        selectedBpmBar.value = null;
        refresh();
    }

    function undo(): void {
        const p = past.value;
        if (!p.length) return;
        const last = p[p.length - 1];
        past.value = p.slice(0, -1);
        future.value = [snapshot(last.label), ...future.value];
        applySnapshot(last);
        saveState.value = { status: 'dirty' };
    }

    function redo(): void {
        const f = future.value;
        if (!f.length) return;
        const next = f[0];
        future.value = f.slice(1);
        past.value = [...past.value, snapshot(next.label)];
        applySnapshot(next);
        saveState.value = { status: 'dirty' };
    }

    // ---- 选区 ----
    function setSelection(ids: Iterable<number>): void {
        selection.value = new Set(ids);
    }

    function toggleSelect(id: number): void {
        const next = new Set(selection.value);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        selection.value = next;
    }

    /**
     * 选中的音符。
     *
     * 两个依赖都必须**无条件先读一次**：
     *  - chart 是 shallowRef（数组就地改不触发），所以要看 dirty 计数器；
     *  - selection 只有在 filter 回调里读 —— 空谱面时回调一次都不跑，依赖就永远建不起来，
     *    之后选中什么都没反应（属性面板一直空着）。这个坑踩过一次，别再改回去。
     */
    const selectedNotes = computed(() => {
        void dirty.value;
        const sel = selection.value;
        return chart.value.notes.filter(n => sel.has(n.id));
    });

    // ---- 编辑动作 ----
    function nextNoteId(): number {
        return maxNoteId(chart.value) + 1;
    }

    function placeNote(tick: number, laneStart: number, laneEnd: number, op = tool.value.op): RawNote | null {
        if (op === null) return null;
        const sig = sigSegments(chart.value);
        const bpm = bpmSegments(chart.value);
        const snapped = snapTick(tick, tool.value.snap, sig);
        const note = makeNote({ op }, chart.value, laneStart, laneEnd);
        note.id = nextNoteId();
        applyTick(note, snapped, sig, bpm);
        // 防重叠：同一时刻、同一轨道范围、同一操作码的音符已经有了就不再放（画笔连点很容易叠出来）
        const dup = chart.value.notes.find(
            n =>
                n.op === note.op &&
                Math.abs(n.timeMs - note.timeMs) < 1 &&
                Math.abs(n.laneStartFloat - note.laneStartFloat) < 0.01 &&
                Math.abs(n.laneEndFloat - note.laneEndFloat) < 0.01
        );
        if (dup) {
            lastAction.value = '这个位置已经有同样的音符了';
            return dup;
        }
        mutate('放置音符', c => {
            c.notes.push(note);
        });
        setSelection([note.id]);
        return note;
    }

    // ---- 滑条路径点：只手动生成 ----
    // 编辑器**不自动**给滑条铺路径点（Combo）：它们会进连击数，复现官方谱时必须和原谱一一对应，
    // 自动插出来的点反而是污染。拖出滑条 / 连接滑条 / 并入节点都只建节点；
    // 要铺路径点就选中这条线点「重算插值」（LineInspector），粒度用那个面板上的选择。

    /** 拖动选区：按 tick 与轨道两个方向移动 */
    function moveSelection(dTick: number, dLane: number): void {
        if (!selection.value.size) return;
        const sig = sigSegments(chart.value);
        const bpm = bpmSegments(chart.value);
        const ids = new Set(selection.value);
        mutate('移动音符', c => {
            for (const n of c.notes) {
                if (!ids.has(n.id)) continue;
                n.laneStartFloat = clampLane(n.laneStartFloat + dLane, c.laneCount);
                n.laneEndFloat = Math.max(n.laneStartFloat, clampLane(n.laneEndFloat + dLane, c.laneCount));
                applyTick(n, noteTick(n, sig) + dTick, sig, bpm);
            }
        });
    }

    function resizeNote(id: number, edge: 'start' | 'end', lane: number): void {
        mutate('调整宽度', c => {
            const n = c.notes.find(x => x.id === id);
            if (!n) return;
            if (edge === 'start') n.laneStartFloat = Math.min(lane, n.laneEndFloat);
            else n.laneEndFloat = Math.max(lane, n.laneStartFloat);
        });
    }

    function deleteSelection(): void {
        if (!selection.value.size) return;
        const ids = new Set(selection.value);
        lastAction.value = `已删除 ${ids.size} 个音符（Ctrl+Z 可撤销）`;
        mutate('删除音符', c => {
            c.notes = c.notes.filter(n => !ids.has(n.id));
            for (const line of c.lines ?? []) {
                line.noteIds = line.noteIds.filter(id => !ids.has(id));
                line.comboIds = line.comboIds.filter(id => !ids.has(id));
            }
            // 空线自动清掉（只剩 Combo 路径点的线也留着没意义）
            c.lines = (c.lines ?? []).filter(l => l.noteIds.length > 0);
        });
    }

    /**
     * 清空谱面：删掉所有音符与滑条线，**保留**时间轴（BPM/拍号）与素材模板 ——
     * 等于把一份谱退回到"空白底稿"。整步可撤销（Ctrl+Z）。
     */
    function clearAllNotes(): void {
        const count = chart.value.notes.length;
        if (!count) return;
        mutate('清空谱面', c => {
            c.notes = [];
            c.lines = [];
        });
        setSelection([]);
        selectedLineId.value = null;
        lastAction.value = `已清空 ${count} 个音符（保留时间轴，Ctrl+Z 可撤销）`;
    }

    /** 删除整条滑条线（连同它的节点与插值点） */
    function deleteLine(lineId: number): void {
        mutate('删除滑条', c => {
            const line = (c.lines ?? []).find(l => l.lineId === lineId);
            if (!line) return;
            const ids = new Set([...line.noteIds, ...line.comboIds]);
            c.notes = c.notes.filter(n => !ids.has(n.id));
            c.lines = (c.lines ?? []).filter(l => l.lineId !== lineId);
        });
        selectedLineId.value = null;
    }

    /** 剪贴板：音符 + 它们所在的滑条线（线要跟着走，否则粘出来是一堆散落的节点） */
    let clipboard: { notes: RawNote[]; lines: RawLine[] } = { notes: [], lines: [] };

    /** 复制到剪贴板（选中的音符 + 它们所在的滑条线一起带走） */
    function copy(): void {
        const picked = selectedNotes.value.filter(n => !isComboOp(n.op));
        const notes = picked.map(n => JSON.parse(JSON.stringify(n)) as RawNote);
        const ids = new Set(picked.map(n => n.id));
        // 只要"至少两个节点落在选区里"的线：只复制到一个点的话，粘出来是条残线
        const lines = (chart.value.lines ?? [])
            .map(l => ({
                lineId: l.lineId,
                type: l.type ?? 'long',
                noteIds: l.noteIds.filter(id => ids.has(id)),
                comboIds: [] as number[],
            }))
            .filter(l => l.noteIds.length >= 2)
            .map(l => JSON.parse(JSON.stringify(l)) as RawLine);
        clipboard = { notes, lines };
    }

    /** 粘贴：以当前播放头为时间基准，保持轨道与相对时间差；滑条线一起重建 */
    function paste(): void {
        if (!clipboard.notes.length) return;
        const sig = sigSegments(chart.value);
        const bpm = bpmSegments(chart.value);
        const baseTick = snapTick(tickAtPlayhead(), tool.value.snap, sig);
        const first = clipboard.notes[0];
        const firstTick = first.tick ?? noteTick(first, sig);
        const baseLineId = maxLineId(chart.value) + 1;
        const idMap = new Map<number, number>();
        const created: number[] = [];
        mutate('粘贴音符', c => {
            let id = nextNoteId();
            for (const src of clipboard.notes) {
                const note = JSON.parse(JSON.stringify(src)) as RawNote;
                note.id = id++;
                idMap.set(src.id, note.id);
                if (!isComboOp(note.op)) note.pairNoteId = 0;
                applyTick(note, baseTick + (src.tick ?? noteTick(src, sig)) - firstTick, sig, bpm);
                c.notes.push(note);
                created.push(note.id);
            }
            // 线按新的 noteId 重建（路径点不跟着复制：位置变了，旧插值点不再可信，要用就「重算插值」）
            clipboard.lines.forEach((l, i) => {
                const noteIds = l.noteIds.map(oldId => idMap.get(oldId)).filter((v): v is number => v !== undefined);
                if (noteIds.length < 2) return;
                c.lines = [...(c.lines ?? []), { lineId: baseLineId + i, type: l.type ?? 'long', noteIds, comboIds: [] }];
            });
        });
        setSelection(created);
    }

    function duplicate(): void {
        copy();
        paste();
    }

    function tickAtPlayhead(): number {
        const bpm = bpmSegments(chart.value);
        let seg = bpm[0];
        for (const s of bpm) {
            if (s.startTimeMs <= playheadMs.value) seg = s;
            else break;
        }
        return seg.startTick + ((playheadMs.value - seg.startTimeMs) * (seg.bpm * 480)) / 60000;
    }

    /**
     * 把选中的若干音符连成滑条（**不铺路径点**，要铺点「重算插值」）。
     *
     * **按行分组**：同一时刻的键是并行的一支，不会被串成横向的一段。行宽（同一时刻最多几个键）
     * 决定连出几条线，窄行上的节点被多条线共用 —— 这就是官方表达分叉/汇聚的写法：
     *  - `2-1-2` → 线A `n1→m→o1`、线B `n2→m→o2`（m 同属两条线：两头合并再分开）
     *  - `1-2-1` → 线A `h→m1→t`、线B `h→m2→t`（h、t 共用：一头分裂再合回）
     *  - 只选中同一行（比如并排两个键）连不成滑条：直接不做，什么都不改。
     *
     * 每条线的首/中/尾 op 怎么定（`OP_ENGINE_FIELDS` 里的原生语义）：
     *  - 头：普通 → `SlideBegin(20)`；划键 → `SlideBeginFlick(41)`
     *  - 尾：普通 → `SlideEnd(22)`；划键 → `SlideEndFlick(42)`；轨迹 → `SlideEndTrace(62)`
     *  - 中继：普通 → `SlideConnection(21)`；轨迹 → `SlideConnectionTrace(63)`
     *  - 中继是**划键**时不能简单改成 21：那样白丢一次"划"。游戏里的写法是
     *    **保留划键本身 + 在同位置补一个隐藏顶点 `Hidden(122)`**（不判定、只用来给滑条拐弯），
     *    两条都挂进线里 —— 判定还是那一次划，路径也从它这里过。
     *  - 已经是滑条节点（20/21/22/41/42/61/62/63…）的保持原样，不动它。
     */
    function connectSelection(): number | null {
        const picked = chart.value.notes.filter(n => selection.value.has(n.id) && !isComboOp(n.op));
        if (picked.length < 2) return null;
        const rows = groupSelectionRows(picked);
        if (rows.length < 2) {
            lastAction.value = '同一行的键连不成一条：长条要跨行（比如 2-1-2 是两头合一再分两尾）';
            return null;
        }
        const paths = connectPaths(rows, Math.max(...rows.map(r => r.length)));
        const firstLineId = maxLineId(chart.value) + 1;
        const shared = sharedNodeIds(paths);
        mutate('连接滑条', c => {
            const sig = sigSegments(c);
            const bpm = bpmSegments(c);
            let extraId = maxNoteId(c);
            const hiddenDone = new Set<number>();
            paths.forEach((path, i) => {
                const lineId = firstLineId + i;
                const line: RawLine = { lineId, type: 'long', noteIds: path.map(n => n.id), comboIds: [] };
                path.forEach((n, index) => {
                    const target = c.notes.find(x => x.id === n.id);
                    if (!target) return;
                    const first = index === 0;
                    const last = index === path.length - 1;
                    const isFlick = target.op === 40;
                    const isTrace = target.op === 60;
                    if (first) {
                        if (target.op === 1) target.op = 20;
                        else if (isFlick) target.op = 41;
                        return;
                    }
                    if (last) {
                        if (target.op === 1) target.op = 22;
                        else if (isFlick) target.op = 42;
                        else if (isTrace) target.op = 62;
                        return;
                    }
                    if (target.op === 1) {
                        target.op = 21;
                    } else if (isTrace) {
                        target.op = 63;
                    } else if (isFlick && !hiddenDone.has(target.id)) {
                        // 隐藏顶点：和划键同一时刻、同一轨道范围，只负责让路径拐过去（不判定）。
                        // 共用的划键中继会被多条线各走一遍，这里只补一个。
                        hiddenDone.add(target.id);
                        const hidden = makeNote({ op: 122 }, c, target.laneStartFloat, target.laneEndFloat);
                        hidden.id = ++extraId;
                        applyTick(hidden, Number(target.tick ?? 0), sig, bpm);
                        hidden.lineIds = [lineId];
                        c.notes.push(hidden);
                        // 紧挨着那个划键插进线里，顺序（列表/报告里）看着才自然
                        const at = line.noteIds.indexOf(target.id);
                        line.noteIds.splice(at < 0 ? line.noteIds.length : at + 1, 0, hidden.id);
                    }
                });
                c.lines = [...(c.lines ?? []), line];
            });
        });
        selectedLineId.value = firstLineId;
        lastAction.value =
            paths.length === 1
                ? '已连成滑条（只连节点，路径点不自动铺）；要铺点用「重算插值」'
                : `已连成 ${paths.length} 条滑条（分叉/汇聚：${shared.length} 个节点被共用）`;
        return firstLineId;
    }

    /**
     * 把选中的音符**并入**这条滑条线，成为它的节点。
     *
     * 这是复杂拓扑的入口：官方谱里有多头单尾、单头多尾、同一条线上挂十几个节点、
     * 甚至一个节点同时属于两条线（重叠）—— 靠"画一条 + 往里塞节点"就能做出来。
     * op 不动（想要第二个头就把那个节点的 op 改成滑条头）；路径点不自动铺，要铺点「重算插值」。
     */
    function mergeIntoLine(lineId: number, ids?: number[]): number {
        const target = new Set(ids ?? [...selection.value]);
        const line = (chart.value.lines ?? []).find(l => l.lineId === lineId);
        if (!line) return 0;
        const add = [...target].filter(
            id => !line.noteIds.includes(id) && !line.comboIds.includes(id) && !isComboOp(chart.value.notes.find(n => n.id === id)?.op ?? 120)
        );
        if (!add.length) {
            lastAction.value = '选中的音符都已经在这条线里了（先选中别的音符再来）';
            return 0;
        }
        mutate('并入滑条', c => {
            const l = (c.lines ?? []).find(x => x.lineId === lineId);
            if (!l) return;
            l.noteIds = [...new Set([...l.noteIds, ...add])];
        });
        lastAction.value = `已把 ${add.length} 个键并入长条 #${lineId}（改它们的 op 就能变头/尾/中继）`;
        return add.length;
    }

    /** 对一条已有线重算插值点（**唯一**会铺路径点的入口，粒度用面板上选的） */
    function reinterpolate(lineId: number, snapKey?: SnapKey): void {
        mutate('重算插值', c => {
            const line = (c.lines ?? []).find(l => l.lineId === lineId);
            if (line) interpolateLine(c, line, gridTicksOf(snapKey ?? tool.value.snap, sigSegments(c)));
        });
    }

    /**
     * 把整条线在「长条」与「轨迹」之间转换（映射表见 chartMath 的 TO_GUIDE / TO_LONG）。
     *
     * 官方轨迹线的写法是 `[100, 63, 63, …, 103]`：头尾不判定、中继用 63、**不带计连击的路径点**。
     * 所以转换时路径点 120 要换成 121（否则 Sonolus 侧直接报"轨迹线里有计连击的点"），
     * 判定键 1/40 换成"判定但不显示"的 101/102 保住判定，尾部的划键没有对应形态只能落到 103。
     *
     * 注意：节点可能同属多条线（分叉/汇聚），转换会连带影响另一条线 —— 面板上写清楚了。
     */
    function convertLineKind(lineId: number, kind: 'long' | 'guide'): number {
        const line = (chart.value.lines ?? []).find(l => l.lineId === lineId);
        if (!line || lineKindOf(line, chart.value.notes) === kind) return 0;
        const map = kind === 'guide' ? TO_GUIDE : TO_LONG;
        let changed = 0;
        mutate(kind === 'guide' ? '转成轨迹' : '转成长条', c => {
            const l = (c.lines ?? []).find(x => x.lineId === lineId);
            if (!l) return;
            const swap = (n: RawNote, op: number): void => {
                if (op === n.op) return;
                const critical = n.critical;
                applyOpShape(n, op, (n.direction ?? 'Normal') as FlickDir, c);
                if (critical) n.critical = true;
                changed++;
            };
            nodesOfLine(l, c.notes).forEach((n, i) => {
                let op = map[n.op] ?? n.op;
                // 转成轨迹时线首必须是轨迹头族（引擎按首点分族），否则整条线还会被当成"长条"
                if (kind === 'guide' && i === 0 && !GUIDE_HEAD_OPS.has(op)) op = 100;
                swap(n, op);
            });
            for (const id of l.comboIds) {
                const n = c.notes.find(x => x.id === id);
                if (n) swap(n, map[n.op] ?? n.op);
            }
            l.type = kind;
        });
        lastAction.value = `${kind === 'guide' ? '已转成轨迹线' : '已转回长条'}：#${lineId} 上有 ${changed} 个点跟着换了形态（Ctrl+Z 可撤销）`;
        return changed;
    }

    // ---- 断开两个键之间的连接 ----

    /**
     * 画布上选中的那一段（滑条带子上的一个区段，见 EditorCanvas 的点击命中）。
     * 选中它就能按 Delete 断开：**两个键都留着**，只是它们之间不再连着。
     */
    const selectedSegment = ref<{ lineId: number; ms: number } | null>(null);

    /** 一条线的节点，按时间排好（noteIds 的存储顺序不保证是时间序） */
    function nodesOfLine(line: RawLine, notes: RawNote[]): RawNote[] {
        const byId = new Map(notes.map(n => [n.id, n]));
        return line.noteIds
            .map(id => byId.get(id))
            .filter((n): n is RawNote => !!n && !isComboOp(n.op))
            .sort((a, b) => a.timeMs - b.timeMs || a.id - b.id);
    }

    /** 某处时间是这条线的第几段（0 起，点在首尾之外返回 -1） */
    function segmentIndexOf(line: RawLine, notes: RawNote[], ms: number): number {
        const nodes = nodesOfLine(line, notes);
        for (let i = 0; i < nodes.length - 1; i++) {
            if (ms >= nodes[i].timeMs - 1e-6 && ms <= nodes[i + 1].timeMs + 1e-6) return i;
        }
        return -1;
    }

    function setSegment(seg: { lineId: number; ms: number } | null): void {
        selectedSegment.value = seg;
    }

    /** 退回普通单点（整段解散时用）：保留强判定标记，引擎字段按 op1 对齐（头尾互配也解开） */
    function toPlainNote(c: RawChart, note: RawNote): void {
        const critical = note.critical;
        const partnerId = note.pairNoteId ?? 0;
        note.op = 1;
        note.opName = opOf(1)?.name ?? 'Normal';
        Object.assign(note, OP_ENGINE_FIELDS[1]);
        if (critical) note.critical = true;
        note.pairNoteId = 0;
        const partner = partnerId ? c.notes.find(x => x.id === partnerId) : undefined;
        if (partner?.pairNoteId === note.id) partner.pairNoteId = 0;
    }

    /** 头/中/尾各用哪一族 op：划键保持划键、轨迹保持轨迹，普通就普通 */
    const HEAD_OP = { flick: 41, trace: 61, normal: 20 } as const;
    const MID_OP = { flick: 21, trace: 63, normal: 21 } as const;
    const TAIL_OP = { flick: 42, trace: 62, normal: 22 } as const;
    type OpFamily = keyof typeof HEAD_OP;

    function opFamily(op: number): OpFamily {
        if (op === 40 || op === 41 || op === 42) return 'flick';
        return op >= 60 && op <= 63 ? 'trace' : 'normal';
    }

    /**
     * 按「这个键现在还属于哪些线、在其中是头还是尾」重新定位它的 op。
     * 断开连接后必须走这一步 —— 这就是"注意检查键的状态变化"：
     *  - 一条线都不属于了 → 退回**普通单点**（引擎字段一起对齐，不留 Trace 尾巴）；
     *  - 还挂在别的线上（分叉/汇聚共用的点）→ 按它在那些线里的角色给头/中/尾，
     *    绝不能因为在这条线上被拆散就把它降级成普通键；
     *  - 同时是两条线的头和尾属于病态情况：取头（确定性优先）。
     */
    function relaxNode(c: RawChart, note: RawNote): void {
        const linesWith = (c.lines ?? []).filter(l => l.noteIds.includes(note.id));
        const byId = new Map(c.notes.map(n => [n.id, n]));
        let head = false;
        let tail = false;
        for (const l of linesWith) {
            const times = l.noteIds.map(id => byId.get(id)?.timeMs).filter((t): t is number => typeof t === 'number');
            if (!times.length) continue;
            const first = note.timeMs <= Math.min(...times) + 1e-6;
            const last = note.timeMs >= Math.max(...times) - 1e-6;
            if (first && !last) head = true;
            else if (last && !first) tail = true;
        }
        const fam = opFamily(note.op);
        const target = !linesWith.length ? 1 : head ? HEAD_OP[fam] : tail ? TAIL_OP[fam] : MID_OP[fam];
        if (target === 1) {
            if (note.op !== 1) toPlainNote(c, note);
            return;
        }
        if (note.op !== target) applyOpShape(note, target, (note.direction ?? 'Normal') as FlickDir, c);
    }

    /**
     * 断开选中的那一段连接：线在这一点拆成两条，**键一个不少**。
     *
     * 键的状态跟着变（"注意检查键的状态变化"就是这里）：
     *  - 左段的新末尾（A）改成"尾"、右段的新开头（B）改成"头"；
     *  - 某段只剩一个点就不成线：那条线删掉，这个点退回**普通单点**；
     *  - 夹在 A、B 之间的路径点随被删掉的这段连接一起删；
     *  - 节点可能同属多条线（分叉/汇聚）：只动这一条线，别的线照旧。
     */
    function breakSegment(): boolean {
        const seg = selectedSegment.value;
        if (!seg) return false;
        const line = (chart.value.lines ?? []).find(l => l.lineId === seg.lineId);
        if (!line) return false;
        const notes = chart.value.notes;
        const nodes = nodesOfLine(line, notes);
        const cut = segmentIndexOf(line, notes, seg.ms);
        if (cut < 0) return false;
        const A = nodes[cut];
        const B = nodes[cut + 1];
        const leftNodes = nodes.slice(0, cut + 1);
        const rightNodes = nodes.slice(cut + 1);
        const newLineId = maxLineId(chart.value) + 1;
        const keptLeft = leftNodes.length >= 2;
        const keptRight = rightNodes.length >= 2;

        mutate('断开连接', c => {
            const cById = new Map(c.notes.map(n => [n.id, n]));
            const lineIn = (c.lines ?? []).find(l => l.lineId === seg.lineId);
            if (!lineIn) return;
            const combos = lineIn.comboIds
                .map(id => cById.get(id))
                .filter((n): n is RawNote => !!n)
                .sort((a, b) => a.timeMs - b.timeMs || a.id - b.id);
            // 两段各留自己范围内的路径点；夹在 A、B 之间的属于这段被删掉的连接
            const leftCombos = combos.filter(n => n.timeMs <= A.timeMs + 1e-6).map(n => n.id);
            const rightCombos = combos.filter(n => n.timeMs >= B.timeMs - 1e-6).map(n => n.id);
            const doomedCombos = new Set(
                combos.filter(n => n.timeMs > A.timeMs + 1e-6 && n.timeMs < B.timeMs - 1e-6).map(n => n.id)
            );

            if (keptLeft) {
                lineIn.noteIds = leftNodes.map(n => n.id);
                lineIn.comboIds = leftCombos;
            } else {
                // 只剩一个点：这条线不成线，删掉它（那个点由下面的 relaxNode 决定去向）
                for (const id of leftCombos) doomedCombos.add(id);
                c.lines = (c.lines ?? []).filter(l => l.lineId !== seg.lineId);
            }

            if (keptRight) {
                c.lines = [
                    ...(c.lines ?? []),
                    { lineId: newLineId, type: lineIn.type ?? 'long', noteIds: rightNodes.map(n => n.id), comboIds: rightCombos },
                ];
            } else {
                for (const id of rightCombos) doomedCombos.add(id);
            }

            // 切点两侧的键按"现在还属于哪些线"重新定位：A 该是尾、B 该是头；
            // 若它们本来就还挂在别的线（分叉/汇聚的共用点）上，保持那边的角色
            for (const id of [A.id, B.id]) {
                const n = cById.get(id);
                if (n) relaxNode(c, n);
            }

            if (doomedCombos.size) c.notes = c.notes.filter(n => !doomedCombos.has(n.id));
        });

        selectedSegment.value = null;
        const bits = [
            keptLeft ? `前半段还是滑条 #${seg.lineId}` : '前半段不够两个点，已退回普通键',
            keptRight ? `后半段是新的滑条 #${newLineId}` : '后半段不够两个点，已退回普通键',
        ];
        selectedLineId.value = keptRight ? newLineId : keptLeft ? seg.lineId : null;
        lastAction.value = `已断开这段连接：${bits.join('；')}（Ctrl+Z 可撤销）`;
        return true;
    }

    /** 改音符属性（属性面板用）；批量作用于选区 */
    function patchNotes(patch: Partial<RawNote>, ids?: number[]): void {
        const target = new Set(ids ?? [...selection.value]);
        if (!target.size) return;
        mutate('修改属性', c => {
            for (const n of c.notes) {
                if (!target.has(n.id)) continue;
                Object.assign(n, patch);
            }
        });
    }

    /**
     * 曲目设置（BPM / 起始时间）。默认是从谱面里自动识别出来的原值，
     * 改了就整条时间轴重算（小节位置不动，时间跟着新 BPM 走）。
     */
    const timing = computed(() => {
        void dirty.value; // 依赖 dirty，改动后重新计算
        return timingInfo(chart.value);
    });

    /** 打开编辑器时自动识别到的原值（用于明文展示与"恢复识别值"） */
    const detected = timingInfo(opts.initial);
    const bpmTouched = ref(false);
    const startTouched = ref(false);

    function setBaseBpm(bpm: number): void {
        if (!Number.isFinite(bpm) || bpm <= 0 || bpm > 1000) return;
        mutate('修改 BPM', c => rebuildTimeline(c, { bpm }));
        bpmTouched.value = true;
        lastAction.value = `BPM 已改为 ${bpm}，全谱时间按新速度重算`;
    }

    /** 起始时间：bar 0 落在音频的第几毫秒（对不齐音源时调它） */
    function setStartTime(ms: number): void {
        if (!Number.isFinite(ms)) return;
        mutate('修改起始时间', c => rebuildTimeline(c, { startMs: Math.round(ms) }));
        startTouched.value = true;
        lastAction.value = `谱面起始时间已改为 ${(ms / 1000).toFixed(3)} 秒`;
    }

    /**
     * 写入时间点（变速与拍号）。先按"小节 + 拍号"重建 sig/bpm 两串段，
     * 再走 rebuildTimeline 重算全部时间 —— 音符的小节位置不动。
     */
    function setTimepoints(bpms: BpmPoint[], sigs: SigPoint[]): void {
        const sigList = sigs.length ? sigs : [{ bar: 0, numerator: 4, denominator: 4 }];
        const bpmList = bpms.length ? bpms : [{ bar: 0, bpm: 120 }];
        const segs = sigSegmentsFromPoints(sigList);
        const startMs0 = bpmSegments(chart.value)[0]?.startTimeMs ?? 0;
        const tickOfBar = (bar: number): number => {
            let hit = segs[0];
            for (const s of segs) {
                if (s.startBar <= bar) hit = s;
                else break;
            }
            return hit.startTick + (bar - hit.startBar) * hit.ticksPerMeasure;
        };
        const bpmSegs = [...bpmList]
            .sort((a, b) => a.bar - b.bar)
            .map((p, i) => ({
                startTick: tickOfBar(Math.max(0, Math.round(p.bar))),
                startTimeMs: i === 0 ? startMs0 : 0,
                bpm: Math.max(1, Math.round(p.bpm)),
            }));

        mutate('修改时间点', c => {
            const ts = (c.tickSegments ??= {}) as Record<string, unknown>;
            ts.sig = segs.map(s => ({
                startBar: s.startBar,
                startTick: s.startTick,
                ticksPerMeasure: s.ticksPerMeasure,
                numerator: s.numerator,
                denominator: s.denominator,
            }));
            ts.bpm = bpmSegs.map(s => ({ startTick: s.startTick, startTimeMs: s.startTimeMs, bpm: s.bpm }));
            // bpmChanges 与 tickSegments.bpm 是同一份信息的两种写法，一起重建
            if (Array.isArray(c.bpmChanges)) {
                const arr = c.bpmChanges as Array<Record<string, unknown>>;
                arr.length = 0;
                for (const s of bpmSegs) {
                    let hit = segs[0];
                    for (const g of segs) {
                        if (g.startTick <= s.startTick) hit = g;
                        else break;
                    }
                    const bar = hit.startBar + Math.floor((s.startTick - hit.startTick) / hit.ticksPerMeasure);
                    const rhythm = s.startTick - (hit.startTick + (bar - hit.startBar) * hit.ticksPerMeasure);
                    arr.push({
                        bpm: s.bpm,
                        bar,
                        rhythm,
                        rhythmicUnit: hit.ticksPerMeasure,
                        barProgress: Math.fround(rhythm / hit.ticksPerMeasure),
                        timeMs: s.startTimeMs,
                    });
                }
            }
            rebuildTimeline(c, {});
        });
        lastAction.value = `时间点已更新：${bpmSegs.length} 处变速 · ${segs.length} 段拍号`;
    }

    // ---- 变速点（BPM 画笔：画布上直接放/选/拖） ----
    //
    // 变速点只有"第几小节 + BPM"两个字段，真正的写入统一走 setTimepoints ——
    // 它同时维护 tickSegments.bpm 与 bpmChanges 两份写法并重算全谱时间。
    // 这些函数只负责"改哪一条"，不碰时间轴算法。

    /** 当前谱面的变速点（按小节） */
    function bpmPoints(): BpmPoint[] {
        void dirty.value;
        return bpmPointsOf(chart.value);
    }

    /** 把一组变速点写回去（第 0 小节那一条永远保留：它是基准速度） */
    function writeBpmPoints(points: BpmPoint[]): void {
        const sorted = [...points]
            .map(p => ({ bar: Math.max(0, Math.round(p.bar)), bpm: Math.round(clampNum(p.bpm, 1, 1000, 120)) }))
            .sort((a, b) => a.bar - b.bar);
        if (!sorted.length || sorted[0].bar !== 0) sorted.unshift({ bar: 0, bpm: sorted[0]?.bpm ?? 120 });
        // 同一小节只留一条（重复的会互相盖住）
        const uniq: BpmPoint[] = [];
        for (const p of sorted) if (!uniq.length || uniq[uniq.length - 1].bar !== p.bar) uniq.push(p);
        setTimepoints(uniq, sigPointsOf(chart.value));
    }

    /** 在第 bar 小节插一个变速点，速度沿用前一段（不传 bpm 时） */
    function addBpmPoint(bar: number, bpm?: number): void {
        const points = bpmPoints();
        const at = Math.max(0, Math.round(bar));
        if (points.some(p => p.bar === at)) {
            selectedBpmBar.value = at;
            lastAction.value = `第 ${at} 小节已经有变速点了`;
            return;
        }
        const prev = points.filter(p => p.bar < at).pop() ?? points[0];
        writeBpmPoints([...points, { bar: at, bpm: Math.round(clampNum(bpm ?? prev?.bpm ?? 120, 1, 1000, 120)) }]);
        selectedBpmBar.value = at;
        lastAction.value = `第 ${at} 小节加了变速点（${Math.round(bpm ?? prev?.bpm ?? 120)} BPM）——数值在右侧属性浮层里改`;
    }

    /** 移动一个变速点到别的小节（目标处已有变速点则合并过去） */
    function moveBpmPoint(fromBar: number, toBar: number): void {
        const points = bpmPoints();
        const from = points.find(p => p.bar === Math.round(fromBar));
        if (!from || Math.round(fromBar) === Math.round(toBar)) return;
        if (Math.round(fromBar) === 0) {
            lastAction.value = '第 0 小节的变速点是基准速度，不能挪走';
            return;
        }
        const rest = points.filter(p => p !== from && p.bar !== Math.round(toBar));
        writeBpmPoints([...rest, { bar: toBar, bpm: from.bpm }]);
        selectedBpmBar.value = Math.round(toBar);
    }

    /** 改某个变速点的速度（第 0 小节 = 改基准 BPM，走 setBaseBpm 那条路） */
    function setBpmValue(bar: number, bpm: number): void {
        const at = Math.max(0, Math.round(bar));
        if (at === 0) {
            setBaseBpm(bpm);
            return;
        }
        const points = bpmPoints().map(p => (p.bar === at ? { bar: at, bpm } : p));
        writeBpmPoints(points);
    }

    /** 删掉一个变速点（第 0 小节是基准速度，删不得） */
    function removeBpmPoint(bar: number): void {
        const at = Math.round(bar);
        if (at === 0) {
            lastAction.value = '第 0 小节的变速点是基准速度，不能删';
            return;
        }
        const points = bpmPoints();
        if (!points.some(p => p.bar === at)) return;
        writeBpmPoints(points.filter(p => p.bar !== at));
        if (selectedBpmBar.value === at) selectedBpmBar.value = null;
        lastAction.value = `删掉了第 ${at} 小节的变速点`;
    }

    /** 恢复成打开时自动识别到的值 */
    function resetTiming(): void {
        mutate('恢复识别值', c => rebuildTimeline(c, { bpm: detected.baseBpm, startMs: detected.startMs }));
        bpmTouched.value = false;
        startTouched.value = false;
        lastAction.value = `已恢复识别值：${detected.baseBpm} BPM · 起始 ${(detected.startMs / 1000).toFixed(3)} 秒`;
    }

    // ---- 滑条：一头一尾 + 中间插值 ----

    /**
     * 左键拖出来的滑条：按住处是头、松手处是尾。**不铺路径点** ——
     * 中间的点由用户自己加（点带子插中继节点），或点「重算插值」一次铺满。
     * 头尾自动互相配对（pairNoteId），并挂到同一条 lines 上。
     */
    function createSlide(
        a: { tick: number; laneStart: number; laneEnd: number },
        b: { tick: number; laneStart: number; laneEnd: number }
    ): number | null {
        const [from, to] = a.tick <= b.tick ? [a, b] : [b, a];
        const minTick = sigSegments(chart.value)[0]?.startTick ?? 0;
        if (to.tick - from.tick < 1e-6 || from.tick < minTick - 1e-6) {
            lastAction.value =
                from.tick < minTick - 1e-6
                    ? '谱面开始之前放不了长条：先把「起始时间」调好，或从判定线上方开始拖'
                    : '长条要有一头一尾：按住拖到结尾再松手';
            return null;
        }
        const sig = sigSegments(chart.value);
        const bpm = bpmSegments(chart.value);
        const lineId = maxLineId(chart.value) + 1;
        const firstId = maxNoteId(chart.value) + 1;
        mutate('画滑条', c => {
            const head = makeNote({ op: 20 }, c, from.laneStart, from.laneEnd);
            head.id = firstId;
            applyTick(head, from.tick, sig, bpm);
            const tail = makeNote({ op: 22 }, c, to.laneStart, to.laneEnd);
            tail.id = firstId + 1;
            applyTick(tail, to.tick, sig, bpm);
            head.pairNoteId = tail.id;
            tail.pairNoteId = head.id;
            c.notes.push(head, tail);
            const line: RawLine = { lineId, type: 'long', noteIds: [head.id, tail.id], comboIds: [] };
            c.lines = [...(c.lines ?? []), line];
        });
        setSelection([firstId]);
        selectedLineId.value = lineId;
        lastAction.value = '长条已创建：一头一尾（中间的点自己加：点带子插中继，或选中线点「重算插值」铺满）';
        return lineId;
    }

    /**
     * 在滑条中间插一个**中继节点**（左键点滑条带子）。
     * 只插节点，**不铺路径点** —— 带子按节点连线走；要自动铺点用「重算插值」。
     */
    function addMiddleNode(lineId: number, tick: number, laneStartFloat: number, laneEndFloat: number): number | null {
        const line = (chart.value.lines ?? []).find(l => l.lineId === lineId);
        if (!line) return null;
        const sig = sigSegments(chart.value);
        const bpm = bpmSegments(chart.value);
        const id = maxNoteId(chart.value) + 1;
        const snapped = snapTick(tick, tool.value.snap, sig);
        mutate('插入中继节点', c => {
            const l = (c.lines ?? []).find(x => x.lineId === lineId);
            if (!l) return;
            const node = makeNote({ op: 21 }, c, laneStartFloat, laneEndFloat);
            node.id = id;
            applyTick(node, snapped, sig, bpm);
            c.notes.push(node);
            l.noteIds.push(id);
        });
        setSelection([id]);
        selectedLineId.value = lineId;
        lastAction.value = '已插入中继节点（再点它一下可切隐藏）';
        return id;
    }

    // ---- 选区批量操作 ----

    /** 左右镜像：轨道 0↔23 对称翻转，滑动的左右方向也跟着换 */
    function mirrorSelection(): void {
        const ids = new Set(selection.value);
        const target = ids.size ? ids : new Set(chart.value.notes.map(n => n.id));
        const laneCount = chart.value.laneCount;
        mutate('左右镜像', c => {
            for (const n of c.notes) {
                if (!target.has(n.id)) continue;
                const s = n.laneStartFloat;
                const e = n.laneEndFloat;
                n.laneStartFloat = laneCount - 1 - e;
                n.laneEndFloat = laneCount - 1 - s;
                if (n.direction === 'Left') n.direction = 'Right';
                else if (n.direction === 'Right') n.direction = 'Left';
            }
        });
        lastAction.value = `已镜像 ${target.size} 个音符${ids.size ? '' : '（整谱）'}`;
    }

    /** 选中和当前选区里第一个音符**同类型**的全部音符 */
    function selectSameOp(): void {
        const first = chart.value.notes.find(n => selection.value.has(n.id));
        if (!first) return;
        const ids = chart.value.notes.filter(n => n.op === first.op).map(n => n.id);
        setSelection(ids);
        lastAction.value = `选中了全部「${first.opName}」（${ids.length} 个）`;
    }

    /** 选中和当前选区里第一个音符**轨道有重叠**的全部音符 */
    function selectSameLane(): void {
        const first = chart.value.notes.find(n => selection.value.has(n.id));
        if (!first) return;
        const ids = chart.value.notes
            .filter(n => n.laneEndFloat >= first.laneStartFloat && n.laneStartFloat <= first.laneEndFloat)
            .map(n => n.id);
        setSelection(ids);
        lastAction.value = `选中了同轨道区间的 ${ids.length} 个音符`;
    }

    /** 选区整体平移一个时间量（正数往后） */
    function shiftSelectionTime(deltaMs: number): void {
        if (!Number.isFinite(deltaMs) || !deltaMs) return;
        const sig = sigSegments(chart.value);
        const bpm = bpmSegments(chart.value);
        const ids = new Set(selection.value);
        if (!ids.size) return;
        mutate('平移选区', c => {
            for (const n of c.notes) {
                if (!ids.has(n.id)) continue;
                applyTick(n, noteTick(n, sig) + (deltaMs / 60000) * bpm[0].bpm * 480, sig, bpm);
            }
        });
        lastAction.value = `选区已平移 ${deltaMs > 0 ? '+' : ''}${Math.round(deltaMs)}ms`;
    }

    /**
     * 选区时间**缩放**：以选区最早的那个音符为基准，把之后的时间按 factor 拉开/压缩。
     * 适合"这段太挤/太松"的整体调整；小节位置会按结果重新落位。
     */
    function scaleSelectionTime(factor: number): void {
        if (!Number.isFinite(factor) || factor <= 0 || factor === 1) return;
        const ids = new Set(selection.value);
        if (ids.size < 2) return;
        const sig = sigSegments(chart.value);
        const bpm = bpmSegments(chart.value);
        const sel = chart.value.notes.filter(n => ids.has(n.id));
        const baseTick = Math.min(...sel.map(n => noteTick(n, sig)));
        mutate('缩放选区时间', c => {
            for (const n of c.notes) {
                if (!ids.has(n.id)) continue;
                const t = noteTick(n, sig);
                applyTick(n, baseTick + (t - baseTick) * factor, sig, bpm);
            }
        });
        lastAction.value = `选区时间已按 ×${factor} 缩放`;
    }

    /** 把选中音符的**占轨宽度**统一设成 width 轨（每个音符保持自己的起点） */
    /**
     * 画笔占轨宽度（0.25 轨一档）。**不改任何音符** —— 它只决定"下一个点出来的音符多宽"。
     * 右侧面板选中音符时会自动把它带过来，两端（工具栏输入框 / 面板快捷按钮）都走这里。
     */
    function setBrushWidth(width: number, opts: { silent?: boolean } = {}): void {
        const w = Math.round(clampNum(width, 0.25, 24, 1) * 4) / 4;
        if (w === tool.value.width) return;
        tool.value.width = w;
        // 选中音符时的自动跟随不弹提示（那是被动同步，不是用户操作）
        if (!opts.silent) lastAction.value = `画笔占轨宽度：${w} 轨`;
    }

    function setSelectionWidth(width: number): void {
        if (!Number.isFinite(width) || width <= 0) return;
        const ids = new Set(selection.value);
        if (!ids.size) return;
        mutate('设置占轨宽度', c => {
            for (const n of c.notes) {
                if (!ids.has(n.id)) continue;
                n.laneStartFloat = Math.round(n.laneStartFloat * 4) / 4;
                n.laneEndFloat = n.laneStartFloat + width - 1;
            }
        });
        lastAction.value = `占轨宽度已设为 ${width} 轨`;
    }

    // ---- 长条背景（滑条带的占轨与偏移）----
    // 滑条带子是所有路径点（节点 + Combo）的左右边界连成的多边形，
    // 而 Combo 点是**看不见的路径点** —— 所以改它们的占轨/偏移就等于给长条单独做背景，
    // 不影响头尾这些"键"本身的宽度。

    /**
     * 长条背景占轨：把这条线里所有**路径点**的带宽统一改成 width 轨（各自保持中心）。
     * 只动路径点 —— 头尾这些"键"的占轨归音符面板管；带子两端会按路径点外推（见 bandPointsOf）。
     */
    function setBandWidth(lineId: number, width: number): void {
        if (!Number.isFinite(width) || width <= 0) return;
        let changed = 0;
        mutate('设置长条背景', c => {
            const line = (c.lines ?? []).find(l => l.lineId === lineId);
            if (!line) return;
            for (const id of line.comboIds) {
                const n = c.notes.find(x => x.id === id);
                if (!n) continue;
                const center = (n.laneStartFloat + n.laneEndFloat) / 2;
                const start = Math.round((center - (width - 1) / 2) * 4) / 4;
                n.laneStartFloat = Math.max(-2, start);
                n.laneEndFloat = n.laneStartFloat + width - 1;
                changed++;
            }
        });
        lastAction.value = changed
            ? `长条背景占轨已设为 ${width} 轨（${changed} 个路径点；没路径点时先用「重算插值」生成）`
            : '这条滑条还没有路径点，先点「重算插值」再调背景占轨';
    }

    /** 长条背景偏移：整条路径点左右平移 offset 轨（节点也跟着，保持形状一致） */
    function shiftBand(lineId: number, offset: number): void {
        if (!Number.isFinite(offset) || !offset) return;
        mutate('平移长条背景', c => {
            const line = (c.lines ?? []).find(l => l.lineId === lineId);
            if (!line) return;
            for (const id of [...line.noteIds, ...line.comboIds]) {
                const n = c.notes.find(x => x.id === id);
                if (!n) continue;
                n.laneStartFloat = Math.round((n.laneStartFloat + offset) * 4) / 4;
                n.laneEndFloat = Math.round((n.laneEndFloat + offset) * 4) / 4;
            }
        });
        lastAction.value = `长条背景已平移 ${offset > 0 ? '+' : ''}${offset} 轨`;
    }

    /**
     * 左键点**已经选中**的音符：按类型链往下走一格。
     * 单击→上划→左划→右划→轨迹；滑条头/尾：正常→上划→左划→右划→隐藏；中继↔隐藏。
     */
    function cycleNoteType(noteId: number): void {
        const note = chart.value.notes.find(n => n.id === noteId);
        if (!note) return;
        const next = nextTypeOf(note);
        if (!next) {
            lastAction.value = '这个音符没有可切换的形态（路径点/连击点）';
            return;
        }
        mutate('切换音符形态', c => {
            const target = c.notes.find(n => n.id === noteId);
            if (!target) return;
            applyOpShape(target, next.op, next.direction, c);
        });
        lastAction.value = `形态已切换为「${next.label}」`;
    }

    /** 把选中音符的时间对齐到当前吸附网格（"量化"）；轨道的整数/半格也一并规整 */
    function quantizeSelection(): void {
        if (!selection.value.size) return;
        const sig = sigSegments(chart.value);
        const bpm = bpmSegments(chart.value);
        mutate('对齐到网格', c => {
            for (const n of c.notes) {
                if (!selection.value.has(n.id)) continue;
                applyTick(n, snapTick(noteTick(n, sig), tool.value.snap, sig), sig, bpm);
                n.laneStartFloat = Math.round(n.laneStartFloat * 4) / 4;
                n.laneEndFloat = Math.max(n.laneStartFloat, Math.round(n.laneEndFloat * 4) / 4);
            }
        });
        lastAction.value = `已把 ${selection.value.size} 个音符对齐到网格`;
    }

    /** 双击：选中同一时刻的全部音符（多押很常用） */
    function selectSameTime(id: number): void {
        const target = chart.value.notes.find(n => n.id === id);
        if (!target) return;
        const same = chart.value.notes.filter(n => Math.abs(n.timeMs - target.timeMs) <= 2).map(n => n.id);
        setSelection(same);
        lastAction.value = `选中了同一时刻的 ${same.length} 个音符`;
    }

    /** 跳到某个时间（播放头 + 视口一起走） */
    function jumpTo(ms: number): void {
        playheadMs.value = Math.max(0, Math.round(ms));
        if (view.value.mode === 'roll') {
            view.value.topMs = Math.max(0, playheadMs.value - 2000);
        }
    }

    function jumpToStart(): void {
        jumpTo(0);
    }

    function jumpToEnd(): void {
        jumpTo(chart.value.lastNoteTimeMs ?? 0);
    }

    /** 改 op（会切字段形状：Combo ↔ 普通音符） */
    function changeOp(id: number, op: number, silent = false): void {
        const label = opOf(op)?.label ?? op;
        if (!silent) lastAction.value = `已改成「${label}」`;
        mutate('改操作码', c => {
            const n = c.notes.find(x => x.id === id);
            if (!n) return;
            const wasCombo = isComboOp(n.op);
            const nowCombo = isComboOp(op);
            n.op = op;
            if (wasCombo !== nowCombo) {
                if (nowCombo) {
                    // 变 Combo：按 1/8 网格重新编码位置
                    const sig = sigSegments(c);
                    const bpm = bpmSegments(c);
                    applyTick(n, noteTick(n, sig), sig, bpm);
                    delete n.judgement;
                    delete n.visible;
                } else {
                    const sig = sigSegments(c);
                    const bpm = bpmSegments(c);
                    applyTick(n, noteTick(n, sig), sig, bpm);
                    n.judgement = true;
                    n.visible = true;
                }
            }
        });
    }

    /**
     * 重新归一时间：把每个音符的 timeMs 按 bar/rhythm 重算。
     * 改了 BPM/拍号之后必须走一遍（校验面板的"一键重算"）。
     */
    function recomputeTiming(): void {
        mutate('重算时间', c => {
            const sig = sigSegments(c);
            const bpm = bpmSegments(c);
            for (const n of c.notes) applyTick(n, noteTick(n, sig), sig, bpm);
        });
    }

    /** 图表级 JSON 字段（fever/skill/bpmChanges 等）整体替换 */
    function patchChartFields(patch: Record<string, unknown>): void {
        mutate('修改谱面字段', c => {
            Object.assign(c, patch);
        });
    }

    /**
     * 用一整份新谱面替换当前编辑内容（导入 haneoka 工程 / SS / 本站 JSON 用）。
     * 走 mutate 会先快照，因此可以 Ctrl+Z 撤销；清掉旧字段免得残留旧谱面的 fever/未知键。
     */
    function replaceChart(next: RawChart): void {
        mutate('导入谱面', c => {
            const rec = c as unknown as Record<string, unknown>;
            for (const k of Object.keys(rec)) {
                if (!(k in (next as unknown as Record<string, unknown>))) delete rec[k];
            }
            Object.assign(c, next);
        });
        selection.value = new Set();
        selectedLineId.value = null;
        selectedBpmBar.value = null;
        selectedSegment.value = null;
        playheadMs.value = 0;
        lastAction.value = '已导入谱面文件（Ctrl+Z 可撤销）';
    }

    // ---- 保存 ----
    let autosaveTimer: ReturnType<typeof setTimeout> | null = null;
    let inFlight: Promise<void> | null = null;
    let queued = false;

    async function save(manual = false): Promise<void> {
        if (saveState.value.status === 'saving') {
            queued = true;
            return;
        }
        if (saveState.value.status === 'conflict') return;
        if (saveState.value.status === 'saved' && !manual) return;
        saveState.value = { status: 'saving' };
        const payload = { chart: chart.value, expectedUpdatedAt: updatedAt };
        inFlight = (async () => {
            try {
                const res = await customChartApi.update(opts.id, payload);
                updatedAt = res.chart.updatedAt ?? updatedAt;
                opts.onSaved?.(res.chart);
                saveState.value = { status: queued ? 'dirty' : 'saved', at: Date.now() };
            } catch (e) {
                if (e instanceof ApiError && e.status === 409) {
                    saveState.value = { status: 'conflict', message: e.message };
                } else {
                    saveState.value = { status: 'error', message: e instanceof ApiError ? e.message : '保存失败' };
                }
            } finally {
                inFlight = null;
                if (queued) {
                    queued = false;
                    if (saveState.value.status === 'dirty') void save();
                }
            }
        })();
        await inFlight;
    }

    /** 外部（如详情页操作）改了 updatedAt 后同步进来，顺便解掉冲突 */
    function setUpdatedAt(v: number): void {
        updatedAt = v;
        if (saveState.value.status === 'conflict') saveState.value = { status: 'saved' };
    }

    /*
     * 自动保存：3 秒没有新改动就存一次。
     *
     * `dirty` 是"要重绘"的信号，构造末尾那次 `refresh()` 也会让它 +1 —— 但那时用户什么都没改。
     * 以前没区分这两件事：打开编辑器什么都不做，3 秒后也会 PUT 一次整份谱面（推进 updated_at，
     * 若这期间别的标签页动过就会平白撞 409）。所以这里只认**用户真的改过**（touched）。
     */
    watch(dirty, () => {
        if (!touched) return;
        if (saveState.value.status === 'conflict') return;
        saveState.value = { status: 'dirty' };
        if (autosaveTimer) clearTimeout(autosaveTimer);
        autosaveTimer = setTimeout(() => {
            autosaveTimer = null;
            void save();
        }, AUTOSAVE_MS);
    });

    function dispose(): void {
        if (autosaveTimer) clearTimeout(autosaveTimer);
    }

    refresh();

    return {
        chart,
        dirty,
        selection,
        selectedNotes,
        selectedLineId,
        selectedBpmBar,
        tool,
        view,
        playheadMs,
        issues,
        lastAction,
        timing,
        detected,
        bpmTouched,
        startTouched,
        saveState,
        canUndo,
        canRedo,
        mutate,
        beginGesture,
        endGesture,
        undo,
        redo,
        setSelection,
        toggleSelect,
        placeNote,
        moveSelection,
        resizeNote,
        deleteSelection,
        clearAllNotes,
        deleteLine,
        copy,
        paste,
        duplicate,
        connectSelection,
        mergeIntoLine,
        reinterpolate,
        selectedSegment,
        setSegment,
        breakSegment,
        convertLineKind,
        patchNotes,
        quantizeSelection,
        selectSameTime,
        createSlide,
        addMiddleNode,
        cycleNoteType,
        mirrorSelection,
        selectSameOp,
        selectSameLane,
        shiftSelectionTime,
        scaleSelectionTime,
        setBrushWidth,
        setSelectionWidth,
        setBandWidth,
        shiftBand,
        jumpTo,
        jumpToStart,
        jumpToEnd,
        setBaseBpm,
        setStartTime,
        setTimepoints,
        resetTiming,
        bpmPoints,
        addBpmPoint,
        moveBpmPoint,
        setBpmValue,
        removeBpmPoint,
        changeOp,
        recomputeTiming,
        patchChartFields,
        replaceChart,
        save,
        setUpdatedAt,
        dispose,
    };
}

export type ChartEditor = ReturnType<typeof useChartEditor>;

function clampLane(v: number, laneCount: number): number {
    return Math.max(-laneCount, Math.min(laneCount * 2 - 1, v));
}
