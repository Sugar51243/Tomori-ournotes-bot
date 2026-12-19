import type {
    ExactAnswer,
    ExactEventRewardValue,
    ExactFraction,
    ExactInterval,
    ExactIssue,
    ExactOrderStat,
    ExactPayoffValue,
    ExactResult,
    ExactTeam,
    ExactTeamLevel,
    ExactTeamPair,
    ExactTeamSongScore,
    ExactValue,
    ExactGrowthReport,
    ExactGrowthScenario,
    ExactGrowthSnapshot,
} from './exactTypes';

/**
 * 解析引擎回答 `ournotes-deck.account-recommendation/1` 与养成评估 `moenotes.deck-growth/1`。
 * 引擎输入输出是精确 JSON 文本（大整数与有理数用字符串保真），这里只做展示层需要的结构化。
 */

export const EXACT_ANSWER_FORMAT = 'ournotes-deck.account-recommendation/1';
export const EXACT_GROWTH_FORMAT = 'moenotes.deck-growth/1';

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const int = (v: unknown, fallback = 0): number =>
    typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : fallback;

function parseFraction(raw: unknown): ExactFraction | null {
    if (!record(raw)) return null;
    const numerator = raw.numerator;
    const denominator = raw.denominator;
    if (typeof numerator === 'number' && Number.isFinite(numerator)) {
        return { numerator: String(Math.trunc(numerator)), denominator: '1' };
    }
    if (typeof numerator !== 'string' || !/^-?\d+$/.test(numerator)) return null;
    if (typeof denominator === 'number' && Number.isFinite(denominator)) {
        return { numerator, denominator: String(Math.trunc(denominator)) };
    }
    if (typeof denominator !== 'string' || !/^\d+$/.test(denominator)) return null;
    return { numerator, denominator };
}

function parseInterval(raw: unknown): ExactInterval | null {
    if (!record(raw)) return null;
    const lower = num(raw.lower);
    const upper = num(raw.upper);
    const exactRaw = record(raw.exact) ? raw.exact : raw;
    const exactLower = parseFraction(exactRaw.lower ?? lower);
    const exactUpper = parseFraction(exactRaw.upper ?? upper);
    if (lower === null || upper === null || !exactLower || !exactUpper) return null;
    return { lower, upper, exact: { lower: exactLower, upper: exactUpper } };
}

function parsePayoff(raw: unknown): ExactPayoffValue | null {
    if (!record(raw)) return null;
    const score = num(raw.score);
    if (score === null) return null;
    return { score, exact: parseFraction(raw.exact), interval: parseInterval(raw.interval) };
}

function parseValue(raw: unknown): ExactValue | null {
    if (!record(raw)) return null;
    const score = num(raw.score);
    if (score === null) return null;
    const payoff = record(raw.payoff) ? parsePayoff(raw.payoff) : null;
    return { score, exact: parseFraction(raw.exact), interval: parseInterval(raw.interval), payoff };
}

function parseStat(raw: unknown): ExactOrderStat | null {
    if (!record(raw)) return null;
    const score = num(raw.score);
    if (score === null || !Array.isArray(raw.order)) return null;
    return { score, order: raw.order.filter((v): v is number => typeof v === 'number') };
}

function parsePair(raw: unknown): ExactTeamPair {
    if (!record(raw)) return { member: 0, snap: null };
    return {
        member: int(raw.member),
        snap: raw.snap === null || raw.snap === undefined ? null : int(raw.snap),
    };
}

function parseTeamLevels(raw: unknown): ExactTeamLevel[] | undefined {
    if (!Array.isArray(raw)) return undefined;
    const out: ExactTeamLevel[] = [];
    for (const level of raw) {
        if (!record(level)) continue;
        let value = 0;
        if (record(level.value)) value = num(level.value.score) ?? 0;
        else if (num(level.value) !== null) value = num(level.value)!;
        const terms: number[] = [];
        if (Array.isArray(level.terms)) {
            for (const term of level.terms) {
                if (record(term) && num(term.score) !== null) terms.push(num(term.score)!);
                else if (num(term) !== null) terms.push(num(term)!);
            }
        }
        out.push({ value, terms });
    }
    return out;
}

function parseEventRewards(raw: unknown): ExactTeam['eventRewards'] | undefined {
    if (!record(raw)) return undefined;
    const out: Record<string, ExactEventRewardValue> = {};
    for (const key of ['challengePoints', 'eventPoints', 'eventItems']) {
        const v = raw[key];
        if (!record(v)) continue;
        const score = num(v.score);
        if (score === null) continue;
        out[key] = { score, exact: parseFraction(v.exact), interval: parseInterval(v.interval) };
    }
    return Object.keys(out).length ? out : undefined;
}

function parseAggregate(raw: unknown): ExactTeam['aggregate'] | undefined {
    if (!record(raw) || raw.kind !== 'mean' || !Array.isArray(raw.songs)) return undefined;
    const songs: ExactTeamSongScore[] = [];
    for (const part of raw.songs) {
        if (!record(part) || !record(part.song) || !Number.isInteger(part.song.musicId)) continue;
        const mean = num(part.mean);
        if (mean === null) continue;
        songs.push({
            song: { musicId: part.song.musicId as number, difficulty: String(part.song.difficulty ?? 'expert') },
            power: num(part.power) ?? 0,
            mean,
            min: num(part.min) ?? mean,
            median: num(part.median) ?? mean,
            max: num(part.max) ?? mean,
        });
    }
    return songs.length ? { kind: 'mean', songs } : undefined;
}

function parseTeam(raw: unknown, index: number, inheritedRankProof: boolean): ExactTeam | null {
    if (!record(raw) || !record(raw.layout)) return null;
    const layout = raw.layout;
    if (!Array.isArray(layout.members) || layout.members.length !== 5 || !Array.isArray(layout.snaps) || layout.snaps.length !== 5) {
        return null;
    }
    const members = layout.members.map(v => int(v));
    const snaps = layout.snaps.map(v => (v === null || v === undefined ? null : int(v)));
    const pairFromLayout = (slot: number): ExactTeamPair => ({ member: members[slot]!, snap: snaps[slot] ?? null });
    const leader = record(raw.leader) ? parsePair(raw.leader) : pairFromLayout(2);
    const others = Array.isArray(raw.others)
        ? raw.others.map(parsePair)
        : [0, 1, 3, 4].map(pairFromLayout);
    const orders = record(raw.orders)
        ? {
              count: int(raw.orders.count),
              min: parseStat(raw.orders.min) ?? { score: 0, order: [0, 1, 2, 3, 4] },
              median: parseStat(raw.orders.median) ?? { score: 0, order: [0, 1, 2, 3, 4] },
              max: parseStat(raw.orders.max) ?? { score: 0, order: [0, 1, 2, 3, 4] },
          }
        : null;
    const bonusPercent = num(raw.bonusPercent);
    const song = record(raw.song) && Number.isInteger(raw.song.musicId)
        ? { musicId: raw.song.musicId as number, difficulty: String(raw.song.difficulty ?? 'expert') }
        : undefined;
    const aggregate = parseAggregate(raw.aggregate);
    const eventRewards = parseEventRewards(raw.eventRewards);
    return {
        rank: num(raw.rank) ?? index + 1,
        rankCertified: raw.rankCertified === undefined ? inheritedRankProof : raw.rankCertified === true,
        ...(song ? { song } : {}),
        ...(aggregate ? { aggregate } : {}),
        leader,
        others,
        layout: { members, snaps },
        power: num(raw.power) ?? 0,
        value: parseValue(raw.value),
        ...(bonusPercent !== null ? { bonusPercent } : {}),
        levels: parseTeamLevels(raw.levels),
        orders,
        bestOrder: parseStat(raw.bestOrder),
        ...(eventRewards ? { eventRewards } : {}),
    };
}

function parseIssues(raw: unknown): ExactIssue[] {
    if (!Array.isArray(raw)) return [];
    return raw.filter(record).map(item => ({
        path: String(item.path ?? ''),
        code: String(item.code ?? ''),
        message: String(item.message ?? ''),
    }));
}

export function parseExactAnswer(json: string): ExactAnswer {
    const raw: unknown = JSON.parse(json);
    if (!record(raw) || raw.format !== EXACT_ANSWER_FORMAT) {
        throw new Error('不是精确组卡引擎的回答');
    }
    const status = raw.status;
    if (status !== 'ok' && status !== 'incomplete' && status !== 'invalid' && status !== 'failed') {
        throw new Error('未知的回答状态');
    }
    let result: ExactResult | null = null;
    if (status === 'ok' && record(raw.result)) {
        const r = raw.result;
        const o = record(r.optimality) ? r.optimality : {};
        const phase = r.phase === 'preprocess' || r.phase === 'search' || r.phase === 'proof' || r.phase === 'done'
            ? r.phase
            : 'search';
        const account = record(r.account) && record(r.account.cards) ? r.account.cards : {};
        const metricObj = record(r.metric) ? r.metric : {};
        const teamsRaw = Array.isArray(r.teams) ? r.teams : [];
        const proven = o.proven === true;
        const teams = teamsRaw
            .map((t, i) => parseTeam(t, i, proven))
            .filter((t): t is ExactTeam => t !== null);
        const levels = Array.isArray(metricObj.levels)
            ? metricObj.levels.map(level =>
                  Array.isArray(level)
                      ? level
                            .filter(record)
                            .map(term => ({ kind: String(term.kind ?? ''), weight: int(term.weight, 1) }))
                      : []
              )
            : undefined;
        result = {
            phase,
            ...(record(r.coverage)
                ? {
                      coverage: {
                          covered: int(r.coverage.covered),
                          total: int(r.coverage.total),
                          proven: int(r.coverage.proven),
                      },
                  }
                : {}),
            elapsedMs: num(r.elapsedMs),
            optimality: {
                proven,
                lowerBound: num(o.lowerBound),
                upperBound: num(o.upperBound),
                fraction: num(o.fraction),
            },
            teams,
            coversAllOwnedCards: account.coversAllOwnedCards !== false,
            metric: typeof metricObj.kind === 'string' ? metricObj.kind : metricObj.kind === undefined ? 'score' : String(metricObj.kind),
            ...(levels ? { levels } : {}),
            aggregation: r.aggregation === 'maximum' ? 'maximum' : 'expected',
            goalKind: record(r.goal) && typeof r.goal.kind === 'string' ? r.goal.kind : null,
            exitReason: typeof r.exitReason === 'string' ? r.exitReason : null,
            play: record(r.goal) && record(r.goal.play) && num(r.goal.play.judged) !== null && num(r.goal.play.misses) !== null
                ? { judged: num(r.goal.play.judged)!, misses: num(r.goal.play.misses)! }
                : null,
        };
    }
    return {
        final: raw.final === true,
        status,
        missing: parseIssues(raw.missing),
        errors: parseIssues(raw.errors),
        result,
    };
}

// ---------------------------------------------------------------- 养成评估

function parseGrowthSnapshot(raw: unknown): ExactGrowthSnapshot | null {
    if (!record(raw)) return null;
    const primary = num(raw.primary);
    if (primary === null) return null;
    const lexVector = Array.isArray(raw.lexVector) ? raw.lexVector.map(v => String(v)) : undefined;
    return {
        primary,
        score: num(raw.score),
        power: num(raw.power) ?? 0,
        ...(lexVector ? { lexVector } : {}),
        ...(num(raw.orders) !== null ? { orders: num(raw.orders)! } : {}),
    };
}

function parseGrowthScenario(raw: unknown): ExactGrowthScenario | null {
    if (!record(raw)) return null;
    const slot = num(raw.slot);
    const cardId = num(raw.cardId);
    const kind = raw.kind === 'snap' ? 'snap' : 'member';
    const action = typeof raw.action === 'string' ? raw.action : '';
    const after = parseGrowthSnapshot(raw.after);
    if (slot === null || cardId === null || !action || !after) return null;
    return {
        slot: Math.trunc(slot),
        kind,
        cardId: Math.trunc(cardId),
        action: action as ExactGrowthScenario['action'],
        ...(typeof raw.target === 'string' ? { target: raw.target } : {}),
        from: num(raw.from),
        to: num(raw.to),
        after,
        primaryGain: num(raw.primaryGain) ?? 0,
        scoreGain: num(raw.scoreGain) ?? 0,
        powerGain: num(raw.powerGain) ?? 0,
    };
}

export function parseExactGrowth(json: string): ExactGrowthReport {
    const raw: unknown = JSON.parse(json);
    if (!record(raw) || raw.format !== EXACT_GROWTH_FORMAT) {
        throw new Error('不是养成评估的回答');
    }
    const status = raw.status === 'ok' || raw.status === 'incomplete' ? raw.status : 'invalid';
    const scenarios = Array.isArray(raw.scenarios)
        ? raw.scenarios.map(parseGrowthScenario).filter((s): s is ExactGrowthScenario => s !== null)
        : [];
    const cards = Array.isArray(raw.cards)
        ? raw.cards.filter(record).map(c => ({
              slot: int(c.slot),
              kind: c.kind === 'snap' ? ('snap' as const) : ('member' as const),
              cardId: int(c.cardId),
              status: String(c.status ?? ''),
          }))
        : [];
    return {
        format: EXACT_GROWTH_FORMAT,
        status,
        metricKind: String(raw.metricKind ?? ''),
        baseline: parseGrowthSnapshot(raw.baseline),
        scenarios,
        cards,
        elapsedMs: num(raw.elapsedMs) ?? 0,
        ...(typeof raw.message === 'string' ? { message: raw.message } : {}),
    };
}

/** 把有理数格式化为近似小数文本（展示用） */
export function fractionText(f: ExactFraction | null | undefined, digits = 2): string {
    if (!f) return '—';
    try {
        const n = Number(f.numerator);
        const d = Number(f.denominator);
        if (!Number.isFinite(n) || !Number.isFinite(d) || d === 0) return `${f.numerator}/${f.denominator}`;
        return (n / d).toLocaleString('zh-CN', { maximumFractionDigits: digits });
    } catch {
        return `${f.numerator}/${f.denominator}`;
    }
}
