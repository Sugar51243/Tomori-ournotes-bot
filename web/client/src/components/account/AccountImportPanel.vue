<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import type { GameAccountSummary, ServerKey } from '@/types/api';
import { gameAccountApi, type StarmoeStatus } from '@/api/gameAccount';
import BaseTabs from '@/components/ui/BaseTabs.vue';
import PackageImportPanel from './PackageImportPanel.vue';
import StarmoeCloudImportPanel from './StarmoeCloudImportPanel.vue';
import ScreenshotImportPanel from './ScreenshotImportPanel.vue';
import HaneokaApiImportPanel from './HaneokaApiImportPanel.vue';
import AccountEditor from './AccountEditor.vue';

/**
 * 账号包导入的总入口 —— 模式并列：
 *
 *  1. 存档文件：浏览器里本地解包换算（StarMoe Box 导出的 JSON / 存档文件与 zip / ONPKG1 文本）；
 *  2. StarMoe 云存档：服务端配好开放平台应用后出现，读取用户已上传并授权的云端存档；
 *  3. 截图识别：上传游戏截图，服务端识别卡面与数值，**结果先进编辑器校对再保存**；
 *  4. 手动添加：直接打开空编辑器；
 *  5. haneoka API：输入 haneoka API 令牌读取 Box 与绑定的游戏账号资料，同样过编辑器校对。
 *
 * 所有模式最终的落库都是同两个接口（POST 新建 / PATCH 编辑），校验口径一致。
 * 非存档来源没有成绩数据：建档时歌曲开关默认关闭。
 *
 * 模式之间用 v-if 懒挂载 —— 截图面板带着传图与识别的状态，不进这个页面就不该初始化。
 */

const emit = defineEmits<{ imported: [account: GameAccountSummary | null] }>();

type ModeKey = 'package' | 'starmoe' | 'screenshot' | 'manual' | 'haneoka';

/** StarMoe 开放平台是否已配置；探测失败按未启用处理（不显示云端导入入口） */
const starmoe = ref<StarmoeStatus | null>(null);
onMounted(async () => {
    try {
        const status = await gameAccountApi.starmoeStatus();
        if (status?.enabled) starmoe.value = status;
    } catch {
        starmoe.value = null;
    }
});

const modes = computed<Array<{ key: ModeKey; label: string }>>(() => [
    { key: 'package', label: '存档文件' },
    ...(starmoe.value?.enabled ? [{ key: 'starmoe' as const, label: 'StarMoe 云存档' }] : []),
    { key: 'screenshot', label: '截图识别' },
    { key: 'manual', label: '手动添加' },
    { key: 'haneoka', label: 'haneoka API' },
]);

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
        <BaseTabs :tabs="modes" :model-value="mode" @update:model-value="mode = $event as ModeKey" />

        <PackageImportPanel v-if="mode === 'package'" @imported="emit('imported', $event)" />
        <StarmoeCloudImportPanel
            v-else-if="mode === 'starmoe' && starmoe"
            :status="starmoe"
            @imported="emit('imported', $event)"
        />
        <ScreenshotImportPanel v-else-if="mode === 'screenshot'" @imported="emit('imported', $event)" />
        <HaneokaApiImportPanel v-else-if="mode === 'haneoka'" @imported="emit('imported', $event)" />
        <template v-else-if="mode === 'manual'">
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
