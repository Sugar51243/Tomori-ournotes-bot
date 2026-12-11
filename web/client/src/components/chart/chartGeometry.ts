import type { RawBpmChange, RawChart, RawNote } from '@/types/chart';

/**
 * 谱面的 BPM 处理。
 *
 * 谱面渲染现在交给 ournotes-player（游戏自己的渲染器），这边只剩「曲目详情页要显示 BPM」
 * 这一处需求，所以原来那套画布几何、音符样式、可视区间裁剪都删掉了。
 */

/**
 * 从音符反推 BPM：取跨度足够大的一对音符，用它们的 tick 差与时间差算。
 * 只用于上游没给 `bpmChanges` 的谱面，精度有限。
 */
function estimateBpm(notes: RawNote[]): number {
    const withTick = notes.filter(n => typeof n.tick === 'number' && n.tick > 0 && n.timeMs > 0);
    if (withTick.length < 2) return 120;
    withTick.sort((a, b) => a.tick! - b.tick!);
    const first = withTick[0];
    const last = withTick[withTick.length - 1];
    const dTick = last.tick! - first.tick!;
    const dMs = last.timeMs - first.timeMs;
    if (dTick <= 0 || dMs <= 0) return 120;
    // 4/4 下 1920 tick/小节 → 480 tick 一拍
    const bpm = (60000 * dTick) / (480 * dMs);
    if (!Number.isFinite(bpm) || bpm <= 20 || bpm > 400) return 120;
    return Math.round(bpm * 100) / 100;
}

/** 把 BPM 变更整理成按时间升序、且一定非空的段列表（没有权威值时返回一个估算段） */
export function bpmSegments(chart: RawChart): RawBpmChange[] {
    const raw = Array.isArray(chart.bpmChanges)
        ? chart.bpmChanges.filter(b => b && typeof b.bpm === 'number' && b.bpm > 0)
        : [];
    if (!raw.length) {
        return [{ bpm: estimateBpm(chart.notes ?? []), timeMs: 0, estimated: true } as RawBpmChange];
    }
    return [...raw].sort((a, b) => a.timeMs - b.timeMs);
}
