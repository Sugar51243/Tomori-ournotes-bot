import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config';
import { logger, describeError } from '../logger';
import { AppError } from '../http/errors';

/**
 * 社区内容的敏感词检测。
 *
 * 词库来自一个纯文本文件(默认 server/data/sensitive-words.txt, 一行一个词, # 开头是注释),
 * 改完不用重启 —— 按修改时间热加载。也可以在 .env 的 WEB_SENSITIVE_WORDS 里临时追加几个。
 *
 * 匹配前会做归一化: 全角转半角、转小写、去掉空白与常见分隔符,
 * 这样「敏 感 词」「敏-感-词」「ＳＥＮＳＩＴＩＶＥ」都挡得住 —— 这是最基本的绕过手法。
 */

const SAMPLE_FILE = `# 敏感词库
#
# 一行一个词，# 开头是注释，空行忽略。改完保存即生效，不用重启服务。
# 匹配时会忽略大小写、全角半角、以及词中间插入的空格和符号：
#   写了「广告」之后，「广 告」「广-告」「ＡＤ」这类写法一样会被拦下。
#
# 下面几行是格式示例，默认被注释掉了：
#
# 示例词一
# 示例词二
`;

/** 归一化时直接丢掉的字符: 空白 + 常见分隔符(中英文标点、符号) */
const SEPARATORS = /[\s　·・.\-_,，。、；;：:!！?？~～^*+=\\/|"'“”‘’()（）[\]【】<>《》@#$%&]/g;

/** 归一化: 全角转半角(NFKC) → 小写 → 去掉分隔符 */
export function normalizeForMatch(text: string): string {
    return text.normalize('NFKC').toLowerCase().replace(SEPARATORS, '');
}

interface WordList {
    words: string[];
    loadedAt: number;
    fileMtime: number;
}

let cache: WordList | undefined;
/** 文件修改时间的检查间隔: 每次请求都 stat 一下没必要, 但也不能太迟 */
const RECHECK_MS = 5000;

function filePath(): string {
    return path.isAbsolute(config.sensitiveWordsFile)
        ? config.sensitiveWordsFile
        : path.resolve(__dirname, '..', '..', config.sensitiveWordsFile);
}

/** 读原始词条(保留用户写的原样); 注释与空行不算 */
function readRawWords(): string[] {
    try {
        return fs
            .readFileSync(filePath(), 'utf8')
            .split(/\r?\n/)
            .map(line => line.trim())
            .filter(line => line && !line.startsWith('#'));
    } catch {
        return [];
    }
}

function readFileWords(): { words: string[]; mtime: number } {
    const file = filePath();
    try {
        const stat = fs.statSync(file);
        const words = readRawWords()
            // 归一化后存起来, 匹配时就不用每次再算一遍
            .map(normalizeForMatch)
            .filter(w => w.length > 0);
        return { words, mtime: stat.mtimeMs };
    } catch {
        // 文件不存在: 建一个带说明的空词库, 免得用户不知道格式
        try {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, SAMPLE_FILE, 'utf8');
            logger('sensitive', `已创建词库模板: ${file}（默认没有词条，按格式补充即可）`);
        } catch (e) {
            logger('sensitive', `词库文件不可用: ${describeError(e)}`, 'warn');
        }
        return { words: [], mtime: 0 };
    }
}

/** 取当前生效的词表(文件 + .env 内联), 按需热加载 */
function words(): string[] {
    const now = Date.now();
    const file = filePath();
    let mtime = 0;
    try {
        mtime = fs.statSync(file).mtimeMs;
    } catch {
        mtime = 0;
    }

    const current = cache;
    // 没缓存、距上次检查超过间隔、或文件被改过 —— 三种情况才重新读盘
    if (current && now - current.loadedAt <= RECHECK_MS && mtime === current.fileMtime) {
        return current.words;
    }

    const fromFile = readFileWords();
    const inline = config.sensitiveWords.map(normalizeForMatch).filter(Boolean);
    // 去重: 文件与 .env 里可能有同一个词
    const merged = [...new Set([...fromFile.words, ...inline])];
    if (current && merged.length !== current.words.length) {
        logger('sensitive', `词库已更新: ${merged.length} 条`);
    }
    const next: WordList = { words: merged, loadedAt: now, fileMtime: fromFile.mtime };
    cache = next;
    return next.words;
}

/** 命中检测; 返回匹配到的词(已归一化), 没命中就是空数组 */
export function findSensitive(text: string): string[] {
    if (!text) return [];
    const list = words();
    if (!list.length) return [];

    const normalized = normalizeForMatch(text);
    if (!normalized) return [];

    const hits: string[] = [];
    for (const word of list) {
        if (normalized.includes(word)) {
            hits.push(word);
            // 报三个足够用户定位问题了, 列一长串没有意义
            if (hits.length >= 3) break;
        }
    }
    return hits;
}

/**
 * 检查并抛错。用于所有社区写入点。
 * @param field 出错时提示的字段名, 例如「正文」「昵称」
 */
export function assertClean(text: string, field = '内容'): void {
    const hits = findSensitive(text);
    if (!hits.length) return;
    throw AppError.validation(`${field}包含不适合发布的词语：${hits.join('、')}。请修改后再提交`);
}

/** 供管理台/自检展示用 */
export function sensitiveWordCount(): number {
    return words().length;
}

/** 换词库文件后强制重载 */
export function resetSensitiveCache(): void {
    cache = undefined;
}

/**
 * 管理台读取词库。
 * 文件里的词与 .env 里追加的词**分开返回** —— 前者可以在界面里改, 后者只能去改 .env,
 * 混在一起展示会让人以为改了 .env 那条也能生效。
 */
export function getWordList(): { fileWords: string[]; inlineWords: string[]; file: string } {
    return {
        fileWords: readRawWords(),
        inlineWords: config.sensitiveWords.map(w => w.trim()).filter(Boolean),
        file: filePath(),
    };
}

/** 一条词的长度上限; 太长的"词"多半是误粘贴进来的整段文字 */
const MAX_WORD_LENGTH = 64;
const MAX_WORDS = 5000;

/**
 * 覆盖写入词库文件(界面里保存时用)。
 *
 * 保留文件开头的注释块 —— 那是格式说明, 覆盖掉的话下次打开文件就不知道该怎么写了。
 * 写完立刻清缓存, 所以保存后马上生效, 与手改文件是同一套热加载路径。
 */
export function setFileWords(input: unknown): { count: number } {
    if (!Array.isArray(input)) throw AppError.validation('词库格式不正确');

    const cleaned: string[] = [];
    const seen = new Set<string>();
    for (const raw of input) {
        if (typeof raw !== 'string') continue;
        const word = raw.trim();
        if (!word) continue;
        if (word.length > MAX_WORD_LENGTH) {
            throw AppError.validation(`「${word.slice(0, 20)}…」太长了，单个词不要超过 ${MAX_WORD_LENGTH} 个字符`);
        }
        // 匹配是按归一化后的形式做的, 所以按归一化结果去重
        const key = normalizeForMatch(word);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        cleaned.push(word);
        if (cleaned.length > MAX_WORDS) throw AppError.validation(`词库最多 ${MAX_WORDS} 条`);
    }

    const file = filePath();
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, `${existingHeader()}${cleaned.join('\n')}\n`, 'utf8');
    } catch (e) {
        logger('sensitive', `词库写入失败: ${describeError(e)}`, 'error');
        throw new AppError('INTERNAL', '词库保存失败，请检查文件权限');
    }

    resetSensitiveCache();
    logger('sensitive', `词库已更新: ${cleaned.length} 条`);
    return { count: cleaned.length };
}

/** 取文件开头的注释块; 没有就用默认模板的说明 */
function existingHeader(): string {
    try {
        const lines = fs.readFileSync(filePath(), 'utf8').split(/\r?\n/);
        const comments: string[] = [];
        for (const line of lines) {
            if (line.trim().startsWith('#')) comments.push(line);
            else if (line.trim() === '' && comments.length) continue;
            else if (line.trim() !== '') break; // 遇到词条就停
        }
        if (comments.length) return `${comments.join('\n')}\n\n`;
    } catch {
        /* 文件不存在/读不了, 用默认说明 */
    }
    return SAMPLE_FILE;
}

/**
 * 启动时调用: 把词库文件建出来。
 *
 * 不靠"第一次写入内容时顺带创建" —— 那样管理员在没人发帖之前根本不知道文件在哪、该写什么格式。
 * 启动就生成一个带说明的空文件, 日志里也报一下路径。
 */
export function initSensitiveWords(): void {
    const before = cache;
    const list = words();
    const file = filePath();
    if (!before) logger('sensitive', `词库: ${file}（当前 ${list.length} 条）`);
    if (list.length === 0) {
        logger('sensitive', '词库还是空的 —— 按文件里的说明逐行补充即可，保存后立即生效，不用重启');
    }
}
