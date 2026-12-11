<script setup lang="ts">
/**
 * 数据来源页脚: 各数据页统一标注这批数据取自哪个上游。
 * 本站的游戏数据来自 bdon.moe 与其备用源 haneoka.org(上游回退链), 链接指向来源站;
 * 个别页面能拿到更精确的来源时(如榜线采样记录的 origin), 用 props.source 覆盖。
 */
withDefaults(defineProps<{ source?: string; text?: string }>(), { source: '', text: '' });
</script>

<template>
    <p class="source-note">
        <slot>
            {{ text || '数据来源' }}：
            <template v-if="source">{{ source }}</template>
            <template v-else>
                <a href="https://bdon.moe" target="_blank" rel="noopener noreferrer">bdon.moe</a>
                <span class="sep">/</span>
                <a href="https://haneoka.org" target="_blank" rel="noopener noreferrer">haneoka.org</a>
            </template>
        </slot>
    </p>
</template>

<style scoped>
.source-note {
    margin: 18px 0 4px;
    color: var(--text-mute);
    font-size: var(--text-xs);
    line-height: 1.7;
}
.source-note a {
    color: var(--text-dim);
    text-decoration: underline;
    text-underline-offset: 2px;
}
.source-note a:hover {
    color: var(--accent);
}
.sep {
    margin: 0 6px;
}
</style>
