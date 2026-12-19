/**
 * 谱面数据结构 —— **上游原数据格式，不做任何转换**。
 * 服务端存的是它、对外 API 吐的是它、编辑器编辑的也是它。
 * 字段含义与 bot 的 src/features/types/Chart.ts 一致，改动时两边要一起看。
 */
import type { Role } from '@/types/api';

export const CHART_FORMAT = 'nnnotes.live-score/1';

export const CHART_DIFFICULTIES = ['easy', 'normal', 'hard', 'expert'] as const;
export type ChartDifficulty = (typeof CHART_DIFFICULTIES)[number];

export const DIFFICULTY_LABELS: Record<ChartDifficulty, string> = {
    easy: 'EASY',
    normal: 'NORMAL',
    hard: 'HARD',
    expert: 'EXPERT',
};

export interface RawNote {
    id: number;
    /** 操作码；opName 是它的可读形式 */
    op: number;
    opName: string;
    timeMs: number;
    /** 音乐坐标：tick = bar * rhythmicUnit + rhythm（4/4 时 rhythmicUnit = 1920） */
    bar: number;
    rhythm: number;
    rhythmicUnit: number;
    barProgress: number;
    /**
     * 位置是**闭区间的轨道范围**：宽度 = laneEndFloat - laneStartFloat + 1。
     * 可以是小数（滑条中点），实测会出现 12.5 这种值。
     */
    laneStartFloat: number;
    laneEndFloat: number;
    laneStart: number;
    laneEnd: number;
    width: number;
    direction?: 'Normal' | 'Left' | 'Right';
    critical?: boolean;
    /** 属于哪些滑条线 */
    lineIds?: number[];
    /** 滑条头尾配对 */
    pairNoteId?: number;
    /** 是否判定音符（Hidden/Guide 辅助点不判定） */
    judgement?: boolean;
    /** 注意：false 不代表不渲染（op101 是反例） */
    visible?: boolean;
    fever?: number | null;
    tick?: number;
    // ---- 官方谱里存在、编辑器"全属性"面板要露出来的字段 ----
    flick?: boolean;
    slideAlong?: boolean;
    alpha?: string;
    /** 素材索引，语义未知：新音符一律从同 op 的既有音符克隆，绝不凭空造 */
    src?: number[];
    judgementType?: string;
    judgementAreaOffset?: string;
    /** 滑条：该音符在所属线里的下标 / Combo 的首尾节点 */
    lineIndices?: number[];
    lineBeginId?: number;
    lineEndId?: number;
    /** 派生镜像字段（保存时由服务端/编辑器统一重算） */
    laneIndexFloat?: number;
    laneIndex?: number;
    laneWidth?: number;
    widthFloat?: number;
    lineEase?: string;
    lineEaseR?: string;
    [key: string]: unknown;
}

/**
 * 操作码表(与服务端 chartService.CHART_OPS 保持一致)。
 * `name` 是游戏原格式里的英文名(**存库/导出用**, 不能改);
 * `label` 是界面上给玩家看的中文名; `hint` 是一句话说明(悬停提示)。
 * `group` 决定工具栏的分组显示。
 */
export interface ChartOp {
    op: number;
    name: string;
    label: string;
    hint: string;
    group: '判定' | '长条' | '连线' | '轨迹' | '辅助' | '路径';
    shape: 'note' | 'combo';
}

/**
 * 操作码表（编辑器 UI 的**唯一命名来源** —— 面板、画笔、提示都读这里）。
 *
 * 用词约定：
 *  - **单键 / 划键**：两种判定键（原来的"单点 / 滑动"）
 *  - **长条**：滑条线本体（原来的"滑条"），其节点叫 长条头 / 长条中继 / 长条尾
 *  - **连线**：长条节点的"轨迹形态"（原官方名 Trace，曾被叫作"轨迹"）
 *  - **轨迹**：不判定的装饰线（原官方名 Guide，曾被叫作"引导"），节点叫 轨迹头 / 轨迹尾
 */
export const CHART_OPS: ChartOp[] = [
    { op: 1, name: 'Normal', label: '单键', hint: '普通判定键，点一下就行', group: '判定', shape: 'note' },
    { op: 40, name: 'Flick', label: '划键', hint: '判定键，需要往箭头方向划', group: '判定', shape: 'note' },
    { op: 20, name: 'SlideBegin', label: '长条头', hint: '长条的起点，判定键', group: '长条', shape: 'note' },
    { op: 41, name: 'SlideBeginFlick', label: '长条头·划', hint: '带划动的长条起点', group: '长条', shape: 'note' },
    { op: 21, name: 'SlideConnection', label: '长条中继', hint: '长条中途的可见连接点', group: '长条', shape: 'note' },
    { op: 22, name: 'SlideEnd', label: '长条尾', hint: '长条的终点，判定键', group: '长条', shape: 'note' },
    { op: 42, name: 'SlideEndFlick', label: '长条尾·划', hint: '带划动的长条终点', group: '长条', shape: 'note' },
    { op: 60, name: 'Trace', label: '连线点', hint: '只有连线形态的点（判定但不画键）', group: '连线', shape: 'note' },
    { op: 61, name: 'SlideBeginTrace', label: '长条头·连线', hint: '长条起点的连线形态', group: '连线', shape: 'note' },
    { op: 62, name: 'SlideEndTrace', label: '长条尾·连线', hint: '长条终点的连线形态', group: '连线', shape: 'note' },
    { op: 63, name: 'SlideConnectionTrace', label: '长条中继·连线', hint: '长条中继的连线形态（轨迹线的中继也用它）', group: '连线', shape: 'note' },
    { op: 122, name: 'Hidden', label: '辅助点', hint: '不判定的隐藏顶点，用来掰弯长条路径', group: '辅助', shape: 'note' },
    { op: 80, name: 'HiddenSlideBegin', label: '隐藏头', hint: '隐藏的长条起点（官方谱里很少）', group: '辅助', shape: 'note' },
    { op: 82, name: 'HiddenSlideEnd', label: '隐藏尾', hint: '隐藏的长条终点', group: '辅助', shape: 'note' },
    { op: 100, name: 'GuideBegin', label: '轨迹头', hint: '不判定的轨迹起点（官方谱里很稀有）', group: '轨迹', shape: 'note' },
    { op: 101, name: 'GuideBeginNormal', label: '轨迹单键', hint: '轨迹起点的一种：判定但不显示（官方谱里很少）', group: '轨迹', shape: 'note' },
    { op: 102, name: 'GuideBeginFlick', label: '轨迹头·划', hint: '带划动的轨迹起点：判定但不显示', group: '轨迹', shape: 'note' },
    { op: 103, name: 'GuideEnd', label: '轨迹尾', hint: '不判定的轨迹终点', group: '轨迹', shape: 'note' },
    { op: 104, name: 'GuideBeginTrace', label: '轨迹头·连线', hint: '轨迹起点的连线形态', group: '轨迹', shape: 'note' },
    { op: 105, name: 'GuideEndTrace', label: '轨迹尾·连线', hint: '轨迹终点的连线形态', group: '轨迹', shape: 'note' },
    { op: 120, name: 'Combo', label: '路径点', hint: '长条路径插值点：计连击但不画判定', group: '路径', shape: 'combo' },
    { op: 121, name: 'ComboSkip', label: '跳过点', hint: '路径点的一种，跳过该处的连击', group: '路径', shape: 'combo' },
];

/**
 * 每种操作码的**引擎字段模板** —— 从官方谱面里逐 op 抽出来的真实值。
 *
 * 为什么必须有：播放器（以及游戏本体）会直接读 `lineEase` 这类字段，缺一个就整个谱面报错
 * （实测：`note 1: lineEase undefined`）。空白底稿没有可克隆的音符，所以新建音符时
 * 用这份模板打底，再把位置/轨道覆盖上去。
 */
export const OP_ENGINE_FIELDS: Record<number, Record<string, unknown>> = {
    1: { critical: false, direction: 'Normal', slideAlong: false, lineEase: 'Linear', lineEaseR: 'Linear', fever: null, judgement: true, flick: false, judgementType: 'Normal', judgementAreaOffset: 'Default', visible: true, alpha: 'none' },
    20: { critical: false, direction: 'Normal', slideAlong: false, lineEase: 'Linear', lineEaseR: 'Linear', fever: null, judgement: true, flick: false, judgementType: 'SlideBegin', judgementAreaOffset: 'SlideBegin', visible: true, alpha: 'none' },
    21: { critical: false, direction: 'Normal', slideAlong: true, lineEase: 'Linear', lineEaseR: 'Linear', fever: null, judgement: true, flick: false, judgementType: 'Trace', judgementAreaOffset: 'Slide', visible: true, alpha: 'none' },
    22: { critical: false, direction: 'Normal', slideAlong: false, lineEase: 'Linear', lineEaseR: 'Linear', fever: null, judgement: true, flick: false, judgementType: 'SlideEnd', judgementAreaOffset: 'SlideEnd', visible: true, alpha: 'none' },
    40: { critical: false, direction: 'Normal', slideAlong: false, lineEase: 'Linear', lineEaseR: 'Linear', fever: null, judgement: true, flick: true, judgementType: 'Flick', judgementAreaOffset: 'Flick', visible: true, alpha: 'none' },
    41: { critical: false, direction: 'Normal', slideAlong: false, lineEase: 'Linear', lineEaseR: 'Linear', fever: null, judgement: true, flick: true, judgementType: 'Flick', judgementAreaOffset: 'Flick', visible: true, alpha: 'none' },
    42: { critical: false, direction: 'Normal', slideAlong: false, lineEase: 'Linear', lineEaseR: 'Linear', fever: null, judgement: true, flick: true, judgementType: 'Flick', judgementAreaOffset: 'Flick', visible: true, alpha: 'none' },
    60: { critical: false, direction: 'Normal', slideAlong: false, lineEase: 'Linear', lineEaseR: 'Linear', fever: null, judgement: true, flick: false, judgementType: 'Trace', judgementAreaOffset: 'Trace', visible: true, alpha: 'none' },
    61: { critical: false, direction: 'Normal', slideAlong: false, lineEase: 'Linear', lineEaseR: 'Linear', fever: null, judgement: true, flick: false, judgementType: 'Trace', judgementAreaOffset: 'Trace', visible: true, alpha: 'none' },
    62: { critical: false, direction: 'Normal', slideAlong: false, lineEase: 'Linear', lineEaseR: 'Linear', fever: null, judgement: true, flick: false, judgementType: 'SlideEndTrace', judgementAreaOffset: 'Trace', visible: true, alpha: 'none' },
    63: { critical: false, direction: 'Normal', slideAlong: true, lineEase: 'Linear', lineEaseR: 'Linear', fever: null, judgement: true, flick: false, judgementType: 'Trace', judgementAreaOffset: 'Trace', visible: true, alpha: 'none' },
    80: { critical: false, direction: 'Normal', slideAlong: false, lineEase: 'Linear', lineEaseR: 'Linear', fever: null, judgement: false, flick: false, judgementType: 'Normal', judgementAreaOffset: 'Trace', visible: false, alpha: 'none' },
    82: { critical: false, direction: 'Normal', slideAlong: false, lineEase: 'Linear', lineEaseR: 'Linear', fever: null, judgement: false, flick: false, judgementType: 'Normal', judgementAreaOffset: 'Trace', visible: false, alpha: 'none' },
    100: { critical: false, direction: 'Normal', slideAlong: false, lineEase: 'Linear', lineEaseR: 'Linear', fever: null, judgement: false, flick: false, judgementType: 'Normal', judgementAreaOffset: 'Default', visible: false, alpha: 'none' },
    101: { critical: false, direction: 'Normal', slideAlong: false, lineEase: 'Linear', lineEaseR: 'Linear', fever: null, judgement: true, flick: false, judgementType: 'Normal', judgementAreaOffset: 'Default', visible: false, alpha: 'none' },
    102: { critical: false, direction: 'Normal', slideAlong: false, lineEase: 'Linear', lineEaseR: 'Linear', fever: null, judgement: true, flick: true, judgementType: 'Flick', judgementAreaOffset: 'Default', visible: false, alpha: 'none' },
    103: { critical: false, direction: 'Normal', slideAlong: false, lineEase: 'Linear', lineEaseR: 'Linear', fever: null, judgement: false, flick: false, judgementType: 'Normal', judgementAreaOffset: 'Default', visible: false, alpha: 'none' },
    104: { critical: false, direction: 'Normal', slideAlong: false, lineEase: 'Linear', lineEaseR: 'Linear', fever: null, judgement: true, flick: false, judgementType: 'Trace', judgementAreaOffset: 'Trace', visible: false, alpha: 'none' },
    // 105 没有可参照的官方样本（全量缓存里没出现过），按它在引擎里等价于 op62（SlideEndTrace）但"判定不显示"推出
    105: { critical: false, direction: 'Normal', slideAlong: false, lineEase: 'Linear', lineEaseR: 'Linear', fever: null, judgement: true, flick: false, judgementType: 'SlideEndTrace', judgementAreaOffset: 'Trace', visible: false, alpha: 'none' },
    120: { critical: false, direction: 'Normal', slideAlong: false, lineEase: 'Linear', lineEaseR: 'Linear', fever: null, judgement: true, flick: false, judgementType: 'Trace', judgementAreaOffset: 'Slide' },
    121: { critical: false, direction: 'Normal', slideAlong: false, lineEase: 'Linear', lineEaseR: 'Linear', fever: null, judgement: false, flick: false, judgementType: 'Normal', judgementAreaOffset: 'Slide' },
    122: { critical: false, direction: 'Normal', slideAlong: false, lineEase: 'Linear', lineEaseR: 'Linear', fever: null, judgement: false, flick: false, judgementType: 'Normal', judgementAreaOffset: 'Default', visible: false, alpha: 'none' },
};

export function opOf(op: number): ChartOp | undefined {
    return CHART_OPS.find(o => o.op === op);
}

/** 界面显示用：中文名（拿不到就退回英文名/操作码） */
export function opLabel(op: number): string {
    const meta = opOf(op);
    return meta ? meta.label : `未知(${op})`;
}

export function isComboOp(op: number): boolean {
    return op === 120 || op === 121;
}

export interface RawLine {
    lineId: number;
    type: string;
    /** 滑条节点音符 id（含 Hidden 辅助点），按序 */
    noteIds: number[];
    /** 路径插值点（Combo）音符 id */
    comboIds: number[];
}

export interface RawBpmChange {
    bpm: number;
    timeMs: number;
    bar?: number;
    rhythm?: number;
    rhythmicUnit?: number;
    [key: string]: unknown;
}

export interface RawChart {
    format: string;
    mirror?: boolean;
    startNoteId?: number;
    laneCount: number;
    judgementNoteCount?: number;
    counts?: Record<string, number>;
    notes: RawNote[];
    lines?: RawLine[];
    bpmChanges?: RawBpmChange[];
    fever?: Array<{ index?: number; start?: { timeMs: number }; end?: { timeMs: number } }>;
    barLineTimeMs?: number[];
    lastNoteTimeMs?: number;
    [key: string]: unknown;
}

export interface SongDifficulty {
    id: number;
    key: ChartDifficulty;
    level: number;
    displayLevel: number;
    fullComboCount: number;
}

export interface SongSummary {
    musicId: number;
    title: string;
    bandName: string;
    bandId: number;
    jacketUrl?: string;
    jacket: string;
    difficulties: SongDifficulty[];
}

export interface SongDetail extends SongSummary {
    durationMs?: number;
}

export interface ChartMeta {
    musicId: number;
    difficulty: ChartDifficulty;
    durationMs?: number;
    noteCount?: number;
    level?: number;
    displayLevel?: number;
    fullComboCount?: number;
}

/**
 * 官方音符皮肤包（服务端从谱面 bundle 的 noteSkin 部件解析出来的）。
 * 编辑器用它把音符画成游戏里的样子：主体精灵 + 划键箭头 + 九宫格边框。
 *
 * 注意 `NoteSkinSprite` 的 x/y 是 **Unity 矩形：左下原点**；图集 PNG 是左上原点，
 * 采样前要按 `atlasHeight - (y + height)` 垂直翻转（见 EditorCanvas 的 spriteY）。
 */
export interface NoteSkinSprite {
    x: number;
    y: number;
    width: number;
    height: number;
    /** 九宫格左右边框（纹理像素），宽音符按它横向拉伸 */
    borderLeft: number;
    borderRight: number;
}

export interface NoteSkinPack {
    /** 图集在素材站里的相对路径（assets/<sha>.png），地址由客户端拼（见 config/asset.ts） */
    atlasAsset: string;
    atlasWidth: number;
    atlasHeight: number;
    sprites: Record<string, NoteSkinSprite>;
    bodies: {
        tap?: string;
        slide?: string;
        slideEnd?: string;
        slideConnect?: string;
        trace?: string;
        flick?: string;
        flickLeft?: string;
        flickRight?: string;
    };
    arrows: Record<'Normal' | 'Left' | 'Right', Array<{ maxWidth: number; sprite: string }>>;
    guideColor?: string;
    /** 单键中心纹样（宽单键上叠的官方标记）；sprites 里对应同名精灵 */
    tapDecoration?: string;
}

// ---------------- 自制谱 ----------------

export interface ChartAuthor {
    id: number;
    nickname: string;
    avatarUrl?: string;
    role: Role;
}

export interface CustomChartAudio {
    kind: 'upstream' | 'upload';
    /** 可直接塞给 <audio> / 播放器的地址（api 层已把上游音源换写成直连地址） */
    url: string;
    /** 官方音源：素材站里的相对路径（assets/<sha>.m4a）。上传音源没有这一项 */
    asset?: string;
    durationMs?: number;
    sampleRate?: number;
}

export interface CustomChartSummary {
    id: number;
    /** 场景模板 id：official 就是那首官方歌；standalone 只是借它的场景素材 */
    musicId: number;
    difficulty: ChartDifficulty;
    /** 作者自己填的难度等级数字（像官谱的 Lv.25）；没填就没有 */
    displayLevel?: number;
    title: string;
    songTitle: string;
    /** 只有「自带音源」的谱面有作者填的艺术家 */
    songArtist?: string;
    /** official = 基于官方曲目；standalone = 作者自带 mp3（曲名/艺术家/音源都是作者的） */
    origin: 'official' | 'standalone';
    /** 作者上传的封面；没有就用场景模板那首歌的官方封面（列表页不展示官方封面） */
    coverUrl?: string;
    description?: string;
    noteCount: number;
    status: 'draft' | 'published';
    postId?: number;
    author: ChartAuthor;
    audioKind: 'upstream' | 'upload';
    createdAt?: number;
    updatedAt?: number;
}

export interface CustomChartDetail extends Omit<CustomChartSummary, 'audioKind'> {
    audio: CustomChartAudio;
    /** 详情接口才带；列表不带（一份谱几百 KB） */
    chart?: RawChart;
}

export interface CustomChartPage {
    items: CustomChartSummary[];
    total: number;
    page: number;
    pageSize: number;
    status?: string;
}
