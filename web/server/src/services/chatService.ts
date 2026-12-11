import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config';
import { logger, describeError } from '../logger';
import { AppError } from '../http/errors';
import { normalizeServer, type Server } from '../constants';
import { callBot, type BotItem } from '../upstream/botClient';
import { BOT_ENDPOINTS, buildBotBody, isBotEndpointKey, playerIdFromText, type BotEndpointKey } from '../upstream/botPaths';
import * as chatRepo from '../db/repos/chatRepo';

/**
 * 沙盒聊天室: 把一次查询变成两条消息(用户提问 + 机器人结果)落库。
 *
 * 出图结果**不往数据库里塞 base64** —— 一张图几百 KB, 几百条历史就是几十 MB,
 * 而每次翻历史都要把它整包查出来。改成按内容哈希落盘, 库里只存文件名:
 * 同样的图重复查也只占一份, 而且天然带上浏览器缓存。
 */

const ATTACH_DIR = path.join(config.dataDir, 'attachments');
const ATTACH_NAME_RE = /^[a-f0-9]{40}\.(png|jpg|webp|gif)$/;

async function saveAttachment(base64: string, mime: string): Promise<string> {
    const buf = Buffer.from(base64, 'base64');
    const hash = createHash('sha1').update(buf).digest('hex');
    const ext = mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : mime === 'image/gif' ? 'gif' : 'png';
    const name = `${hash}.${ext}`;
    const file = path.join(ATTACH_DIR, name);
    try {
        await fs.access(file);
    } catch {
        await fs.mkdir(ATTACH_DIR, { recursive: true });
        await fs.writeFile(file, buf);
    }
    return name;
}

/** 解析附件文件名; 名字不合法(路径穿越之类)一律返回 undefined */
export function attachmentFilePath(name: string): string | undefined {
    if (!ATTACH_NAME_RE.test(name)) return undefined;
    return path.join(ATTACH_DIR, name);
}

export function extensionMime(name: string): string {
    if (name.endsWith('.jpg')) return 'image/jpeg';
    if (name.endsWith('.webp')) return 'image/webp';
    if (name.endsWith('.gif')) return 'image/gif';
    return 'image/png';
}

// ---------------- 消息的对外形状 ----------------

export interface ChatResultItem {
    type: 'text' | 'image';
    text?: string;
    attachment?: string;
    mime?: string;
}

export interface ChatQueryMeta {
    fn: BotEndpointKey;
    server: Server;
    /** auto 模式下实际落到哪个端点(与 fn 不同时才存在) */
    resolvedFrom?: 'auto';
    options?: Record<string, unknown>;
}

export interface ChatMessageJson {
    id: number;
    role: 'user' | 'bot';
    kind: 'text' | 'result' | 'error';
    text?: string;
    query?: ChatQueryMeta;
    items?: ChatResultItem[];
    createdAt: number;
}

function parseJson<T>(v: string): T | undefined {
    try {
        return JSON.parse(v) as T;
    } catch {
        return undefined;
    }
}

export function toMessageJson(row: chatRepo.ChatMessageRow): ChatMessageJson {
    const base = {
        id: Number(row.id),
        createdAt: new Date(row.created_at).getTime(),
    };
    if (row.author_id !== null) {
        const payload = parseJson<{ text: string; query: ChatQueryMeta }>(row.content);
        return { ...base, role: 'user', kind: row.kind, text: payload?.text ?? row.content, query: payload?.query };
    }
    const payload = parseJson<{ items: ChatResultItem[]; query?: ChatQueryMeta }>(row.content);
    return { ...base, role: 'bot', kind: row.kind, items: payload?.items ?? [], query: payload?.query };
}

// ---------------- 房间 ----------------

export async function getRoom(user: { id: number; nickname: string }): Promise<chatRepo.ChatRoomRow> {
    return chatRepo.ensurePrivateRoom(user.id, `${user.nickname} 的查询台`);
}

/**
 * 房间归属检查。现在只有 private 房间, 所以规则是"owner 才能进";
 * 后续加 public 房间时在这里放行 kind === 'public' 即可。
 */
export function assertRoomAccess(room: chatRepo.ChatRoomRow, userId: number): void {
    if (room.kind === 'private' && room.owner_id !== userId) throw AppError.forbidden('不能访问他人的查询台');
}

// ---------------- 查询执行 ----------------

/**
 * fuzzySearch 的类型键 → 对应的 bot 端点。
 * 键名以 bot 的 src/search/fuzzyIndex.ts 里 `add('<type>', ...)` 实际用的为准
 * (是 `songId` 这种带 Id 后缀的形式, 不是 `song`)。
 */
const FUZZY_TO_ENDPOINT: Record<string, BotEndpointKey> = {
    songId: 'searchSong',
    cardId: 'searchCard',
    supportCardId: 'searchSupportCard',
    characterId: 'searchCharacter',
    bandId: 'searchBand',
    eventId: 'searchEvent',
    gachaId: 'searchGacha',
    stampId: 'getStampImage',
};

const FUZZY_LABELS: Record<string, string> = {
    songId: '歌曲',
    cardId: '角色卡',
    supportCardId: '支援卡',
    characterId: '角色',
    bandId: '乐团',
    eventId: '活动',
    gachaId: '卡池',
    stampId: '贴纸',
};

/**
 * 这几个键不是"实体类型", 而是过滤维度, 不能当作分类展示:
 *   _all       没命中精确索引的词, 交给各端点的子串匹配
 *   _number    纯数字(可能被当成 ID 或等级)
 *   _relationStr / cardRarity / cardType / songLevels  关系串与属性过滤
 */
const NON_ENTITY_KEYS = new Set(['_all', '_number', '_relationStr', 'cardRarity', 'cardType', 'songLevels', 'songLevel']);

function isEntityKey(key: string): boolean {
    return !key.startsWith('_') && !NON_ENTITY_KEYS.has(key);
}

function labelOf(key: string): string {
    return FUZZY_LABELS[key] ?? key;
}

/**
 * 自动模式在只有 `_all`(子串匹配)时的尝试顺序。
 *
 * 这个分支比精确命中的分支常见得多 —— 用户输入"香澄"、"Poppin"这类词时,
 * 索引里没有对应的精确条目, bot 只会回一个 `_all` 词, 真正的匹配是各实体端点
 * 内部自己做子串扫描完成的。所以我们按常见程度依次试, 第一个给出结果的就算答案。
 *
 * 顺序按"最可能被这么称呼"排: 曲名 → 角色 → 卡片 → 乐团 → 活动。
 * 不试卡池/贴纸: 前者几乎总能用活动或卡片名找到, 后者的原图端点对文本只会出列表图。
 */
const AUTO_ATTEMPT_ORDER: BotEndpointKey[] = ['searchSong', 'searchCharacter', 'searchCard', 'searchBand', 'searchEvent'];

export interface RunQueryInput {
    fn: string;
    text?: string;
    server?: Server;
    options?: Record<string, unknown>;
}

interface AutoAttempt {
    fn: BotEndpointKey;
    body: Record<string, unknown>;
}

interface AutoPlan {
    /** 按优先级依次尝试; 第一个没报"没找到"的即为答案 */
    attempts: AutoAttempt[];
    /** 全部落空时展示的文案 */
    fallback: string;
    /** 命中了多种类型时给出的分类信息, 前端可以据此提示用户自己选 */
    breakdown?: Array<{ key: string; label: string; count: number }>;
}

/**
 * 自动模式: 先用模糊搜索判断意图, 再决定怎么问。
 *
 * 三种情形:
 *  1. 精确命中且唯一(如完整曲名) —— 直接拿 ID 查, 最准也最快。
 *  2. 只回了一个 `_all`(用户输入的是"香澄"这种片段) —— 交给实体端点依次试,
 *     它们内部本来就会做子串匹配。这条路径其实最常见。
 *  3. 同时命中了多种类型 —— 不猜, 把分类摆出来让用户自己选。
 */
async function planAuto(text: string, server: Server): Promise<AutoPlan> {
    const literal = (): AutoPlan => ({
        attempts: AUTO_ATTEMPT_ORDER.map(fn => ({ fn, body: buildBotBody(fn, { text, server }) })),
        fallback: `没有找到与「${text}」相关的内容`,
    });

    const result = await callBot('fuzzySearch', { text }, { retries: 1 });
    // 连模糊搜索都失败: 直接让各端点自己去搜, 它们对纯文本同样能做匹配
    if (result.kind !== 'json') return literal();

    const data = (result.data ?? {}) as Record<string, unknown>;
    const typed: Array<{ key: string; ids: Array<string | number>; fn: BotEndpointKey }> = [];
    let hasLiteral = false;

    for (const [key, value] of Object.entries(data)) {
        if (!Array.isArray(value) || value.length === 0) continue;
        if (!isEntityKey(key)) {
            hasLiteral = true;
            continue;
        }
        const fn = FUZZY_TO_ENDPOINT[key];
        if (fn) typed.push({ key, ids: value.filter((v): v is string | number => typeof v === 'string' || typeof v === 'number'), fn });
    }

    // 情形 2: 只有片段词, 没有任何精确类型
    if (!typed.length) {
        return hasLiteral ? literal() : { attempts: [], fallback: `没有找到与「${text}」相关的内容` };
    }

    // 情形 3: 多种类型都精确命中 —— 猜错不如让用户选
    if (typed.length > 1) {
        return {
            attempts: [],
            fallback: `「${text}」同时匹配到多种内容，请选择要查询的类别`,
            breakdown: typed.map(t => ({ key: t.key, label: labelOf(t.key), count: t.ids.length })),
        };
    }

    // 情形 1: 唯一类型
    const only = typed[0];
    if (only.ids.length === 1) {
        return { attempts: [{ fn: only.fn, body: { ...buildBotBody(only.fn, { server }), id: only.ids[0] } }], fallback: '' };
    }
    // 同一类型命中多个: 让该端点自己出列表图
    return { attempts: [{ fn: only.fn, body: buildBotBody(only.fn, { text, server }) }], fallback: '' };
}

export interface RunQueryResult {
    userMessage: ChatMessageJson;
    resultMessage: ChatMessageJson;
}

export async function runQuery(room: chatRepo.ChatRoomRow, user: { id: number; nickname: string }, input: RunQueryInput): Promise<RunQueryResult> {
    const server = normalizeServer(input.server) ?? config.defaultServer;
    const text = (input.text ?? '').trim();

    if (input.fn !== 'auto' && !isBotEndpointKey(input.fn)) throw AppError.validation('不支持这个查询功能');
    if (input.fn === 'auto' && !text) throw AppError.validation('自动查询需要输入内容');

    const query: ChatQueryMeta = {
        fn: input.fn as BotEndpointKey,
        server,
        options: input.options,
    };

    const userMessage = await chatRepo.insertMessage({
        roomId: room.id,
        authorId: user.id,
        kind: 'text',
        content: JSON.stringify({ text, query }),
    });

    let items: ChatResultItem[];
    let kind: 'result' | 'error' = 'result';
    let resolvedFn: BotEndpointKey = query.fn;
    let breakdown: Array<{ key: string; label: string; count: number }> | undefined;

    try {
        if (input.fn === 'auto') {
            const plan = await planAuto(text, server);
            let answered: Awaited<ReturnType<typeof callBot>> | undefined;
            let lastDomainError: string | undefined;

            for (const attempt of plan.attempts) {
                const botResult = await callBot(attempt.fn, attempt.body);
                // 出图端点"找到东西"的唯一标志是**真的出了图**。
                // bot 对没找到的回应是纯文本包络(「没有搜索到符合条件的歌曲」之类), 既不以「错误:」开头
                // 也没有图片 —— 只认 domainError 会让链条在第一个端点就停住, 后面几个根本没机会试。
                const missed = botResult.kind === 'domainError' || (botResult.kind === 'image' && !botResult.items.some(i => i.type === 'image'));
                if (missed && plan.attempts.length > 1) {
                    if (botResult.kind === 'domainError') lastDomainError = botResult.message;
                    else {
                        const text = botResult.items.find(i => i.type === 'text');
                        if (text && text.type === 'text') lastDomainError = text.text;
                    }
                    continue;
                }
                answered = botResult;
                resolvedFn = attempt.fn;
                break;
            }

            breakdown = plan.breakdown;
            if (answered) {
                items = await toItems(answered);
                // 自动识别时明确标出"猜"的结果, 免得用户以为这是唯一可能的答案
                if (plan.attempts.length > 1) {
                    items.unshift({ type: 'text', text: `自动识别为「${BOT_ENDPOINTS[resolvedFn].label}」` });
                }
            } else {
                items = [{ type: 'text', text: plan.fallback || lastDomainError || `没有找到与「${text}」相关的内容` }];
            }
        } else if (query.fn === 'searchPlayer' && !/^\d{1,19}$/.test(playerIdFromText(text))) {
            // 账号查询的 ID 直接输在大输入框里: 先自己判一下纯数字, 别把 bot 的「参数错误」原样甩给用户
            items = [{ type: 'text', text: '账号查询需要纯数字的玩家 ID（1~19 位，可带「id」前缀），例如 25857083887；日服请同时把服务器选成「日服」' }];
        } else {
            const body = buildBotBody(query.fn, { text, server, options: input.options });
            const botResult = await callBot(query.fn, body);
            items = await toItems(botResult);
        }
    } catch (e) {
        // 上游故障不是"错误消息", 而是一条如实说明的结果 —— 用户能看出是服务的问题而不是他查错了
        kind = 'error';
        items = [{ type: 'text', text: e instanceof AppError ? e.message : '查询失败了，请稍后再试' }];
        logger('chat', `查询失败(${input.fn}): ${describeError(e)}`, 'warn');
    }

    const finalQuery: ChatQueryMeta = input.fn === 'auto' ? { ...query, fn: resolvedFn, resolvedFrom: 'auto' } : query;
    const row = await chatRepo.insertMessage({
        roomId: room.id,
        authorId: null,
        kind,
        // breakdown 只在"命中多种类型、需要用户自己选"时存在
        content: JSON.stringify(breakdown?.length ? { items, query: finalQuery, breakdown } : { items, query: finalQuery }),
    });

    return { userMessage: toMessageJson(userMessage), resultMessage: toMessageJson(row) };
}

async function toItems(botResult: Awaited<ReturnType<typeof callBot>>): Promise<ChatResultItem[]> {
    if (botResult.kind === 'domainError') return [{ type: 'text', text: botResult.message }];
    if (botResult.kind === 'json') {
        return [{ type: 'text', text: '```json\n' + JSON.stringify(botResult.data, null, 2).slice(0, 8000) + '\n```' }];
    }
    const items: ChatResultItem[] = [];
    for (const item of botResult.items as BotItem[]) {
        if (item.type === 'text') {
            items.push({ type: 'text', text: item.text });
        } else {
            const attachment = await saveAttachment(item.base64, item.mime);
            items.push({ type: 'image', attachment, mime: item.mime });
        }
    }
    return items;
}

/** 定时清理: 删掉超过保留期的附件文件 */
export function startAttachmentCleanup(): void {
    const run = async (): Promise<void> => {
        try {
            await fs.mkdir(ATTACH_DIR, { recursive: true });
            const names = await fs.readdir(ATTACH_DIR);
            const deadline = Date.now() - config.attachmentTtlS * 1000;
            let removed = 0;
            for (const name of names) {
                const file = path.join(ATTACH_DIR, name);
                const stat = await fs.stat(file).catch(() => undefined);
                if (stat && stat.mtimeMs < deadline) {
                    await fs.unlink(file).catch(() => undefined);
                    removed++;
                }
            }
            if (removed) logger('chat', `清理了 ${removed} 个过期附件`);
        } catch (e) {
            logger('chat', `附件清理失败: ${describeError(e)}`, 'warn');
        }
    };
    void run();
    const timer = setInterval(() => void run(), 6 * 3600 * 1000);
    timer.unref?.();
}
