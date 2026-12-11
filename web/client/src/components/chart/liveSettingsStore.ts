/**
 * 谱面显示设置的持久化。
 *
 * 单独抽出来是为了让「创建播放器」和「设置面板」用同一份存储 ——
 * 播放器创建时就要把上次的选择带上（`NoteSpeed` 这类的 `apply` 是 `boot`，
 * 建会话时给进去最稳妥），面板只负责后续的增改。
 *
 * 键是游戏的 Live 选项名，值是该选项的数值/布尔。
 * 播放器不认识的名字会被它自己忽略，所以换了播放器版本也不会炸。
 */

const STORAGE_KEY = 'tomori-live-settings';

export type LiveSettingValues = Record<string, number | boolean>;

export function loadSavedSettings(): LiveSettingValues {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return {};
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
        // 只收数字与布尔，挡掉手改 localStorage 塞进来的怪东西
        const out: LiveSettingValues = {};
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
        }
        return out;
    } catch {
        return {};
    }
}

export function saveSettings(values: LiveSettingValues): void {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...loadSavedSettings(), ...values }));
    } catch {
        /* 隐私模式下写不了，忽略 */
    }
}

export function clearSavedSettings(): void {
    try {
        localStorage.removeItem(STORAGE_KEY);
    } catch {
        /* 同上 */
    }
}
