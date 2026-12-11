import type { GameAccountCards, GameAccountItems, GameAccountSongs, GameAccountUpload } from '../types/gameAccount';

/**
 * 导入记录的「本次改了哪些数据」摘要。
 *
 * 只在**覆盖已有记录**时有意义；新建记录等价于全部新增。
 * 计数口径：每个 id 算一项 —— 新增 / 删除 / 修改（同一 id 的字段有变化）。
 */
export interface ChangeDelta {
    added: number;
    removed: number;
    changed: number;
}

export interface ImportChanges {
    members: ChangeDelta;
    supports: ChangeDelta;
    characters: ChangeDelta;
    items: ChangeDelta;
    bandItems: ChangeDelta;
    songs: ChangeDelta;
    /** B25 榜（按 曲 × 难度 计；totalRating 是聚合值，不单独计数） */
    b25: ChangeDelta;
    /** 所有类别的 added + removed + changed 之和 */
    total: number;
}

export interface OldAccountData {
    cards: GameAccountCards | null;
    items: GameAccountItems | null;
    songs: GameAccountSongs | null;
}

const emptyDelta = (): ChangeDelta => ({ added: 0, removed: 0, changed: 0 });

/** 按 key 建索引；重复 key 时后出现的覆盖前面的（与客户端按 id 查询的口径一致） */
function byKey<T>(rows: readonly T[] | null | undefined, keyOf: (row: T) => string): Map<string, T> {
    const map = new Map<string, T>();
    for (const row of rows ?? []) map.set(keyOf(row), row);
    return map;
}

function diffRows<T>(
    oldRows: readonly T[] | null | undefined,
    newRows: readonly T[] | null | undefined,
    keyOf: (row: T) => string
): ChangeDelta {
    const before = byKey(oldRows, keyOf);
    const after = byKey(newRows, keyOf);
    const delta = emptyDelta();
    for (const [key, row] of after) {
        const old = before.get(key);
        if (!old) delta.added += 1;
        else if (JSON.stringify(old) !== JSON.stringify(row)) delta.changed += 1;
    }
    for (const key of before.keys()) if (!after.has(key)) delta.removed += 1;
    return delta;
}

const sum = (delta: ChangeDelta): number => delta.added + delta.removed + delta.changed;

/** 对比旧记录与本次上传，得到导入摘要 */
export function diffImport(old: OldAccountData, next: GameAccountUpload): ImportChanges {
    const members = diffRows(old.cards?.members, next.cards.members, row => String(row[0]));
    const supports = diffRows(old.cards?.supports, next.cards.supports, row => String(row[0]));
    const characters = diffRows(old.cards?.characters, next.cards.characters, row => String(row[0]));
    const items = diffRows(old.items?.items, next.items.items, row => String(row[0]));
    const bandItems = diffRows(old.items?.bandItems, next.items.bandItems, row => String(row[0]));
    const songs = diffRows(old.songs?.results, next.songs.results, row => String(row[0]));
    // B25 只按 曲 × 难度 计；totalRating 是由 top 推出来的聚合，不单独算一项
    const b25 = diffRows(old.songs?.b25?.top, next.songs.b25.top, row => `${row[0]}|${row[1]}`);

    return {
        members,
        supports,
        characters,
        items,
        bandItems,
        songs,
        b25,
        total:
            sum(members) +
            sum(supports) +
            sum(characters) +
            sum(items) +
            sum(bandItems) +
            sum(songs) +
            sum(b25),
    };
}
