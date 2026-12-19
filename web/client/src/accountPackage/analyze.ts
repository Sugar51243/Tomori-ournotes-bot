import type { ServerKey } from '@/types/api';
import { levelFromExp, loadMasterBundle } from './master';
import { PKG_TO_SERVER, type AnalyzedAccount, type MasterBundle, type RawPlayer, type SongResult } from './types';

/**
 * 账号包 → 本站数据结构。**纯函数, 不碰 DOM**, 输入 raw + bundle, 输出可直接上传的结果。
 *
 * 换算规则全部来自参考站点 on.tabsac.com 的实现(见 web/server/src/services/gameAccountService.ts
 * 顶部的说明), 其中「通关状态刻度」是**推断值**, 所以明细里始终保留原始值供用户核对。
 */

const DIFFS = ['easy', 'normal', 'hard', 'expert'] as const;

/** 通关状态刻度。参考站标注为未验证 —— 判定只用在这里, 显示一律用原始值。 */
export const STATUS_FC = 20;
export const STATUS_AP = 30;
/** FC 的 B25 计入值要减 1(AP 记原值) */
export const FC_PENALTY = 1;

const MAX_TRAINING = 4;
const MAX_AWAKENING = 4;
const MAX_LIMIT_BREAK = 4;

function int(v: unknown, fallback = 0): number {
    const n = Number(v);
    return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function clamp(v: number, lo: number, hi: number): number {
    return Math.min(hi, Math.max(lo, v));
}

function rows(v: unknown): unknown[] {
    return Array.isArray(v) ? v : [];
}

/**
 * 读一行里的一个数字。
 *
 * 同一份数据有两种外形, 必须都认:
 *  - **紧凑数组**(手机端取包工具打的 ONPKG1 文本): `[masterId, exp, …]`, 按位置取;
 *  - **原始存档**(游戏目录里那份, 通常是 zip / 文件夹): `{_masterId: …, _exp: …}`, 按名字取。
 *
 * 两者字段含义一致, 所以这里统一成「先试名字, 再按下标兜底」。
 */
function pick(row: unknown, index: number, ...keys: string[]): number {
    if (Array.isArray(row)) return int(row[index]);
    if (row && typeof row === 'object') {
        const o = row as Record<string, unknown>;
        for (const k of keys) if (k in o) return int(o[k]);
    }
    return 0;
}

/** 账号包的 `aid` 是 int64, 必须留成字符串(超出 JS 安全整数) */
function readUid(v: unknown): string | null {
    if (typeof v === 'string' && /^\d+$/.test(v)) return v;
    const n = Number(v);
    return Number.isFinite(n) ? String(Math.trunc(n)) : null;
}

/** pkg → 本站服务器; 认不出时返回 null, 交给用户在下拉里选 */
export function serverFromPackage(pkg: string): ServerKey | null {
    return PKG_TO_SERVER[pkg] ?? null;
}

/**
 * 从原始存档里读 T.G.W CARD 等级。
 *
 * 存档里**没有**这个值 —— 参考站的实现也是这么说的：先找 `_vipRank` / `_vip_rank` /
 * `_tgwCardRank` 三个字段，都没有就按 1 级（无订阅）处理，并且在账号有付费会员记录时
 * 提醒「等级未知，暂按 1 级」。这里照做，并把「有订阅但读不到等级」这个不确定性带出去。
 */
function readTgw(raw: RawPlayer): { rank: number; uncertain: boolean } {
    const holder = raw as Record<string, unknown>;
    for (const key of ['_vipRank', '_vip_rank', '_tgwCardRank']) {
        const v = Number(holder[key]);
        if (Number.isFinite(v) && v >= 1) return { rank: Math.min(21, Math.trunc(v)), uncertain: false };
    }
    // 没有 vip 字段：有付费会员记录的话等级是**未知**的（存档确实不存这个值），
    // 界面上要提示用户自己填，而不是默默按 1 级算。
    const passes = (holder._monthlyPass as { _passes?: unknown[] } | undefined)?._passes;
    const hasPass = Array.isArray(passes) && passes.length > 0;
    return { rank: 1, uncertain: hasPass };
}

// ---------------------------------------------------------------- _lr 解析

function parseSongResults(raw: RawPlayer): SongResult[] {
    const out: SongResult[] = [];
    for (const row of rows(raw.lr)) {
        if (!row || typeof row !== 'object') continue;
        const r = row as Record<string, unknown>;
        const musicId = int(r._mLiveMusicId, -1);
        if (musicId < 0) continue;

        const per: Array<[number, number]> = [];
        for (const d of DIFFS) {
            const cap = d[0].toUpperCase() + d.slice(1);
            per.push([int(r[`_highScoreOn${cap}`]), int(r[`_${d}ClearedStatus`])]);
        }
        out.push({ musicId, highScore: int(r._highScore), per });
    }
    return out;
}

/** 游戏自己的 HIGH SCORE RATING 合计(hr[] 求和) */
function totalHighScoreRating(raw: RawPlayer): number {
    let sum = 0;
    for (const row of rows(raw.hr)) {
        if (!row || typeof row !== 'object') continue;
        sum += int((row as Record<string, unknown>)._highScoreRating);
    }
    return sum;
}

// ---------------------------------------------------------------- 主流程

/** 换算入口: 自己去加载主数据(带 IndexedDB 缓存) */
export async function analyzeAccount(
    raw: RawPlayer,
    server: ServerKey,
    onProgress?: (msg: string) => void
): Promise<AnalyzedAccount> {
    const bundle = await loadMasterBundle(server, onProgress);
    return analyzeWithBundle(raw, server, bundle, onProgress);
}

/**
 * 换算(主数据由调用方给)。**纯函数, 不碰 DOM / 不发请求** ——
 * 这样整条换算链路可以脱离浏览器跑测试。
 * 任何一项算不出来都只是少一项, 不让整个导入失败。
 */
export function analyzeWithBundle(
    raw: RawPlayer,
    server: ServerKey,
    bundle: MasterBundle,
    onProgress?: (msg: string) => void
): AnalyzedAccount {
    onProgress?.('正在换算卡片与道具…');

    // ---- 成员卡 ----
    // 等级组要从卡片主数据上取, 先建索引免得每条都 linear find
    const memberGroup = new Map(bundle.mcards.map(c => [c[0], String(c[7])]));
    const members: AnalyzedAccount['cards']['members'] = [];
    // 主数据里查不到 id 的卡：多半是**选错了服务器**（港澳台独有的卡日服主数据里没有），
    // 也可能是数据快照比游戏旧。数量会带到导入预览上提示用户。
    const unknownMembers: number[] = [];
    for (const row of rows(raw.m)) {
        const masterId = pick(row, 0, '_masterId');
        if (!masterId) continue;
        if (!memberGroup.has(masterId)) unknownMembers.push(masterId);
        const level = levelFromExp(bundle.memberCardLevels[memberGroup.get(masterId) ?? ''], pick(row, 1, '_exp'));
        members.push([
            masterId,
            level,
            clamp(pick(row, 2, '_awakeCount') - 1 || 0, 0, MAX_TRAINING),
            clamp(pick(row, 3, '_rank') - 1 || 0, 0, MAX_AWAKENING),
            clamp(pick(row, 4, '_liveSkillLevel') || 1, 1, 5),
            clamp(pick(row, 5, '_performanceSkillLevel') || 1, 1, 5),
        ]);
    }

    // ---- 留影卡 ----
    const supportGroup = new Map(bundle.scards.map(c => [c[0], String(c[5])]));
    const supports: AnalyzedAccount['cards']['supports'] = [];
    const unknownSupports: number[] = [];
    for (const row of rows(raw.s)) {
        const masterId = pick(row, 0, '_masterId');
        if (!masterId) continue;
        if (!supportGroup.has(masterId)) unknownSupports.push(masterId);
        const level = levelFromExp(bundle.supportCardLevels[supportGroup.get(masterId) ?? ''], pick(row, 1, '_exp'));
        supports.push([masterId, level, clamp(pick(row, 2, '_rank') - 1 || 0, 0, MAX_LIMIT_BREAK)]);
    }

    // ---- 角色等级 ----
    const characters: AnalyzedAccount['cards']['characters'] = [];
    for (const row of rows(raw.c)) {
        const masterId = pick(row, 0, '_masterId');
        if (!masterId) continue;
        characters.push([masterId, levelFromExp(bundle.charRank.exp, pick(row, 1, '_exp'))]);
    }

    // ---- 道具 ----
    const items: AnalyzedAccount['items']['items'] = [];
    for (const row of rows(raw.i)) {
        const masterId = pick(row, 0, '_masterItemId');
        if (!masterId) continue;
        items.push([masterId, pick(row, 1, '_amount')]);
    }

    // ---- 乐队道具 ----
    // 账号包只记「升过级的」, 没记的 = 未解锁 = 0 加成。**每一件都输出一条**,
    // 只输出有记录的会让没升级的号缺数据。
    const owned = new Map<number, number>();
    for (const row of rows(raw.b)) {
        const id = pick(row, 0, '_masterId');
        if (id) owned.set(id, pick(row, 1, '_level'));
    }
    const knownBandItems = new Set(bundle.bandItems.map(b => b[0]));
    const bandItems: AnalyzedAccount['items']['bandItems'] = bundle.bandItems.map(([id]) => [id, owned.get(id) ?? 0]);
    // 主数据里没有、但账号包里有的(比快照新的道具)也补上, 免得数据凭空消失
    for (const [id, level] of owned) {
        if (!knownBandItems.has(id)) bandItems.push([id, level]);
    }

    // ---- 歌曲成绩 ----
    onProgress?.('正在计算成绩…');
    const results = parseSongResults(raw);
    const meta = new Map<number, { levels: number[]; title: string }>();
    for (const [musicId, titleIdx, , , levels, display] of bundle.songs) {
        const perDiff = [0, 1, 2, 3].map(d => {
            const disp = display?.[d] ?? -1;
            const base = levels?.[d] ?? -1;
            return disp > 0 ? disp : base;
        });
        meta.set(musicId, { levels: perDiff, title: bundle.t[titleIdx] ?? '' });
    }

    const songRows: AnalyzedAccount['songs']['results'] = results.map(r => [r.musicId, r.highScore, r.per]);

    // B25: 只有 FC/AP 计入; 每首取计入值最高的难度; 按计入值取前 25。
    // 「完成但没 FC」无论什么难度都不计入。
    const candidates: Array<{ e: AnalyzedAccount['songs']['b25']['top'][number] }> = [];
    let played = 0;
    for (const r of results) {
        const hasAny = r.highScore > 0 || r.per.some(([score]) => score > 0);
        if (!hasAny) continue;
        played += 1;

        const info = meta.get(r.musicId);
        if (!info) continue;

        let best: AnalyzedAccount['songs']['b25']['top'][number] | null = null;
        for (let d = 0; d < 4; d++) {
            const [score, status] = r.per[d];
            if (!score) continue;
            const level = info.levels[d];
            if (!(level > 0)) continue;
            if (status < STATUS_FC) continue; // 只是「完成」的谱面不计入

            const ap = status >= STATUS_AP;
            const counted = ap ? level : Math.max(0, level - FC_PENALTY);
            const entry: AnalyzedAccount['songs']['b25']['top'][number] = [r.musicId, d, counted, level, score];
            // 同值取原值(更难)高的
            if (!best || counted > best[2] || (counted === best[2] && level > best[3])) best = entry;
        }
        if (best) candidates.push({ e: best });
    }

    candidates.sort((a, b) => {
        if (b.e[2] !== a.e[2]) return b.e[2] - a.e[2];
        if (b.e[3] !== a.e[3]) return b.e[3] - a.e[3];
        return a.e[0] - b.e[0];
    });
    const top = candidates.slice(0, 25).map(c => c.e);

    // 汇总只用于界面预览; 服务端会自己重算一份, 不采信这里的数字
    let fc = 0;
    let ap = 0;
    for (const r of results) {
        if (!(r.highScore > 0 || r.per.some(([s]) => s > 0))) continue;
        if (r.per.some(([, s]) => s >= STATUS_FC)) fc += 1;
        if (r.per.some(([, s]) => s >= STATUS_AP)) ap += 1;
    }
    const countedList = top.map(e => e[2]);

    const packageId = typeof raw.pkg === 'string' ? raw.pkg : '';
    const tgw = readTgw(raw);
    return {
        player: {
            name: typeof raw.name === 'string' ? raw.name : '',
            uid: readUid(raw.aid),
            packageId,
            server,
            masterVersion: bundle.v,
            tgwCardRank: tgw.rank,
            tgwUncertain: tgw.uncertain,
        },
        sourceNote: raw._importNote,
        cards: { members, supports, characters },
        items: { items, bandItems },
        songs: { results: songRows, b25: { top, totalRating: totalHighScoreRating(raw) } },
        summary: {
            members: members.length,
            supports: supports.length,
            characters: characters.length,
            items: items.length,
            songs: played,
            fc,
            ap,
            b25Count: top.length,
            b25RatingAvg: countedList.length
                ? Number((countedList.reduce((a, b) => a + b, 0) / countedList.length).toFixed(2))
                : null,
            /** 主数据里查不到的卡 id（成员 + 留影），用来在导入时提示「可能选错服务器了」 */
            unknownMemberIds: unknownMembers,
            unknownSupportIds: unknownSupports,
        },
    };
}

/**
 * 供界面显示名字用的查表。
 * 一次性建好 Map —— 列表一次要渲几百行, 每行 linear find 会明显卡。
 */
export function masterLookups(bundle: MasterBundle) {
    const name = (idx: number) => (idx >= 0 && idx < bundle.t.length ? bundle.t[idx] : '');

    // 卡名与角色名是两个字段：成员卡 index 2 是角色名、index 3 是副标题（卡名）；
    // 留影卡 index 2 是角色名、index 11 是 descriptionTextID（SupportSubtitle_*，卡名）。
    const cards = new Map(bundle.mcards.map(r => [r[0], name(r[3]) || name(r[2])]));
    const supports = new Map(bundle.scards.map(r => [r[0], name(r[11]) || name(r[2])]));
    const chars = new Map(bundle.chars.map(r => [r[0], name(r[1])]));
    const items = new Map(bundle.items.map(r => [r[0], name(r[1])]));
    const bandItems = new Map(bundle.bandItems.map(r => [r[0], name(r[1])]));
    const songs = new Map(bundle.songs.map(r => [r[0], name(r[1])]));
    /** 曲目 → 乐团名（songs 元组下标 2 是乐队名文本池下标） */
    const songBands = new Map(bundle.songs.map(r => [r[0], name(r[2])]));

    // ---- 图片化列表要用的额外字段 ----
    // 成员卡缩略图用的是**卡片 id 本身**（不是 assetID），所以不用查表；
    // 留影卡用的才是 assetID。这两个别搞混，URL 会直接 404。
    const supportAssets = new Map(bundle.scards.map(r => [r[0], r[1]]));
    const itemPaths = new Map(bundle.items.map(r => [r[0], name(r[2])]));
    const bandItemBands = new Map(bundle.bandItems.map(r => [r[0], r[2]]));
    const songJackets = new Map(bundle.songs.map(r => [r[0], name(r[6])]));
    /** 成员卡 → 角色 id（用来取角色头像，也用来在卡片上标角色） */
    const cardCharacterIds = new Map(bundle.mcards.map(r => [r[0], r[4]]));
    const charBands = new Map(bundle.chars.map(r => [r[0], r[2]]));
    // 卡片 → 稀有度(K / SSR / SR / R 的分布由前端按 id 算, 服务端不依赖主数据)
    const cardRarity = new Map(bundle.mcards.map(r => [r[0], r[5]]));
    const supportRarity = new Map(bundle.scards.map(r => [r[0], r[3]]));
    /** 成员卡对应的角色名（卡面主标题才是卡片名称，见 cards / supports 映射） */
    const cardCharacter = new Map(bundle.mcards.map(r => [r[0], chars.get(r[4]) ?? '']));
    /** 留影卡的角色名（可能不止一位，用、连接）；角色 id 列表在 index 10 */
    const supportCharacters = new Map(
        bundle.scards.map(r => {
            const ids = Array.isArray(r[10]) ? (r[10] as number[]) : [];
            return [r[0], ids.map(id => chars.get(id) ?? '').filter(Boolean).join('、')];
        })
    );
    /** 每首曲的四难度显示等级 */
    const songLevels = new Map(
        bundle.songs.map(r => [
            r[0],
            [0, 1, 2, 3].map(d => {
                const disp = r[5]?.[d] ?? -1;
                const base = r[4]?.[d] ?? -1;
                return disp > 0 ? disp : base;
            }),
        ])
    );

    return {
        cardName: (id: number) => cards.get(id) ?? '',
        cardCharacter: (id: number) => cardCharacter.get(id) ?? '',
        cardRarity: (id: number) => cardRarity.get(id) ?? 0,
        cardCharacterId: (id: number) => cardCharacterIds.get(id) ?? 0,
        supportName: (id: number) => supports.get(id) ?? '',
        supportCharacters: (id: number) => supportCharacters.get(id) ?? '',
        supportRarity: (id: number) => supportRarity.get(id) ?? 0,
        supportAssetId: (id: number) => supportAssets.get(id) ?? 0,
        characterName: (id: number) => chars.get(id) ?? '',
        characterBandId: (id: number) => charBands.get(id) ?? 0,
        itemName: (id: number) => items.get(id) ?? '',
        itemImagePath: (id: number) => itemPaths.get(id) ?? '',
        bandItemName: (id: number) => bandItems.get(id) ?? '',
        bandItemBandId: (id: number) => bandItemBands.get(id) ?? 0,
        songTitle: (id: number) => songs.get(id) ?? '',
        songBand: (id: number) => songBands.get(id) ?? '',
        songLevels: (id: number) => songLevels.get(id) ?? [],
        songJacket: (id: number) => songJackets.get(id) ?? '',
    };
}

export type MasterLookups = ReturnType<typeof masterLookups>;
