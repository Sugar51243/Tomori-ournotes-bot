/**
 * Rijndael-256/256 的 CBC 解密。
 *
 * **为什么不能用 WebCrypto**：账号包用的是 Rijndael 的 256 位分组变体
 * (分组 32 字节、密钥 32 字节、14 轮)，而 `crypto.subtle` 只做 AES(固定 128 位分组)。
 * 所以这一小段得自己实现。
 *
 * 与标准 Rijndael 的对应关系(逐条对着参考实现的码点核过):
 *  - 分组 Nb = 8 列 × 4 行 = 32 字节; 轮数 Nr = max(Nb, Nk) + 6 = 14;
 *  - 行移位偏移 Nb=8 时取 [0, 1, 3, 4] (Rijndael 恒为 4 行);
 *  - 列混合系数正向 [2,3,1,1] 循环、逆向 [14,11,13,9] 循环 —— 都是标准值。
 *
 * S 盒不写死成表: 直接按 GF(2^8) 求逆 + 仿射变换算出来, 少一处抄错的机会。
 */

const BLOCK = 32;
const NB = 8;
const NK = 8;
const NR = Math.max(NB, NK) + 6; // 14
/** Nb=8 时的行移位偏移 */
const SHIFTS = [0, 1, 3, 4];

// ---------------- GF(2^8) ----------------

/** 乘法表: MUL[a][b] = a·b in GF(2^8), 模 0x11b */
const MUL: number[][] = (() => {
    const mul = (a: number, b: number): number => {
        let p = 0;
        for (let i = 0; i < 8; i++) {
            if (b & 1) p ^= a;
            const hi = a & 0x80;
            a = (a << 1) & 0xff;
            if (hi) a ^= 0x1b;
            b >>= 1;
        }
        return p;
    };
    const t: number[][] = [];
    for (let a = 0; a < 256; a++) {
        const row: number[] = new Array(256);
        for (let b = 0; b < 256; b++) row[b] = mul(a, b);
        t.push(row);
    }
    return t;
})();

/** 乘法逆元(0 的逆元定义为 0) */
const INV: number[] = (() => {
    const inv: number[] = new Array(256).fill(0);
    for (let a = 1; a < 256; a++) {
        for (let b = 1; b < 256; b++) {
            if (MUL[a][b] === 1) {
                inv[a] = b;
                break;
            }
        }
    }
    return inv;
})();

const rotl8 = (x: number, n: number): number => ((x << n) | (x >>> (8 - n))) & 0xff;

/** S 盒 = 逆元再做一次仿射变换 */
const SBOX: number[] = (() => {
    const s: number[] = new Array(256);
    for (let i = 0; i < 256; i++) {
        const b = INV[i];
        s[i] = b ^ rotl8(b, 1) ^ rotl8(b, 2) ^ rotl8(b, 3) ^ rotl8(b, 4) ^ 0x63;
    }
    return s;
})();

const INV_SBOX: number[] = (() => {
    const s: number[] = new Array(256);
    for (let i = 0; i < 256; i++) s[SBOX[i]] = i;
    return s;
})();

/** 轮常数 Rcon[i] (i 从 1 起) */
const RCON: number[] = (() => {
    const r: number[] = [0];
    let v = 1;
    for (let i = 1; i <= 30; i++) {
        r.push(v);
        v = MUL[v][2];
    }
    return r;
})();

// ---------------- 轮密钥 ----------------

/** 展开成一个 32 字节轮密钥的数组, 共 Nr+1 个 */
function expandKey(key: Uint8Array): Uint8Array[] {
    const words: number[][] = [];
    for (let i = 0; i < NK; i++) words.push([key[4 * i], key[4 * i + 1], key[4 * i + 2], key[4 * i + 3]]);

    const total = NB * (NR + 1);
    for (let i = NK; i < total; i++) {
        let temp = words[i - 1].slice();
        if (i % NK === 0) {
            temp = [temp[1], temp[2], temp[3], temp[0]].map(b => SBOX[b]);
            temp[0] ^= RCON[i / NK];
        } else if (i % NK === 4) {
            temp = temp.map(b => SBOX[b]);
        }
        words.push([0, 1, 2, 3].map(j => words[i - NK][j] ^ temp[j]));
    }

    const rounds: Uint8Array[] = [];
    for (let r = 0; r <= NR; r++) {
        const rk = new Uint8Array(BLOCK);
        for (let s = 0; s < NB; s++) for (let l = 0; l < 4; l++) rk[4 * s + l] = words[r * NB + s][l];
        rounds.push(rk);
    }
    return rounds;
}

// ---------------- 分组解密 ----------------

/** 状态布局: state[4*col + row] */
function decryptBlock(input: Uint8Array, roundKeys: Uint8Array[]): Uint8Array {
    const t = Uint8Array.from(input);

    const addRoundKey = (rk: Uint8Array): void => {
        for (let i = 0; i < BLOCK; i++) t[i] ^= rk[i];
    };
    /** 逆行移位: 每行按其偏移向右循环 */
    const invShiftRows = (): void => {
        const out = new Uint8Array(BLOCK);
        for (let row = 0; row < 4; row++) {
            const s = SHIFTS[row];
            for (let col = 0; col < NB; col++) out[4 * ((col + s) % NB) + row] = t[4 * col + row];
        }
        t.set(out);
    };
    const invSubBytes = (): void => {
        for (let i = 0; i < BLOCK; i++) t[i] = INV_SBOX[t[i]];
    };
    /** 逆列混合: 系数 [14, 11, 13, 9] 循环 */
    const invMixColumns = (): void => {
        for (let c = 0; c < NB; c++) {
            const o = 4 * c;
            const a = t[o];
            const b = t[o + 1];
            const x = t[o + 2];
            const f = t[o + 3];
            t[o] = MUL[14][a] ^ MUL[11][b] ^ MUL[13][x] ^ MUL[9][f];
            t[o + 1] = MUL[9][a] ^ MUL[14][b] ^ MUL[11][x] ^ MUL[13][f];
            t[o + 2] = MUL[13][a] ^ MUL[9][b] ^ MUL[14][x] ^ MUL[11][f];
            t[o + 3] = MUL[11][a] ^ MUL[13][b] ^ MUL[9][x] ^ MUL[14][f];
        }
    };

    addRoundKey(roundKeys[NR]);
    for (let round = NR - 1; round > 0; round--) {
        invShiftRows();
        invSubBytes();
        addRoundKey(roundKeys[round]);
        invMixColumns();
    }
    invShiftRows();
    invSubBytes();
    addRoundKey(roundKeys[0]);
    return t;
}

/**
 * CBC 解密。`data` 长度不是分组整数倍时按参考实现截到整数倍(末尾的残块丢弃)。
 * 这个函数不做去填充 —— 填充由调用方按 32 字节一档自己剥。
 */
export function rijndaelDecryptCbc(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Uint8Array {
    const roundKeys = expandKey(key);
    const usable = data.length - (data.length % BLOCK);
    const out = new Uint8Array(usable);

    let prev = iv;
    for (let offset = 0; offset + BLOCK <= usable; offset += BLOCK) {
        const block = data.subarray(offset, offset + BLOCK);
        const plain = decryptBlock(block, roundKeys);
        for (let i = 0; i < BLOCK; i++) out[offset + i] = plain[i] ^ prev[i];
        prev = block;
    }
    return out;
}
