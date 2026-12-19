import { type Move } from './slidingPuzzle';

/**
 * 华容道通关回放的紧凑编码。
 *
 * 每一步都是「空格与相邻块交换」，所以只需记空格往哪个方向挪（4 种），
 * 每步 2 bit 打包成字节再转 base64url。token 形如 `<步数(36进制)>-<base64url>`，
 * 步数单独写在前面 —— 否则末尾补齐的 0 位会被解成多余的「上」。
 *
 * 解码时**从起始棋盘逐步推演**，非法方向（出界）直接返回 null：
 * 这样 token 里不需要存块号，也不能伪造出盘面上不存在的走法。
 */

const DIR_BITS = { U: 0, D: 1, L: 2, R: 3 } as const;

/** 空格移动方向 → 2 bit 编号；非法(非相邻)返回 -1 */
function directionBit(move: Move, n: number): number {
    const delta = move.from - move.to;
    if (delta === -n) return DIR_BITS.U; // 空格上移
    if (delta === n) return DIR_BITS.D;
    const sameRow = Math.floor(move.from / n) === Math.floor(move.to / n);
    if (sameRow && delta === -1) return DIR_BITS.L;
    if (sameRow && delta === 1) return DIR_BITS.R;
    return -1;
}

function bytesToBase64Url(bytes: number[]): string {
    let binary = '';
    for (const b of bytes) binary += String.fromCharCode(b);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(text: string): number[] | null {
    const b64 = text.replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
    try {
        const binary = atob(b64 + pad);
        return Array.from(binary, c => c.charCodeAt(0));
    } catch {
        return null;
    }
}

export function encodeMovePath(moves: readonly Move[], n: number): string {
    let bytes: number[] = [];
    let cur = 0;
    let bits = 0;
    for (const move of moves) {
        const dir = directionBit(move, n);
        if (dir < 0) throw new Error('无法编码的移动');
        cur = (cur << 2) | dir;
        bits += 2;
        if (bits === 8) {
            bytes.push(cur);
            cur = 0;
            bits = 0;
        }
    }
    if (bits > 0) bytes.push(cur << (8 - bits));
    return `${moves.length.toString(36)}-${bytesToBase64Url(bytes)}`;
}

/** 最多接受多少步回放 —— 链接/评论里会带着它，不能无限长 */
export const MAX_REPLAY_MOVES = 10000;

/**
 * 从起始棋盘还原出 Move 列表；token 格式不对、方向出界、长度超限都返回 null。
 * 返回的列表是否真的把棋盘还原了，由调用方再用 `isSolved` 校验一次。
 */
export function decodeMovePath(token: string, n: number, start: readonly number[]): Move[] | null {
    if (typeof token !== 'string' || token.length > 12000) return null;
    const match = /^([0-9a-z]{1,5})-([A-Za-z0-9_-]*)$/.exec(token);
    if (!match) return null;
    const count = parseInt(match[1], 36);
    if (!Number.isInteger(count) || count < 0 || count > MAX_REPLAY_MOVES) return null;
    if (count === 0) return [];

    const bytes = base64UrlToBytes(match[2]);
    if (!bytes || count * 2 > bytes.length * 8) return null;

    const board = start.slice();
    if (board.length !== n * n) return null;
    let blank = board.indexOf(0);
    if (blank < 0) return null;

    const moves: Move[] = [];
    let bitPos = 0;
    for (let i = 0; i < count; i++) {
        const byte = bytes[Math.floor(bitPos / 8)];
        const shift = 6 - (bitPos % 8); // 2 bit 对齐: 6, 4, 2, 0
        const dir = (byte >> shift) & 3;
        bitPos += 2;

        const row = Math.floor(blank / n);
        const col = blank % n;
        let next: number;
        if (dir === DIR_BITS.U) {
            if (row === 0) return null;
            next = blank - n;
        } else if (dir === DIR_BITS.D) {
            if (row === n - 1) return null;
            next = blank + n;
        } else if (dir === DIR_BITS.L) {
            if (col === 0) return null;
            next = blank - 1;
        } else {
            if (col === n - 1) return null;
            next = blank + 1;
        }
        const tile = board[next];
        if (!tile) return null;
        moves.push({ tile, from: next, to: blank });
        board[blank] = tile;
        board[next] = 0;
        blank = next;
    }
    return moves;
}
