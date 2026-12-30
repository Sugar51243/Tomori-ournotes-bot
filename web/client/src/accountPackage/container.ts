import { gunzipToText, looksLikeGzip, normalizePlayerObject, parsePastedText, quoteBigInts } from './decode';
import { rijndaelDecryptCbc } from './rijndael';
import { looksLikeZip, readZip, type ZipEntry } from './zip';
import { PackageError, type RawPlayer } from './types';

/**
 * 账号包的「容器」层: 一段文本 / 一个 zip / 一堆文件 → `_player`。
 *
 * 游戏把存档写在手机里, 每个文件都是「32 字节魔数 + 32 字节 IV + 密文」的加密块;
 * 取包工具会把它们打成一个 zip, 或者直接生成一段 `ONPKG1:` 文本。
 * Our Notes 1.3.1 起存档挪到了应用私有目录（普通方法读不到）, StarMoe Box 会解密后导出
 * 一份 JSON 备份（`{ _starmoeBox, _player }`）—— 明文 JSON 条目、单个加密存档文件也都收。
 * 所有路径最终都收敛到同一种输出。
 */

/** 存档文件的头: 32 字节魔数 */
const MAGIC = hexToBytes('b50b23a5fd628c3dc386f7488f81d6b0450b8c89671574f55a3ad815f10b8e30');
/** 解密用的 256 位密钥 */
const KEY = hexToBytes('0532791c510a08eb7ede6b46c6ba71ea9aa2a3cfb678a595f89d67c8a5e493b6');
/** 32 字节魔数 + 32 字节 IV */
const HEADER = 64;
/** 分组大小, 也是填充的档位 */
const BLOCK = 32;

function hexToBytes(hex: string): Uint8Array {
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
}

function hasMagic(bytes: Uint8Array): boolean {
    if (bytes.length < HEADER + BLOCK) return false;
    for (let i = 0; i < MAGIC.length; i++) if (bytes[i] !== MAGIC[i]) return false;
    return true;
}

/** 一个文件是不是游戏加密后的存档文件（只看魔数） */
export function looksLikeEncryptedSave(bytes: Uint8Array): boolean {
    return hasMagic(bytes);
}

/** 去掉 32 字节一档的 PKCS#7 填充; 不合规返回 null(说明密钥或数据不对) */
function stripPad(data: Uint8Array): Uint8Array | null {
    if (!data.length) return null;
    const n = data[data.length - 1];
    if (n === 0 || n > BLOCK || n > data.length) return null;
    for (let i = data.length - n; i < data.length; i++) if (data[i] !== n) return null;
    return data.subarray(0, data.length - n);
}

/** 解开一个存档文件 → JSON 文本; 不是存档(没魔数)时返回 null */
function decryptEntry(bytes: Uint8Array): string | null {
    if (!hasMagic(bytes)) return null;
    const iv = bytes.subarray(32, HEADER);
    const plain = rijndaelDecryptCbc(KEY, iv, bytes.subarray(HEADER));
    const stripped = stripPad(plain);
    if (!stripped) return null;
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(stripped);
    } catch {
        return null;
    }
}

/** 明文 JSON 条目（StarMoe Box 导出的备份、原始存档 JSON）—— 只认以 `{` 开头的 UTF-8 文本 */
function plainJsonText(bytes: Uint8Array): string | null {
    if (bytes.length > 32 * 1024 * 1024) return null;
    let i = 0;
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) i = 3;
    while (i < bytes.length && (bytes[i] === 0x20 || bytes[i] === 0x09 || bytes[i] === 0x0a || bytes[i] === 0x0d)) i++;
    if (bytes[i] !== 0x7b) return null;
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        return null;
    }
}

/** 同一账号有多份存档时，用来比较「哪份更完整」：各类数据条数之和 */
function candidateScore(player: RawPlayer): number {
    const len = (v: unknown): number => (Array.isArray(v) ? v.length : 0);
    return len(player.m) + len(player.s) + len(player.c) + len(player.i) + len(player.b) + len(player.lr) + len(player.hr);
}

/** 给用户看的条数摘要（不打印具体数据） */
function countText(player: RawPlayer): string {
    const len = (v: unknown): number => (Array.isArray(v) ? v.length : 0);
    return `成员 ${len(player.m)} / 留影 ${len(player.s)} / 角色 ${len(player.c)} / 道具 ${len(player.i)} / 乐队道具 ${len(player.b)} / 成绩 ${len(player.lr)}`;
}

interface PlayerCandidate {
    name: string;
    player: RawPlayer;
    /** 文件名以 _bk 结尾：游戏/取包工具留的备份 */
    isBackup: boolean;
    /** 数据完整度（各类数组长度之和） */
    score: number;
    /** 解密后的 JSON 长度，作为同等完整度时的次级比较 */
    textLength: number;
}

/**
 * 同一账号可能同时出现在「当前存档」与「_bk 备份」里（游戏更新后尤其常见）。
 * 两份都解析，按完整度取更完整的一份；完整度相同时优先当前存档（_bk 是备份）。
 * **不合并**两份：旧备份里的道具/卡片可能是已经消耗掉的，合并会造出不存在的账号。
 */
function pickSameAccount(candidates: PlayerCandidate[]): PlayerCandidate {
    const sorted = [...candidates].sort(
        (a, b) =>
            b.score - a.score ||
            Number(a.isBackup) - Number(b.isBackup) ||
            b.textLength - a.textLength ||
            a.name.localeCompare(b.name)
    );
    const chosen = sorted[0];
    if (sorted.length > 1) {
        const other = sorted[1];
        chosen.player._importNote =
            `检测到同一账号的 ${sorted.length} 份存档（当前/备份），已自动选用${chosen.isBackup ? '备份 _bk' : '当前存档'}` +
            `（优先更完整；相同时用当前）：${countText(chosen.player)}（另一份：${countText(other.player)}）。`;
    } else if (chosen.isBackup) {
        chosen.player._importNote = '只找到备份存档（_bk），已使用它。';
    }
    return chosen;
}

/** 一组文件里挑出玩家数据。挑不到就抛错。 */
export function pickPlayerFromFiles(files: ZipEntry[]): RawPlayer {
    const candidates: PlayerCandidate[] = [];

    for (const file of files) {
        // 先按加密存档解；解不开再当明文 JSON（StarMoe Box 导出备份）读
        const text = decryptEntry(file.bytes) ?? plainJsonText(file.bytes);
        if (!text) continue;
        let parsed: unknown;
        try {
            parsed = JSON.parse(quoteBigInts(text));
        } catch {
            continue;
        }
        if (!parsed || typeof parsed !== 'object') continue;
        const box = parsed as Record<string, unknown>;
        // 玩家数据要么平铺, 要么在 _player 里（StarMoe Box 备份也是 _player）
        const inner = (box._player && typeof box._player === 'object' ? box._player : box) as Record<string, unknown>;
        if (!Array.isArray(inner._memberCards) && !Array.isArray(inner._liveMusicResults)) continue;

        try {
            const player = normalizePlayerObject(box);
            candidates.push({
                name: file.name,
                player,
                isBackup: file.name.endsWith('_bk'),
                score: candidateScore(player),
                textLength: text.length,
            });
        } catch {
            /* 单份坏数据跳过, 别让整次导入失败 */
        }
    }

    if (!candidates.length) {
        throw new PackageError(
            '这些文件里没有找到账号数据。可能选错了目录，或者这个号的存档是空的；' +
                'Our Notes 1.3.1 起的存档在应用私有目录里，普通方法读不到，请参考页面上的 StarMoe Box 指引。'
        );
    }

    // 按游戏账号 id 分组；没有 aid 的各自成组，避免把两个未知账号误并成一个
    const groups = new Map<string, PlayerCandidate[]>();
    for (const candidate of candidates) {
        const aid = candidate.player.aid === undefined || candidate.player.aid === null ? '' : String(candidate.player.aid);
        // 没有 aid 时按去掉 _bk 的文件名分组：同一份存档的当前/备份仍然能配对
        const key = aid || `file:${candidate.name.replace(/_bk$/, '')}`;
        const list = groups.get(key);
        if (list) list.push(candidate);
        else groups.set(key, [candidate]);
    }

    if (groups.size > 1) {
        // 多个不同账号混在一起时不能瞎猜着合并 —— 那会造出一份不存在的账号
        throw new PackageError(
            `压缩包里有 ${groups.size} 个账号，请分开导入。分别有：${[...groups.values()].map(g => g[0].name).join('、')}`
        );
    }
    return pickSameAccount([...groups.values()][0]).player;
}

/** 一个 zip 文件 → `_player` */
export async function parseZip(buffer: ArrayBuffer): Promise<RawPlayer> {
    return pickPlayerFromFiles(await readZip(buffer));
}

/**
 * 统一入口: 文件(或一段文本) → `_player`。
 * 依次识别：zip → gzip 压缩的 JSON → 单个加密存档文件 → 文本(ONPKG1 / 原始 JSON / StarMoe Box 备份)。
 */
export async function parseAnyPackage(input: { text?: string; file?: File; fileName?: string }): Promise<RawPlayer> {
    const { text, file } = input;
    if (file) {
        // 只读一次文件: 32MB 上限下多读一遍内存不划算
        const buffer = await file.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        if (looksLikeZip(bytes)) return parseZip(buffer);
        if (looksLikeGzip(bytes)) {
            const decoded = await gunzipToText(bytes, '这个 gzip 文件解不开，可能下载不完整或文件损坏了。');
            return parsePastedText(decoded);
        }
        if (looksLikeEncryptedSave(bytes)) {
            // 从 Root 设备直接拷出来的单个存档文件（不用先打 zip）
            return pickPlayerFromFiles([{ name: input.fileName || file.name || '存档', bytes }]);
        }
        // 不是二进制就当成文本(ONPKG1 / StarMoe Box 备份 / 原始存档 JSON，也可能被存成 .txt)
        return parsePastedText(await file.text());
    }
    if (text !== undefined) return parsePastedText(text);
    throw new PackageError('请选择文件或粘贴账号包文本。');
}
