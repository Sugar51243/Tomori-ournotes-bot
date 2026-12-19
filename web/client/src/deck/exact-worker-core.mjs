// 精确组卡 Worker 核心（协议 tomori.deck-worker/1）。
// 依赖注入 post / fetch / digest / now / loadSolver，方便在 Node 里直接测试。

export const EXACT_WORKER_PROTOCOL = 'tomori.deck-worker/1';

const HEX64 = /^[0-9a-f]{64}$/;
const DECK_DATA_FORMAT = 'nnnotes.deck-data/1';
const MASTER_OVERLAY_FORMAT = 'tomori.deck-master-overlay/1';
const CHART_OVERLAY_FORMAT = 'tomori.deck-chart-overlay/1';

class Failure extends Error {
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}

const describe = error => (error instanceof Error ? error.message : String(error));
const hex = buffer => Array.from(new Uint8Array(buffer), v => v.toString(16).padStart(2, '0')).join('');
const record = value => !!value && typeof value === 'object' && !Array.isArray(value);
const positiveId = value => Number.isSafeInteger(value) && value > 0;

const DIFF_COLUMNS = [
    ['easy', '_easyID'],
    ['normal', '_normalID'],
    ['hard', '_hardID'],
    ['expert', '_expertID'],
];

// 引擎 master::TABLES 要求这些表必须存在（零行允许）；老 deck-data 快照里没有它们。
const REQUIRED_TABLE_DEFAULTS = {
    MasterArenaLeagueRegulation: ['_id', '_leagueId', '_liveMusicType', '_gekisouMission1', '_gekisouMission2', '_gekisouMission3', '_startAt', '_endAt'],
    MasterTryMusic: ['_id', '_eventId', '_liveMusicId', '_liveMusicType'],
    MasterTryMission: [
        '_id', '_eventId', '_missionType', '_descriptionTextId', '_level', '_tryType', '_achievementCount', '_value',
        '_isEx', '_isTryMusicOnly', '_isAssistDisallowed', '_liveMusicType', '_useMusicDifficulty', '_musicDifficulty',
        '_musicLevel', '_notesJudgement', '_bandId', '_missionRewardIds', '_rewardEventPoint',
    ],
};

function tableRows(master, name) {
    const table = master && master[name];
    if (!record(table) || !Array.isArray(table.columns) || !Array.isArray(table.rows)) return [];
    const columns = table.columns;
    const out = [];
    for (const row of table.rows) {
        if (!Array.isArray(row) || row.length !== columns.length) continue;
        const obj = {};
        for (let i = 0; i < columns.length; i++) obj[columns[i]] = row[i];
        out.push(obj);
    }
    return out;
}

function numOf(v) {
    const n = Number(v);
    return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function hasLuckOf(row) {
    const missions = [row._gekisouMission1, row._gekisouMission2, row._gekisouMission3];
    if (missions.includes(2)) return true;
    return missions.every(m => m === 1 || m === 3) ? false : null;
}

function rewardGroupSupport(rows) {
    const groups = new Map();
    for (const row of rows) {
        const groupId = numOf(row._eventGroup);
        if (!positiveId(groupId)) continue;
        const group = groups.get(groupId) ?? { grades: new Set(), supported: true };
        const rank = row._scoreRank;
        if (
            !Number.isSafeInteger(rank) || rank < 0 ||
            group.grades.has(rank) ||
            numOf(row._probability) !== 10000
        ) {
            group.supported = false;
        }
        group.grades.add(rank);
        groups.set(groupId, group);
    }
    return groups;
}

export function buildCatalog(data, overlayEvents, warnings) {
    const master = data.master || {};
    const charts = Array.isArray(data.charts) ? data.charts : [];
    const chartIds = new Set(charts.filter(c => record(c) && positiveId(c.scoreId)).map(c => c.scoreId));

    const liveMusics = tableRows(master, 'MasterLiveMusic');
    const musics = liveMusics
        .map(row => ({
            id: numOf(row._id),
            difficulties: DIFF_COLUMNS.filter(([, col]) => positiveId(row[col]) && chartIds.has(row[col])).map(([d]) => d),
            hasLuck: hasLuckOf(row),
        }))
        .filter(m => positiveId(m.id))
        .sort((a, b) => a.id - b.id);

    const challengeMusics = tableRows(master, 'MasterChallengeMusic')
        .filter(row => positiveId(numOf(row._id)) && positiveId(numOf(row._eventId)) && positiveId(numOf(row._liveMusicId)))
        .map(row => ({
            id: numOf(row._id),
            eventId: numOf(row._eventId),
            musicId: numOf(row._liveMusicId),
            musicType: numOf(row._musicType),
            missions: [numOf(row._gekisouMission1), numOf(row._gekisouMission2), numOf(row._gekisouMission3)],
        }));

    const tryMusics = tableRows(master, 'MasterTryMusic')
        .filter(row => positiveId(numOf(row._id)) && positiveId(numOf(row._eventId)) && positiveId(numOf(row._liveMusicId)))
        .map(row => ({ id: numOf(row._id), eventId: numOf(row._eventId), musicId: numOf(row._liveMusicId) }));

    const arenaMusicRows = tableRows(master, 'MasterArenaMusic').filter(row => positiveId(numOf(row._id)));
    const hasArenaMusicId = arenaMusicRows.some(row => positiveId(numOf(row._liveMusicId)));
    const arenaMusics = hasArenaMusicId
        ? arenaMusicRows
              .filter(row => positiveId(numOf(row._liveMusicId)))
              .map(row => ({ id: numOf(row._id), musicId: numOf(row._liveMusicId) }))
        : [];

    const arenaRegulations = tableRows(master, 'MasterArenaLeagueRegulation')
        .filter(row => positiveId(numOf(row._id)))
        .map(row => ({
            id: numOf(row._id),
            leagueId: numOf(row._leagueId),
            musicType: numOf(row._liveMusicType),
            missions: [numOf(row._gekisouMission1), numOf(row._gekisouMission2), numOf(row._gekisouMission3)],
            startAt: typeof row._startAt === 'string' ? row._startAt : '',
            endAt: typeof row._endAt === 'string' ? row._endAt : '',
        }));

    const eventRows = tableRows(master, 'MasterEvent').filter(row => positiveId(numOf(row._id)));
    let events = [];
    if (Array.isArray(overlayEvents) && overlayEvents.length) {
        events = overlayEvents
            .filter(e => record(e) && positiveId(numOf(e.id)))
            .map(e => ({
                id: numOf(e.id),
                name: typeof e.name === 'string' ? e.name : `活动 ${numOf(e.id)}`,
                startAt: typeof e.startAt === 'string' ? e.startAt : '',
                endAt: typeof e.endAt === 'string' ? e.endAt : '',
                displayEndAt: typeof e.displayEndAt === 'string' ? e.displayEndAt : '',
                eventType: numOf(e.eventType),
                itemId: numOf(e.itemId),
            }));
    } else {
        events = eventRows.map(row => ({
            id: numOf(row._id),
            name: `活动 ${numOf(row._id)}`,
            startAt: typeof row._startAt === 'string' ? row._startAt : '',
            endAt: typeof row._endAt === 'string' ? row._endAt : '',
            displayEndAt: typeof row._displayEndAt === 'string' ? row._displayEndAt : '',
            eventType: numOf(row._eventType),
            itemId: numOf(row._eventItemId),
        }));
    }
    events.sort((a, b) => a.id - b.id);

    const normalGroups = rewardGroupSupport(tableRows(master, 'MasterLiveEventReward'));
    const challengeGroups = rewardGroupSupport(tableRows(master, 'MasterChallengeLiveEventReward'));
    const rewardByEventId = new Map();
    for (const row of eventRows) {
        const id = numOf(row._id);
        const itemId = numOf(row._eventItemId);
        if (!positiveId(id) || !positiveId(itemId)) continue;
        rewardByEventId.set(id, {
            id,
            itemId,
            normal: normalGroups.get(numOf(row._liveEventRewardGroup))?.supported === true,
            challenge: challengeGroups.get(numOf(row._challengeLiveEventRewardGroup))?.supported === true,
        });
    }

    return {
        eventIds: events.map(e => e.id),
        events,
        musics,
        challengeMusics,
        tryMusics,
        arenaMusics,
        arenaRegulations,
        eventItemRewards: [...rewardByEventId.values()].sort((a, b) => a.id - b.id),
    };
}

function missingChartScoreIds(master, existingCharts) {
    const liveMusics = tableRows(master, 'MasterLiveMusic');
    const scoreIds = new Set(tableRows(master, 'MasterLiveMusicScore').map(row => numOf(row._id)).filter(positiveId));
    const existing = new Set(existingCharts.filter(c => record(c) && positiveId(c.scoreId)).map(c => c.scoreId));
    const missing = new Set();
    for (const row of liveMusics) {
        for (const [, col] of DIFF_COLUMNS) {
            const id = numOf(row[col]);
            if (positiveId(id) && scoreIds.has(id) && !existing.has(id)) missing.add(id);
        }
    }
    return [...missing].sort((a, b) => a - b);
}

function validOverlayChart(chart) {
    if (!record(chart) || !positiveId(chart.scoreId)) return false;
    const notes = chart.notes;
    if (!record(notes)) return false;
    const n = Array.isArray(notes.id) ? notes.id.length : -1;
    if (n <= 0) return false;
    for (const key of ['id', 'op', 'judgementType', 'timeMs']) {
        if (!Array.isArray(notes[key]) || notes[key].length !== n) return false;
    }
    if (!record(chart.skillEvents) || !Array.isArray(chart.skillEvents.timeMs)) return false;
    if (!record(chart.fevers) || !Array.isArray(chart.fevers.startMs) || !Array.isArray(chart.fevers.endMs)) return false;
    if (chart.fevers.startMs.length !== chart.fevers.endMs.length) return false;
    return true;
}

export async function loadDeckSolverModule({ glue, wasm }) {
    const url = URL.createObjectURL(new Blob([glue], { type: 'text/javascript' }));
    let module;
    try {
        module = await import(url);
    } finally {
        URL.revokeObjectURL(url);
    }
    if (typeof module.default !== 'function') throw new Error('引擎 JS 胶水没有默认初始化导出');
    await module.default({ module_or_path: wasm });
    if (typeof module.DeckSolver !== 'function') throw new Error('引擎没有导出 DeckSolver');
    return module.DeckSolver;
}

const FILES = [
    ['deckData', 'deck-data'],
    ['wasm', '引擎 WASM'],
    ['glue', '引擎 JS 胶水'],
];

function invalidInit(message) {
    if (message.protocol !== EXACT_WORKER_PROTOCOL) return '不支持的工作协议: ' + String(message.protocol);
    for (const [name] of FILES) {
        const url = message[name + 'Url'];
        const sha = message[name + 'Sha256'];
        const bytes = message[name + 'Bytes'];
        if (typeof url !== 'string' || !url || typeof sha !== 'string' || !HEX64.test(sha) || !Number.isSafeInteger(bytes) || bytes < 1) {
            return 'init 消息里的文件描述不完整: ' + name;
        }
    }
    if (typeof message.masterOverlayUrl !== 'string' || !message.masterOverlayUrl) return '缺少 masterOverlayUrl';
    if (typeof message.chartsOverlayUrl !== 'string' || !message.chartsOverlayUrl) return '缺少 chartsOverlayUrl';
    return null;
}

function invalidRun(message) {
    if (typeof message.jobId !== 'string' || !message.jobId || !Number.isSafeInteger(message.inputRevision)) return '任务绑定不合法';
    if (typeof message.accountJson !== 'string' || typeof message.requestJson !== 'string') return '引擎输入必须是 JSON 文本';
    if (typeof message.progressIntervalMs !== 'number' || !Number.isFinite(message.progressIntervalMs) || message.progressIntervalMs < 0) {
        return 'progressIntervalMs 不合法';
    }
    if (message.seedJson !== undefined && typeof message.seedJson !== 'string') return 'seedJson 必须是文本';
    return null;
}

function invalidGrowth(message) {
    if (typeof message.jobId !== 'string' || !message.jobId || !Number.isSafeInteger(message.inputRevision)) return '任务绑定不合法';
    if (typeof message.accountJson !== 'string' || typeof message.requestJson !== 'string' || typeof message.teamJson !== 'string') {
        return '养成评估输入必须是 JSON 文本';
    }
    return null;
}

/**
 * @param {{
 *   post: (message: object) => void,
 *   fetch?: (url: string, init?: RequestInit) => Promise<Response>,
 *   digest?: (bytes: ArrayBuffer) => Promise<ArrayBuffer>,
 *   now?: () => number,
 *   loadSolver?: (files: { glue: ArrayBuffer, wasm: ArrayBuffer }) => Promise<any>,
 * }} platform
 */
export function createExactWorkerCore({
    post,
    fetch: fetchImpl = (url, init) => {
        const options = { credentials: 'omit', ...(init || {}) };
        // 单次请求的超时：别让一个卡住的下载把整个 Worker 挂到主线程的初始化超时
        if (!options.signal && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
            options.signal = AbortSignal.timeout(150_000);
        }
        return globalThis.fetch(url, options);
    },
    digest = bytes => crypto.subtle.digest('SHA-256', bytes),
    now = () => performance.now(),
    loadSolver = loadDeckSolverModule,
}) {
    let queue = Promise.resolve();
    let initKey = null;
    let solver = null;
    let ready = null;
    let failure = null;
    let crashed = false;

    async function download(message, name, label) {
        const url = message[name + 'Url'];
        let body;
        try {
            const res = await fetchImpl(url);
            if (!res.ok) throw new Failure('network', `${label}: HTTP ${res.status} ${url}`);
            body = await res.arrayBuffer();
        } catch (error) {
            if (error instanceof Failure) throw error;
            throw new Failure('network', `${label}: ${describe(error)} ${url}`);
        }
        if (body.byteLength !== message[name + 'Bytes']) {
            throw new Failure('integrity', `${label}: ${body.byteLength} 字节，应为 ${message[name + 'Bytes']}`);
        }
        const actual = hex(await digest(body));
        if (actual !== message[name + 'Sha256']) {
            throw new Failure('integrity', `${label}: SHA-256 ${actual}，应为 ${message[name + 'Sha256']}`);
        }
        return body;
    }

    async function fetchOverlay(url, format, label) {
        try {
            const res = await fetchImpl(url);
            if (!res.ok) return null;
            const value = await res.json();
            if (!record(value) || value.format !== format) return null;
            return value;
        } catch {
            return null;
        }
    }

    async function fetchChartsOverlay(baseUrl, missingIds, warnings) {
        const charts = [];
        const musicLengthsMs = {};
        const seen = new Set();
        const BATCH = 100;
        for (let offset = 0; offset < missingIds.length; offset += BATCH) {
            const chunk = missingIds.slice(offset, offset + BATCH);
            const sep = baseUrl.includes('?') ? '&' : '?';
            const url = baseUrl + sep + 'ids=' + chunk.join(',');
            let parsed = null;
            try {
                const res = await fetchImpl(url);
                if (res.ok) parsed = await res.json();
            } catch {
                parsed = null;
            }
            if (!record(parsed) || parsed.format !== CHART_OVERLAY_FORMAT || !Array.isArray(parsed.charts)) {
                warnings.push('缺失谱面补齐请求失败（部分新曲可能不可选）');
                continue;
            }
            const lengths = record(parsed.musicLengthsMs) ? parsed.musicLengthsMs : {};
            for (const chart of parsed.charts) {
                if (!validOverlayChart(chart) || seen.has(chart.scoreId)) continue;
                seen.add(chart.scoreId);
                charts.push(chart);
                const len = lengths[String(chart.scoreId)] ?? chart.durationMs;
                if (Number.isSafeInteger(len) && len > 0) musicLengthsMs[String(chart.scoreId)] = len;
            }
        }
        return { charts, musicLengthsMs };
    }

    async function initialize(message) {
        const problem = invalidInit(message);
        if (problem) {
            post({ type: 'failed', code: 'protocol', message: problem });
            return;
        }
        const key = JSON.stringify([
            message.deckDataUrl, message.deckDataSha256, message.deckDataBytes,
            message.wasmUrl, message.wasmSha256, message.wasmBytes,
            message.glueUrl, message.glueSha256, message.glueBytes,
            message.masterOverlayUrl, message.chartsOverlayUrl,
        ]);
        if (initKey !== null) {
            if (key !== initKey) post({ type: 'failed', code: 'protocol', message: '这个 Worker 已绑定到另一套运行时' });
            else post(ready ?? failure);
            return;
        }
        initKey = key;
        const started = now();
        try {
            const [[deckData, wasm, glue], masterOverlay] = await Promise.all([
                Promise.all(FILES.map(([name, label]) => download(message, name, label))),
                fetchOverlay(message.masterOverlayUrl, MASTER_OVERLAY_FORMAT, '主数据 overlay'),
            ]);

            let data;
            try {
                data = JSON.parse(new TextDecoder().decode(deckData));
            } catch {
                throw new Failure('format', 'deck-data 不是合法 JSON');
            }
            if (!record(data) || data.format !== DECK_DATA_FORMAT || !record(data.master)) {
                throw new Failure('format', 'deck-data 格式不受支持');
            }
            const warnings = [];
            if (!masterOverlay) warnings.push('实时主数据补齐失败，已退回 deck-data 快照数据');
            const mergedMaster = {
                ...data.master,
                ...(masterOverlay && record(masterOverlay.master) ? masterOverlay.master : {}),
            };
            for (const [tableName, columns] of Object.entries(REQUIRED_TABLE_DEFAULTS)) {
                if (!record(mergedMaster[tableName])) mergedMaster[tableName] = { columns: [...columns], rows: [] };
            }

            const baseCharts = (Array.isArray(data.charts) ? data.charts : []).filter(c => record(c) && positiveId(c.scoreId));
            const missingIds = message.chartsOverlayUrl ? missingChartScoreIds(mergedMaster, baseCharts) : [];
            let hydrated = { charts: [], musicLengthsMs: {} };
            if (missingIds.length > 0) {
                hydrated = await fetchChartsOverlay(message.chartsOverlayUrl, missingIds, warnings);
            }
            const chartMap = new Map();
            for (const c of baseCharts) chartMap.set(c.scoreId, c);
            for (const c of hydrated.charts) if (!chartMap.has(c.scoreId)) chartMap.set(c.scoreId, c);
            const mergedCharts = [...chartMap.values()].sort((a, b) => a.scoreId - b.scoreId);

            const baseProvenance = record(data.provenance) ? data.provenance : {};
            const baseReplay = record(baseProvenance.replay) ? baseProvenance.replay : {};
            const baseLengths = record(baseReplay.musicLengthsMs) ? baseReplay.musicLengthsMs : {};
            const provenance = {
                ...baseProvenance,
                replay: { ...baseReplay, musicLengthsMs: { ...baseLengths, ...hydrated.musicLengthsMs } },
            };
            const mergedData = { ...data, master: mergedMaster, charts: mergedCharts, provenance };
            const mergedBytes = new TextEncoder().encode(JSON.stringify(mergedData));
            const mergedSha = hex(await digest(mergedBytes.buffer));

            let DeckSolver;
            try {
                DeckSolver = await loadSolver({ glue, wasm });
            } catch (error) {
                throw new Failure('init', '引擎加载失败: ' + describe(error));
            }
            let created;
            try {
                created = new DeckSolver(mergedBytes, { datasetId: mergedSha });
            } catch (error) {
                throw new Failure('init', 'DeckSolver 初始化失败: ' + describe(error));
            }
            const datasetId = typeof created.datasetId === 'string' ? created.datasetId : '';
            if (datasetId !== mergedSha) {
                created.free?.();
                throw new Failure('integrity', `引擎报告的数据集 ${datasetId || '(无)'} 与计算的 ${mergedSha} 不一致`);
            }
            let capabilitiesJson = null;
            if (typeof created.capabilities === 'function') {
                try {
                    capabilitiesJson = created.capabilities();
                } catch (error) {
                    created.free?.();
                    throw new Failure('init', '读取引擎能力失败: ' + describe(error));
                }
            }
            const catalog = buildCatalog(mergedData, masterOverlay ? masterOverlay.events : null, warnings);
            solver = created;
            ready = {
                type: 'ready',
                datasetId,
                initMs: now() - started,
                capabilitiesJson: typeof capabilitiesJson === 'string' ? capabilitiesJson : null,
                catalog,
                warnings,
            };
            post(ready);
        } catch (error) {
            failure = {
                type: 'failed',
                code: error instanceof Failure ? error.code : 'init',
                message: describe(error),
            };
            post(failure);
        }
    }

    function run(message) {
        const problem = invalidRun(message);
        const binding = typeof message.jobId === 'string' && message.jobId
            ? { jobId: message.jobId, ...(Number.isSafeInteger(message.inputRevision) ? { inputRevision: message.inputRevision } : {}) }
            : {};
        if (problem) {
            post({ type: 'failed', ...binding, code: 'protocol', message: problem });
            return;
        }
        const { jobId, inputRevision } = message;
        if (crashed) {
            post({ type: 'failed', ...binding, code: 'runtime', message: '引擎此前已崩溃，请重新载入' });
            return;
        }
        if (!solver) {
            post({
                type: 'failed',
                ...binding,
                code: failure ? failure.code : 'protocol',
                message: failure ? '初始化失败: ' + failure.message : 'Worker 尚未初始化',
            });
            return;
        }
        let resultJson;
        try {
            resultJson = solver.recommend(
                message.accountJson,
                message.requestJson,
                progressJson => {
                    if (typeof progressJson !== 'string') return;
                    try {
                        post({ type: 'progress', jobId, inputRevision, resultJson: progressJson });
                    } catch {
                        /* 页面已丢弃这个 Worker */
                    }
                },
                message.progressIntervalMs,
                message.seedJson
            );
        } catch (error) {
            crashed = true;
            post({ type: 'failed', ...binding, code: 'runtime', message: describe(error) });
            return;
        }
        if (typeof resultJson !== 'string') {
            crashed = true;
            post({ type: 'failed', ...binding, code: 'runtime', message: '引擎没有返回结果文本' });
            return;
        }
        try {
            post({ type: 'result', jobId, inputRevision, resultJson });
        } catch (error) {
            crashed = true;
            post({ type: 'failed', ...binding, code: 'protocol', message: describe(error) });
        }
    }

    function growth(message) {
        const problem = invalidGrowth(message);
        const binding = typeof message.jobId === 'string' && message.jobId
            ? { jobId: message.jobId, ...(Number.isSafeInteger(message.inputRevision) ? { inputRevision: message.inputRevision } : {}) }
            : {};
        if (problem) {
            post({ type: 'failed', ...binding, code: 'protocol', message: problem });
            return;
        }
        const { jobId, inputRevision } = message;
        if (crashed) {
            post({ type: 'failed', ...binding, code: 'runtime', message: '引擎此前已崩溃，请重新载入' });
            return;
        }
        if (!solver) {
            post({
                type: 'failed',
                ...binding,
                code: failure ? failure.code : 'protocol',
                message: failure ? '初始化失败: ' + failure.message : 'Worker 尚未初始化',
            });
            return;
        }
        if (typeof solver.evaluateGrowth !== 'function') {
            post({
                type: 'growthResult',
                jobId,
                inputRevision,
                growthJson: JSON.stringify({
                    format: 'moenotes.deck-growth/1',
                    status: 'invalid',
                    metricKind: 'power',
                    baseline: null,
                    scenarios: [],
                    cards: [],
                    elapsedMs: 0,
                    message: '当前引擎不支持养成评估',
                }),
            });
            return;
        }
        let growthJson;
        try {
            growthJson = solver.evaluateGrowth(message.accountJson, message.requestJson, message.teamJson);
        } catch (error) {
            crashed = true;
            post({ type: 'failed', ...binding, code: 'runtime', message: describe(error) });
            return;
        }
        if (typeof growthJson !== 'string') {
            crashed = true;
            post({ type: 'failed', ...binding, code: 'runtime', message: '引擎没有返回养成评估文本' });
            return;
        }
        post({ type: 'growthResult', jobId, inputRevision, growthJson });
    }

    async function dispatch(message) {
        if (!record(message)) {
            post({ type: 'failed', code: 'protocol', message: '消息不是对象' });
            return;
        }
        if (message.type === 'init') return initialize(message);
        if (message.type === 'run') return run(message);
        if (message.type === 'growth') return growth(message);
        post({ type: 'failed', code: 'protocol', message: '未知消息类型: ' + String(message.type) });
    }

    function handle(message) {
        const task = queue.then(() => dispatch(message));
        queue = task.catch(() => undefined);
        return task;
    }

    return { handle };
}
