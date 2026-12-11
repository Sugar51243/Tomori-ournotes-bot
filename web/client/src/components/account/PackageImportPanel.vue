<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue';
import { gameAccountApi } from '@/api/gameAccount';
import { apiErrorMessage } from '@/utils/errorState';
import { useToastStore } from '@/stores/toast';
import {
    SERVER_LABELS,
    SERVER_LIST,
    type GameAccountSummary,
    type ImportChangeDelta,
    type ImportChanges,
    type ServerKey,
} from '@/types/api';
import { analyzeAccount, serverFromPackage } from '@/accountPackage/analyze';
import { parseAnyPackage } from '@/accountPackage/container';
import { parsePastedText } from '@/accountPackage/decode';
import { PKG_LABELS, type AnalyzedAccount, type RawPlayer } from '@/accountPackage/types';
import BaseButton from '@/components/ui/BaseButton.vue';
import BaseField from '@/components/ui/BaseField.vue';

const toast = useToastStore();
const emit = defineEmits<{ imported: [account: GameAccountSummary | null] }>();

/**
 * 「存档文件」导入面板（原来唯一的导入路径）。
 *
 * 是 AccountImportPanel 模式下的一分子：模式切换与其它三个入口在那里，
 * 这里只管存档（zip / ONPKG1 文本）这一条路径，内容与拆分前保持一致。
 *
 * 取包工具的下载地址。
 *
 * 工具不是本站在维护 —— 直接外链作者的站点，不转发文件：
 * 一来省自己的带宽与仓库体积，二来他们更新了这里自动就是最新的。
 * 代价是对方站点不可用时按钮会失效（所以只在教程展开区里出现，不是页面的关键路径）。
 */
const TOOL = {
    download: 'https://on.tabsac.com/downloads/ournotes-%E5%8F%96%E5%8C%85%E5%B7%A5%E5%85%B7.zip',
    apk: 'https://on.tabsac.com/downloads/ournotes-box.apk',
    guide: 'https://on.tabsac.com/downloads/%E5%8F%96%E5%8C%85%E5%B7%A5%E5%85%B7-%E4%BD%BF%E7%94%A8%E8%AF%B4%E6%98%8E.txt',
} as const;

const pasteText = ref('');
const label = ref('');
const busy = ref(false);
const status = ref('');
const error = ref<string | null>(null);
/** 解析完但还没上传的结果 —— 先给用户核对, 确认了才进库 */
const preview = ref<AnalyzedAccount | null>(null);
/** 最近一次解开的原始 player —— 切服时直接用它重算，不必再读文件（数据可能很大，用 shallowRef） */
const lastRaw = shallowRef<RawPlayer | null>(null);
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

/** 这个渠道认不出来时给个提示, 让用户自己在下拉里选 */
const packageLabel = computed(() => {
    const pkg = preview.value?.player.packageId ?? '';
    return PKG_LABELS[pkg] ?? (pkg || '未知渠道');
});

/** 主数据里查不到的卡 —— 提示用户可能选错了服务器 */
const unknownCardList = computed(() => [
    ...(preview.value?.summary.unknownMemberIds ?? []),
    ...(preview.value?.summary.unknownSupportIds ?? []),
]);
const unknownCardCount = computed(() => unknownCardList.value.length);

/** 某一类的变动文案：+2 / -1 / 改3 */
function deltaText(delta: ImportChangeDelta): string {
    return [delta.added ? `+${delta.added}` : '', delta.removed ? `-${delta.removed}` : '', delta.changed ? `改${delta.changed}` : '']
        .filter(Boolean)
        .join('/');
}

/** 导入摘要：只列有变动的类别 */
function importChangesText(changes: ImportChanges): string {
    const rows: Array<[string, ImportChangeDelta]> = [
        ['成员卡', changes.members],
        ['留影卡', changes.supports],
        ['角色', changes.characters],
        ['道具', changes.items],
        ['乐队道具', changes.bandItems],
        ['歌曲', changes.songs],
        ['B25 榜', changes.b25],
    ];
    return rows
        .filter(([, delta]) => delta.added + delta.removed + delta.changed > 0)
        .map(([label, delta]) => `${label} ${deltaText(delta)}`)
        .join('、');
}

function reset(): void {
    preview.value = null;
    lastRaw.value = null;
    pasteText.value = '';
    label.value = '';
    error.value = null;
    status.value = '';
}

/** 核心流程: 原始输入 → 归一后的 player → 换算结果 */
async function run(rawPromise: Promise<RawPlayer>, autoDetect = true): Promise<void> {
    if (busy.value) return;
    busy.value = true;
    error.value = null;
    preview.value = null;
    try {
        status.value = '正在解开账号包…';
        const raw = await rawPromise;
        lastRaw.value = raw;
        status.value = '正在准备游戏数据…';
        // pkg 认得出来就自动选服务器, 认不出保留当前选择让用户改。
        // 切服重算时不要再自动改回去，否则用户的选择会被覆盖。
        if (autoDetect) {
            const detected = serverFromPackage(typeof raw.pkg === 'string' ? raw.pkg : '');
            if (detected) server.value = detected;
        }
        const result = await analyzeAccount(raw, server.value, m => (status.value = m));
        preview.value = result;
        status.value = '';
    } catch (e) {
        error.value = e instanceof Error ? e.message : '解析失败';
        status.value = '';
    } finally {
        busy.value = false;
    }
}

async function analyzeText(text: string): Promise<void> {
    await run(parsePastedText(text));
}

/** 上限按 zip 来定: 原始存档解压后有几 MB */
const MAX_FILE = 32 * 1024 * 1024;

async function analyzeFile(file: File): Promise<void> {
    if (file.size > MAX_FILE) {
        error.value = `文件太大了（${(file.size / 1024 / 1024).toFixed(1)}MB），账号包通常不到 10MB。`;
        return;
    }
    await run(parseAnyPackage({ file, fileName: file.name }));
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
    if (!lastRaw.value) return;
    await run(Promise.resolve(lastRaw.value), false);
}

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
        <!-- 取包教程: 用户第一次来多半卡在「怎么拿到账号包」这一步 -->
        <details class="help">
            <summary><b>第一次用？点开看守则与取包教程</b></summary>
            <div class="help-body">
                <!-- 工具本身不在本仓库: 直接指向作者的下载地址, 他更新了我们自动跟上 -->
                <div class="downloads">
                    <a class="dl primary" :href="TOOL.download" target="_blank" rel="noopener noreferrer">
                        <span class="dl-title">① 电脑取包工具</span>
                        <span class="dl-sub">安卓 · 数据线 · 推荐</span>
                    </a>
                    <a class="dl" :href="TOOL.apk" target="_blank" rel="noopener noreferrer">
                        <span class="dl-title">② 手机端 App</span>
                        <span class="dl-sub">安卓 · 无线调试 · 生成导入文本</span>
                    </a>
                    <a class="dl" :href="TOOL.guide" target="_blank" rel="noopener noreferrer">
                        <span class="dl-title">③ 使用说明</span>
                        <span class="dl-sub">连不上手机时的排查顺序</span>
                    </a>
                </div>
                <p class="note">
                    这三个文件由取包工具的作者维护，直接从他的站点下载。本站不转发、也不修改它们。
                </p>

                <ol>
                    <li>
                        <b>账号包是什么</b>：游戏存在手机里的那份账号数据（卡库、道具、成绩都在里面），
                        是一组加密的存档文件，不是抓包记录。拿不到存档文件（比如 iPhone）可以改用
                        上面的「截图识别」，或者手动把卡库填进来。
                    </li>
                    <li>
                        <b>把它弄出来</b>：用上面的<b>① 电脑取包工具</b> —— 手机上打开「USB 调试」、
                        用数据线连电脑、双击解压出来的 <code>取包.bat</code>，它会读走存档并生成一个
                        <code>账号包.zip</code>（全程只读，不会改动游戏数据）。
                        不方便连线的也可以用<b>② 手机端 App</b>，它会生成一段以
                        <code>ONPKG1:</code> 开头的文本。
                    </li>
                    <li>
                        <b>拿回来</b>：<b>zip 压缩包</b>直接选文件或拖进来就行；
                        拿到的是 <code>ONPKG1:</code> 文本的话，复制粘贴到下面的输入框（也可以存成 .txt 再选文件）。
                    </li>
                    <li>
                        <b>核对再导入</b>：解析后会先给你看一遍识别结果（昵称、UID、卡片数、成绩数）。
                        确认无误再点导入，导入后<b>会自动把这个游戏账号绑到你的账号上</b>。
                    </li>
                </ol>
                <p class="note">
                    <b>隐私</b>：账号包的解开与换算<b>全部在这个浏览器里完成</b>，
                    原始账号包不会离开你的设备 —— 只有换算后的结果（卡片、道具、成绩）才会存到服务器。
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
            <b>把账号包拖到这里</b>
            <span class="muted xs">zip 压缩包，或 ONPKG1 文本文件</span>
            <input
                ref="fileEl"
                type="file"
                accept=".zip,.txt,.json,application/zip,text/plain,application/json"
                class="sr-only"
                @change="onPickFile"
            />
            <BaseButton size="sm" :disabled="busy" @click="fileEl?.click()">选择文件</BaseButton>
        </div>

        <BaseField label="或者直接粘贴" hint="以 ONPKG1: 开头的那一整段；也支持直接粘原始 JSON">
            <textarea v-model="pasteText" rows="3" spellcheck="false" placeholder="ONPKG1:…" />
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
                <div><dt>渠道</dt><dd>{{ packageLabel }}</dd></div>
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
                这份账号包里没有游玩成绩。旧版取包工具可能漏掉成绩，重新取一次即可 —— 这不代表账号被清空。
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
