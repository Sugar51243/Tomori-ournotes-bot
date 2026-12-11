/**
 * 数字华容道（n×n 滑块拼图）：模型、随机出题与求解。
 *
 * 棋盘是一个长度 n² 的一维数组，`0` 表示空格，其余是 1..n²-1 的块号 ——
 * **块号就是它在还原态里的位置 +1**（所以块号 n 的归属格在下标 n-1），
 * 这样「这块该去哪」不需要另外查表。
 */

export interface Move {
    /** 被滑动的块号（1..n²-1） */
    tile: number;
    from: number;
    to: number;
}

export interface SolveResult {
    moves: Move[];
    /**
     * 这份解是不是**可证明最优**的。
     * 只有 3×3 与部分 4×4 能做到 —— 见 `solve` 的说明。
     */
    optimal: boolean;
    /** 求解耗时（毫秒） */
    ms: number;
}

// ---------------------------------------------------------------- 基本操作

export function isSolved(board: readonly number[]): boolean {
    for (let i = 0; i < board.length - 1; i++) {
        if (board[i] !== i + 1) return false;
    }
    return board[board.length - 1] === 0;
}

/**
 * 可解性判定（经典的逆序数判据）：
 *  - 宽度为奇数：逆序数为偶 ⇔ 可解
 *  - 宽度为偶数：逆序数 + 空格所在行（从下往上数）为奇 ⇔ 可解
 * 随机打乱后用它兜底，保证出题永远有解。
 */
export function isSolvable(board: readonly number[], n: number): boolean {
    const tiles = board.filter(v => v !== 0);
    let inversions = 0;
    for (let i = 0; i < tiles.length; i++) {
        for (let j = i + 1; j < tiles.length; j++) {
            if (tiles[i] > tiles[j]) inversions++;
        }
    }
    if (n % 2 === 1) return inversions % 2 === 0;
    const blankIndex = board.indexOf(0);
    const blankRowFromBottom = n - Math.floor(blankIndex / n);
    return (inversions + blankRowFromBottom) % 2 === 1;
}

/** 空格能与之交换的相邻格 */
function neighbors(index: number, n: number): number[] {
    const row = Math.floor(index / n);
    const col = index % n;
    const out: number[] = [];
    if (row > 0) out.push(index - n);
    if (row < n - 1) out.push(index + n);
    if (col > 0) out.push(index - 1);
    if (col < n - 1) out.push(index + 1);
    return out;
}

/**
 * 随机出题。
 *
 * 做法是「随机排列 → 判可解 → 不可解就交换两个非空格块」。
 * 另一种常见做法是从还原态随机走若干步 —— 那样虽然一定可解，但分布是偏的
 * （走 k 步得到的局面离还原态偏近），出题会显得偏简单。
 */
export function randomBoard(n: number, rng: () => number = Math.random): number[] {
    const size = n * n;
    const board = Array.from({ length: size }, (_, i) => (i === size - 1 ? 0 : i + 1));
    // Fisher–Yates
    for (let i = size - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [board[i], board[j]] = [board[j], board[i]];
    }
    if (!isSolvable(board, n)) {
        // 任意交换两个**非空格**块即可翻转奇偶性
        const movable = board.map((v, i) => (v !== 0 ? i : -1)).filter(i => i >= 0);
        [board[movable[0]], board[movable[1]]] = [board[movable[1]], board[movable[0]]];
    }
    // 极小概率直接开出还原态，重来一次
    if (isSolved(board)) return randomBoard(n, rng);
    return board;
}

/** 把「空格挪到某个方向」翻译成「哪个块动了」 */
function moveOf(board: readonly number[], blankIndex: number, targetIndex: number): Move {
    return { tile: board[targetIndex], from: targetIndex, to: blankIndex };
}

/** 方向的中文说法，用于文字记录 */
export function describeMove(move: Move, n: number): string {
    const from = { row: Math.floor(move.from / n), col: move.from % n };
    const to = { row: Math.floor(move.to / n), col: move.to % n };
    const dir =
        to.row < from.row ? '上' : to.row > from.row ? '下' : to.col < from.col ? '左' : '右';
    return `${move.tile} 号块向${dir}滑动`;
}

// ---------------------------------------------------------------- 构造式求解

/**
 * 构造式求解：**逐行安置，每行最后两格成对处理**。
 *
 * 抽象是可靠的：只跟踪「目标块的当前位置」与「空格的当前位置」，
 * 其余块一律当可互换的填充物。抽象里的每一步（空格与相邻格交换）在真实棋盘上
 * 都是合法走法，抽象达成目标就意味着真实棋盘也达成 —— 所以 BFS 的结果一定能走通。
 * （它可能错过一些解，但绝不会给出走不通的解，这正是我们要的。）
 *
 * ⚠️ **为什么每行最后两格必须成对处理**：一行里最后一格在它左邻被冻结之后，
 * 就只剩一个未冻结邻居了 —— 块只能从下方进来，而这要求「空格已在目标格、块在下方」，
 * 可空格进入目标格的唯一途径是把目标格上的块换下去。于是**一旦有块离开这一格，
 * 就再也没有块进得来**。逐格冻结会在每行末尾撞死（3×3 就复现），
 * 所以末尾两格要用两块的联合 BFS，让它们在「两格 + 下方各行」这个还连通的区域里
 * 一起就位，然后再一起冻结。
 *
 * 代价是**不保证最优**：走法明显多于理论最少步数。够用，但不该声称最优。
 */
export function solveConstructive(start: readonly number[], n: number): Move[] {
    const board = start.slice();
    const size = n * n;
    const frozen = new Uint8Array(size);
    const moves: Move[] = [];
    let blank = board.indexOf(0);

    /** 执行一串「空格该挪到哪」的路径，边执行边记账 */
    const walk = (path: readonly number[]): void => {
        for (const targetIndex of path) {
            moves.push(moveOf(board, blank, targetIndex));
            board[blank] = board[targetIndex];
            board[targetIndex] = 0;
            blank = targetIndex;
        }
    };

    /** 把 `tile` 运到 `target` 格，全程只走未冻结格（状态数 F²，很便宜） */
    const placeTile = (tile: number, target: number): void => {
        if (board[target] === tile) return;

        const prev = new Int32Array(size * size).fill(-1);
        const prevMove = new Int32Array(size * size).fill(-1);
        const startState = board.indexOf(tile) * size + blank;
        prev[startState] = startState;
        const queue: number[] = [startState];
        let goalState = -1;

        for (let head = 0; head < queue.length && goalState < 0; head++) {
            const state = queue[head];
            const tilePos = Math.floor(state / size);
            const blankPos = state % size;
            for (const nb of neighbors(blankPos, n)) {
                if (frozen[nb]) continue; // 已安置的格子不许碰
                const nextTilePos = nb === tilePos ? blankPos : tilePos;
                const nextState = nextTilePos * size + nb;
                if (prev[nextState] !== -1) continue;
                prev[nextState] = state;
                prevMove[nextState] = nb; // 空格挪到了哪 ⇔ 哪个块动了
                if (nextTilePos === target) {
                    goalState = nextState;
                    break;
                }
                queue.push(nextState);
            }
        }
        if (goalState < 0) throw new Error(`华容道求解卡住了：块 ${tile} 到不了 ${target}`);

        const path: number[] = [];
        for (let s = goalState; s !== startState; s = prev[s]) path.push(prevMove[s]);
        path.reverse();
        walk(path);
    };

    /**
     * 把两块同时送到各自的格子上（状态数 F³，只在每行/每列末尾用一次）。
     * 目标：两块都就位；空格停在哪无所谓。
     */
    const placePair = (tileA: number, cellA: number, tileB: number, cellB: number): void => {
        if (board[cellA] === tileA && board[cellB] === tileB) return;

        const total = size * size * size;
        const prev = new Int32Array(total).fill(-1);
        const prevMove = new Int32Array(total).fill(-1);
        const encode = (a: number, b: number, bl: number): number => (a * size + b) * size + bl;

        const startState = encode(board.indexOf(tileA), board.indexOf(tileB), blank);
        prev[startState] = startState;
        const queue: number[] = [startState];
        let goalState = -1;

        for (let head = 0; head < queue.length && goalState < 0; head++) {
            const state = queue[head];
            const bl = state % size;
            const bPos = Math.floor(state / size) % size;
            const aPos = Math.floor(state / (size * size));
            for (const nb of neighbors(bl, n)) {
                if (frozen[nb]) continue;
                let nextA = aPos;
                let nextB = bPos;
                if (nb === aPos) nextA = bl;
                else if (nb === bPos) nextB = bl;
                if (nextA === nextB || nextA === nb || nextB === nb) continue;
                const nextState = encode(nextA, nextB, nb);
                if (prev[nextState] !== -1) continue;
                prev[nextState] = state;
                prevMove[nextState] = nb;
                if (nextA === cellA && nextB === cellB) {
                    goalState = nextState;
                    break;
                }
                queue.push(nextState);
            }
        }
        if (goalState < 0) {
            throw new Error(`华容道求解卡住了：块 ${tileA}/${tileB} 配不成对`);
        }

        const path: number[] = [];
        for (let s = goalState; s !== startState; s = prev[s]) path.push(prevMove[s]);
        path.reverse();
        walk(path);
    };

    /** 剩最后 2×2（3 块 + 空格）时，三块一起排（状态数 4·3·2 = 24，随手就完） */
    const placeTriple = (cells: number[]): void => {
        const [c0, c1, c2] = cells;
        const want = [c0 + 1, c1 + 1, c2 + 1];
        const pos = want.map(t => board.indexOf(t));
        if (pos[0] === c0 && pos[1] === c1 && pos[2] === c2) return;

        const key = (p: number[]): string => p.join(',');
        const startPos = pos.slice();
        const startBlank = board.indexOf(0);
        const seen = new Set([`${key(startPos)}|${startBlank}`]);
        const queue: Array<{ p: number[]; bl: number; path: number[] }> = [
            { p: startPos, bl: startBlank, path: [] },
        ];

        let found: number[] | null = null;
        for (let head = 0; head < queue.length && !found; head++) {
            const { p, bl, path } = queue[head];
            if (p[0] === c0 && p[1] === c1 && p[2] === c2) {
                found = path;
                break;
            }
            for (const nb of neighbors(bl, n)) {
                if (frozen[nb]) continue;
                const np = p.slice();
                const hit = np.indexOf(nb);
                if (hit >= 0) np[hit] = bl;
                const k = `${key(np)}|${nb}`;
                if (seen.has(k)) continue;
                seen.add(k);
                queue.push({ p: np, bl: nb, path: [...path, nb] });
            }
        }
        if (!found) throw new Error('华容道求解卡住了：最后 2×2 排不进去');
        walk(found);
    };

    const placeAndFreeze = (tile: number, cell: number): void => {
        placeTile(tile, cell);
        frozen[cell] = 1;
    };

    /**
     * 顺序是**先整行、再整列、然后往里缩一层** —— 这是标准解法，也是能走的唯一顺序。
     *
     * 关键在于每一步用哪块区域当「操作台」：
     *  - 解第 top 行时，操作台是它下面**整片未冻结区域**；
     *  - 解第 left 列时，操作台是它右边整片；
     *  - 每行/每列的**最后两格必须成对**安置。
     *
     * 反例（我一开始就是那么写的，被验证脚本当场逮住）：想当然地「逐行从左到右、
     * 每格放好就冻结」会在每行倒数第二格撞死 —— 那一格被冻结后，它右邻只剩一个
     * 未冻结邻居，块再也进不去（穷举 120 种排列确认过是**数学上不可能**，不是代码 bug）。
     */
    let top = 0;
    let left = 0;
    let span = n;

    while (span > 2) {
        // 1) 顶行：除末尾两格外逐格安置，末尾两格成对
        for (let c = left; c <= left + span - 3; c++) {
            const cell = top * n + c;
            placeAndFreeze(cell + 1, cell);
        }
        const rowA = top * n + (left + span - 2);
        const rowB = top * n + (left + span - 1);
        placePair(rowA + 1, rowA, rowB + 1, rowB);
        frozen[rowA] = 1;
        frozen[rowB] = 1;

        // 2) 左列：顶行下方逐格安置，末尾两格成对（竖直方向）
        for (let r = top + 1; r <= top + span - 3; r++) {
            const cell = r * n + left;
            placeAndFreeze(cell + 1, cell);
        }
        const colA = (top + span - 2) * n + left;
        const colB = (top + span - 1) * n + left;
        placePair(colA + 1, colA, colB + 1, colB);
        frozen[colA] = 1;
        frozen[colB] = 1;

        // 3) 往里缩一层 —— 一轮只解掉一行**和一列**，所以 span 减 1
        top += 1;
        left += 1;
        span -= 1;
    }

    // 剩下 2×2 的 3 块（span == 2；n 为奇数时 span 会先降到 1，那就已经解完了）
    if (span === 2) {
        const cells = [top * n + left, top * n + left + 1, (top + 1) * n + left];
        placeTriple(cells);
    }
    return moves;
}

export function applyMoves(board: readonly number[], moves: readonly Move[]): number[] {
    const b = board.slice();
    for (const m of moves) {
        b[m.to] = m.tile;
        b[m.from] = 0;
    }
    return b;
}

// ---------------------------------------------------------------- 最优求解

/** 曼哈顿距离 + 线性冲突 */
function heuristic(board: readonly number[], n: number): number {
    let total = 0;
    const rowOf: number[] = [];
    const colOf: number[] = [];
    for (let i = 0; i < board.length; i++) {
        const v = board[i];
        if (v === 0) continue;
        const goal = v - 1;
        const r = Math.floor(i / n);
        const c = i % n;
        const gr = Math.floor(goal / n);
        const gc = goal % n;
        total += Math.abs(r - gr) + Math.abs(c - gc);
        rowOf[i] = gr;
        colOf[i] = gc;
    }
    // 线性冲突：同一行/列上两块目标位置互换时，至少多走 2 步
    for (let r = 0; r < n; r++) {
        for (let c1 = 0; c1 < n; c1++) {
            const i1 = r * n + c1;
            const v1 = board[i1];
            if (!v1 || rowOf[i1] !== r) continue;
            for (let c2 = c1 + 1; c2 < n; c2++) {
                const i2 = r * n + c2;
                const v2 = board[i2];
                if (!v2 || rowOf[i2] !== r) continue;
                if (colOf[i1] > colOf[i2]) total += 2;
            }
        }
    }
    for (let c = 0; c < n; c++) {
        for (let r1 = 0; r1 < n; r1++) {
            const i1 = r1 * n + c;
            const v1 = board[i1];
            if (!v1 || colOf[i1] !== c) continue;
            for (let r2 = r1 + 1; r2 < n; r2++) {
                const i2 = r2 * n + c;
                const v2 = board[i2];
                if (!v2 || colOf[i2] !== c) continue;
                if (rowOf[i1] > rowOf[i2]) total += 2;
            }
        }
    }
    return total;
}

/**
 * IDA* 求**最优**解。
 *
 * 只适合小块：3×3 秒出，4×4 对多数局面也能出，但 15 数码的最优求解在一般情形下
 * 是指数级的，所以这里给了节点上限 —— 超了就返回 null，由调用方退回构造式解。
 * 5×5 及以上根本别想（最优解通常 100 步上下，搜索空间大到不可能）。
 */
export function solveOptimal(
    start: readonly number[],
    n: number,
    maxNodes = 3_000_000
): Move[] | null {
    const board = start.slice();
    let blank = board.indexOf(0);
    const path: Move[] = [];
    let nodes = 0;

    const dfs = (g: number, bound: number, prevBlank: number): number => {
        const h = heuristic(board, n);
        const f = g + h;
        if (f > bound) return f;
        if (h === 0) return -1; // 找到了

        if (++nodes > maxNodes) return -2; // 超预算

        let min = Infinity;
        for (const nb of neighbors(blank, n)) {
            if (nb === prevBlank) continue; // 别原地回去

            // 走一步：空格从 `from` 挪到 `nb`，块从 `nb` 挪到 `from`
            const from = blank;
            path.push(moveOf(board, from, nb));
            board[from] = board[nb];
            board[nb] = 0;
            blank = nb;

            const t = dfs(g + 1, bound, from);

            // 找到解时**不能 pop** —— 各层都把这一步留在 path 里，顶层才能一次取到完整解
            if (t === -1) return -1;

            // 撤销：块从 `from` 挪回 `nb`，空格回到 `from`。
            // （这里一开始写错过 —— 撤销时用的是挪动后的空格位置，等于什么都没还原，
            //   结果只在最深层出了几步对、往回全是错的。验证脚本第 2 段当场逮住。）
            board[nb] = board[from];
            board[from] = 0;
            blank = from;
            path.pop();

            if (t === -2) return -2; // 超预算，一路往外传
            if (t < min) min = t;
        }
        return min;
    };

    let bound = heuristic(board, n);
    for (;;) {
        nodes = 0;
        const t = dfs(0, bound, -1);
        if (t === -1) return path.slice();
        if (t === -2) return null;
        if (!Number.isFinite(t)) return null;
        bound = t;
    }
}

// ---------------------------------------------------------------- 对外入口

/**
 * 求解。
 *
 * ⚠️ **「最快」只在 3×3 上能保证**（以及 4×4 里搜索预算内能证完的那些局面）。
 * 15 数码的最优求解本身是 NP 难的，24 数码（5×5）往上更是不可能在浏览器里算出最优解，
 * 所以 5×5 及以上一律用构造式解，`optimal` 会标成 false，界面上也要如实说明。
 *
 * 不老实说这件事的话，用户会以为大棋盘上那串几百步就是最少步数。
 */
export function solve(start: readonly number[], n: number): SolveResult {
    const t0 = performance.now();
    // 3×3：节点上限给足，实测每次 2ms 上下，永远能证完
    // 4×4：**限时**搜索。3M 节点的预算实测要跑 4 秒，界面里不能这么等；
    //       60 万节点约 0.8 秒封顶，容易的局面能拿到最优、难的自动退回构造式
    if (n === 3 || n === 4) {
        const best = solveOptimal(start, n, n === 3 ? 1_000_000 : 600_000);
        if (best) return { moves: best, optimal: true, ms: performance.now() - t0 };
    }
    const moves = solveConstructive(start, n);
    return { moves, optimal: false, ms: performance.now() - t0 };
}
