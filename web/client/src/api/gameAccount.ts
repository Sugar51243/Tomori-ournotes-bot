import { http } from './http';
import { downloadText } from '@/utils/download';
import type {
    GameAccountCardsData,
    GameAccountCategory,
    GameAccountItemsData,
    GameAccountSongsData,
    GameAccountSummary,
    ImportChanges,
    ServerKey,
} from '@/types/api';

/**
 * 新建记录的上传体。
 *
 * 两条来源都落到这个形状：存档导入直接把 `AnalyzedAccount` 传进来（多带的 `summary`
 * 等服务端一律忽略、只做本地预览）；编辑器（手动/截图校对/JSON 校对）没有游戏 UID 与成绩，
 * 传空壳。服务端只认这份形状里的字段（services/gameAccountService.ts 逐字段重建）。
 */
export interface GameAccountCreateInput {
    player: {
        name: string;
        uid: string | null;
        packageId: string;
        server: ServerKey;
        masterVersion: string;
        tgwCardRank?: number;
        tgwUncertain?: boolean;
    };
    cards: GameAccountCardsData;
    items: GameAccountItemsData;
    songs: GameAccountSongsData;
    /** 玩家公开 ID（只有带游戏账号 UID 的来源可填，haneoka API 导入会预填） */
    playerId?: string;
    label?: string;
    /** 建档时的公开开关（手动/截图/JSON 来源把 songs 关掉；存档路径不传 = 全公开） */
    visibility?: Partial<Record<GameAccountCategory, boolean>>;
    /**
     * 严格校验（手动/截图/haneoka 的编辑器新建用）：未知卡、重复卡、等级上限、昵称敏感词
     * 都按 PATCH 的规则拒绝。存档导入不传，保持宽松钳位。
     */
    strict?: boolean;
}

/** 游戏账号包导入。上传的是**换算完的结果**, 原始账号包从不离开浏览器。 */
export const gameAccountApi = {
    mine: () => http.get<{ items: GameAccountSummary[]; boundId: number | null }>('/api/game-accounts/mine'),

    // AnalyzedAccount 是具体接口而不是索引签名, 得显式转成 http 的 body 形状
    create: (input: GameAccountCreateInput) =>
        http.post<{ account: GameAccountSummary | null; created: boolean; changes?: ImportChanges }>(
            '/api/game-accounts',
            input as unknown as Record<string, unknown>
        ),

    /** 明细。关掉的类别服务端会直接 404 —— 不是返回空对象 */
    detail: (id: number, category: GameAccountCategory) =>
        http.get<{ account: GameAccountSummary; category: GameAccountCategory; data: unknown }>(
            `/api/game-accounts/${id}`,
            { query: { category } }
        ),

    /**
     * 改记录。小字段（开关/备注/服务器/TGW/ID）与明细（cards/items）共用这一个端点 ——
     * 服务端只在带 cards/items 时才加载主数据做严格校验（组卡器的 TGW 自动保存不受影响）。
     */
    patch: (
        id: number,
        body: {
            visibility?: Partial<Record<GameAccountCategory, boolean>>;
            label?: string;
            server?: ServerKey;
            /** T.G.W CARD 等级 1~21 */
            tgwCardRank?: number;
            /** 玩家公开 ID（1~15 位数字；空串 = 清除） */
            playerId?: string;
            /** 游戏昵称（可空串 = 清除） */
            playerName?: string;
            /** 卡库明细（整表覆盖，严格校验；不传 = 不动） */
            cards?: GameAccountCardsData;
            /** 道具明细（不传 = 不动；只传 bandItems 时一般道具保持原样） */
            items?: Partial<GameAccountItemsData>;
        }
    ) => http.patch<{ account: GameAccountSummary | null; merged?: AccountMergeInfo | null }>(`/api/game-accounts/${id}`, body),

    /** 导出成 haneoka 组队工具可导入的卡库 JSON（仅所有者） */
    exportHaneoka: (id: number) => http.get<HaneokaInventoryPayload>(`/api/game-accounts/${id}/export/haneoka`),

    /** 导出成 StarMoe Box 的本地备份 JSON（`starmoe-{intl|jp}-{profileId}.json`，仅所有者） */
    exportStarmoeBox: (id: number) =>
        http.get<{ fileName: string; saveServer: 'jp' | 'intl'; text: string }>(
            `/api/game-accounts/${id}/export/starmoe-box`
        ),

    /** 本站是否启用了 StarMoe 开放平台云存档导入（含公开的 clientID / 授权页地址） */
    starmoeStatus: () => http.get<StarmoeStatus>('/api/game-accounts/starmoe-status'),

    /**
     * 从 StarMoe 云存档读取一份已授权给本站的存档：服务端凭开放平台 Secret 下载并解压，
     * 返回原始 `_player` JSON 文本；换算仍在浏览器本地完成。
     */
    fetchStarmoeSave: (input: { server: ServerKey; accountId: string }) =>
        http.post<{ text: string; saveServer: 'jp' | 'intl'; accountId: string }>(
            '/api/game-accounts/starmoe-save',
            input as unknown as Record<string, unknown>
        ),

    /**
     * 截图识别：裸流上传**一张** PNG（调用方先用 canvas 重编码），返回逐格观测。
     * 逐张传是为了给每张图独立的进度与状态；客户端从不把原始截图拼成一个大请求。
     */
    recognize: (blob: Blob, opts: { server: ServerKey; kind: 'auto' | 'members' | 'snapshots' }) =>
        http.postRaw<RecognizeResult>('/api/game-accounts/recognize', blob, 'image/png', { query: opts }),

    /** haneoka 的数据版本身份（导出 JSON 里的 releaseId 用）；拿不到时字段为 null */
    haneokaRelease: (server: ServerKey) =>
        http.get<{ server: ServerKey; region: string; releaseId: string | null; sourceId: string | null }>(
            '/api/game-accounts/haneoka-release',
            { query: { server } }
        ),

    /** 生成 bot 绑定码（一次性短时有效；QQ 里用「绑定 <码>」兑换） */
    bindCode: (id: number) =>
        http.post<{ code: string; expiresAt: number }>(`/api/game-accounts/${id}/bind-code`),

    remove: (id: number) => http.del<{ deleted: boolean }>(`/api/game-accounts/${id}`),

    bind: (id: number) =>
        http.post<{ items: GameAccountSummary[]; boundId: number | null }>(`/api/game-accounts/${id}/bind`),

    unbind: () => http.post<{ boundId: null }>('/api/game-accounts/unbind'),

    /** 谱面效率表（与服务器无关，服务端长缓存） */
    chartEfficiency: () => http.get<ChartEfficiencyPayload>('/api/game-accounts/chart-efficiency'),

    /** 逐键计分套件（挑战live「最大出分」用）：计分规则 + 指定挑战曲×难度的逐键谱面（难度缺省 = 四难度全给） */
    liveScoreKit: (musicIds: number[], difficulties: number[] | undefined, server: ServerKey) =>
        http.get<LiveScoreKitPayload>('/api/game-accounts/live-score-kit', {
            query: {
                server,
                musicIds: musicIds.join(','),
                ...(difficulties ? { difficulties: difficulties.join(',') } : {}),
            },
        }),

    /** 当前进行中的活动及其演出报酬；没有活动时 event 为 null */
    eventContext: (server: ServerKey) =>
        http.get<EventContextPayload>('/api/game-accounts/event-context', { query: { server } }),

    /**
     * 精确组卡（ournotes-deck WASM）的运行时描述：上游歌曲数据发布解析后的 deck-data 代理地址、
     * SHA-256 / 大小与实时主数据、缺失谱面 overlay 的地址。服务端 no-store，客户端只在当前页面会话
     * 里保留（带 TTL）。
     */
    exactRuntime: (server: ServerKey) =>
        http.get<ExactDeckRuntimePayload>('/api/game-accounts/deck-runtime', { query: { server } }),
};

/** 精确组卡运行时描述（对应服务端 upstream/deckRuntime.ts） */
export interface ExactDeckRuntimePayload {
    status: 'available';
    line: 'intl' | 'jp';
    server: ServerKey;
    deckData: { url: string; sha256: string; bytes: number };
    masterOverlayUrl: string;
    chartsOverlayUrl: string;
    dataVersion: string | null;
    masterVersion: string | null;
    resolvedAt: number;
    publishedEngine: { model: { name?: string; version?: string; commit: string } | null } | null;
}

/**
 * 改服务器时被合并掉的那条记录（服务端只在真发生合并时才带）。
 *
 * 同一个游戏账号只可能在一个服上，所以改服撞上同账号同服的另一条记录（哪怕是已删除、
 * 界面上看不见的）时，两边会并成一条：被并入的那条消失，本条还空着的设置从它继承。
 */
export interface AccountMergeInfo {
    /** 被并入的那条记录的备注名（没备注就是空串） */
    label: string;
    /** 它原本在哪个服 */
    server: ServerKey;
}

/** 截图识别：单格的识别结果 */
export interface RecognizeObservation {
    /** 相对上传图片的裁剪框 [x, y, w, h] */
    bbox: [number, number, number, number];
    /** 有把握时的卡 id；null = 不确定（看 candidates） */
    cardId: number | null;
    /** 前 3 名候选（score 越高越像） */
    candidates: Array<{ cardId: number; score: number }>;
    fields: { level: { value: number | null; reason?: string } };
}

/** 截图识别接口的返回（逐格观测 + 说明） */
export interface RecognizeResult {
    algorithm: string;
    width: number;
    height: number;
    kind: 'members' | 'snapshots';
    grid: { x0: number; y0: number; pitchX: number; pitchY: number; cols: number; rows: number } | null;
    observations: RecognizeObservation[];
    notes: string[];
}

/**
 * 导出给 haneoka 组队工具的卡库 JSON（`haneoka-team-inventory-v2`）。
 * 形状与对方线上产出一致；字段细节见 web/server/src/services/haneokaExport.ts。
 */
export interface HaneokaInventoryPayload {
    schema: 'haneoka-team-inventory-v2';
    /** 对方的服务器分区（jp / intl），也是导出文件名的来源 */
    server: 'jp' | 'intl';
    releaseId?: string;
    members: Array<{
        instanceId: string;
        cardId: number;
        level: number;
        training: number;
        awakening: number;
        liveSkillLevel: number;
        gekisoSkillLevel: number;
        locked: boolean;
        excluded: boolean;
    }>;
    snapshots: Array<{ instanceId: string; cardId: number; level: number; awakening: number; locked: boolean; excluded: boolean }>;
    bandItems: Record<string, number>;
    characterRanks: Record<string, number>;
    bandRanks: Record<string, number>;
    playerModifiers: Record<string, unknown>;
}

/** 把卡库 JSON 存成本地文件（文件名与 haneoka 自己导出的一致：haneoka-team-box-<区服>.json） */
export function downloadHaneokaJson(payload: HaneokaInventoryPayload): void {
    downloadText(JSON.stringify(payload, null, 2), `haneoka-team-box-${payload.server}.json`);
}

/** StarMoe 开放平台云存档导入的状态（clientID 公开，Secret 不下发） */
export interface StarmoeStatus {
    enabled: boolean;
    clientId: string | null;
    /** 已带 `?invite=<clientId>` 的授权页地址 */
    inviteUrl: string | null;
    guideUrl: string;
    boxDownloadUrl: string;
}

/** 紧凑行：[musicId, 难度, 时长, 物量, 显示等级, 击奏无效, 自由base, 自由weights, 击奏base, 击奏weights, [[评级, 分数线]…]] */
export type ChartEfficiencyRow = [
    number, number, number, number, number, number, number, number[], number, number[], Array<[number, number]>,
];

export interface ChartEfficiencyPayload {
    power: number;
    overheadMs: number;
    difficulties: string[];
    charts: ChartEfficiencyRow[];
}

/** 技能效果行（MasterLiveSkillEffect / MasterSupportSkillEffect 的同形裁剪） */
export interface LiveSkillEffectRow {
    level: number;
    /** skillEffectType：2000 普通加分 / 2004 判定专属加分 / 15000 时长延长 / … */
    type: number;
    value: number;
    /** 效果时长（秒；上游 activationTimeSecond） */
    seconds: number;
    conditionGroup: number;
    triggerGroup: number;
    cumulativeId: number;
    targetIds: number[];
}

/** 技能目标选择器（MasterSkillTarget） */
export interface LiveTargetRow {
    bandId: number;
    characterId: number;
    cardType: number;
    tagId: number;
    /** 判定类目标（2004 的效果打在哪些判定上）：1 Miss … 6 Just；-1 = 非判定目标 */
    judgement: number;
    liveMusicType: number;
    gekisouMissionType: number;
    liveSkillCategories: number[];
    gekisouSkillCategories: number[];
}

/** 技能条件（MasterSkillCondition） */
export interface LiveConditionRow {
    type: number;
    targetIds: number[];
    values: number[];
    positive: boolean;
}

/** 累计型条件的计数规则（MasterSkillCumulativeCondition） */
export interface LiveCumulativeRow {
    type: number;
    targetIds: number[];
    cap: number;
}

/**
 * 逐键计分规则（服务端从 master 表裁出来的常数与技能目录）。
 *
 * 口径 = 游戏客户端的单人 live 计分（对照 haneoka 参考实现 engine/master.ts 的适配表名）：
 * adjustment / life_base 来自 MasterLiveSettings，音符权重 MasterLiveNoteParameter，
 * 判定权重 MasterLiveJudgementParameter，combo 表 MasterLiveComboScoreBonus。
 */
export interface LiveScoreRules {
    /** 上游版本标记 */
    v: string;
    /** 音符分调整系数（note_score_adjustment_factor） */
    adjustment: number;
    /** 满血基准（life_base；本模式恒满血，只用它判 LIFE 条件） */
    lifeBase: number;
    /** op → 权重百分数（100 = 满权重，120 等 combo 音符是 10） */
    notePercent: Record<string, number>;
    /** scoreType（1 Just … 6 Miss）→ 判定百分数（本模式用 2 = PERFECT = 100） */
    judgePercent: Record<string, number>;
    /** [需要的 combo 数, 累计加成系数]，升序（type 0） */
    combo: Array<[number, number]>;
    liveSkills: Record<string, LiveSkillEffectRow[]>;
    supportSkills: Record<string, LiveSkillEffectRow[]>;
    /** 队长技能效果行（扩展口径要用累计条件 id；bundle 里的行没有这个字段） */
    leaderSkills: Record<string, LiveSkillEffectRow[]>;
    /** 留影卡 id → [支援技能1, 支援技能2]（bundle 里没有，MasterSupportCard） */
    supportSkillIds: Record<string, [number, number]>;
    /** 成员卡 id → 激奏技能 id（扩展目标匹配用） */
    gekisouSkillIds: Record<string, number>;
    liveSkillCategories: Record<string, number[]>;
    gekisouSkillCategories: Record<string, number[]>;
    gekisouMissionTypes: Record<string, number>;
    targets: Record<string, LiveTargetRow>;
    conditions: Record<string, LiveConditionRow>;
    /** 条件组 → 组内各「AND 集合」（外层 OR、内层 AND，与 MasterSkillConditionSet 的多行同组一致） */
    conditionSets: Record<string, number[][]>;
    cumulative: Record<string, LiveCumulativeRow>;
}

/** 一张谱面的逐键数据（judged 音符按谱面顺序） */
export interface LiveChartData {
    /** 五个技能发动时刻（谱面 skill[] 的 timeMs） */
    skillTimesMs: number[];
    /** judged 音符 `[timeMs, op]`（含 combo 音符；未判定的音符已剔除） */
    notes: Array<[number, number]>;
    /** 定数（MasterLiveMusicScore.musicScoreLevel，等级系数用） */
    playLevel: number;
}

/** 逐键计分套件：规则 + 本次请求的挑战曲谱面（键 `<musicId>|<难度下标>`，只含请求时指定的难度） */
export interface LiveScoreKitPayload {
    v: string;
    rules: LiveScoreRules;
    charts: Record<string, LiveChartData>;
}

export interface EventRewardRow {
    scoreRank: number;
    points: number;
    requiredScore?: number;
    items: Array<{ kind: string; name: string; imagePath: string; count: number }>;
}

/** 没有进行中的活动时服务端回 `{ event: null }`，前端据此把活动模式置灰 */
export type EventContextPayload =
    | { event: null }
    | {
          server: ServerKey;
          eventId: number;
          eventName: string;
          liveRewards: EventRewardRow[];
          challengeRewards: EventRewardRow[];
          /** 活动加成涉及的乐队（自由live 的「活动乐队曲目」榜用）；旧服务端可能没有，消费侧按 ?? [] */
          bonusBandIds?: number[];
          /** 活动挑战曲池（挑战live 只能用这几首）；旧服务端可能没有，消费侧按 ?? [] */
          challengeMusicIds?: number[];
          /** 活动种类：1=挑战live、2=试炼live；旧服务端可能没有 */
          eventType?: number;
          /** 试炼曲池（试炼活动没有挑战曲，最大出分改用它）；旧服务端可能没有，消费侧按 ?? [] */
          trialMusicIds?: number[];
      };

export function hasRunningEvent(p: EventContextPayload | null | undefined): p is Extract<EventContextPayload, { eventId: number }> {
    return !!p && 'eventId' in p && typeof p.eventId === 'number';
}
