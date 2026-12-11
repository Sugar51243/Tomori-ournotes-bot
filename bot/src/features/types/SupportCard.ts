import { SupportCardRow, ItemRow } from './MasterData';
import { regionFor } from '../../db/adapter';
import { supportCardThumbUrl, supportCardFullUrl, itemIconUrl } from '../../upstream/adapter';
import { rarityNames, attributeName } from './Card';
import { getSkills, getMaxLevel, SkillInfo } from '../../db/adapter';
import { config } from '../../config';
import { Server, defaultServer } from './Server';

/** 支援卡领域模型: init() 从该服 master 表装载信息 */
export class SupportCard {
    supportCardId: number;
    /** 该实体由哪个区域渲染(文本/素材来源); 默认主服, 由调用方在 init() 前指定 */
    server: Server = defaultServer();
    isExist = false;
    row?: SupportCardRow;
    /**
     * 卡片名(标题)。注意上游字段口径:
     * MasterSupportCard.nameTextID 是**角色名**, descriptionTextID 存的其实是
     * `SupportSubtitle_*`(支援卡的卡片名), 所以这里取 descriptionTextID。
     */
    cardName = '';
    /**
     * 角色名称(卡片副标题)。直接取上游 nameTextID —— 支援卡可以关联多个角色,
     * nameTextID 已经是游戏里显示的合成名(如「燈＆愛音」「MyGO!!!!!」「高松燈」)。
     */
    characterName = '';
    rarity = 0;
    assetId = 0;
    cardType = 0;
    attribute = '';
    characterIds: number[] = [];
    /** 关联角色的逐个名字(搜索/子串回退用; 展示用上面的 characterName) */
    characterNames: string[] = [];
    /** 关联角色归属的乐队 id(用于背景图) */
    bandId = 0;
    performancePowerMax = 0;
    technicPowerMax = 0;
    visualPowerMax = 0;
    startAt = '';
    /** 留影日记(上游 diaryTextID), 卡片详情里的简介段 */
    diary = '';
    maxLevel?: number;
    /** 支援技能 / 击奏支援技能(按最高等级套值) */
    skills: SkillInfo[] = [];

    constructor(supportCardId: number) {
        this.supportCardId = supportCardId;
    }

    async init(): Promise<void> {
        const { store, t } = regionFor(this.server);
        this.row = await store.supportCardById(this.supportCardId);
        if (!this.row) return;
        this.isExist = true;
        // nameTextID = 角色名; descriptionTextID = SupportSubtitle_*(卡片名)
        this.cardName = await t(this.row.descriptionTextID);
        this.characterName = await t(this.row.nameTextID);
        this.rarity = this.row.rarity;
        this.assetId = this.row.assetID;
        this.cardType = this.row.cardType;
        this.attribute = await attributeName(this.server, this.row.cardType);
        this.characterIds = this.row.characterIDs ?? [];
        for (const cid of this.characterIds) {
            const ch = await store.characterById(cid);
            if (!ch) continue;
            this.characterNames.push(await t(ch.nameTextID));
            if (!this.bandId && ch.bandID) this.bandId = ch.bandID;
        }
        this.performancePowerMax = Number(this.row.performancePowerMax ?? 0);
        this.technicPowerMax = Number(this.row.technicPowerMax ?? 0);
        this.visualPowerMax = Number(this.row.visualPowerMax ?? 0);
        this.startAt = String(this.row.startAt ?? '');
        const diaryId = String(this.row.diaryTextID ?? '');
        this.diary = diaryId ? await t(diaryId) : '';
        this.maxLevel = await getMaxLevel(this.server, 'MasterSupportCardLevel', this.row.supportCardLevelGroup ?? 0).catch(() => undefined);
        this.skills = await getSkills(this.server, [
            ['support', this.row.supportSkillId01, '支援技能'],
            ['support', this.row.supportSkillId02, '支援技能'],
            ['support', this.row.gekisouSupportSkillId01, '击奏支援技能'],
            ['support', this.row.gekisouSupportSkillId02, '击奏支援技能']
        ]).catch(() => []);
    }

    totalPower(): number {
        return this.performancePowerMax + this.technicPowerMax + this.visualPowerMax;
    }

    thumbUrl(): string {
        return supportCardThumbUrl(this.server, this.assetId);
    }

    fullUrl(): string {
        return supportCardFullUrl(this.server, this.assetId);
    }

    rarityLabel(): string {
        return rarityNames[this.rarity] ?? `${this.rarity}★`;
    }

    /** 供 match() 使用的模糊搜索目标(键名与 index 中注册的类型对应) */
    fuzzyTarget(): Record<string, unknown> {
        return {
            supportCardId: this.supportCardId,
            cardName: this.cardName,
            // 展示用合成名 + 逐个角色名都参与子串回退/死词剔除
            characterName: this.characterName,
            characterNames: this.characterNames,
            // 兼按角色/乐团分类命中(留影可关联多个角色)
            characterId: this.characterIds,
            bandId: this.bandId,
            // 卡片属性(索引把「绯红/绀碧/…」解析成 cardType 的 1..5, 与成员卡同一套编号)
            cardType: this.cardType,
            attribute: this.attribute,
            // 稀有度(索引把 r/sr/ssr/ex 与 4星/★4 解析成 cardRarity, 精确匹配)
            cardRarity: this.rarity,
            rarityLabel: this.rarityLabel()
        };
    }
}

/** 道具模型(支援卡详情里的奖励道具条目) */
export class Item {
    itemId: number;
    /** 该实体由哪个区域渲染(文本/素材来源); 默认主服, 由调用方在 init() 前指定 */
    server: Server = defaultServer();
    isExist = false;
    row?: ItemRow;
    itemName = '';
    imagePath = '';

    constructor(itemId: number) {
        this.itemId = itemId;
    }

    async init(): Promise<void> {
        const { store, t } = regionFor(this.server);
        this.row = await store.itemById(this.itemId);
        if (!this.row) return;
        this.isExist = true;
        this.itemName = await t(this.row.nameTextId);
        this.imagePath = this.row.imagePath;
    }

    iconUrl(): string {
        return itemIconUrl(this.server, this.imagePath);
    }
}
