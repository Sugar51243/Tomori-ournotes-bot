<script setup lang="ts">
import DeckBuilder from '@/components/account/DeckBuilder.vue';
import SourceNote from '@/components/ui/SourceNote.vue';

/**
 * 组卡器的独立页面。
 * 真正的界面在 `components/account/DeckBuilder.vue` —— 这里只是给它套一层页面外壳，
 * 这样「我的账号」里的分页也能直接用同一个组件，不用维护两份。
 */
</script>

<template>
    <div class="page">
        <div class="page-head">
            <div>
                <h1 class="page-title">组卡</h1>
                <p class="page-sub">用导入的卡库算综合力、活动收益与精确 Top-K 组卡，全部在你的浏览器里计算</p>
            </div>
        </div>
        <DeckBuilder />
        <SourceNote text="卡库 / 乐曲效率与活动数据来源" />
    </div>
</template>
