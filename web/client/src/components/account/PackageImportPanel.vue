<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef } from 'vue';
import { gameAccountApi } from '@/api/gameAccount';
import { apiErrorMessage } from '@/utils/errorState';
import { useToastStore } from '@/stores/toast';
import { beginBackgroundTask } from '@/stores/backgroundTasks';
import {
    SERVER_LABELS,
    SERVER_LIST,
    type GameAccountSummary,
    type ServerKey,
} from '@/types/api';
import { serverFromPackage } from '@/accountPackage/analyze';
import { importChangesText } from '@/accountPackage/importText';
import {
    analyzeHeldImport,
    clearHeldImport,
    parseImportSource,
    type ImportRawInfo,
    type ImportSource,
} from '@/accountPackage/importJob';
import { PKG_LABELS, type AnalyzedAccount } from '@/accountPackage/types';
import BaseButton from '@/components/ui/BaseButton.vue';
import BaseField from '@/components/ui/BaseField.vue';

const toast = useToastStore();
const emit = defineEmits<{ imported: [account: GameAccountSummary | null] }>();

/**
 * 「存档文件」导入面板（浏览器里本地解包与换算）。
 *
 * Our Notes 1.3.1 起存档迁到应用私有目录，旧的外部存储取包工具已经失效；
 * 现在是 StarMoe Box（Root 设备或 Android 虚拟机）解密后导出 JSON 备份，
 * 也可以把 Root 拷出来的存档文件 / zip 直接拖进来（密钥与解密格式没变，依旧在浏览器里完成）。
 *
 * 是 AccountImportPanel 模式下的一分子：模式切换与其它入口在那里。
 */
const STARMOE = {
    download: 'https://github.com/StarMoe-org/StarMoe-box/releases/latest/download/app-release.apk',
    releases: 'https://github.com/StarMoe-org/StarMoe-box/releases/latest',
    guide: 'https://bdon.moe/account/box/guide',
} as const;

const pasteText = ref('');
const label = ref('');
const busy = ref(false);
const status = ref('');
const error = ref<string | null>(null);
/** 解析完但还没上传的结果 —— 先给用户核对, 确认了才进库（大对象用 shallowRef，别做深响应式） */
const preview = shallowRef<AnalyzedAccount | null>(null);
/** 最近一次解开的账号包摘要（原始数据保留在解析 Worker 里，切服重算不必再读一遍文件） */
const rawInfo = ref<ImportRawInfo | null>(null);
/**
 * 默认服务器。
 *
 * 选 tw 是因为：原始存档里**不带渠道信息**（`pkg` 只有取包工具生成的 ONPKG1 文本里才有），
 * 所以从 zip 导入时只能靠用户选。而本站用户以港澳台服为主，选错服的症状又很隐蔽
 * （部分卡查不到名字与卡面），所以默认押在 tw 上。选错也能在「导入记录」里随时改。
 */
const server = ref<ServerKey>('tw');
const fileEl = ref<HTMLInputElement | null>(null);
const dragging = ref(false);

/** 这个渠道认不出来时给个提示, 让用户自己在下拉里选；StarMoe Box 备份直接显示来源 */
const packageLabel = computed(() => {
    if (rawInfo.value?.sourceLabel) return rawInfo.value.sourceLabel;
    const pkg = preview.value?.player.packageId ?? '';
    return PKG_LABELS[pkg] ?? (pkg || '未知渠道');
});

/** 主数据里查不到的卡 —— 提示用户可能选错了服务器 */
const unknownCardList = computed(() => [
    ...(preview.value?.summary.unknownMemberIds ?? []),
    ...(preview.value?.summary.unknownSupportIds ?? []),
]);
const unknownCardCount = computed(() => unknownCardList.value.length);

function reset(): void {
    preview.value = null;
    rawInfo.value = null;
    clearHeldImport();
    pasteText.value = '';
    label.value = '';
    error.value = null;
    status.value = '';
}

/** 核心流程: 原始输入 →（Worker 里）解开账号包 → 换算结果；主线程只等结果/进度，不卡界面 */
async function parseAndAnalyze(source: ImportSource, autoDetect = true): Promise<void> {
    if (busy.value) return;
    busy.value = true;
    error.value = null;
    preview.value = null;
    rawInfo.value = null;
    const task = beginBackgroundTask('解析账号包', {
        kind: 'import',
        detail: '正在解开账号包…（后台线程处理，页面可继续操作）',
    });
    try {
        status.value = '正在解开账号包…';
        const info = await parseImportSource(source);
        rawInfo.value = info;
        // pkg 认得出来就自动选服务器；StarMoe Box 导出带 intl/jp 提示，jp 直接选日服，
        // intl 覆盖台/国际/韩服，不硬改用户选择（除非当前还停在日服）。认不出保留当前选择。
        // 切服重算时不要再自动改回去，否则用户的选择会被覆盖。
        if (autoDetect) {
            const detected = serverFromPackage(info.pkg);
            if (detected) server.value = detected;
            else if (info.serverHint === 'jp') server.value = 'jp';
            else if (info.serverHint === 'intl' && server.value === 'jp') server.value = 'tw';
        }
        status.value = '正在准备游戏数据…';
        task.update({ detail: '正在下载主数据并换算卡片、道具与成绩…（页面可继续操作）' });
        const result = await analyzeHeldImport(server.value, m => {
            status.value = m;
            task.update({ detail: m });
        });
        preview.value = result;
        status.value = '';
    } catch (e) {
        error.value = e instanceof Error ? e.message : '解析失败';
        status.value = '';
    } finally {
        task.done();
        busy.value = false;
    }
}

async function analyzeText(text: string): Promise<void> {
    await parseAndAnalyze({ kind: 'text', text });
}

/** 上限按 zip 来定: 原始存档解压后有几 MB */
const MAX_FILE = 32 * 1024 * 1024;

async function analyzeFile(file: File): Promise<void> {
    if (file.size > MAX_FILE) {
        error.value = `文件太大了（${(file.size / 1024 / 1024).toFixed(1)}MB），账号包通常不到 10MB。`;
        return;
    }
    await parseAndAnalyze({ kind: 'file', file, fileName: file.name });
}

async function onPickFile(e: Event): Promise<void> {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = ''; // 同一个文件再选一次也要触发
    if (file) await analyzeFile(file);
}

async function onDrop(e: DragEvent): Promise<void> {
    dragging.value = false;
    const file = e.dataTransfer?.files?.[0];
    if (file) await analyzeFile(file);
}

/** 服务器在下拉里改过之后要重算 —— 不同服的谱面等级/卡名不一样 */
async function onServerChange(): Promise<void> {
    if (!rawInfo.value || busy.value) return;
    busy.value = true;
    error.value = null;
    const task = beginBackgroundTask('按所选服务器重新换算', {
        kind: 'import',
        detail: '正在读取该服主数据并重新换算…（页面可继续操作）',
    });
    try {
        status.value = '正在准备游戏数据…';
        preview.value = await analyzeHeldImport(server.value, m => {
            status.value = m;
            task.update({ detail: m });
        });
        status.value = '';
    } catch (e) {
        error.value = e instanceof Error ? e.message : '解析失败';
        status.value = '';
    } finally {
        task.done();
        busy.value = false;
    }
}

onBeforeUnmount(() => {
    clearHeldImport();
});

async function confirmImport(): Promise<void> {
    const data = preview.value;
    if (!data || busy.value) return;
    busy.value = true;
    error.value = null;
    try {
        status.value = '正在上传换算结果…';
        const res = await gameAccountApi.create({
            ...data,
            player: { ...data.player, server: server.value },
            ...(label.value.trim() ? { label: label.value.trim() } : {}),
        });
        if (res.changes) {
            const prefix = res.created ? '本次导入新建记录' : '本次导入更新';
            const detail = importChangesText(res.changes);
            const message = res.changes.total
                ? `${prefix}：${res.created ? '写入' : '更改'} ${res.changes.total} 项（${detail}）`
                : `${prefix}：数据没有变化`;
            // 导入成功后父组件会切到「导入记录」页、卸载本面板；用全局 toast 才能让提醒留下来。
            toast.push(message, 'success', 10_000);
        } else {
            toast.success(res.created ? '账号包已导入' : '账号包已更新');
        }
        emit('imported', res.account);
        reset();
    } catch (e) {
        error.value = apiErrorMessage(e, '上传失败');
    } finally {
        status.value = '';
        busy.value = false;
    }
}
</script>

<template>
    <div class="import">
        <!-- 读取教程: Our Notes 1.3.1 起旧的外部存储取包工具已失效，改为 StarMoe Box -->
        <details class="help">
            <summary><b>第一次用？点开看存档读取教程（Our Notes 1.3.1 起）</b></summary>
            <div class="help-body">
                <p class="note notice">
                    自 Our Notes 1.3.1 版本起，游戏存档已迁移至应用私有目录，以前从
                    <code>Android/data</code> 直接读存档的取包工具已经失效 —— 现在需要 Root 权限才能读取，
                    没有 Root 的设备请按 bdon.moe 的指引在 Android 虚拟机里用 StarMoe Box 读取。
                </p>
                <div class="downloads">
                    <a class="dl primary" :href="STARMOE.guide" target="_blank" rel="noopener noreferrer">
                        <span class="dl-title">① 读取 / 上传指引</span>
                        <span class="dl-sub">Android 虚拟机教程 · 免 Root</span>
                    </a>
                    <a class="dl" :href="STARMOE.download" target="_blank" rel="noopener noreferrer">
                        <span class="dl-title">② StarMoe Box（v0.1.5+）</span>
                        <span class="dl-sub">安卓 App · 读取并导出存档 JSON</span>
                    </a>
                    <a class="dl" :href="STARMOE.releases" target="_blank" rel="noopener noreferrer">
                        <span class="dl-title">③ 版本更新</span>
                        <span class="dl-sub">GitHub Releases</span>
                    </a>
                </div>

                <ol>
                    <li>
                        <b>用 StarMoe Box 读取存档</b>：按上面的<b>① 指引</b>在已 Root 的手机或 Android 虚拟机里
                        装好 Our Notes 与 StarMoe Box，登录游戏后打开 StarMoe Box 点「扫描本机」。
                    </li>
                    <li>
                        <b>导出 JSON 备份</b>：扫描出存档后，点该存档卡片上的<b>「导出 JSON」</b>
                        （不需要登录，也不会改动游戏数据），得到
                        <code>starmoe-&lt;intl|jp&gt;-&lt;玩家ID&gt;.json</code>。
                    </li>
                    <li>
                        <b>拿回来导入</b>：把这份 JSON 拖进下面的框或选择文件即可；也可以直接把
                        Root 拷出来的存档文件 / 存档目录 zip 拖进来（解密与换算仍在这个浏览器里完成）。
                        剪贴板里的一段 JSON 或旧的 <code>ONPKG1:</code> 文本也能直接粘贴。
                    </li>
                    <li>
                        <b>核对再导入</b>：解析后会先给你看一遍识别结果（昵称、UID、卡片数、成绩数）。
                        确认无误再点导入，导入后<b>会自动把这个游戏账号绑到你的账号上</b>。
                    </li>
                </ol>
                <p class="note">
                    拿不到存档（比如 iPhone、或不想折腾 Root / 虚拟机）时，可以改用上面的「截图识别」、
                    「haneoka API」，或者手动把卡库填进来。
                </p>
                <p class="note">
                    <b>隐私</b>：账号包的解开与换算<b>全部在这个浏览器里完成</b>，
                    原始存档 / 导出的 JSON 不会离开你的设备 —— 只有换算后的结果（卡片、道具、成绩）才会存到服务器。
                </p>
                <p class="note">
                    每个类别有独立的公开开关，导入后可以在下面的列表里随时关掉；
                    也可以在资料里改「游戏账号」来解绑。
                </p>
            </div>
        </details>

        <div
            class="drop"
            :class="{ over: dragging }"
            @dragenter.prevent="dragging = true"
            @dragover.prevent="dragging = true"
            @dragleave.prevent="dragging = false"
            @drop.prevent="onDrop"
        >
            <b>把存档拖到这里</b>
            <span class="muted xs">StarMoe Box 导出的 JSON、存档文件 / zip、.json.gz 或 ONPKG1 文本</span>
            <input
                ref="fileEl"
                type="file"
                accept=".zip,.txt,.json,.gz,application/zip,text/plain,application/json,application/gzip"
                class="sr-only"
                @change="onPickFile"
            />
            <BaseButton size="sm" :disabled="busy" @click="fileEl?.click()">选择文件</BaseButton>
        </div>

        <BaseField label="或者直接粘贴" hint="StarMoe Box 导出的 JSON、原始存档 JSON，或旧的 ONPKG1: 文本">
            <textarea v-model="pasteText" rows="3" spellcheck="false" placeholder="StarMoe Box 导出的 JSON，或 ONPKG1:…" />
        </BaseField>

        <div class="field-row">
            <BaseButton :disabled="!pasteText.trim() || busy" :loading="busy && !preview" @click="analyzeText(pasteText)">
                解析
            </BaseButton>
            <BaseField label="所属服务器" hint="按账号包渠道自动识别，不对可以改">
                <select v-model="server" :disabled="busy" @change="onServerChange">
                    <option v-for="s in SERVER_LIST" :key="s" :value="s">{{ SERVER_LABELS[s] }}</option>
                </select>
            </BaseField>
        </div>

        <p v-if="status" class="status">{{ status }}</p>
        <p v-if="error" class="error">{{ error }}</p>

        <!-- 识别结果: 确认之前不写库 -->
        <div v-if="preview" class="preview">
            <h4>识别结果</h4>
            <dl class="facts">
                <div><dt>游戏昵称</dt><dd>{{ preview.player.name || '（未命名）' }}</dd></div>
                <div><dt>游戏 UID</dt><dd class="mono">{{ preview.player.uid ?? '账号包里没有' }}</dd></div>
                <div><dt>来源 / 渠道</dt><dd>{{ packageLabel }}</dd></div>
                <div><dt>成员卡</dt><dd>{{ preview.summary.members }} 张</dd></div>
                <div><dt>留影卡</dt><dd>{{ preview.summary.supports }} 张</dd></div>
                <div><dt>角色</dt><dd>{{ preview.summary.characters }} 位</dd></div>
                <div><dt>道具</dt><dd>{{ preview.summary.items }} 种</dd></div>
                <div>
                    <dt>歌曲</dt>
                    <dd>{{ preview.summary.songs }} 首有记录 · FC {{ preview.summary.fc }} · AP {{ preview.summary.ap }}</dd>
                </div>
                <div v-if="preview.summary.b25Count">
                    <dt>B25</dt>
                    <dd>{{ preview.summary.b25Count }} 首 · Rating {{ preview.summary.b25RatingAvg }}</dd>
                </div>
            </dl>

            <p v-if="preview.sourceNote" class="source-note xs">{{ preview.sourceNote }}</p>

            <p v-if="unknownCardCount" class="warn">
                有 <b>{{ unknownCardCount }}</b> 张卡不在所选服务器（{{ SERVER_LABELS[server] }}）的主数据里：
                {{ unknownCardList.map(id => `#${id}`).join('、') }}。
                这通常是<b>选错了服务器</b>——港澳台的号里会有日服没有的卡。
                换成正确的服务器再解析一次即可（导入后也能在「导入记录」里改）。
            </p>

            <p v-if="!preview.summary.songs" class="warn">
                这份存档里没有游玩成绩。请确认导出的是游戏里的玩家存档（而不是配置或空存档）—— 这不代表账号被清空。
            </p>

            <BaseField label="备注名" hint="可选，只给你自己看，用来区分多个账号（如「主号」「小号」）">
                <input v-model="label" type="text" maxlength="32" placeholder="主号" />
            </BaseField>

            <div class="actions">
                <BaseButton variant="primary" :loading="busy" @click="confirmImport">确认导入</BaseButton>
                <BaseButton variant="ghost" :disabled="busy" @click="reset">取消</BaseButton>
            </div>
        </div>
    </div>
</template>

<style scoped>
.import { display: flex; flex-direction: column; gap: var(--space-3); }

.help { font-size: var(--text-sm); }
.help summary { cursor: pointer; color: var(--accent-2); }
.help-body { margin-top: var(--space-2); color: var(--text-dim); line-height: 1.7; }
.help-body ol { margin: 0; padding-left: 1.2em; display: flex; flex-direction: column; gap: var(--space-2); }
.help-body code {
    background: var(--bg-elev-2);
    border-radius: var(--radius-sm);
    padding: 0 4px;
    font-size: var(--text-xs);
}
.note { margin-top: var(--space-2); font-size: var(--text-xs); color: var(--text-mute); line-height: 1.7; }
.help-body .notice {
    margin: 0 0 var(--space-3);
    color: var(--warn);
    background: var(--warn-soft);
    border-radius: var(--radius);
    padding: var(--space-2) var(--space-3);
}

.downloads {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
    gap: var(--space-2);
    margin-bottom: var(--space-3);
}
.dl {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: var(--space-2) var(--space-3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-elev-2);
    text-decoration: none;
    transition: border-color var(--transition), background var(--transition);
}
.dl:hover { border-color: var(--accent); background: var(--bg-hover); }
.dl.primary { border-color: var(--accent); }
.dl-title { font-size: var(--text-sm); font-weight: 600; color: var(--text); }
.dl-sub { font-size: var(--text-xs); color: var(--text-mute); }

.drop {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-4);
    border: 1px dashed var(--border);
    border-radius: var(--radius);
    background: var(--bg-elev-2);
    text-align: center;
    transition: border-color var(--transition), background var(--transition);
}
.drop.over { border-color: var(--accent); background: var(--bg-hover); }

/* 对齐规则在 base.css 的 .field-row（按钮对齐字段的控件行，不跟说明行走） */
.field-row > :last-child { flex: 1; min-width: 220px; }

.status { font-size: var(--text-sm); color: var(--text-dim); }
.error {
    font-size: var(--text-sm);
    color: var(--danger);
    background: var(--danger-soft);
    border-radius: var(--radius);
    padding: var(--space-2) var(--space-3);
}
.warn {
    font-size: var(--text-xs);
    color: var(--warn);
    background: var(--warn-soft);
    border-radius: var(--radius);
    padding: var(--space-2) var(--space-3);
}
/* 同一账号当前/备份两份存档的选用说明 */
.source-note {
    line-height: 1.7;
    color: var(--text-dim);
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: var(--space-2) var(--space-3);
}

.preview {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
    padding: var(--space-3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-elev-2);
}
.preview h4 { font-size: var(--text-sm); }

.facts { display: flex; flex-direction: column; gap: var(--space-1); margin: 0; }
.facts > div { display: flex; justify-content: space-between; font-size: var(--text-sm); gap: var(--space-3); }
.facts dt { color: var(--text-mute); flex: none; }
.facts dd { margin: 0; color: var(--text-dim); text-align: right; min-width: 0; }

.actions { display: flex; gap: var(--space-2); justify-content: flex-end; }
</style>
