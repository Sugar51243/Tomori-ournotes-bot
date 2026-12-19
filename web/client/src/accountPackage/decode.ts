import { PackageError, type RawPlayer } from './types';

/**
 * 账号包容器的识别与解码。**全部在浏览器本地完成, 不上传任何原始数据。**
 *
 * 支持的输入:
 *  1. StarMoe Box 导出备份 —— `{ _starmoeBox: { version, server, modifiedAt }, _player: {...} }`
 *     （Our Notes 1.3.1 起存档迁到应用私有目录后, bdon.moe 指引里的推荐读取/导出方式）;
 *  2. `ONPKG1:` + base64(gzip(JSON)) —— 旧版手机端取包工具给的那段文本;
 *  3. 原始 JSON —— 带 `_player` 键的对象, 或带 `m`/`c` 数组的紧凑对象;
 *  4. ZIP / 文件夹(游戏存档目录) / 单个加密存档文件 —— 见 container.ts 与 zip.ts;
 *  5. gzip 压缩的原始 `_player` JSON —— StarMoe 开放平台下载的 `save.json.gz`。
 */

const MAGIC_PREFIX = 'ONPKG1:';

/** StarMoe Box 备份里的 `_starmoeBox.server` 取值（与 starmoe-api 的 saveServer 一致） */
type StarMoeServer = 'jp' | 'intl';

interface StarMoeMeta {
    server: StarMoeServer;
    modifiedAt?: number;
}

const STARMOE_SERVER_LABELS: Record<StarMoeServer, string> = {
    jp: '日服',
    intl: '国际服',
};

/**
 * 账号包里的 `aid` 是 int64(19~20 位), 而 JSON 里它是**没加引号的数字**。
 * `JSON.parse` 会按 IEEE754 双精度解析, 超过 2^53 的部分被抹平成 0 ——
 * 帐号会静默变成 `7445432298994986000`。所以解析前先给这类数字套上引号。
 */
export function quoteBigInts(text: string): string {
    return text.replace(/:\s*(\d{16,})(?=\s*[,}\]])/g, ': "$1"');
}

/** 读 StarMoe Box 导出备份的信封元数据；不是这种文件返回 null，是但版本/字段不对则直接报错 */
function readStarMoeMeta(parsed: Record<string, unknown>): StarMoeMeta | null {
    if (!('_starmoeBox' in parsed)) return null;
    const raw = parsed._starmoeBox;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new PackageError('StarMoe Box 导出文件里的 _starmoeBox 信息不正确，请重新导出。');
    }
    const meta = raw as Record<string, unknown>;
    if (Number(meta.version) !== 1) {
        throw new PackageError(
            `不支持的 StarMoe Box 导出备份版本（${String(meta.version)}）。请把 StarMoe Box 更新到新版后重新导出。`
        );
    }
    if (meta.server !== 'jp' && meta.server !== 'intl') {
        throw new PackageError('StarMoe Box 导出备份里的服务器不是 jp / intl，无法识别。');
    }
    const modifiedAt =
        typeof meta.modifiedAt === 'number' && Number.isFinite(meta.modifiedAt) && meta.modifiedAt >= 0
            ? meta.modifiedAt
            : undefined;
    return { server: meta.server, ...(modifiedAt !== undefined ? { modifiedAt } : {}) };
}

/**
 * 把解出来的对象归一成统一的紧凑形状。
 *
 * 两种来源的键名不一样, 但含义一一对应:
 *  - **紧凑形状**(取包工具生成的 ONPKG1 文本): `m` / `s` / `c` / `i` / `b` / `lr` / `hr` / `aid` / `pkg`;
 *  - **游戏原始存档**(手机里那份, 或 StarMoe Box 导出备份里的 `_player`):
 *    `_memberCards` / `_supportCards` / `_characters` / `_items` / `_bandItems` /
 *    `_liveMusicResults` / `_topHighScoreRatings` / `_accountid` / `_profileId`, 且**没有**渠道字段。
 *
 * 自 Our Notes 1.3.1 起日服存档里只有 `_profileId`（游戏内玩家 ID）没有 `_accountid`，
 * 所以账号身份优先取 `_accountid`、缺失时退回 `_profileId` —— 否则新存档会变成 uid=null 的
 * 「非账号包记录」，绑定、玩家 ID、StarMoe Box 导出都会跟着失效。
 *
 * 归一之后, 下游的换算只需要认一种形状。
 */
export function normalizePlayerObject(parsed: Record<string, unknown>): RawPlayer {
    const boxMeta = readStarMoeMeta(parsed);

    // 原始存档外面还包了一层配置对象, 玩家数据在 _player 里; 紧凑形状则是平铺的
    const unwrapped = boxMeta
        ? parsed._player
        : parsed._player && typeof parsed._player === 'object'
          ? parsed._player
          : parsed;
    if (!unwrapped || typeof unwrapped !== 'object' || Array.isArray(unwrapped)) {
        throw new PackageError(
            boxMeta ? 'StarMoe Box 导出文件里缺少 _player 玩家数据。' : '这份数据里缺少玩家信息（_player 格式不正确）。'
        );
    }
    const src = unwrapped as Record<string, unknown>;

    const metaFields: Partial<RawPlayer> = boxMeta
        ? {
              serverHint: boxMeta.server,
              _sourceLabel: `StarMoe Box 导出（${STARMOE_SERVER_LABELS[boxMeta.server]}）`,
              ...(boxMeta.modifiedAt !== undefined ? { _boxModifiedAt: boxMeta.modifiedAt } : {}),
          }
        : {};

    // 已经是紧凑形状
    if (Array.isArray(src.m) || Array.isArray(src.c)) return { ...(src as RawPlayer), ...metaFields };

    // 游戏原始存档（含 StarMoe Box 导出备份里的 _player）
    if (Array.isArray(src._memberCards) || Array.isArray(src._liveMusicResults)) {
        return {
            name: src._name,
            // 1.3.1 起日服只有 _profileId；国际服两个字段同值
            aid: src._accountid ?? src._profileId,
            // 原始存档里没有渠道信息, 由用户在下拉里选服务器（StarMoe Box 备份带 intl/jp 提示）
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
            ...metaFields,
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

/** 判断字节是不是 gzip 流（StarMoe 开放平台下载的存档是 `save.json.gz`） */
export function looksLikeGzip(bytes: Uint8Array): boolean {
    return bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/** gzip 字节 → UTF-8 文本（失败时抛出 PackageError，消息直接给用户看） */
export async function gunzipToText(bytes: Uint8Array, truncatedHint = ''): Promise<string> {
    if (typeof DecompressionStream === 'undefined') {
        throw new PackageError('这个浏览器不支持解压所需的接口，请换新版 Chrome / Edge / Safari。');
    }
    try {
        const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip'));
        return await new Response(stream).text();
    } catch {
        throw new PackageError(truncatedHint || '这段数据解不开，可能文件损坏或被截断了。');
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
        return parsePlayerJson(
            await gunzipToText(
                base64ToBytes(body),
                '这段文本解不开，可能复制时被截断了。请重新复制完整的一段（以 ONPKG1: 开头）。'
            )
        );
    }

    // 直接粘 JSON 也支持（StarMoe Box 导出的备份、原始存档 JSON 等）
    return parsePlayerJson(trimmed);
}
