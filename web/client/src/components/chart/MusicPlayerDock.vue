<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useUiStore } from '@/stores/ui';
import { LOOP_MODE_LABEL, useMusicPlayerStore } from '@/stores/musicPlayer';

/**
 * 底部常驻的曲目音频播放器（仅播放音频）。
 * 播放清单可展开/收起；循环模式由 store 持久化。
 * 谱面预览优先：预览播放时 store 会暂停曲目（见 ChartStage 里的 setPreviewPlaying）。
 */
const ui = useUiStore();
const player = useMusicPlayerStore();
const listOpen = ref(false);

const loopLabel = computed(() => LOOP_MODE_LABEL[player.loopMode]);

/** 桌面端侧栏展开时让开侧栏宽度；移动端抽屉是覆盖式的，直接贴满 */
const dockStyle = computed(() => ({
    left: ui.isMobile || !ui.sidebarOpen ? '0px' : 'var(--sidebar-w)',
}));

function fmt(sec: number): string {
    if (!Number.isFinite(sec) || sec < 0) return '0:00';
    const s = Math.floor(sec);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function onSeek(e: Event): void {
    player.seek(Number((e.target as HTMLInputElement).value));
}

function onVolume(e: Event): void {
    player.setVolume(Number((e.target as HTMLInputElement).value));
}

watch(
    () => player.tracks.length,
    n => {
        if (n === 0) listOpen.value = false;
    }
);
</script>

<template>
    <div v-if="player.hasTracks" class="dock-wrap" :style="dockStyle">
        <Transition name="fade">
            <section v-if="listOpen" class="playlist" aria-label="播放清单">
                <header class="pl-head">
                    <div class="pl-title">
                        <b>播放清单</b>
                        <span class="xs muted">{{ player.tracks.length }} 首</span>
                    </div>
                    <div class="pl-head-actions">
                        <button type="button" class="tiny" @click="player.clear()">清空清单</button>
                        <button type="button" class="tiny" aria-label="收起播放清单" @click="listOpen = false">收起 ✕</button>
                    </div>
                </header>
                <ol class="pl-list">
                    <li
                        v-for="(t, i) in player.tracks"
                        :key="t.id"
                        class="pl-item"
                        :class="{ on: i === player.currentIndex }"
                    >
                        <button
                            type="button"
                            class="pl-main"
                            :title="`播放：${t.title}`"
                            @click="player.playAt(i)"
                        >
                            <span class="pl-idx">
                                {{ i === player.currentIndex && player.playing ? '▶' : i + 1 }}
                            </span>
                            <span class="pl-cover">
                                <img v-if="t.jacketUrl" :src="t.jacketUrl" alt="" loading="lazy" />
                                <span v-else>♪</span>
                            </span>
                            <span class="pl-meta">
                                <span class="pl-name">
                                    {{ t.title }}
                                    <span v-if="t.sourceLabel" class="tag">{{ t.sourceLabel }}</span>
                                </span>
                                <span class="xs muted">{{ t.bandName }}</span>
                            </span>
                        </button>
                        <a
                            class="pl-btn"
                            :href="t.downloadUrl"
                            download
                            :title="`下载音频：${t.title}`"
                            :aria-label="`下载音频：${t.title}`"
                        >
                            ⬇
                        </a>
                        <button
                            type="button"
                            class="pl-btn"
                            :title="`从清单移除：${t.title}`"
                            :aria-label="`从清单移除：${t.title}`"
                            @click="player.removeTrack(i)"
                        >
                            ✕
                        </button>
                    </li>
                </ol>
            </section>
        </Transition>

        <div class="dock" role="region" aria-label="曲目音频播放器">
            <div class="now">
                <span class="cover">
                    <img v-if="player.currentTrack?.jacketUrl" :src="player.currentTrack.jacketUrl" alt="" />
                    <span v-else>♪</span>
                </span>
                <div class="now-meta">
                    <div class="now-title" :title="player.currentTrack?.title ?? ''">
                        {{ player.currentTrack?.title ?? '未选择曲目' }}
                    </div>
                    <div class="now-sub xs muted">
                        {{ player.currentTrack?.bandName }}
                        <template v-if="player.currentTrack?.sourceLabel"> · {{ player.currentTrack.sourceLabel }}</template>
                        <span v-if="player.previewPlaying" class="preview-tag">谱面预览优先 · 已暂停</span>
                    </div>
                </div>
            </div>

            <div class="controls">
                <button type="button" class="ctl" title="上一首" aria-label="上一首" @click="player.prev()">⏮</button>
                <button
                    type="button"
                    class="ctl main"
                    :title="player.playing ? '暂停' : '播放'"
                    :aria-label="player.playing ? '暂停' : '播放'"
                    @click="player.togglePlay()"
                >
                    <span v-if="player.loading" class="ring" aria-hidden="true" />
                    <template v-else>{{ player.playing ? '⏸' : '▶' }}</template>
                </button>
                <button type="button" class="ctl" title="下一首" aria-label="下一首" @click="player.next()">⏭</button>
            </div>

            <div class="progress-area">
                <span class="time xs muted">{{ fmt(player.currentTime) }}</span>
                <input
                    class="seek"
                    type="range"
                    min="0"
                    :max="Math.max(player.duration, 0.01)"
                    step="0.1"
                    :value="player.currentTime"
                    :disabled="!player.duration"
                    aria-label="播放进度"
                    @input="onSeek"
                />
                <span class="time xs muted">{{ fmt(player.duration) }}</span>
            </div>

            <div class="extras">
                <button
                    type="button"
                    class="pill loop"
                    :title="`播放模式：${loopLabel}（点击切换）`"
                    @click="player.cycleLoopMode()"
                >
                    {{ loopLabel }}
                </button>
                <button
                    type="button"
                    class="ctl small"
                    :title="player.muted ? '取消静音' : '静音'"
                    :aria-label="player.muted ? '取消静音' : '静音'"
                    @click="player.toggleMute()"
                >
                    {{ player.muted ? '🔇' : '🔊' }}
                </button>
                <input
                    class="vol"
                    type="range"
                    min="0"
                    max="1"
                    step="0.01"
                    :value="player.volume"
                    aria-label="音量"
                    @input="onVolume"
                />
                <a
                    v-if="player.currentTrack"
                    class="ctl small download"
                    :href="player.currentTrack.downloadUrl"
                    download
                    title="下载当前曲目音频"
                    aria-label="下载当前曲目音频"
                >
                    ⬇
                </a>
                <button
                    type="button"
                    class="ctl small list-btn"
                    :class="{ active: listOpen }"
                    :title="listOpen ? '收起播放清单' : '展开播放清单'"
                    @click="listOpen = !listOpen"
                >
                    清单 {{ player.tracks.length }}
                </button>
            </div>

            <p v-if="player.error" class="err xs" role="alert">{{ player.error }}</p>
        </div>
    </div>
</template>

<style scoped>
.dock-wrap {
    position: fixed;
    right: 0;
    bottom: 0;
    z-index: 35;
    transition: left var(--transition);
    pointer-events: none;
}
.dock-wrap > * { pointer-events: auto; }

.playlist {
    max-height: min(46vh, 360px);
    overflow-y: auto;
    background: var(--bg-elev-1);
    border-top: 1px solid var(--border);
    border-left: 1px solid var(--border);
    border-right: 1px solid var(--border);
    box-shadow: var(--shadow-lg);
    padding: var(--space-2) var(--space-3);
}
@media (min-width: 901px) {
    .playlist { border-left: 0; }
}
.pl-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    padding: 2px 2px var(--space-2);
    position: sticky;
    top: calc(-1 * var(--space-2));
    background: var(--bg-elev-1);
    z-index: 1;
}
.pl-title { display: flex; align-items: baseline; gap: var(--space-2); font-size: var(--text-sm); }
.pl-head-actions { display: flex; gap: var(--space-2); }
.tiny {
    border: 1px solid var(--border);
    background: var(--bg-elev-2);
    color: var(--text-dim);
    border-radius: var(--radius-sm);
    padding: 2px 8px;
    font-size: var(--text-xs);
}
.tiny:hover { color: var(--text); border-color: var(--border-strong); }

.pl-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 2px; }
.pl-item {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    border-radius: var(--radius-sm);
}
.pl-item:hover { background: var(--bg-hover); }
.pl-item.on { background: var(--accent-soft); }
.pl-main {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: var(--space-2);
    padding: 4px 6px;
    border: 0;
    background: none;
    color: var(--text);
    text-align: left;
}
.pl-idx { width: 18px; flex: none; text-align: center; font-size: var(--text-xs); color: var(--text-mute); font-variant-numeric: tabular-nums; }
.pl-item.on .pl-idx { color: var(--accent); }
.pl-cover {
    width: 30px;
    height: 30px;
    flex: none;
    border-radius: var(--radius-sm);
    overflow: hidden;
    background: var(--bg-elev-3);
    display: grid;
    place-items: center;
    color: var(--text-mute);
    font-size: 12px;
}
.pl-cover img { width: 100%; height: 100%; object-fit: cover; display: block; }
.pl-meta { min-width: 0; display: flex; flex-direction: column; flex: 1; }
.pl-name {
    font-size: var(--text-sm);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    display: flex;
    align-items: center;
    gap: 4px;
}
.tag {
    flex: none;
    font-size: 10px;
    font-weight: 600;
    color: var(--accent-2);
    background: var(--info-soft);
    border-radius: var(--radius-sm);
    padding: 0 4px;
    line-height: 1.5;
}
.pl-btn {
    flex: none;
    width: 28px;
    height: 28px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    color: var(--text-mute);
    text-decoration: none;
    font-size: 12px;
}
.pl-btn:hover { background: var(--bg-elev-3); color: var(--text); }

.dock {
    position: relative;
    display: flex;
    align-items: center;
    gap: var(--space-3);
    padding: 8px var(--space-4);
    padding-bottom: calc(8px + env(safe-area-inset-bottom));
    background: color-mix(in srgb, var(--bg-elev-1) 94%, transparent);
    border-top: 1px solid var(--border);
    box-shadow: 0 -4px 16px rgba(0, 0, 0, 0.25);
    backdrop-filter: blur(6px);
}

.now { display: flex; align-items: center; gap: var(--space-2); width: 220px; flex: none; min-width: 0; }
.cover {
    width: 38px;
    height: 38px;
    flex: none;
    border-radius: var(--radius-sm);
    overflow: hidden;
    background: var(--bg-elev-3);
    display: grid;
    place-items: center;
    color: var(--text-mute);
}
.cover img { width: 100%; height: 100%; object-fit: cover; display: block; }
.now-meta { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 1px; }
.now-title {
    font-size: var(--text-sm);
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.now-sub { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.preview-tag {
    margin-left: 4px;
    color: var(--warn);
    background: var(--warn-soft);
    border-radius: var(--radius-sm);
    padding: 0 4px;
}

.controls { display: flex; align-items: center; gap: var(--space-1); flex: none; }
.ctl {
    width: 32px;
    height: 32px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-elev-2);
    color: var(--text);
    font-size: var(--text-sm);
    line-height: 1;
    text-decoration: none;
    transition: background var(--transition), border-color var(--transition), color var(--transition);
}
.ctl:hover { background: var(--bg-elev-3); color: var(--text); }
.ctl.main {
    width: 40px;
    height: 40px;
    border-radius: 50%;
    border-color: var(--accent);
    background: var(--accent-soft);
    color: var(--accent);
    font-size: var(--text-md);
    font-weight: 700;
}
.ctl.main:hover { background: color-mix(in srgb, var(--accent) 24%, transparent); }
.ctl.small { width: 28px; height: 28px; border-radius: var(--radius-sm); font-size: var(--text-xs); }
.ctl.small.active { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }

.ring {
    width: 14px;
    height: 14px;
    border: 2px solid color-mix(in srgb, var(--accent) 35%, transparent);
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }

.progress-area { flex: 1; min-width: 120px; display: flex; align-items: center; gap: var(--space-2); }
.seek, .vol { accent-color: var(--accent); }
.seek { flex: 1; min-width: 60px; }
.vol { width: 68px; flex: none; }
.time { flex: none; width: 36px; text-align: center; font-variant-numeric: tabular-nums; }

.extras { display: flex; align-items: center; gap: var(--space-1); flex: none; }
.pill {
    border: 1px solid var(--border);
    background: var(--bg-elev-2);
    color: var(--text-dim);
    border-radius: var(--radius-pill);
    padding: 4px 10px;
    font-size: var(--text-xs);
    white-space: nowrap;
}
.pill:hover { color: var(--text); border-color: var(--border-strong); }
.list-btn {
    width: auto;
    padding: 0 8px;
    white-space: nowrap;
}

.err {
    position: absolute;
    left: var(--space-4);
    right: var(--space-4);
    bottom: 100%;
    margin-bottom: 4px;
    padding: 4px 10px;
    border-radius: var(--radius-sm);
    background: var(--danger-soft);
    color: var(--danger);
    border: 1px solid color-mix(in srgb, var(--danger) 35%, transparent);
    pointer-events: auto;
}

@media (max-width: 900px) {
    .dock { flex-wrap: wrap; gap: 6px 10px; padding: 8px 10px calc(8px + env(safe-area-inset-bottom)); }
    .now { width: auto; flex: 1; }
    .controls { order: 1; }
    .extras { order: 2; width: 100%; justify-content: flex-end; }
    .progress-area { order: 3; flex-basis: 100%; }
    .vol { display: none; }
    .loop { padding: 4px 8px; }
}
@media (pointer: coarse) {
    .ctl { width: 38px; height: 38px; }
    .ctl.main { width: 44px; height: 44px; }
    .ctl.small { width: 34px; height: 34px; }
    .pl-main { padding: 8px 6px; }
    .pl-btn { width: 34px; height: 34px; }
}
</style>
