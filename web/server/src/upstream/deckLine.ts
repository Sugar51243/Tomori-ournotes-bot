import type { Server } from '../constants';

/**
 * 精确组卡（ournotes-deck）的数据线。
 *
 * 上游歌曲数据按两条线发布：日服一条（jp），港澳台 / 韩 / 国际服共用另一条（intl —— 上游文件里
 * provenance.region 叫 tw，账号输入的 server 仍是 intl）。两条线的 deck-data 主数据版本可以不同，
 * 所以运行时描述（deck-data 地址 + 哈希）必须按线取。
 */
export type DeckLine = 'intl' | 'jp';

export function deckLineOf(server: Server): DeckLine {
    return server === 'jp' ? 'jp' : 'intl';
}

export function isDeckLine(v: unknown): v is DeckLine {
    return v === 'intl' || v === 'jp';
}

/** deck-data 里 provenance.region 的期望值：intl 线是 tw，jp 线是 jp。 */
export function deckDataRegionOf(line: DeckLine): 'tw' | 'jp' {
    return line === 'jp' ? 'jp' : 'tw';
}
