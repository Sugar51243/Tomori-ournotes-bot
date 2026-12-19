<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import NavIcon from '@/components/layout/NavIcon.vue';
import type { LiveOptionItem, PlayerLike } from './playerTypes';

export type { LiveOptionItem };
import { clearSavedSettings, loadSavedSettings, saveSettings } from './liveSettingsStore';

/**
 * 谱面显示设置（参考 bdon.moe 的快捷设置面板）。
 *
 * 选项**不是写死的**：播放器的 `optionItems()` 会给出游戏 Live 选项的名字、类型、
 * 取值范围和默认值，这里直接按元数据渲染。所以游戏加了新选项、或某张谱只开放一部分，
 * 都不用改代码。
 *
 * 最常用的四项（音符速度 / 轨道不透明度 / 滑条不透明度 / 引导线不透明度）直接摆在面板上，
 * 其余收进「更多」。选择存 localStorage，**跨谱面、跨板块通用** ——
 * 官方谱面区块与自制谱区块用的是同一个组件，所以设置自然一致。
 */

const props = defineProps<{ player: PlayerLike | null; ready: boolean }>();

/** 直接摆在面板上的四项 */
const PRIMARY = ['NoteSpeed', 'LaneOpacity', 'SlideOpacity', 'GuidelineOpacity'] as const;

const LABELS: Record<string, string> = {
    NoteSpeed: '音符速度',
    LaneOpacity: '轨道不透明度',
    SlideOpacity: '滑条不透明度',
    GuidelineOpacity: '引导线不透明度',
    GuideOpacity: '引导不透明度',
    LiveMusicVolume: '音乐音量',
    LiveSeVolume: '音效音量',
    LiveVoiceVolume: '人声音量',
    JudgePosition: '判定线位置',
    MirrorChart: '镜像谱面',
    GuidelineCount: '引导线数量',
};

const items = ref<LiveOptionItem[]>([]);
const expanded = ref(false);
/** 正在拖动中的值，避免每次 input 都打一次 setSettings */
const pending = ref<Record<string, number | boolean>>({});

function label(name: string): string {
    return LABELS[name] ?? name;
}

/**
 * 只列播放器说「这张谱提供」、没被隐藏、且真的会生效的选项。
 * `apply: "none"` 是游戏里那类纯界面开关（振动、FAST/SLOW 显示…），播放器不实现，
 * 放出来就是个转不动却没反应的控件。
 */
function visibleItems(): LiveOptionItem[] {
    return items.value.filter(i => i.offered && !i.hidden && i.apply !== 'none');
}

const primary = computed(() => PRIMARY.map(n => visibleItems().find(i => i.name === n)).filter((i): i is LiveOptionItem => !!i));
const others = computed(() => visibleItems().filter(i => !PRIMARY.includes(i.name as (typeof PRIMARY)[number])));

function refresh(): void {
    items.value = props.player ? props.player.optionItems() : [];
}

/**
 * 兜底：把上次的选择套上去。
 * 播放器创建时其实已经通过 `settings` 带上了（见 ChartStage），这里只是防止
 * 面板挂载得比播放器初始化早、或播放器版本换了之后选项名对不上。
 */
async function applySaved(): Promise<void> {
    if (!props.player) return;
    const saved = loadSavedSettings();
    const known = new Set(visibleItems().map(i => i.name));
    const usable = Object.fromEntries(Object.entries(saved).filter(([k]) => known.has(k)));
    if (!Object.keys(usable).length) return;
    await props.player.setSettings(usable).catch(() => undefined);
    refresh();
}

/** 拖动中只更新本地值（跟手），松手才真正下发 */
function onInput(item: LiveOptionItem, raw: number | boolean): void {
    pending.value = { ...pending.value, [item.name]: raw };
}

async function onCommit(item: LiveOptionItem, raw: number | boolean): Promise<void> {
    if (!props.player) return;
    try {
        await props.player.setSettings({ [item.name]: raw });
        saveSettings({ [item.name]: raw });
        refresh();
    } catch {
        // 少数选项要重新载入资源才生效；这里不打断播放，只把值回滚成播放器认定的当前值
        refresh();
    } finally {
        const next = { ...pending.value };
        delete next[item.name];
        pending.value = next;
    }
}

/** 滑块显示的是"待提交值"，否则显示播放器的当前值 */
function valueOf(item: LiveOptionItem): number | boolean {
    return pending.value[item.name] ?? item.value;
}

function toNum(v: number | boolean): number {
    return typeof v === 'number' ? v : v ? 1 : 0;
}

async function resetAll(): Promise<void> {
    if (!props.player) return;
    clearSavedSettings();
    await props.player.setSettings({}, { reset: true }).catch(() => undefined);
    refresh();
}

watch(
    () => [props.player, props.ready] as const,
    async ([p, ok]) => {
        if (!p || !ok) {
            items.value = [];
            return;
        }
        refresh();
        await applySaved();
    },
    { immediate: true }
);

/** 精度：浮点选项按范围自适应（0~2 两位小数，0~12 一位） */
function stepOf(item: LiveOptionItem): number {
    if (item.type === 'int') return 1;
    const span = item.range ? item.range[1] - item.range[0] : 1;
    return span <= 2 ? 0.01 : span <= 20 ? 0.1 : 1;
}

/**
 * 显示用的数值。
 * `NoteSpeed` 在内部以「速度 × 100」存（范围 100~1200），而游戏界面显示的是 5.00 这种，
 * 所以这里换算一下；其余选项按类型取整或保留小数。
 */
function displayValue(item: LiveOptionItem): string {
    const v = toNum(valueOf(item));
    if (item.name === 'NoteSpeed') return (v / 100).toFixed(2);
    if (item.type === 'int' || item.type === 'enum') return String(Math.round(v));
    return v.toFixed(stepOf(item) < 1 ? 2 : 0);
}
</script>

<template>
    <section v-if="primary.length || others.length" class="quick">
        <header class="head">
            <NavIcon name="chart" :size="15" />
            <h3>显示设置</h3>
            <span class="spacer" />
            <button class="link" @click="resetAll"><NavIcon name="undo" :size="12" /> 恢复默认</button>
        </header>

        <div class="grid">
            <label v-for="item in primary" :key="item.name" class="field">
                <span class="name">{{ label(item.name) }}</span>
                <input
                    v-if="item.range"
                    class="slider"
                    type="range"
                    :min="item.range[0]"
                    :max="item.range[1]"
                    :step="stepOf(item)"
                    :value="valueOf(item)"
                    @input="onInput(item, Number(($event.target as HTMLInputElement).value))"
                    @change="onCommit(item, Number(($event.target as HTMLInputElement).value))"
                />
                <input
                    v-else-if="item.type === 'bool'"
                    type="checkbox"
                    :checked="!!valueOf(item)"
                    @change="onCommit(item, ($event.target as HTMLInputElement).checked)"
                />
                <span v-if="item.range" class="val mono">{{ displayValue(item) }}</span>
            </label>
        </div>

        <button v-if="others.length" class="more" @click="expanded = !expanded">
            <NavIcon name="grid" :size="13" />
            {{ expanded ? '收起' : '更多设置' }}
            <NavIcon name="down" :size="12" :class="{ flip: expanded }" />
        </button>

        <div v-if="expanded" class="grid more-grid">
            <label v-for="item in others" :key="item.name" class="field">
                <span class="name" :title="item.name">{{ label(item.name) }}</span>
                <input
                    v-if="item.range"
                    class="slider"
                    type="range"
                    :min="item.range[0]"
                    :max="item.range[1]"
                    :step="stepOf(item)"
                    :value="valueOf(item)"
                    @input="onInput(item, Number(($event.target as HTMLInputElement).value))"
                    @change="onCommit(item, Number(($event.target as HTMLInputElement).value))"
                />
                <input
                    v-else-if="item.type === 'bool'"
                    type="checkbox"
                    :checked="!!valueOf(item)"
                    @change="onCommit(item, ($event.target as HTMLInputElement).checked)"
                />
                <select
                    v-else-if="item.values"
                    class="optsel"
                    :value="String(valueOf(item))"
                    @change="onCommit(item, Number(($event.target as HTMLSelectElement).value))"
                >
                    <option v-for="v in item.values" :key="String(v)" :value="String(v)">{{ v }}</option>
                </select>
                <span v-if="item.range" class="val mono">{{ displayValue(item) }}</span>
            </label>
        </div>
    </section>
</template>

<style scoped>
.quick {
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    padding: var(--space-3) var(--space-4);
}
.head { display: flex; align-items: center; gap: var(--space-2); margin-bottom: var(--space-3); color: var(--text-dim); }
.head h3 { font-size: var(--text-sm); font-weight: 600; }
.link { display: inline-flex; align-items: center; gap: 3px; background: none; border: 0; color: var(--text-mute); font-size: var(--text-xs); }
.link:hover { color: var(--accent); }

.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: var(--space-3) var(--space-5); }
.more-grid { margin-top: var(--space-3); padding-top: var(--space-3); border-top: 1px dashed var(--border); }

.field { display: flex; align-items: center; gap: var(--space-2); }
.name { flex: none; width: 7.5em; font-size: var(--text-xs); color: var(--text-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.slider { flex: 1; min-width: 80px; accent-color: var(--accent); }
.val { flex: none; width: 3.2em; text-align: right; font-size: var(--text-xs); color: var(--text-mute); }
.optsel {
    flex: 1;
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text);
    height: 26px;
    font-size: var(--text-xs);
}

.more {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    margin-top: var(--space-3);
    background: none;
    border: 0;
    color: var(--accent-2);
    font-size: var(--text-xs);
}
.flip { transform: rotate(180deg); }
</style>
