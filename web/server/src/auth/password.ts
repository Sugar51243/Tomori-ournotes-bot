import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

/**
 * 密码哈希用 node:crypto 自带的 scrypt —— 零原生依赖,
 * 免得在 Windows 上被 bcrypt/argon2 的编译问题卡住。
 * 存储格式: scrypt$N$r$p$<saltBase64>$<hashBase64>
 */

const N = 16384;
const R = 8;
const P = 1;
const KEYLEN = 64;
const SALT_BYTES = 16;
// 128 * N * r = 16MB, 留足余量免得撞上 Node 默认 32MB 的 maxmem 上限
const MAXMEM = 64 * 1024 * 1024;

function scryptAsync(password: string, salt: Buffer, keylen: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        scrypt(password, salt, keylen, { N, r: R, p: P, maxmem: MAXMEM }, (err, key) => {
            if (err) reject(err);
            else resolve(key);
        });
    });
}

export async function hashPassword(plain: string): Promise<string> {
    const salt = randomBytes(SALT_BYTES);
    const hash = await scryptAsync(plain, salt, KEYLEN);
    return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

/**
 * 校验密码。格式非法/参数不符一律返回 false 而不是抛错 ——
 * 库里的脏数据不该让登录接口 500。
 */
export async function verifyPassword(plain: string, stored: string): Promise<boolean> {
    if (typeof plain !== 'string' || typeof stored !== 'string') return false;
    const parts = stored.split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;

    const n = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
    if (n <= 0 || r <= 0 || p <= 0 || 128 * n * r > 512 * 1024 * 1024) return false; // 挡住恶意参数导致的内存爆炸

    const salt = Buffer.from(parts[4], 'base64');
    const expected = Buffer.from(parts[5], 'base64');
    if (!salt.length || !expected.length) return false;

    const actual = await new Promise<Buffer>((resolve, reject) => {
        scrypt(plain, salt, expected.length, { N: n, r, p, maxmem: MAXMEM }, (err, key) => {
            if (err) reject(err);
            else resolve(key);
        });
    }).catch(() => undefined);
    if (!actual || actual.length !== expected.length) return false;
    return timingSafeEqual(actual, expected);
}
