import type {
    CharacterEntry,
    MemberCardEntry,
    ServerKey,
    SupportCardEntry,
} from '@/types/api';
import { emptyDraft, type AccountDraft } from './edit';
import type { MasterBundle } from './types';

/**
 * haneoka.org 组队工具的「卡库 JSON」（`haneoka-team-inventory-v1/v2`）解析。
 *
 * 格式是从对方线上产物逆向核实的，要点：
 *  - members：`cardId/level/training/awakening/liveSkillLevel/gekisoSkillLevel`，任何一项可以是
 *    null（对方的语义 = 未填/未确认）；我们存不了 null，缺省按 1/0/0/1/1 并计入告警。
 *  - **养成次数是 1 起数**：`training` / `awakening`（以及 snapshots 的 `awakening`）存的是游戏
 *    原始存档里的值（与账号包里的 `_awakeCount` / `_rank` 同源），没特训就是 **1**；
 *    本站模型是 0 起数，所以要 -1（账号包导入 analyze.ts 做的是同一件事）。见 haneokaCount。
 *  - snapshots：`cardId/level/awakening` —— 这里的 `awakening` 是**限界突破**，
 *    与我们成员卡的「觉醒」不是一回事（对方自己的命名就这么拧）。
 *  - bandItems / characterRanks：`{ id: 等级 }` 对象；v2 还有 bandRanks / playerModifiers，
 *    文件导入路径用不上（对方自己读文件时也忽略），我们只取 vipRank → T.G.W 等级。
 *  - 不含昵称/玩家 ID，也不含成绩 —— 导入后这两样要在编辑器里自己填。
 *
 * 解析只做形状校验与「null 缺省」；**越界的数值原样保留**，由编辑器里的校验
 * （edit.ts validateDraft）标出来让用户自己改 —— 静默钳位等于替用户改数据。
 */

export interface HaneokaParseResult {
    /** 对方 JSON 里声明的服务器（'jp' / 'intl' 或别的），仅供展示 */
    haneokaServer: string;
    releaseId: string | null;
    draft: AccountDraft;
    warnings: string[];
}

/** 解析失败的统一错误（界面直接显示 message） */
export class HaneokaJsonError extends Error {}

function isPlainObject(v: unknown): v is Record<string, unknown> {
    return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** 从对象里取一个整数；null/缺失/非数返回 fallback（并让调用方决定要不要告警） */
function intOr(v: unknown, fallback: number): number {
    return typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : fallback;
}

/**
 * 养成次数（特训 / 觉醒 / 限界突破）：haneoka 存的是**游戏原始存档的 1 起数**（没特训 = 1），
 * 本站模型是 **0 起数**（上限 4）—— 是数字就减 1，null/缺失按 0（未养成）。
 *
 * 不减 1 的后果是**整份卡库都虚高一级**，而且只有满级（5）的会被编辑器按「0~4」标红：
 * 实测用户那份 55 张卡的卡库报 66 处（特训 13 + 觉醒 25 + 留影突 28），剩下的卡片则静默错着。
 * 越界的数值（减完仍越界）照旧**原样保留**，交给 validateDraft 标出来，不在这里钳位。
 */
function haneokaCount(v: unknown): number {
    return intOr(v, 1) - 1;
}

export function parseHaneokaInventory(text: string, bundle: MasterBundle, server: ServerKey): HaneokaParseResult {
    let raw: unknown;
    try {
        raw = JSON.parse(text) as unknown;
    } catch {
        throw new HaneokaJsonError('这不是有效的 JSON 文件，请确认选择的是 haneoka 导出的卡库 JSON');
    }
    if (!isPlainObject(raw)) throw new HaneokaJsonError('JSON 的顶层不是一个对象，不是卡库文件');

    const schema = typeof raw.schema === 'string' ? raw.schema : '';
    if (!schema.startsWith('haneoka-team-inventory')) {
        throw new HaneokaJsonError(
            '这个 JSON 不是 haneoka 的卡库格式（需要 schema 为 haneoka-team-inventory-v1 或 -v2）。' +
                '组队工具里「导出原始卡库」下载的才是这份文件'
        );
    }

    const warnings: string[] = [];
    const draft = emptyDraft(bundle, server);
    draft.visibility.songs = false;

    const haneokaServer = typeof raw.server === 'string' ? raw.server : '';
    const releaseId = typeof raw.releaseId === 'string' ? raw.releaseId : null;

    // ---- 成员卡 ----
    const rawMembers = Array.isArray(raw.members) ? raw.members : [];
    let nullMemberFields = 0;
    const memberByCard = new Map<number, MemberCardEntry>();
    for (const row of rawMembers) {
        if (!isPlainObject(row)) continue;
        const cardId = intOr(row.cardId, 0);
        if (cardId <= 0) continue;
        const fields = [row.level, row.training, row.awakening, row.liveSkillLevel, row.gekisoSkillLevel];
        if (fields.some(v => v === null || v === undefined)) nullMemberFields += 1;
        const entry: MemberCardEntry = [
            cardId,
            intOr(row.level, 1),
            haneokaCount(row.training),
            haneokaCount(row.awakening),
            intOr(row.liveSkillLevel, 1),
            intOr(row.gekisoSkillLevel, 1),
        ];
        const prev = memberByCard.get(cardId);
        if (!prev) {
            memberByCard.set(cardId, entry);
        } else if (entry[1] > prev[1]) {
            // 同一张卡多份记录：取等级高的那份（对方云端也有同样的「核对重复记录」流程）
            memberByCard.set(cardId, entry);
        }
    }
    const dupMembers = rawMembers.length - memberByCard.size;
    if (dupMembers > 0) warnings.push(`有 ${dupMembers} 张成员卡在文件里出现了多份，已保留等级最高的那一份`);
    if (nullMemberFields > 0) warnings.push(`有 ${nullMemberFields} 张成员卡在文件里没填养成数值（null），已按「等级 1、未特训、技能 1」填入，请核对`);
    draft.members = [...memberByCard.values()];

    // ---- 留影卡 ----
    const rawSnaps = Array.isArray(raw.snapshots) ? raw.snapshots : [];
    const snapByCard = new Map<number, SupportCardEntry>();
    let nullSnapFields = 0;
    for (const row of rawSnaps) {
        if (!isPlainObject(row)) continue;
        const cardId = intOr(row.cardId, 0);
        if (cardId <= 0) continue;
        if (row.level === null || row.level === undefined) nullSnapFields += 1;
        const entry: SupportCardEntry = [cardId, intOr(row.level, 1), haneokaCount(row.awakening)];
        const prev = snapByCard.get(cardId);
        if (!prev || entry[1] > prev[1]) snapByCard.set(cardId, entry);
    }
    const dupSnaps = rawSnaps.length - snapByCard.size;
    if (dupSnaps > 0) warnings.push(`有 ${dupSnaps} 张留影卡在文件里出现了多份，已保留等级最高的那一份`);
    if (nullSnapFields > 0) warnings.push(`有 ${nullSnapFields} 张留影卡没填等级（null），已按 1 级填入，请核对`);
    draft.supports = [...snapByCard.values()];

    // ---- 角色评级 ----
    const rawChars = isPlainObject(raw.characterRanks) ? raw.characterRanks : {};
    const characters: CharacterEntry[] = [];
    let nullCharRanks = 0;
    for (const [idText, value] of Object.entries(rawChars)) {
        const id = Number(idText);
        if (!Number.isInteger(id) || id <= 0) continue;
        if (value === null || value === undefined) {
            // 我们存不了 null（未填）；直接丢掉这一条比编一个数字诚实
            nullCharRanks += 1;
            continue;
        }
        characters.push([id, intOr(value, 1)]);
    }
    if (nullCharRanks > 0) warnings.push(`有 ${nullCharRanks} 个角色在文件里没填评级，已跳过（可在编辑器里补上）`);
    draft.characters = characters;

    // ---- 乐队道具（叠加在主数据的全量表上；未提到的 = 0 级） ----
    const rawBand = isPlainObject(raw.bandItems) ? raw.bandItems : {};
    const bandLevel = new Map<number, number>();
    for (const [idText, value] of Object.entries(rawBand)) {
        const id = Number(idText);
        if (!Number.isInteger(id) || id <= 0) continue;
        bandLevel.set(id, intOr(value, 0));
    }
    const knownBandIds = new Set(bundle.bandItems.map(([id]) => id));
    draft.bandItems = [
        ...bundle.bandItems.map(([id]) => [id, bandLevel.get(id) ?? 0] as [number, number]),
        ...[...bandLevel.entries()].filter(([id]) => !knownBandIds.has(id)),
    ];

    // ---- T.G.W 等级（v2 的 playerModifiers.vipRank） ----
    const mods = isPlainObject(raw.playerModifiers) ? raw.playerModifiers : null;
    const vip = mods ? intOr(mods.vipRank, 0) : 0;
    if (vip >= 1 && vip <= 21) {
        draft.tgwCardRank = vip;
    } else {
        draft.tgwCardRank = 1;
        warnings.push('文件里没带 T.G.W CARD 等级（或数值不可用），已按 1 级（无加成）处理，可在编辑器里改');
    }

    if (haneokaServer && haneokaServer !== 'jp' && haneokaServer !== 'intl') {
        warnings.push(`文件声明的服务器是「${haneokaServer}」，不是常见的 jp / intl，请确认下面的服务器选择是否正确`);
    }

    return { haneokaServer, releaseId, draft, warnings };
}
