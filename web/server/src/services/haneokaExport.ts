import type { Server } from '../constants';
import { haneokaRegion } from '../upstream/haneokaRelease';
import type { GameAccountCards, GameAccountItems } from '../types/gameAccount';

/**
 * 把库里的一条账号包记录导出成 haneoka.org 组队工具能导入的「卡库 JSON」。
 *
 * 格式（`haneoka-team-inventory-v2`）是从对方线上产物逆向核实的：
 *  - members/snapshots 是**条目数组**，snapshots 的 `awakening` 其实是我们的**限界突破**
 *    （与我们成员卡的「觉醒」同名不同义，别抄错）；
 *  - **养成次数是 1 起数**（未特训 = 1、上限 5），本站模型是 0 起数（上限 4）—— 导出要 +1、
 *    导入要 -1（见 toHaneokaCount 与 client 侧 haneokaCount）；漏了就会整体差一级；
 *  - bandItems / characterRanks 是 **id → 等级** 的对象；
 *  - `instanceId` 对方文件导入路径并不读，但云端校验要求成员/留影的 instanceId 全局唯一，
 *    就按它自己的习惯写法 `m<cardId>` / `s<cardId>` 生成；
 *  - `bandRanks` 对方校验器要求这个键**必须存在**（可以为空对象）——我们没有任何乐队评级
 *    数据，永远给空对象；
 *  - `playerModifiers` 同理必须齐全；`musicMemoryPoints` / `characterMemoryPoints` 必须是
 *    **对象**（不是数字），我们没有回忆点数，给空对象。vipRank = 我们的 T.G.W 等级。
 *
 * 导出前按 id 去重兜底：老数据理论上可能带重复条目，而对方校验器对重复卡是拒绝的。
 */

export interface HaneokaInventoryMember {
    instanceId: string;
    cardId: number;
    level: number;
    training: number;
    awakening: number;
    liveSkillLevel: number;
    gekisoSkillLevel: number;
    locked: boolean;
    excluded: boolean;
}

export interface HaneokaInventorySnapshot {
    instanceId: string;
    cardId: number;
    level: number;
    /** = 我们的限界突破次数 */
    awakening: number;
    locked: boolean;
    excluded: boolean;
}

export interface HaneokaInventory {
    schema: 'haneoka-team-inventory-v2';
    server: 'jp' | 'intl';
    /** 取不到就整个省略（见 haneokaRelease.ts） */
    releaseId?: string;
    members: HaneokaInventoryMember[];
    snapshots: HaneokaInventorySnapshot[];
    bandItems: Record<string, number>;
    characterRanks: Record<string, number>;
    bandRanks: Record<string, number>;
    playerModifiers: {
        characterTotalRank: number | null;
        vipRank: number;
        musicMemoryPoints: Record<string, number>;
        characterMemoryPoints: Record<string, number>;
    };
}

/** 第一条为准地按 id 去重（老数据的兜底；正常数据本来就唯一） */
function uniqueById<T>(rows: T[], idOf: (row: T) => number): T[] {
    const seen = new Set<number>();
    return rows.filter(row => {
        const id = idOf(row);
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
    });
}

export interface BuildHaneokaInput {
    server: Server;
    cards: GameAccountCards | null;
    items: GameAccountItems | null;
    tgwCardRank: number;
    /** haneokaRelease() 的结果（可能没有 releaseId） */
    releaseId?: string;
    /**
     * 主数据里一共有多少角色（bundle.chars.length）。
     * 「全账号角色评级合计」只有在我们的角色列表覆盖全部角色时才算得准 ——
     * 残缺求和会给出一个偏小的数字（对方会当真实值用），宁可不填。
     */
    knownCharacterCount: number;
}

/**
 * 养成次数（特训 / 觉醒 / 限界突破）转成对方的写法：**1 起数**。
 *
 * 本站模型是 0 起数（未特训 = 0，上限 4），对方（以及游戏原始存档）是 1 起数（未特训 = 1，上限 5）
 * —— 直接用我方数值导出，对方会把每次养成少读一级（例如特训 4 变成 3）。
 * 导入侧（client/src/accountPackage/haneokaJson.ts 的 haneokaCount）做的是相反的 -1，
 * 两边必须成对，`scripts/verify-haneoka-roundtrip.ts` 就是钉这个的。
 */
function toHaneokaCount(training: number): number {
    return training + 1;
}

export function buildHaneokaInventory(input: BuildHaneokaInput): HaneokaInventory {
    const members = uniqueById(input.cards?.members ?? [], row => row[0]).map(
        ([cardId, level, training, awakening, liveSkillLevel, gekisoSkillLevel]): HaneokaInventoryMember => ({
            instanceId: `m${cardId}`,
            cardId,
            level,
            training: toHaneokaCount(training),
            awakening: toHaneokaCount(awakening),
            liveSkillLevel,
            gekisoSkillLevel,
            locked: false,
            excluded: false,
        })
    );

    const snapshots = uniqueById(input.cards?.supports ?? [], row => row[0]).map(
        ([cardId, level, limitBreak]): HaneokaInventorySnapshot => ({
            instanceId: `s${cardId}`,
            cardId,
            level,
            // 对方的「awakening」= 我们的限界突破（见文件头注释）
            awakening: toHaneokaCount(limitBreak),
            locked: false,
            excluded: false,
        })
    );

    const characters = uniqueById(input.cards?.characters ?? [], row => row[0]);
    const characterRanks: Record<string, number> = {};
    for (const [id, rank] of characters) characterRanks[String(id)] = rank;

    const bandItems: Record<string, number> = {};
    for (const [id, level] of uniqueById(input.items?.bandItems ?? [], row => row[0])) {
        bandItems[String(id)] = level;
    }

    // 只有覆盖全部角色时才给合计；否则 null（对方会显示「未填」）
    const coversAll = input.knownCharacterCount > 0 && characters.length >= input.knownCharacterCount;
    const characterTotalRank = coversAll ? characters.reduce((sum, [, rank]) => sum + rank, 0) : null;

    return {
        schema: 'haneoka-team-inventory-v2',
        server: haneokaRegion(input.server),
        ...(input.releaseId ? { releaseId: input.releaseId } : {}),
        members,
        snapshots,
        bandItems,
        characterRanks,
        bandRanks: {},
        playerModifiers: {
            characterTotalRank,
            vipRank: input.tgwCardRank,
            musicMemoryPoints: {},
            characterMemoryPoints: {},
        },
    };
}
