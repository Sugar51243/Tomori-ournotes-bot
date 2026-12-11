/**
 * 允许代理到 bot 的端点白名单, 同时也是查询台功能列表的**唯一数据源**。
 *
 * 这是安全边界: 路由**不接受用户传入的路径**, 只能传这里的 key。
 * 否则等于给公网开了一个打 bot 内网(以及 bot 能访问的上游)的转发器。
 *
 * 每个端点的说明、参数、分类都写在这里, 前端直接渲染 ——
 * 之前这些信息在前后端各存了一份(客户端的 OPTION_LABELS / optionChoices),
 * 加个参数要改两处, 迟早对不上。
 */
import { normalizeServer, type Server } from '../constants';

export type BotEndpointKind = 'image' | 'json';

/** 查询台里功能的分组, 决定选择器怎么排版 */
export type BotGroup = 'song' | 'card' | 'character' | 'event' | 'other';

export const GROUP_LABELS: Record<BotGroup, string> = {
    song: '歌曲与谱面',
    card: '卡片',
    character: '角色与乐团',
    event: '活动与卡池',
    other: '其他',
};

export interface BotOptionChoice {
    value: string;
    label: string;
}

/** 一个可选参数的说明。前端据此渲染成下拉框或输入框, 不需要自己猜类型 */
export interface BotOption {
    key: string;
    label: string;
    type: 'select' | 'number' | 'text' | 'bool';
    choices?: BotOptionChoice[];
    placeholder?: string;
    hint?: string;
}

export interface BotEndpoint {
    path: string;
    method: 'POST' | 'GET';
    /**
     * 主文本框（查询内容大框）的内容应作为该参数发给 bot ——
     * 这些端点的 bot API 不吃 text 兜底（如账号查询只认 playerId）。
     */
    textParam?: string;
    kind: BotEndpointKind;
    label: string;
    /** 是否出现在查询台的功能选择器里 */
    chat?: boolean;
    group?: BotGroup;
    /** 一句话说明这个功能接受什么样的输入 */
    desc?: string;
    options?: BotOption[];
}

const DIFFICULTY: BotOption = {
    key: 'difficultyId',
    label: '难度',
    type: 'select',
    choices: [
        { value: '0', label: 'EASY' },
        { value: '1', label: 'NORMAL' },
        { value: '2', label: 'HARD' },
        { value: '3', label: 'EXPERT' },
    ],
};

const MIRROR: BotOption = { key: 'mirror', label: '镜像谱面', type: 'bool' };

const NOTE_SPEED: BotOption = {
    key: 'noteSpeed',
    label: '预览流速',
    type: 'number',
    placeholder: '7.5',
    hint: '1.00 ~ 12.00，默认 7.50',
};

const CARD_TYPE: BotOption = {
    key: 'cardType',
    label: '卡片种类',
    type: 'select',
    choices: [
        { value: 'auto', label: '自动（先角色卡后支援卡）' },
        { value: 'member', label: '仅角色卡' },
        { value: 'support', label: '仅支援卡' },
    ],
};

const RANK: BotOption = {
    key: 'rank',
    label: '榜线档位',
    type: 'select',
    choices: [10, 100, 1000, 5000, 10000].map(v => ({ value: String(v), label: `第 ${v} 名附近` })),
    hint: '取「到该名次为止的 10 名」',
};

export const BOT_ENDPOINTS = {
    // ---------- 返回 JSON 的 ----------
    fuzzySearch: {
        path: '/fuzzySearch',
        method: 'POST',
        kind: 'json',
        label: '模糊搜索',
        desc: '只返回匹配到的 ID 列表，不渲染任何内容',
    },
    songChartData: {
        path: '/songChartData',
        method: 'POST',
        kind: 'json',
        label: '谱面数据',
        chat: true,
        group: 'song',
        desc: '返回谱面的结构化数据而不是图片，可以复制去做别的分析',
        options: [
            DIFFICULTY,
            MIRROR,
            {
                key: 'format',
                label: '返回内容',
                type: 'select',
                choices: [
                    { value: 'simple', label: '简化后（默认）' },
                    { value: 'both', label: '简化 + 原始' },
                    { value: 'raw', label: '仅原始' },
                ],
            },
        ],
    },
    health: { path: '/health', method: 'GET', kind: 'json', label: '服务状态', desc: '查看后端服务是否正常' },

    // ---------- 歌曲 ----------
    searchSong: {
        path: '/searchSong',
        method: 'POST',
        kind: 'image',
        label: '查歌',
        chat: true,
        group: 'song',
        desc: '输入歌名、乐团名、角色名或活动名都可以搜；输入纯数字则按歌曲 ID 精确查询',
        options: [
            {
                key: 'singleDraw',
                label: '唯一命中时',
                type: 'select',
                choices: [
                    { value: 'detail', label: '出歌曲详情（默认）' },
                    { value: 'chart', label: '直接出谱面图' },
                ],
            },
            DIFFICULTY,
            MIRROR,
            NOTE_SPEED,
        ],
    },
    songChart: {
        path: '/songChart',
        method: 'POST',
        kind: 'image',
        label: '谱面图',
        chat: true,
        group: 'song',
        desc: '和「查歌」的搜索方式一样，但唯一命中时直接出谱面预览图',
        options: [DIFFICULTY, MIRROR, NOTE_SPEED],
    },
    songRandom: {
        path: '/songRandom',
        method: 'POST',
        kind: 'image',
        label: '随机歌曲',
        chat: true,
        group: 'song',
        desc: '从全部歌曲里随机一首；也可以先输入筛选条件缩小范围，留空则完全随机',
    },
    songRanking: {
        path: '/songRanking',
        method: 'POST',
        kind: 'image',
        label: '歌曲排行',
        chat: true,
        group: 'song',
        desc: '某首歌在该服的排行榜前十。需要能唯一定位到一首歌，建议直接填歌曲 ID',
    },
    songMeta: {
        path: '/songMeta',
        method: 'POST',
        kind: 'image',
        label: '歌曲效率排行',
        chat: true,
        group: 'song',
        desc: '击奏 live 与自由 live 各自效率最高的谱面排行，不需要输入内容',
    },

    // ---------- 卡片 ----------
    searchCard: {
        path: '/searchCard',
        method: 'POST',
        kind: 'image',
        label: '查卡',
        chat: true,
        group: 'card',
        desc: '输入角色名、乐团名、活动名或卡池名搜索；纯数字按卡片 ID 直查',
        options: [CARD_TYPE],
    },
    searchMemberCard: {
        path: '/searchMemberCard',
        method: 'POST',
        kind: 'image',
        label: '查角色卡',
        chat: true,
        group: 'card',
        desc: '同上，但只在角色卡里找',
    },
    searchSupportCard: {
        path: '/searchSupportCard',
        method: 'POST',
        kind: 'image',
        label: '查支援卡',
        chat: true,
        group: 'card',
        desc: '同上，但只在支援卡里找',
    },
    getCardIllustration: {
        path: '/getCardIllustration',
        method: 'POST',
        kind: 'image',
        label: '卡片原图',
        chat: true,
        group: 'card',
        desc: '只接受数字 ID，返回未经排版的卡面原图。角色卡与支援卡的 ID 空间重叠，需要时用下面的参数区分',
        options: [CARD_TYPE],
    },

    // ---------- 角色与乐团 ----------
    searchCharacter: {
        path: '/searchCharacter',
        method: 'POST',
        kind: 'image',
        label: '查角色',
        chat: true,
        group: 'character',
        desc: '输入角色名、乐团名或活动名搜索；纯数字按角色 ID 直查',
    },
    searchBand: {
        path: '/searchBand',
        method: 'POST',
        kind: 'image',
        label: '查乐团',
        chat: true,
        group: 'character',
        desc: '输入乐团名搜索，也可以输入角色名反查所属乐团',
    },

    // ---------- 活动与卡池 ----------
    searchEvent: {
        path: '/searchEvent',
        method: 'POST',
        kind: 'image',
        label: '查活动',
        chat: true,
        group: 'event',
        desc: '输入活动名、乐团名或角色名搜索；「进行中」这类状态词也能识别',
    },
    eventSongRanking: {
        path: '/eventSongRanking',
        method: 'POST',
        kind: 'image',
        label: '活动歌榜',
        chat: true,
        group: 'event',
        desc: '某个活动里各首乐曲的榜单。留空则查该服当前开放的活动',
        options: [RANK],
    },
    eventRecommend: {
        path: '/eventRecommend',
        method: 'POST',
        kind: 'image',
        label: '活动推荐曲',
        chat: true,
        group: 'event',
        desc: '按目标评级（SS/S/A/B）分段，推荐综合力要求最低的曲子。留空则查当前活动',
    },
    cutoffAll: {
        path: '/cutoffAll',
        method: 'POST',
        kind: 'image',
        label: '活动榜线',
        chat: true,
        group: 'event',
        desc: '各档位分数线随时间变化的折线图。想看可交互的版本请去「榜线」页',
        options: [RANK],
    },
    searchGacha: {
        path: '/searchGacha',
        method: 'POST',
        kind: 'image',
        label: '查卡池',
        chat: true,
        group: 'event',
        desc: '输入卡池名、卡片名、角色名或活动名搜索；纯数字按卡池 ID 直查',
    },
    gachaSimulate: {
        path: '/gachaSimulate',
        method: 'POST',
        kind: 'image',
        label: '抽卡模拟',
        chat: true,
        group: 'event',
        desc: '按真实概率模拟抽卡（含 UP 权重、十连保底）。留空则用当前开放的卡池',
        options: [
            { key: 'times', label: '抽卡次数', type: 'number', placeholder: '10', hint: '默认 10，上限 10000' },
        ],
    },

    // ---------- 其他 ----------
    searchPlayer: {
        path: '/searchPlayer',
        method: 'POST',
        kind: 'image',
        label: '账号查询',
        chat: true,
        group: 'other',
        desc: '在查询内容里直接输入玩家 ID（纯数字，可带「id」前缀）。日服没有 ID 前缀规则，必须在上面的服务器里显式选「日服」',
        // bot 的 /searchPlayer 只认 playerId 字段(不接受 text 兜底): 把主文本框的内容映射过去
        textParam: 'playerId',
    },
    getStampImage: {
        path: '/getStampImage',
        method: 'POST',
        kind: 'image',
        label: '贴纸',
        chat: true,
        group: 'other',
        desc: '输入贴纸名、角色名或乐团名搜索；纯数字则直接出贴纸原图',
        options: [
            {
                key: 'stampType',
                label: '关键词范围',
                type: 'select',
                choices: [
                    { value: 'all', label: '都认（默认）' },
                    { value: 'character', label: '只认角色名' },
                    { value: 'band', label: '只认乐团名' },
                ],
            },
        ],
    },
    // ---------- 组卡器专用的数据端点（不给查询台用，所以没有 chat/group）----------
    chartEfficiency: {
        path: '/chartEfficiency',
        method: 'POST',
        kind: 'json',
        label: '谱面效率表',
        desc: '组卡器用：每张谱面的时长/物量/评级门槛与得分模型系数',
    },
    eventDeckContext: {
        path: '/eventDeckContext',
        method: 'POST',
        kind: 'json',
        label: '当前活动报酬',
        desc: '组卡器用：当前进行中的活动、各得分评级的活动点数与掉落（演出/挑战两套），以及活动加成乐队与挑战曲池',
    },

    announcements: {
        path: '/announcements',
        method: 'POST',
        kind: 'image',
        label: '游戏公告',
        chat: true,
        group: 'other',
        desc: '不填则出公告列表图；填了公告 ID 则出那一条的详情图',
        options: [{ key: 'id', label: '公告 ID', type: 'text', placeholder: '留空看列表' }],
    },
} as const satisfies Record<string, BotEndpoint>;

export type BotEndpointKey = keyof typeof BOT_ENDPOINTS;

export function isBotEndpointKey(v: unknown): v is BotEndpointKey {
    return typeof v === 'string' && Object.prototype.hasOwnProperty.call(BOT_ENDPOINTS, v);
}

export interface ChatFunctionView {
    key: string;
    label: string;
    kind: BotEndpointKind | 'auto';
    group: BotGroup;
    desc: string;
    options: readonly BotOption[];
}

/** 查询台的功能列表(不含 auto —— 那一个由前端单独放在最前面) */
export const CHAT_FUNCTIONS: ChatFunctionView[] = (Object.keys(BOT_ENDPOINTS) as BotEndpointKey[])
    .filter(k => (BOT_ENDPOINTS[k] as BotEndpoint).chat)
    .map(k => {
        const ep = BOT_ENDPOINTS[k] as BotEndpoint;
        return {
            key: k,
            label: ep.label,
            kind: ep.kind,
            group: ep.group ?? 'other',
            desc: ep.desc ?? '',
            options: ep.options ?? [],
        };
    });

export interface ChatQueryInput {
    /** 查询文本; 随机歌曲/歌曲效率排行这类可以空着 */
    text?: string;
    server?: Server;
    options?: Record<string, unknown>;
}

/**
 * 玩家 ID 文本清洗: 去首尾空白与「id」前缀 —— 大输入框里的人话("ID: 25857083887")。
 * 清完仍须过 bot 的 1~19 位纯数字校验(调用方负责先给出友好提示)。
 */
export function playerIdFromText(raw: string): string {
    return raw.trim().replace(/^id[\s:：]*/i, '').trim();
}

/**
 * 把查询台的统一输入翻译成 bot 端点认识的请求体。
 * 查询输入默认走 `text` 字段 —— bot 的实体端点都接受它(纯数字按 ID 直查, 其余走模糊搜索);
 * 声明了 `textParam` 的端点(如账号查询只认 playerId)则把**同一个大输入框**的内容映射到那个参数。
 *
 * 可选参数**只认该端点在 BOT_ENDPOINTS 里声明过的那些**, 没声明的直接丢弃:
 * 用户传什么都会进请求体的话, 等于把 bot 的参数校验当成唯一防线。
 */
export function buildBotBody(fn: BotEndpointKey, input: ChatQueryInput): Record<string, unknown> {
    const body: Record<string, unknown> = {};
    const server = normalizeServer(input.server);
    if (server) body.displayedServerList = server;

    const endpoint = BOT_ENDPOINTS[fn] as BotEndpoint;
    if (input.text) {
        if (endpoint.textParam === 'playerId') body.playerId = playerIdFromText(input.text);
        else if (endpoint.textParam) body[endpoint.textParam] = input.text.trim();
        else body.text = input.text;
    }

    const declared = (endpoint.options ?? []) as readonly BotOption[];
    const raw = input.options ?? {};

    for (const option of declared) {
        const value = raw[option.key];
        if (value === undefined || value === null || value === '') continue;

        switch (option.type) {
            case 'bool':
                body[option.key] = value === true || value === 'true' || value === 1 || value === '1';
                break;
            case 'number': {
                const n = Number(value);
                if (Number.isFinite(n)) body[option.key] = n;
                break;
            }
            case 'select': {
                // 只接受声明过的取值; 空字符串代表"用默认"
                const text = String(value);
                if (option.choices?.some(c => c.value === text)) body[option.key] = text;
                break;
            }
            default:
                body[option.key] = String(value).slice(0, 64);
        }
    }

    return body;
}
