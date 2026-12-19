<script setup lang="ts">
import { useRouter } from 'vue-router';
import type { PuzzleLevel } from '@/api/puzzle';
import BaseButton from '@/components/ui/BaseButton.vue';

/**
 * 论坛帖子里的可玩关卡卡片: 展示初始盘面与「开始游玩」入口。
 * 点按钮跳到华容道页并带上 ?level=<id>, 由 PuzzleView 加载关卡开局。
 */
const props = defineProps<{ level: PuzzleLevel }>();
const router = useRouter();

function tileStyle(index: number): Record<string, string> {
    const url = props.level.imageUrl;
    if (!url) return {};
    const n = props.level.size;
    const row = Math.floor(index / n);
    const col = index % n;
    const denom = n - 1 || 1;
    return {
        backgroundImage: `url("${url}")`,
        backgroundSize: `${n * 100}% ${n * 100}%`,
        backgroundPosition: `${(col / denom) * 100}% ${(row / denom) * 100}%`,
    };
}
</script>

<template>
    <section class="level-card" aria-label="华容道关卡">
        <div
            class="thumb"
            :style="{ gridTemplateColumns: `repeat(${level.size}, 1fr)` }"
            :aria-label="`${level.size}×${level.size} 初始盘面`"
        >
            <span
                v-for="(tile, i) in level.board"
                :key="i"
                class="cell"
                :class="{ blank: tile === 0 }"
                :style="tile ? tileStyle(tile - 1) : {}"
            >
                <span v-if="tile && !level.imageUrl" class="num">{{ tile }}</span>
            </span>
        </div>

        <div class="info">
            <span class="badge">华容道关卡</span>
            <p class="desc">{{ level.description || '作者没有写简介' }}</p>
            <p class="meta xs muted">
                {{ level.size }}×{{ level.size }} 滑块拼图 · 可解 · 作者 {{ level.author.nickname }}
            </p>
            <div class="actions">
                <BaseButton variant="primary" @click="router.push({ path: '/game/puzzle', query: { level: String(level.id) } })">
                    ▶ 开始游玩
                </BaseButton>
                <span class="xs muted">通关后可以在本页回复你的通关回放</span>
            </div>
        </div>
    </section>
</template>

<style scoped>
.level-card {
    display: flex;
    gap: var(--space-4);
    align-items: center;
    padding: var(--space-4);
    margin-bottom: var(--space-4);
    border: 1px solid color-mix(in srgb, var(--accent) 35%, var(--border));
    border-radius: var(--radius-lg);
    background: color-mix(in srgb, var(--accent) 6%, var(--bg-elev-1));
}
.thumb {
    display: grid;
    gap: 1px;
    width: 132px;
    aspect-ratio: 1;
    flex: none;
    border-radius: var(--radius-sm);
    overflow: hidden;
    background: var(--border);
}
.cell {
    display: flex;
    align-items: center;
    justify-content: center;
    background-color: var(--bg-elev-3);
    background-repeat: no-repeat;
    font-size: 10px;
    font-weight: 700;
    color: var(--text-dim);
}
.cell.blank { background: var(--bg-elev-1); }
.num { pointer-events: none; }

.info { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: var(--space-2); align-items: flex-start; }
.badge {
    font-size: var(--text-xs);
    font-weight: 700;
    color: var(--accent);
    background: var(--accent-soft);
    border: 1px solid color-mix(in srgb, var(--accent) 30%, transparent);
    border-radius: var(--radius-pill);
    padding: 1px 8px;
}
.desc { margin: 0; font-size: var(--text-sm); color: var(--text-dim); line-height: 1.6; white-space: pre-wrap; word-break: break-word; }
.meta { margin: 0; }
.actions { display: flex; align-items: center; gap: var(--space-3); flex-wrap: wrap; }

@media (max-width: 520px) {
    .level-card { flex-direction: column; align-items: stretch; }
    .thumb { width: 100%; max-width: 200px; margin: 0 auto; }
}
</style>
