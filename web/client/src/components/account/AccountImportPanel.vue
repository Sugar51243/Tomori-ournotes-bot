<script setup lang="ts">
import { ref } from 'vue';
import type { GameAccountSummary, ServerKey } from '@/types/api';
import BaseTabs from '@/components/ui/BaseTabs.vue';
import PackageImportPanel from './PackageImportPanel.vue';
import ScreenshotImportPanel from './ScreenshotImportPanel.vue';
import HaneokaJsonImportPanel from './HaneokaJsonImportPanel.vue';
import AccountEditor from './AccountEditor.vue';

/**
 * 账号包导入的总入口 —— 四种模式并列：
 *
 *  1. 存档文件：原来的路径（浏览器里解包换算，原图不出设备）；
 *  2. 截图识别：上传游戏截图，服务端识别卡面与数值，**结果先进编辑器校对再保存**；
 *  3. 手动添加：直接打开空编辑器；
 *  4. haneoka JSON：导入 haneoka.org 组队工具的卡库 JSON，同样过编辑器校对。
 *
 * 四种模式最终的落库都是同两个接口（POST 新建 / PATCH 编辑），校验口径一致。
 * 后三种来源没有成绩数据：建档时歌曲开关默认关闭。
 *
 * 模式之间用 v-if 懒挂载 —— 截图面板带着传图与识别的状态，不进这个页面就不该初始化。
 */

const emit = defineEmits<{ imported: [account: GameAccountSummary | null] }>();

type ModeKey = 'package' | 'screenshot' | 'manual' | 'haneoka';

const MODES: Array<{ key: ModeKey; label: string }> = [
    { key: 'package', label: '存档文件' },
    { key: 'screenshot', label: '截图识别' },
    { key: 'manual', label: '手动添加' },
    { key: 'haneoka', label: 'haneoka JSON' },
];

const mode = ref<ModeKey>('package');

/**
 * 手动添加的默认服务器。
 *
 * 与存档导入同一口径押在 tw 上（本站用户以港澳台服为主），编辑器里可以改；
 * 选错了的表现是「部分卡查不到名字」，换一下就好。
 */
const manualServer: ServerKey = 'tw';
</script>

<template>
    <div class="import-modes">
        <BaseTabs :tabs="MODES" :model-value="mode" @update:model-value="mode = $event as ModeKey" />

        <PackageImportPanel v-if="mode === 'package'" @imported="emit('imported', $event)" />
        <ScreenshotImportPanel v-else-if="mode === 'screenshot'" @imported="emit('imported', $event)" />
        <HaneokaJsonImportPanel v-else-if="mode === 'haneoka'" @imported="emit('imported', $event)" />
        <template v-else>
            <p class="mode-hint xs muted">
                手动填写卡库、道具与玩家信息。没有成绩数据（歌曲完成状态默认不公开）；
                每一类里同一张卡只能有一条，等级不能超过卡自身的上限。
            </p>
            <AccountEditor :server="manualServer" @saved="emit('imported', $event)" />
        </template>
    </div>
</template>

<style scoped>
.import-modes { display: flex; flex-direction: column; gap: var(--space-3); }
.mode-hint { line-height: 1.7; }
</style>
