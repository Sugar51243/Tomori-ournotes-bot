import { SERVER_LABELS, type MemberCardEntry, type ServerKey, type SupportCardEntry } from '@/types/api';
import { emptyDraft, type AccountDraft } from './edit';
import type { MasterBundle } from './types';

/**
 * haneoka 开放平台 API 接入（Our Notes 1.3.1 之后替代旧的「haneoka 导出 JSON」导入）。
 *
 * 文档：https://docs.haneoka.org/zh-cn/guides/team-data/
 *
 * 读取三组只读接口（都需要用户自己的 API 令牌，Authorization: Bearer hnk_…）：
 *  - `GET /api/v1/open/me`           令牌名称/到期/权限；有 profile:read 时带 haneoka 账号资料
 *  - `GET /api/v1/open/game-accounts` 绑定的游戏账号（region / playerUid / displayName / summary）
 *  - `GET /api/v1/team-data/{jp|intl}` Box（参与组队的成员卡/留影卡与账号加成）
 *
 * 令牌只在浏览器里使用：这些接口响应头带 `Access-Control-Allow-Origin: *`，浏览器可直接请求
 * haneoka.org，令牌不经过本站服务器；令牌本身由 haneokaToken.ts 存在本机 localStorage。
 *
 * 数据换算注意：
 *  - haneoka 的 `awake`（特训）/ `rank`（觉醒 / 留影限界突破）是游戏原生的 **1 起数**（1~5）；
 *    本站模型是 0 起数（0~4），所以要 -1（与旧 haneoka JSON 解析的 haneokaCount 同口径）。
 *  - `level` / `liveSkillLevel` / `gekisoSkillLevel` 原样（缺失 null 时按 1 级填并给告警）。
 *  - `characterRanks` 的评级值本身就是 1 起数，直接使用。
 *  - team-data 不包含歌曲成绩与一般道具库存：歌曲完成状态默认不公开。
 */

export const HANEOKA_API_PACKAGE_ID = 'haneoka-api';

const DEFAULT_HANEOKA_BASE = 'https://haneoka.org';
// 运行在 node 测试里时 import.meta.env 可能不存在，取一下可选的 env 对象
const clientEnv = (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env;
const HANEOKA_BASE = (clientEnv?.VITE_HANEOKA_BASE || DEFAULT_HANEOKA_BASE).replace(/\/+$/, '');
const TIMEOUT_MS = 20_000;
const REQUIRED_SCOPES = ['team:read', 'games:read'] as const;

export class HaneokaApiError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'HaneokaApiError';
    }
}

export interface HaneokaTokenInfo {
    name: string;
    /** Unix 毫秒；未知为 null */
    expiresAt: number | null;
    scopes: string[];
}

export interface HaneokaProfile {
    uid: number | null;
    displayName: string | null;
    handle: string | null;
    bio: string | null;
}

export interface HaneokaGameAccount {
    playerUid: string;
    displayName: string;
    server: ServerKey;
    rank: number | null;
    rating: number | null;
}

export interface HaneokaTeamData {
    server?: string;
    revision: number;
    members?: unknown[];
    snaps?: unknown[];
    player?: unknown;
    teams?: unknown;
}

export interface HaneokaFetchResult {
    token: HaneokaTokenInfo;
    profile: HaneokaProfile | null;
    accounts: HaneokaGameAccount[];
    /** 选中的游戏账号；令牌绑定了多个账号且还没选时为 null（此时 box 也为 null） */
    account: HaneokaGameAccount | null;
    server: ServerKey | null;
    box: HaneokaTeamData | null;
}

function isObj(v: unknown): v is Record<string, unknown> {
    return !!v && typeof v === 'object' && !Array.isArray(v);
}

function strOrNull(v: unknown): string | null {
    return typeof v === 'string' ? v : null;
}

function numOrNull(v: unknown): number | null {
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : Number.NaN;
    return Number.isFinite(n) ? Math.trunc(n) : null;
}

function clamp(v: number, lo: number, hi: number): number {
    return Math.min(hi, Math.max(lo, v));
}

export function normalizeHaneokaToken(raw: string): string {
    const token = raw.trim();
    if (!token) throw new HaneokaApiError('请输入 haneoka API 令牌。');
    if (token.length > 512 || /[\r\n]/.test(token)) {
        throw new HaneokaApiError('haneoka API 令牌格式不正确，请重新复制完整的令牌。');
    }
    return token;
}

function haneokaErrorText(status: number, body: unknown): string {
    const error = isObj(body) && isObj(body.error) ? body.error : null;
    const code = error && typeof error.code === 'string' ? error.code : '';
    if (code === 'invalid_token' || status === 401) {
        return 'haneoka 令牌无效、已撤销或已过期。请在 haneoka.org「账号 → 登录与安全 → API 令牌」重新创建令牌。';
    }
    if (code === 'account_restricted') return 'haneoka 账号已被限制或删除，无法读取数据。';
    if (code === 'insufficient_scope') {
        return 'haneoka 令牌缺少所需权限。请新建同时勾选 team:read（读取 Box）与 games:read（读取游戏账号）的令牌。';
    }
    if (code === 'rate_limit_exceeded' || status === 429) return 'haneoka 请求过于频繁，请稍后再试。';
    if (code === 'server_not_found' || status === 404) return 'haneoka 上找不到对应的服务器数据（只支持 jp / intl）。';
    return `haneoka 接口请求失败（HTTP ${status}${code ? ` ${code}` : ''}）。`;
}

async function haneokaGet<T>(path: string, token: string): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let res: Response;
    try {
        res = await fetch(`${HANEOKA_BASE}${path}`, {
            method: 'GET',
            headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
            credentials: 'omit',
            cache: 'no-store',
            signal: controller.signal,
        });
    } catch (e) {
        if ((e as Error)?.name === 'AbortError') throw new HaneokaApiError('连接 haneoka.org 超时，请稍后重试。');
        throw new HaneokaApiError('无法连接 haneoka.org，请检查网络后重试。');
    } finally {
        clearTimeout(timer);
    }
    const text = await res.text().catch(() => '');
    let body: unknown = null;
    if (text) {
        try {
            body = JSON.parse(text) as unknown;
        } catch {
            body = null;
        }
    }
    if (!res.ok) throw new HaneokaApiError(haneokaErrorText(res.status, body));
    if (body === null) throw new HaneokaApiError('haneoka 返回的内容不是有效的 JSON，请稍后再试。');
    return body as T;
}

function regionToServer(v: unknown): ServerKey | null {
    if (typeof v !== 'string') return null;
    switch (v.trim().toLowerCase()) {
        case 'tw':
        case 'hmt':
        case 'hk':
        case 'hk-tw-mo':
        case 'global-hmt':
            return 'tw';
        case 'en':
        case 'global-en':
            return 'en';
        case 'kr':
        case 'global-kr':
            return 'kr';
        case 'jp':
        case 'ja':
        case 'japan':
            return 'jp';
        default:
            return null;
    }
}

/** 游戏内玩家 ID 首位决定区服（2 台港澳 / 3 英语 / 4 韩 / 5 日），haneoka 文档里的规则 */
export function serverFromPlayerUid(playerUid: string): ServerKey | null {
    switch (playerUid[0]) {
        case '2':
            return 'tw';
        case '3':
            return 'en';
        case '4':
            return 'kr';
        case '5':
            return 'jp';
        default:
            return null;
    }
}

function parseTokenInfo(raw: unknown): HaneokaTokenInfo {
    if (!isObj(raw) || !isObj(raw.token)) throw new HaneokaApiError('haneoka 返回的令牌信息不完整，无法继续。');
    const t = raw.token;
    const scopes = Array.isArray(t.scopes) ? t.scopes.filter((s): s is string => typeof s === 'string') : [];
    const expiresRaw = typeof t.expiresAt === 'number' && Number.isFinite(t.expiresAt) ? t.expiresAt : null;
    return {
        name: typeof t.name === 'string' ? t.name : '',
        expiresAt: expiresRaw,
        scopes,
    };
}

function parseProfile(raw: unknown): HaneokaProfile | null {
    if (!isObj(raw)) return null;
    const uid = typeof raw.uid === 'number' && Number.isFinite(raw.uid) ? raw.uid : null;
    return {
        uid,
        displayName: strOrNull(raw.displayName),
        handle: strOrNull(raw.handle),
        bio: strOrNull(raw.bio),
    };
}

function parseGameAccounts(raw: unknown): HaneokaGameAccount[] {
    const list = isObj(raw) && Array.isArray(raw.accounts) ? raw.accounts : Array.isArray(raw) ? raw : [];
    const out: HaneokaGameAccount[] = [];
    for (const item of list) {
        if (!isObj(item)) continue;
        const uidRaw = item.playerUid ?? item.profileId ?? item.playerId ?? item.uid;
        const playerUid =
            typeof uidRaw === 'string'
                ? uidRaw.trim()
                : typeof uidRaw === 'number' && Number.isSafeInteger(uidRaw)
                  ? String(uidRaw)
                  : '';
        if (!/^[1-9]\d{0,18}$/.test(playerUid)) continue;
        const server = regionToServer(item.region ?? item.server ?? item.gameRegion ?? item.gameServer) ?? serverFromPlayerUid(playerUid);
        if (!server) continue;
        const nameRaw = item.displayName ?? item.name ?? item.nickname ?? item.playerName ?? '';
        const displayName = typeof nameRaw === 'string' ? nameRaw.trim().slice(0, 64) : '';
        const summary = isObj(item.summary) ? item.summary : {};
        const rankRaw = summary.rank ?? item.rank;
        const ratingRaw = summary.rating ?? item.rating;
        out.push({
            playerUid,
            displayName,
            server,
            rank: typeof rankRaw === 'number' && Number.isFinite(rankRaw) ? Math.trunc(rankRaw) : null,
            rating: typeof ratingRaw === 'number' && Number.isFinite(ratingRaw) ? Math.trunc(ratingRaw) : null,
        });
    }
    return out;
}

export interface FetchHaneokaOptions {
    /** 指定要读取的游戏账号（玩家 UID）；记录「更新」时传记录里存的 gameUid */
    accountId?: string;
    /** 期望的服务器；与令牌里的游戏账号不一致时报错（避免把 Box 套到错服记录上） */
    server?: ServerKey;
}

/**
 * 用令牌读取 haneoka 资料：令牌信息、haneoka 账号资料、绑定的游戏账号，以及选中账号对应服务器的 Box。
 * 一个令牌绑定多个游戏账号且没传 accountId 时返回 `account: null, box: null`，由界面让用户选账号后再请求。
 */
export async function fetchHaneokaData(rawToken: string, opts: FetchHaneokaOptions = {}): Promise<HaneokaFetchResult> {
    const token = normalizeHaneokaToken(rawToken);
    const me = await haneokaGet<unknown>('/api/v1/open/me', token);
    const tokenInfo = parseTokenInfo(me);
    const missing = REQUIRED_SCOPES.filter(scope => !tokenInfo.scopes.includes(scope));
    if (missing.length) {
        throw new HaneokaApiError(
            `haneoka 令牌缺少权限：${missing.join('、')}。请在 haneoka.org 创建令牌时同时勾选 ` +
                'team:read（读取 Box）与 games:read（读取游戏账号）。'
        );
    }
    const profile = isObj(me) ? parseProfile(me.profile) : null;
    const accounts = parseGameAccounts(await haneokaGet<unknown>('/api/v1/open/game-accounts', token));

    let account: HaneokaGameAccount | null = null;
    if (opts.accountId) {
        account = accounts.find(a => a.playerUid === opts.accountId) ?? null;
        if (!account) {
            throw new HaneokaApiError(
                `haneoka 上这个令牌对应的游戏账号里没有玩家 ID ${opts.accountId}（可能令牌属于另一个 haneoka 账号，或该游戏账号已解绑）。`
            );
        }
    } else if (accounts.length === 1) {
        account = accounts[0]!;
    } else if (accounts.length > 1) {
        return { token: tokenInfo, profile, accounts, account: null, server: null, box: null };
    } else {
        throw new HaneokaApiError('这个 haneoka 账号还没有绑定游戏账号。请先在 haneoka.org「账号 → 游戏账号」绑定后再导入。');
    }

    if (opts.server && account.server !== opts.server) {
        throw new HaneokaApiError(
            `这个 haneoka 游戏账号属于${SERVER_LABELS[account.server]}，与这条记录当前的${SERVER_LABELS[opts.server]}不一致；` +
                '请先把记录的服务器改正确，再点「更新」。'
        );
    }

    const boxServer = account.server === 'jp' ? 'jp' : 'intl';
    const boxRaw = await haneokaGet<unknown>(`/api/v1/team-data/${boxServer}`, token);
    if (!isObj(boxRaw)) throw new HaneokaApiError('haneoka 返回的 Box 数据格式不正确。');
    const box = boxRaw as unknown as HaneokaTeamData;
    return { token: tokenInfo, profile, accounts, account, server: account.server, box };
}

export interface HaneokaBoxParseInput {
    server: ServerKey;
    bundle: MasterBundle;
    account: HaneokaGameAccount | null;
    profile?: HaneokaProfile | null;
}

export interface HaneokaBoxParseResult {
    revision: number;
    draft: AccountDraft;
    warnings: string[];
    /** haneoka 上记录的 TGW 等级；未记录(null)时为 null（更新时用来决定是否保留用户手填的值） */
    vipRank: number | null;
}

/**
 * haneoka team-data（Box）→ 本站编辑器草稿。
 * 纯函数，不碰 DOM / 不发请求；主数据由调用方给（卡池/道具全集、主数据版本）。
 */
export function parseHaneokaTeamData(box: unknown, input: HaneokaBoxParseInput): HaneokaBoxParseResult {
    if (!isObj(box)) throw new HaneokaApiError('haneoka 返回的 Box 数据格式不正确。');
    const expectedBoxServer = input.server === 'jp' ? 'jp' : 'intl';
    if (typeof box.server === 'string' && box.server !== expectedBoxServer) {
        throw new HaneokaApiError(
            `haneoka 返回的 Box 属于「${box.server}」，与所选服务器（${SERVER_LABELS[input.server]}）不一致。`
        );
    }
    const revisionRaw = numOrNull(box.revision);
    const revision =
        revisionRaw ?? (Array.isArray(box.members) || Array.isArray(box.snaps) ? 1 : 0);

    const draft = emptyDraft(input.bundle, input.server);
    draft.visibility = { cards: true, items: true, songs: false };
    draft.playerName = (input.account?.displayName ?? '').trim().slice(0, 64);
    draft.playerId = input.account && /^\d{1,15}$/.test(input.account.playerUid) ? input.account.playerUid : '';

    const warnings: string[] = [];
    let missingLevels = 0;
    let missingGrowth = 0;
    let missingSkills = 0;
    let outOfRange = 0;
    let missingChars = 0;

    const readInt = (v: unknown): number | null => {
        const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : Number.NaN;
        return Number.isFinite(n) ? Math.trunc(n) : null;
    };

    // 1 起数 → 0 起数；null/缺失按未养成（0）并计数
    const toZeroBasedCount = (v: unknown): number => {
        const n = readInt(v);
        if (n === null) {
            missingGrowth += 1;
            return 0;
        }
        const c = n - 1;
        if (c < 0 || c > 4) {
            outOfRange += 1;
            return clamp(c, 0, 4);
        }
        return c;
    };
    const toLevel = (v: unknown): number => {
        const n = readInt(v);
        if (n === null) {
            missingLevels += 1;
            return 1;
        }
        if (n < 1) {
            outOfRange += 1;
            return 1;
        }
        return n;
    };
    const toSkill = (v: unknown): number => {
        const n = readInt(v);
        if (n === null) {
            missingSkills += 1;
            return 1;
        }
        if (n < 1 || n > 5) {
            outOfRange += 1;
            return clamp(n, 1, 5);
        }
        return n;
    };

    // ---- 成员卡 ----
    const memberByCard = new Map<number, MemberCardEntry>();
    let dupMembers = 0;
    for (const row of Array.isArray(box.members) ? box.members : []) {
        if (!isObj(row)) continue;
        const cardId = readInt(row.cardId);
        if (!cardId || cardId <= 0) continue;
        const entry: MemberCardEntry = [
            cardId,
            toLevel(row.level),
            toZeroBasedCount(row.awake ?? row.training),
            toZeroBasedCount(row.rank ?? row.awakening),
            toSkill(row.liveSkillLevel),
            toSkill(row.gekisoSkillLevel),
        ];
        const prev = memberByCard.get(cardId);
        if (!prev) {
            memberByCard.set(cardId, entry);
        } else {
            dupMembers += 1;
            if (entry[1] > prev[1]) memberByCard.set(cardId, entry);
        }
    }
    draft.members = [...memberByCard.values()];

    // ---- 留影卡 ----
    const snapByCard = new Map<number, SupportCardEntry>();
    let dupSnaps = 0;
    for (const row of Array.isArray(box.snaps) ? box.snaps : []) {
        if (!isObj(row)) continue;
        const cardId = readInt(row.cardId);
        if (!cardId || cardId <= 0) continue;
        const entry: SupportCardEntry = [
            cardId,
            toLevel(row.level),
            toZeroBasedCount(row.rank ?? row.awakening),
        ];
        const prev = snapByCard.get(cardId);
        if (!prev) {
            snapByCard.set(cardId, entry);
        } else {
            dupSnaps += 1;
            if (entry[1] > prev[1]) snapByCard.set(cardId, entry);
        }
    }
    draft.supports = [...snapByCard.values()];

    const player = isObj(box.player) ? box.player : {};

    // ---- 角色评级 ----
    const rawCharRanks = isObj(player.characterRanks) ? player.characterRanks : {};
    for (const [idText, value] of Object.entries(rawCharRanks)) {
        const id = Number(idText);
        if (!Number.isInteger(id) || id <= 0) continue;
        const rank = readInt(value);
        if (rank === null) {
            missingChars += 1;
            continue;
        }
        if (rank < 1) {
            outOfRange += 1;
            continue;
        }
        draft.characters.push([id, rank]);
    }

    // ---- 乐队道具（叠加在主数据的全量表上；未提到的 = 0 级） ----
    const rawBand = isObj(player.bandItems) ? player.bandItems : {};
    const bandLevel = new Map<number, number>();
    for (const [idText, value] of Object.entries(rawBand)) {
        const id = Number(idText);
        if (!Number.isInteger(id) || id <= 0) continue;
        const level = readInt(value);
        if (level === null) continue;
        if (level < 0) outOfRange += 1;
        bandLevel.set(id, Math.max(0, level));
    }
    const knownBandIds = new Set(input.bundle.bandItems.map(([id]) => id));
    draft.bandItems = [
        ...input.bundle.bandItems.map(([id]) => [id, bandLevel.get(id) ?? 0] as [number, number]),
        ...[...bandLevel.entries()].filter(([id]) => !knownBandIds.has(id)),
    ];

    // ---- T.G.W 等级 ----
    const vip = readInt(player.vipRank);
    let vipRank: number | null = null;
    if (vip !== null && vip >= 1 && vip <= 21) {
        vipRank = vip;
        draft.tgwCardRank = vip;
    } else {
        draft.tgwCardRank = 1;
        warnings.push('haneoka 上没有记录 T.G.W CARD 等级（或数值不可用），已按 1 级（无加成）处理，可在编辑器里改');
    }

    if (missingLevels > 0) warnings.push(`有 ${missingLevels} 张卡在 haneoka 上没记录等级（null），已按 1 级填入，请核对`);
    if (missingGrowth > 0) warnings.push(`有 ${missingGrowth} 张卡在 haneoka 上没记录特训/觉醒/突破（null），已按未养成（0）填入，请核对`);
    if (missingSkills > 0) warnings.push(`有 ${missingSkills} 张卡在 haneoka 上没记录技能等级（null），已按 1 级填入，请核对`);
    if (outOfRange > 0) warnings.push(`有 ${outOfRange} 处数值超出本站范围，已按边界处理，请核对`);
    if (dupMembers > 0) warnings.push(`有 ${dupMembers} 张成员卡在 haneoka Box 里出现了多份，已保留等级最高的那一份`);
    if (dupSnaps > 0) warnings.push(`有 ${dupSnaps} 张留影卡在 haneoka Box 里出现了多份，已保留等级最高的那一份`);
    if (missingChars > 0) warnings.push(`有 ${missingChars} 个角色在 haneoka 上没记录评级（null），已跳过（可在编辑器里补上）`);

    return { revision, draft, warnings, vipRank };
}
