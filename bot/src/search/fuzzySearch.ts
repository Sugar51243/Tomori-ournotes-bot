import { logger } from '../logger';
import { Server } from '../features/types/Server';

/** 纯数字字符串判定(ID 直查与文本搜索的分界, 与 pickEntityInput 的约定一致) */
export function isInteger(char: string): boolean {
    const regex = /^(0|[1-9]\d*)$/;
    return regex.test(char);
}

/**
 * 实体查询输入: 字符串(纯数字按 ID 直查, 其它文本走模糊搜索)或现成的模糊搜索结果。
 * 各 commandXxx 都按这个约定处理输入。
 */
export type EntityInput = string | FuzzySearchResult;

// 移植自 tsugu-bangdream-bot backend/src/fuzzySearch.ts, 配置改为由 fuzzyIndex 注入。
// 各区域的曲库/卡池不同, 别名索引必须按区域分片。
export interface FuzzySearchConfig {
    [type: string]: { [key: string]: (string | number)[] };
}

/** 基础索引(fuzzyIndex 按「区域 + dataVersion」构建并注入) */
const baseConfigs = new Map<Server, FuzzySearchConfig>();
/**
 * 关键词覆盖层(全局, 与区域无关)。
 *
 * 用户关键词存在数据库 API 里, 随时会变, 所以**绝不能写进磁盘索引缓存** ——
 * 否则 DB 一变就要让几十 KB 的索引失效重建。这里把它作为独立的一层,
 * 与基础索引合并后才交给 fuzzySearch()。
 */
let keywordOverlay: FuzzySearchConfig = {};
/** 合并结果的缓存(基础索引或覆盖层任一变化即整体清空) */
const mergedConfigs = new Map<Server, FuzzySearchConfig>();

function mergeConfigs(base: FuzzySearchConfig, overlay: FuzzySearchConfig): FuzzySearchConfig {
    const out: FuzzySearchConfig = {};
    for (const source of [base, overlay]) {
        for (const [type, entries] of Object.entries(source)) {
            const target = (out[type] ??= {});
            for (const [key, values] of Object.entries(entries)) {
                const list = (target[key] ??= []);
                for (const value of values) if (!list.includes(value)) list.push(value);
            }
        }
    }
    return out;
}

/** 取该区域合并后的模糊索引配置(基础索引 + 用户关键词覆盖层); 未合并时先合并并缓存 */
export function getFuzzyConfig(server: Server): FuzzySearchConfig {
    let merged = mergedConfigs.get(server);
    if (!merged) {
        merged = mergeConfigs(baseConfigs.get(server) ?? {}, keywordOverlay);
        mergedConfigs.set(server, merged);
    }
    return merged;
}

/** 纯基础索引(不含关键词): 关键词查重与「实体是否存在」校验用 */
export function getBaseFuzzyConfig(server: Server): FuzzySearchConfig {
    return baseConfigs.get(server) ?? {};
}

/**
 * 注入/更新关键词覆盖层, 并重建各区域的整体同名索引。
 * 上传或删除关键词后调用, 立即生效。
 */
export function setKeywordOverlay(overlay: FuzzySearchConfig): void {
    keywordOverlay = overlay;
    mergedConfigs.clear();
    for (const server of baseConfigs.keys()) rebuildWholeNameIndex(server);
}

/** dataVersion 变化时清空(不传区域则全清)。保留关键词覆盖层 —— 它来自数据库, 与版本无关 */
export function resetFuzzyConfig(server?: Server): void {
    if (server) {
        baseConfigs.delete(server);
        mergedConfigs.delete(server);
    } else {
        baseConfigs.clear();
        mergedConfigs.clear();
    }
    for (const s of new Set([...baseConfigs.keys(), ...wholeNameIndexes.keys(), ...songWholeNameIndexes.keys()])) {
        rebuildWholeNameIndex(s);
    }
}

/**
 * 整体同名规则: 搜索词整体与某个名字完全同名时, 直接按该分类查询, 不再分词。
 * - 基础索引里只认**乐团/角色**两类 —— 歌名/卡名若也走短路, "歌名 + 筛选词"这类组合查询会失效
 * - 关键词覆盖层里四类都认 —— 关键词可能带空格, 走分词会被拆开而匹配不到
 */
const WHOLE_NAME_TYPES = ['bandId', 'characterId'];
const KEYWORD_WHOLE_NAME_TYPES = ['characterId', 'cardId', 'supportCardId', 'songId'];

/**
 * 名称归一化: 转小写并去掉标点/空格。
 * 模糊索引的别名变体、整体同名判定、关键词查重与入库都走这一份规则,
 * 否则同一串文字在三处会得出不同结果(如 "MyGO!!!!!" 与 "mygo")。
 */
export function normalizeSearchText(name: string): string {
    return name.toLowerCase().replace(/[^0-9a-z一-鿿぀-ヿ가-힯]/g, '');
}

/** 归一化名字 -> 分类键与 id(整体同名规则用; 由 setFuzzyConfig 构建), 按区域分片 */
const wholeNameIndexes = new Map<Server, Map<string, { type: string; id: string | number }[]>>();

/**
 * 基础索引里的**完整歌名**（归一化）-> 歌曲 id，按区域分片。
 *
 * 只用于「整串查询恰好等于一首歌的完整标题」的短路，解决全名查询被关联维度拆坏的问题：
 * 「Keep on Riddim」里的 `on` 同时是活动名（…ones **on** Christmas Night / m**oon**）的子串，
 * 走普通分词时会被当成活动关系，把结果缩到那几期活动的曲目，歌本身反而查不到。
 *
 * 与 `wholeNameIndexes` 分开的原因：乐团/角色整体同名优先（歌名与乐团名撞车时按乐团），
 * 只有乐团/角色没命中时才按完整歌名短路；带筛选词的查询（"歌名 lv26"）整串不等于歌名，
 * 仍走原来的分词路径。
 */
const songWholeNameIndexes = new Map<Server, Map<string, number[]>>();

/** 用基础索引 + 关键词覆盖层重建某区域的「整体同名」索引 */
function rebuildWholeNameIndex(server: Server): void {
    const index = new Map<string, { type: string; id: string | number }[]>();
    const collect = (config: FuzzySearchConfig | undefined, types: string[]): void => {
        if (!config) return;
        for (const type of types) {
            for (const [key, aliases] of Object.entries(config[type] ?? {})) {
                for (const alias of aliases) {
                    if (typeof alias !== 'string') continue;
                    const norm = normalizeSearchText(alias);
                    if (!norm) continue;
                    const list = index.get(norm) ?? [];
                    if (!list.some(e => e.type === type && String(e.id) === key)) {
                        list.push({ type, id: isInteger(key) ? parseInt(key, 10) : key });
                    }
                    index.set(norm, list);
                }
            }
        }
    };
    collect(getBaseFuzzyConfig(server), WHOLE_NAME_TYPES);
    collect(keywordOverlay, KEYWORD_WHOLE_NAME_TYPES);
    wholeNameIndexes.set(server, index);

    // 完整歌名短路索引：只收基础索引里的 songId 别名（关键词覆盖层已由上面的 collect 处理）
    const songIndex = new Map<string, number[]>();
    for (const [key, aliases] of Object.entries(getBaseFuzzyConfig(server)['songId'] ?? {})) {
        const id = Number(key);
        if (!Number.isFinite(id)) continue;
        for (const alias of aliases) {
            if (typeof alias !== 'string') continue;
            const norm = normalizeSearchText(alias);
            if (!norm) continue;
            const list = songIndex.get(norm) ?? [];
            if (!list.includes(id)) list.push(id);
            songIndex.set(norm, list);
        }
    }
    songWholeNameIndexes.set(server, songIndex);
    logger(
        'fuzzySearch',
        `[${server}] fuzzy config updated: ${Object.keys(getBaseFuzzyConfig(server)).join(', ')}, ` +
            `whole-name entries: ${index.size}, exact-song names: ${songIndex.size}`
    );
}

/** 注入该区域的基础索引(fuzzyIndex 构建后调用), 同时重建整体同名索引 */
export function setFuzzyConfig(server: Server, config: FuzzySearchConfig): void {
    baseConfigs.set(server, config);
    mergedConfigs.delete(server);
    rebuildWholeNameIndex(server);
}

export interface FuzzySearchResult {
    [key: string]: (string | number)[];
}

// 自定义验证函数
export function isFuzzySearchResult(value: unknown): boolean {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    return Object.values(value).every(
        (arr) =>
            Array.isArray(arr) &&
            arr.every((item) => typeof item === 'string' || typeof item === 'number')
    );
}

function extractLvNumber(str: string): number | null {
    const regex = /^lv(\d+)$/i;
    const match = str.match(regex);
    if (match && match[1]) {
        return parseInt(match[1], 10);
    }
    return null;
}

/**
 * 类型前缀 ID 的解析表：`event1` = 活动 1、`band3` = 乐团 3。
 *
 * 用户明确写出类型时，优先级高于同名实体（`event1` 不会再被当成某首歌的标题）。
 * 兼容常见拼写/中英文前缀与可选分隔符（`event:1` / `event-1` / `event_1`）；
 * `bank3` 是用户侧常见笔误，一并认成 bandId。
 */
const TYPE_ID_PREFIXES: Record<string, string> = {
    band: 'bandId', bank: 'bandId', bandid: 'bandId', 乐团: 'bandId', 樂團: 'bandId', 乐队: 'bandId', 樂隊: 'bandId',
    song: 'songId', music: 'songId', songid: 'songId', 歌曲: 'songId', 曲: 'songId',
    character: 'characterId', char: 'characterId', characterid: 'characterId', 角色: 'characterId',
    card: 'cardId', mcard: 'cardId', membercard: 'cardId', member: 'cardId', 卡片: 'cardId', 成员卡: 'cardId', 成員卡: 'cardId',
    supportcard: 'supportCardId', scard: 'supportCardId', support: 'supportCardId', 支援卡: 'supportCardId', 留影: 'supportCardId', 留影卡: 'supportCardId',
    event: 'eventId', eventid: 'eventId', 活动: 'eventId', 活動: 'eventId',
    gacha: 'gachaId', gachaid: 'gachaId', 卡池: 'gachaId', 抽卡: 'gachaId',
    stamp: 'stampId', stampid: 'stampId', 贴纸: 'stampId', 貼紙: 'stampId'
};

/** 解析 `event1` / `event:1` / `乐团3`；不是类型前缀 ID 返回 undefined */
function parseTypeId(token: string): { type: string; id: number } | undefined {
    const cleaned = token.trim().replace(/^["“”『』「」]+|["“”『』「」]+$/g, '');
    const m = cleaned.match(/^([a-z]+|[一-鿿]+)[_:.\-：]?(\d{1,19})$/i);
    if (!m) return undefined;
    const type = TYPE_ID_PREFIXES[m[1].toLowerCase()];
    const id = parseInt(m[2], 10);
    return type && Number.isFinite(id) ? { type, id } : undefined;
}

function isValidRelationStr(_relationStr: string): boolean {
    const lessThanPattern = /^<\d+$/;
    const greaterThanPattern = /^>\d+$/;
    const rangePattern = /^\d+-\d+$/;
    // 年-月 形词(如 2026-09)不是歌曲 ID 区间, 留给活动搜索的日期解析
    if (/^\d{4}-\d{1,2}$/.test(_relationStr)) return false;

    return lessThanPattern.test(_relationStr) ||
        greaterThanPattern.test(_relationStr) ||
        rangePattern.test(_relationStr);
}

/**
 * 把一段查询文本解析成结构化匹配条件(类型键 + 过滤维度)。
 * @param server 使用该区域的索引
 * @param keyword 原始查询文本(支持引号分组)
 * @returns 匹配条件: 命中类型的 id 列表 + '_number' / 'songLevels' / '_relationStr' / '_all' 等过滤维度
 */
/** 「全部」关键词：单独使用表示不加名称约束，由各端点返回该种类的全部实体 */
const ALL_KEYWORDS = new Set(['all', '全部', '所有', '全体']);

export function fuzzySearch(server: Server, keyword: string): FuzzySearchResult {
    // 单独的 all / 全部：返回空 `_all` 哨兵（match() 见空 _all 即放行全部候选）
    const bare = keyword.trim().replace(/^["“”『』「」]+|["“”『』「」]+$/g, '').toLowerCase();
    if (ALL_KEYWORDS.has(bare)) return { _all: [] };

    // 显式类型前缀 ID（`event1` / `band3`）优先于任何同名实体/歌名短路
    const direct = parseTypeId(keyword);
    if (direct) return { [direct.type]: [direct.id] };

    const fuzzyConfig = getFuzzyConfig(server);
    const normalizedKeyword = normalizeSearchText(keyword);
    // 整体同名规则: 与乐团名/角色名完全同名时只按该分类查询, 不再分词、不做子串回退。
    // 否则 "Ave Mujica" 会被拆成 ave/mujica, 经 _all 子串回退误配 "unravel"(含 ave)。
    const wholeName = wholeNameIndexes.get(server)?.get(normalizedKeyword);
    if (wholeName && wholeName.length > 0) {
        const matches: FuzzySearchResult = {};
        for (const { type, id } of wholeName) {
            (matches[type] ??= []).push(id);
        }
        return matches;
    }
    // 整串恰好等于一首歌的完整标题 → 直接按歌曲查。
    // 必须在普通分词之前：像 "Keep on Riddim" 这种标题里的 on/the/of 会作为子串命中活动/乐团名，
    // 被关联维度当成筛选条件，反而把歌本身筛掉。带筛选词的查询不会整串等于标题，不受影响。
    const exactSong = songWholeNameIndexes.get(server)?.get(normalizedKeyword);
    if (exactSong && exactSong.length > 0) {
        return { songId: [...exactSong] };
    }

    //兼容引号
    const keywordList = (keyword.match(/["“”『』「」]([^"“”『』「」]+)["“”『』「」]|\S+/g) || []).map(item =>
        item.replace(/^[\"“”『』「」]|[\"“”『』「」]$/g, '') // 去掉前后可能的中英文引号
    );

    const matches: { [key: string]: (string | number)[] } = {};

    for (let tokenIndex = 0; tokenIndex < keywordList.length; tokenIndex++) {
        let keyword_org = keywordList[tokenIndex];
        // "event 1"：类型前缀与数字被空格分开时，合并成一个 token 再解析
        if (TYPE_ID_PREFIXES[keyword_org.toLowerCase()] && /^\d{1,19}$/.test(keywordList[tokenIndex + 1] ?? '')) {
            keyword_org = `${keyword_org}${keywordList[tokenIndex + 1]}`;
            tokenIndex++;
        }
        let matched = false;
        let keyword = keyword_org.toLowerCase();

        if (isInteger(keyword)) {
            const num = parseInt(keyword, 10);
            if (!matches['_number']) {
                matches['_number'] = [];
            }
            matches['_number'].push(num);
            continue;
        }

        keyword = keyword.replace(/&gt;/g, '>');
        keyword = keyword.replace(/&lt;/g, '<');
        keyword = keyword.replace(/＞/g, '>');
        keyword = keyword.replace(/＜/g, '<');

        // 多词查询里的类型前缀 ID（如 `MyGO event8` / `event8 lv26`）
        const typed = parseTypeId(keyword);
        if (typed) {
            const list = (matches[typed.type] ??= []);
            if (!list.includes(typed.id)) list.push(typed.id);
            continue;
        }

        const lvNumber = extractLvNumber(keyword);
        if (lvNumber !== null) {
            if (!matches['songLevels']) {
                matches['songLevels'] = [];
            }
            matches['songLevels'].push(lvNumber);
            continue;
        }

        if (isValidRelationStr(keyword)) {
            if (!matches['_relationStr']) {
                matches['_relationStr'] = [];
            }
            matches['_relationStr'].push(keyword);
            continue;
        }

        for (const type in fuzzyConfig) {
            const typeConfig = fuzzyConfig[type];
            for (const key in typeConfig) {
                const values = typeConfig[key];
                for (const value of values) {
                    if (typeof value === 'string') {
                        if (value.toLowerCase() === keyword) {
                            if (!matches[type]) {
                                matches[type] = [];
                            }
                            const numKey = isInteger(key) ? parseInt(key, 10) : key;
                            matches[type].push(numKey);
                            matched = true;
                            continue;
                        }
                    }

                    if (Array.isArray(value)) {
                        if (value.includes(keyword)) {
                            if (!matches[type]) {
                                matches[type] = [];
                            }
                            const numKey = isInteger(key) ? parseInt(key, 10) : key;
                            matches[type].push(numKey);
                            matched = true;
                            continue;
                        }
                    }

                    if (typeof value === 'object') {
                        if (Object.keys(value).includes(keyword)) {
                            if (!matches[type]) {
                                matches[type] = [];
                            }
                            const numKey = isInteger(key) ? parseInt(key, 10) : key;
                            matches[type].push(numKey);
                            matched = true;
                            continue;
                        }
                    }
                }
            }
        }

        if (!matched) {
            if (!matches['_all']) {
                matches['_all'] = [];
            }
            matches['_all'].push(keyword_org);
        }
    }

    return matches;
}

/**
 * target 的某个字符串字段(含字符串数组)是否包含该词(忽略大小写)。
 * `_all` 的子串匹配与调用方的"死词剔除"(search.ts 的 pruneDeadWords)共用同一口径。
 */
export function targetHasSubstring(target: Record<string, unknown>, word: string): boolean {
    for (const key in target) {
        const value = target[key];
        if (typeof value === 'string') {
            if (value.toLowerCase().includes(word)) return true;
        } else if (Array.isArray(value)) {
            if (value.some(v => typeof v === 'string' && v.toLowerCase().includes(word))) return true;
        }
    }
    return false;
}

/**
 * 判断一个候选实体是否满足匹配条件(AND 语义: 类型键命中 + 子串/数字/关系式全部通过)。
 * @param matches fuzzySearch 的产物
 * @param target 候选实体的匹配目标(各模型的 fuzzyTarget() 产物)
 * @param numberTypeKey 该实体消费 '_number' 的类型键
 * @returns 满足返回 true; 空匹配条件恒为 true
 */
export function match(matches: FuzzySearchResult, target: any, numberTypeKey: string[]): boolean {
    if (!target) {
        return false;
    }
    if (Object.keys(matches).length == 0) {
        return true;
    }
    let hasTypedKey = false;

    for (const key in matches) {
        if (key === '_number' || key === '_relationStr' || key === '_all') {
            continue;
        }
        hasTypedKey = true;

        // 匹配关键词
        if (target[key] !== undefined) {
            // 处理 Array 类型
            if (Array.isArray(target[key])) {
                let matchArray = false;
                for (let i = 0; i < target[key].length; i++) {
                    const element = target[key][i];

                    // 对比字符串（忽略大小写）
                    if (
                        typeof element === 'string' &&
                        matches[key].some((m: any) => typeof m === 'string' && m.toLowerCase() === element.toLowerCase())
                    ) {
                        matchArray = true;
                        break;
                    }

                    // 对比数字（songLevels 等）
                    if (
                        typeof element === 'number' &&
                        matches[key].some((m: any) => typeof m === 'number' && m === element)
                    ) {
                        matchArray = true;
                        break;
                    }
                }
                if (matchArray) {
                    continue;
                }
                // 任一 typed key 不命中 = 整体不命中(多参数 AND), 直接返回
                return false;
            }
            // 处理 Object (string, number) 类型
            else {
                if (
                    typeof target[key] === 'string' &&
                    matches[key].some((m: any) => typeof m === 'string' && m.toLowerCase() === target[key].toLowerCase())
                ) {
                    continue;
                }

                if (
                    typeof target[key] === 'number' &&
                    matches[key].some((m: any) => typeof m === 'number' && m === target[key])
                ) {
                    continue;
                }

                return false;
            }
        }

        // 处理指定的数字类型 key，比如 songLevels
        if (numberTypeKey.length > 0 && matches['_number'] !== undefined) {
            if (numberTypeKey.includes(key)) {
                if (matches['_number'].includes(target[key])) {
                    continue;
                }
                return false;
            }
        }
    }

    // `_all`(索引没解析成实体的词)按子串在 target 的字符串字段里找。
    // 多参数 = **同时满足**: 每个词都要出现, 任一没出现就整体不命中 ——
    // 「nnk ssr」= nnk 的结果 ∩ ssr 的结果, 而不是命中一个就返回。
    // (谁都命中不了的"死词"不在这里处理: 调用方按候选全集先把它剔掉, 见 search.ts 的 pruneDeadWords)
    if (matches['_all'] !== undefined) {
        const words = (matches['_all'] as Array<string | number>).map(v => String(v).toLowerCase());
        // 空 `_all` 是「all」查询的显式哨兵（fuzzySearch 对单独的 all/全部 返回它）：
        // 表示「不加名称约束」，由各端点返回该种类的全部实体。
        if (words.length === 0) return true;
        return words.every(word => targetHasSubstring(target, word));
    }

    // 走到这里 = 上面每个 typed key 都命中了(有任一不命中会直接 return false)
    if (hasTypedKey) {
        return true;
    }
    // 只剩 _relationStr(歌曲 ID 范围)时, 过滤交给调用方的 checkRelationList, 这里不参与判定;
    // 只剩 _number 时维持原行为(不参与过滤 = 不命中)。
    return matches['_relationStr'] !== undefined;
}

// 数字与范围函数
export function checkRelationList(num: number, _relationStrList: string[]): boolean {
    function checkRelation(num: number, _relationStr: string): boolean {
        const lessThanMatch = _relationStr.match(/^<(\d+)$/);
        const greaterThanMatch = _relationStr.match(/^>(\d+)$/);
        const rangeMatch = _relationStr.match(/^(\d+)-(\d+)$/);

        if (lessThanMatch) {
            const boundary = parseFloat(lessThanMatch[1]);
            return num < boundary;
        }

        if (greaterThanMatch) {
            const boundary = parseFloat(greaterThanMatch[1]);
            return num > boundary;
        }

        if (rangeMatch) {
            const lowerBoundary = parseFloat(rangeMatch[1]);
            const upperBoundary = parseFloat(rangeMatch[2]);
            return num >= lowerBoundary && num <= upperBoundary;
        }

        throw new Error('Invalid relation string format');
    }

    for (let i = 0; i < _relationStrList.length; i++) {
        try {
            if (checkRelation(num, _relationStrList[i])) {
                return true;
            }
        } catch {
            logger('fuzzySearch', 'Invalid relation string format');
        }
    }
    return false;
}
