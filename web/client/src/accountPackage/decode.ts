import { PackageError, type RawPlayer } from './types';

/**
 * 账号包容器的识别与解码。**全部在浏览器本地完成, 不上传任何原始数据。**
 *
 * 支持的输入:
 *  1. `ONPKG1:` + base64(gzip(JSON)) —— 手机端取包工具给的那段文本;
 *  2. 原始 JSON —— 带 `_player` 键的对象, 或带 `m`/`c` 数组的紧凑对象;
 *  3. ZIP / 文件夹(游戏存档目录) —— 见 zip.ts, 可选路径。
 */

const MAGIC_PREFIX = 'ONPKG1:';

/**
 * 账号包里的 `aid` 是 int64(19~20 位), 而 JSON 里它是**没加引号的数字**。
 * `JSON.parse` 会按 IEEE754 双精度解析, 超过 2^53 的部分被抹平成 0 ——
 * 帐号会静默变成 `7445432298994986000`。所以解析前先给这类数字套上引号。
 */
export function quoteBigInts(text: string): string {
    return text.replace(/:\s*(\d{16,})(?=\s*[,}\]])/g, ': "$1"');
}

/**
 * 把解出来的对象归一成统一的紧凑形状。
 *
 * 两种来源的键名不一样, 但含义一一对应:
 *  - **紧凑形状**(取包工具生成的 ONPKG1 文本): `m` / `s` / `c` / `i` / `b` / `lr` / `hr` / `aid` / `pkg`;
 *  - **游戏原始存档**(手机里那份, 通常以 zip 或文件夹形式拿到):
 *    `_memberCards` / `_supportCards` / `_characters` / `_items` / `_bandItems` /
 *    `_liveMusicResults` / `_topHighScoreRatings` / `_accountid`, 且**没有**渠道字段。
 *
 * 归一之后, 下游的换算只需要认一种形状。
 */
export function normalizePlayerObject(parsed: Record<string, unknown>): RawPlayer {
    // 原始存档外面还包了一层配置对象, 玩家数据在 _player 里; 紧凑形状则是平铺的
    const src = (parsed._player && typeof parsed._player === 'object' ? parsed._player : parsed) as Record<string, unknown>;

    // 已经是紧凑形状
    if (Array.isArray(src.m) || Array.isArray(src.c)) return src as RawPlayer;

    // 游戏原始存档
    if (Array.isArray(src._memberCards) || Array.isArray(src._liveMusicResults)) {
        return {
            name: src._name,
            aid: src._accountid,
            // 原始存档里没有渠道信息, 由用户在下拉里选服务器
            pkg: src.pkg ?? src._pkg,
            m: src._memberCards,
            s: src._supportCards,
            c: src._characters,
            i: src._items,
            b: src._bandItems,
            lr: src._liveMusicResults,
            hr: src._topHighScoreRatings,
            // T.G.W 相关：归一化会把不认识的键丢掉，而全量模型要用它，所以显式带出来
            _vipRank: src._vipRank,
            _vip_rank: src._vip_rank,
            _tgwCardRank: src._tgwCardRank,
            _monthlyPass: src._monthlyPass,
        } as RawPlayer;
    }

    throw new PackageError('这份数据里没有玩家信息（既没有成员卡，也没有游玩记录）。');
}

/** 整段文本 → 归一后的对象。 */
export function parsePlayerJson(text: string): RawPlayer {
    const trimmed = text.trim();
    if (!trimmed) throw new PackageError('这段文本是空的。');

    let parsed: unknown;
    try {
        parsed = JSON.parse(quoteBigInts(trimmed));
    } catch {
        throw new PackageError('这段 JSON 解不开，可能复制时被截断了。');
    }
    if (!parsed || typeof parsed !== 'object') throw new PackageError('这段内容不是一个对象。');
    return normalizePlayerObject(parsed as Record<string, unknown>);
}

export function base64ToBytes(b64: string): Uint8Array {
    // 复制的文本常常带折行/空格, 先去掉; 同时容忍 URL-safe 字母表(- → +, _ → /)
    const normalized = b64
        .replace(/\s+/g, '')
        .replace(/-/g, '+')
        .replace(/_/g, '/');
    // 补回被去掉的 padding
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    let raw: string;
    try {
        raw = atob(padded);
    } catch {
        throw new PackageError('这段文本不是有效的 base64，可能复制时被截断了。');
    }
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return bytes;
}

async function gunzip(bytes: Uint8Array): Promise<string> {
    if (typeof DecompressionStream === 'undefined') {
        throw new PackageError('这个浏览器不支持解压所需的接口，请换新版 Chrome / Edge / Safari。');
    }
    try {
        const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip'));
        return await new Response(stream).text();
    } catch {
        throw new PackageError('这段文本解不开，可能复制时被截断了。请重新复制完整的一段（以 ONPKG1: 开头）。');
    }
}

/**
 * 一段粘贴的文本 → `_player`。
 * 认不出时抛 PackageError(消息直接给用户看)。
 */
export async function parsePastedText(text: string): Promise<RawPlayer> {
    const trimmed = text.trim();
    if (!trimmed) throw new PackageError('请先粘贴账号包文本。');

    if (trimmed.startsWith(MAGIC_PREFIX)) {
        const body = trimmed.slice(MAGIC_PREFIX.length).replace(/\s+/g, '');
        if (!body) throw new PackageError('ONPKG1: 后面没有内容。');
        return parsePlayerJson(await gunzip(base64ToBytes(body)));
    }

    // 直接粘 JSON 也支持(取包工具也提供了这个形式)
    return parsePlayerJson(trimmed);
}
