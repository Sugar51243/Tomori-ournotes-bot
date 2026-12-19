import type { ImportChangeDelta, ImportChanges } from '@/types/api';

/** 某一类的变动文案：+2 / -1 / 改3 */
export function importDeltaText(delta: ImportChangeDelta): string {
    return [delta.added ? `+${delta.added}` : '', delta.removed ? `-${delta.removed}` : '', delta.changed ? `改${delta.changed}` : '']
        .filter(Boolean)
        .join('/');
}

/** 导入摘要：只列有变动的类别 */
export function importChangesText(changes: ImportChanges): string {
    const rows: Array<[string, ImportChangeDelta]> = [
        ['成员卡', changes.members],
        ['留影卡', changes.supports],
        ['角色', changes.characters],
        ['道具', changes.items],
        ['乐队道具', changes.bandItems],
        ['歌曲', changes.songs],
        ['B25 榜', changes.b25],
    ];
    return rows
        .filter(([, delta]) => delta.added + delta.removed + delta.changed > 0)
        .map(([label, delta]) => `${label} ${importDeltaText(delta)}`)
        .join('、');
}
