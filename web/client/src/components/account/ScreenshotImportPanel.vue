<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue';
import { gameAccountApi, type RecognizeResult } from '@/api/gameAccount';
import { apiErrorMessage } from '@/utils/errorState';
import { useToastStore } from '@/stores/toast';
import { SERVER_LABELS, SERVER_LIST, type GameAccountSummary, type ServerKey } from '@/types/api';
import { loadMasterBundle } from '@/accountPackage/master';
import { masterLookups, type MasterLookups } from '@/accountPackage/analyze';
import { cardThumbUrl, supportThumbUrl } from '@/accountPackage/assets';
import { draftFromRecognition, type AccountDraft, type DraftFlags, type RecognitionPick } from '@/accountPackage/edit';
import type { MasterBundle } from '@/accountPackage/types';
import BaseButton from '@/components/ui/BaseButton.vue';
import BaseField from '@/components/ui/BaseField.vue';
import StateBlock from '@/components/ui/StateBlock.vue';
import AccountEditor from './AccountEditor.vue';
import EditorCardPicker from './EditorCardPicker.vue';

/**
 * 截图识别导入。
 *
 * 版式与识别口径见 web/server/src/services/recognition/。这里的要点：
 *  - **自动判别**这批截图是成员卡列表还是留影卡列表（服务端两套参照各跑一遍择优），
 *    用户也可以手动指定；两种列表混着传都能识别，合并时**累积**到同一份草稿里；
 *  - 识别结果**当场可改**：认错的可换卡、等级可改、没认出的格子可以直接「选卡」补上；
 *    不想要的取消勾选。全部改完再「合并到编辑器」做最终核对。
 *
 * 诚实口径：身份识别很稳（认出来的基本都对）；等级是尽力而为 —— 读不出就是空着，
 * 合并时按最低值兜底并打上标记，编辑器里有「批量设值」快速补。**绝不猜数**。
 */

const emit = defineEmits<{ imported: [account: GameAccountSummary | null] }>();

const toast = useToastStore();

type Kind = 'auto' | 'members' | 'snapshots';

const MAX_IMAGES = 8;
const MAX_FILE_MB = 10;
/** 上传前压到的最长边：识别够用，体积小一个量级（手机原图 4~8MB → ~1MB） */
const MAX_UPLOAD_SIDE = 2048;

/** 用户对某一格的修改（字段缺省 = 用识别原值；显式 null = 清掉） */
interface ShotEdit {
    cardId?: number | null;
    level?: number | null;
}

interface Shot {
    file: File;
    /** 压缩后用于展示与上传的 PNG */
    blob: Blob | null;
    dataUrl: string;
    status: 'pending' | 'running' | 'done' | 'error';
    error?: string;
    result?: RecognizeResult;
    edits: Record<number, ShotEdit>;
    /** 结果里被用户勾掉（不导入）的格子的下标 */
    excluded: Set<number>;
}

const kind = ref<Kind>('auto');
const server = ref<ServerKey>('tw');
const shots = ref<Shot[]>([]);
const busy = ref(false);
const progressText = ref('');
const fileEl = ref<HTMLInputElement | null>(null);
const dragging = ref(false);

// 大表只读、永远整体替换：必须 shallowRef，别让 Vue 做深层代理
const bundle = shallowRef<MasterBundle | null>(null);
const lookups = shallowRef<MasterLookups | null>(null);
/** bundle 当前对应的服务器 —— 切服后不能拿旧表去合并 */
const bundleServer = ref<ServerKey | null>(null);
const draft = ref<AccountDraft | null>(null);
const flags = ref<DraftFlags | null>(null);
const editorEl = ref<HTMLElement | null>(null);

/** 正在为哪一格选卡：{ shotIndex, obsIndex } */
const picker = ref<{ shot: number; obs: number } | null>(null);

const cardName = (k: 'members' | 'snapshots', id: number): string => {
    const lk = lookups.value;
    if (!lk) return `#${id}`;
    return k === 'members' ? lk.cardName(id) || `未知成员卡 #${id}` : lk.supportName(id) || `未知留影卡 #${id}`;
};
const cardThumb = (k: 'members' | 'snapshots', id: number): string => {
    if (k === 'members') return cardThumbUrl(server.value, id);
    return supportThumbUrl(server.value, lookups.value?.supportAssetId(id) ?? 0);
};

// ---------------------------------------------------------------- 有效值（识别值 + 用户修改）

function effCard(shot: Shot, i: number): number | null {
    const edit = shot.edits[i]?.cardId;
    if (edit !== undefined) return edit;
    return shot.result?.observations[i]?.cardId ?? null;
}
function effLevel(shot: Shot, i: number): number | null {
    const edit = shot.edits[i]?.level;
    if (edit !== undefined) return edit;
    return shot.result?.observations[i]?.fields.level.value ?? null;
}
function setCard(shotIndex: number, i: number, cardId: number | null): void {
    const shot = shots.value[shotIndex];
    shot.edits[i] = { ...shot.edits[i], cardId };
    shot.excluded.delete(i);
    // 不清掉已合并的草稿：编辑器持有自己的副本，用户再点「合并」会按最新结果重建
}
function setLevel(shotIndex: number, i: number, raw: string): void {
    const shot = shots.value[shotIndex];
    const n = raw.trim() === '' ? null : Number(raw);
    shot.edits[i] = { ...shot.edits[i], level: n === null || !Number.isFinite(n) ? null : Math.trunc(n) };
}

// ---------------------------------------------------------------- 选图与压缩

/** 逐张压缩：最长边 2048、PNG（服务端只解 PNG；HEIC 这类浏览器自己能解就直接转掉了） */
async function compress(file: File): Promise<{ blob: Blob; dataUrl: string }> {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, MAX_UPLOAD_SIDE / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('浏览器不支持画布，无法压缩截图');
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close();
    const blob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(b => (b ? resolve(b) : reject(new Error('截图压缩失败'))), 'image/png');
    });
    return { blob, dataUrl: canvas.toDataURL('image/png') };
}

async function addFiles(list: FileList | File[]): Promise<void> {
    const files = [...list];
    for (const file of files) {
        if (shots.value.length >= MAX_IMAGES) {
            toast.warn(`一次最多 ${MAX_IMAGES} 张，先识别完这批再继续`);
            break;
        }
        if (file.size > MAX_FILE_MB * 1024 * 1024) {
            toast.error(`「${file.name}」太大了（超过 ${MAX_FILE_MB}MB）`);
            continue;
        }
        try {
            const { blob, dataUrl } = await compress(file);
            shots.value.push({ file, blob, dataUrl, status: 'pending', edits: {}, excluded: new Set() });
        } catch (e) {
            toast.error(
                `「${file.name}」打不开：${e instanceof Error ? e.message : '格式不支持'}。只支持 PNG / JPEG / WebP（iPhone 的 HEIC 请先在相册里导出为 JPEG）`
            );
        }
    }
}

async function onPickFile(e: Event): Promise<void> {
    const input = e.target as HTMLInputElement;
    if (input.files?.length) await addFiles(input.files);
    input.value = '';
}

async function onDrop(e: DragEvent): Promise<void> {
    dragging.value = false;
    if (e.dataTransfer?.files?.length) await addFiles(e.dataTransfer.files);
}

function removeShot(index: number): void {
    shots.value.splice(index, 1);
    draft.value = null;
    flags.value = null;
}

function resetAll(): void {
    shots.value = [];
    draft.value = null;
    flags.value = null;
    progressText.value = '';
    bundle.value = null;
    lookups.value = null;
    bundleServer.value = null;
}

/** 手动改过判别方式后，已识别的结果作废（下次「开始识别」按新方式重跑） */
function onKindChange(): void {
    for (const shot of shots.value) {
        shot.status = 'pending';
        shot.result = undefined;
        shot.edits = {};
        shot.excluded = new Set();
    }
    draft.value = null;
    flags.value = null;
}

/**
 * 切换服务器后，已识别结果与查表数据都作废 —— 卡名/卡面/等级上限按服不同，
 * 旧结果直接合并会静默错位。截图还在，点「开始识别」会按新服重跑。
 */
function onServerChange(): void {
    bundle.value = null;
    lookups.value = null;
    bundleServer.value = null;
    draft.value = null;
    flags.value = null;
    const hadResults = shots.value.some(shot => shot.status === 'done' || shot.status === 'running');
    if (!hadResults) return;
    for (const shot of shots.value) {
        shot.status = 'pending';
        shot.result = undefined;
        shot.error = undefined;
        shot.edits = {};
        shot.excluded = new Set();
    }
    toast.info('服务器已切换，请重新识别这几张截图');
}

// ---------------------------------------------------------------- 识别

async function recognizeAll(): Promise<void> {
    if (busy.value || !shots.value.length) return;
    busy.value = true;
    draft.value = null;
    flags.value = null;
    try {
        progressText.value = '正在准备游戏数据…';
        const b = await loadMasterBundle(server.value);
        bundle.value = b;
        lookups.value = masterLookups(b);
        bundleServer.value = server.value;

        for (let i = 0; i < shots.value.length; i++) {
            const shot = shots.value[i];
            if (shot.status === 'done' || shot.status === 'running') continue;
            progressText.value = `正在识别第 ${i + 1}/${shots.value.length} 张…`;
            shot.status = 'running';
            try {
                if (!shot.blob) throw new Error('图片还没准备好');
                shot.result = await gameAccountApi.recognize(shot.blob, { server: server.value, kind: kind.value });
                shot.status = 'done';
                shot.edits = {};
                shot.excluded = new Set();
            } catch (e) {
                shot.status = 'error';
                shot.error = apiErrorMessage(e, '识别失败');
            }
        }
        progressText.value = '';
    } catch (e) {
        toast.error(apiErrorMessage(e, '游戏数据加载失败，请刷新后重试'));
    } finally {
        busy.value = false;
    }
}

/** 一张图里用户勾选、且有效卡不为空的格 */
function pickedOf(shot: Shot): Array<{ index: number; cardId: number; level: number | null }> {
    const obs = shot.result?.observations ?? [];
    const out: Array<{ index: number; cardId: number; level: number | null }> = [];
    obs.forEach((_, i) => {
        const cardId = effCard(shot, i);
        if (cardId === null || shot.excluded.has(i)) return;
        out.push({ index: i, cardId, level: effLevel(shot, i) });
    });
    return out;
}

const totalPicked = computed(() =>
    shots.value.reduce((sum, shot) => sum + (shot.status === 'done' ? pickedOf(shot).length : 0), 0)
);

const unrecognizedTotal = computed(() =>
    shots.value.reduce((sum, shot) => {
        if (shot.status !== 'done') return sum;
        const obs = shot.result?.observations ?? [];
        return sum + obs.filter((_, i) => effCard(shot, i) === null).length;
    }, 0)
);

// ---------------------------------------------------------------- 合并进编辑器

/** 把**所有**截图（成员与留影都在内）的有效结果合并成一份草稿；重复合并会按最新结果重建 */
async function mergeToEditor(): Promise<void> {
    if (!bundle.value || bundleServer.value !== server.value) {
        progressText.value = '正在准备游戏数据…';
        try {
            bundle.value = await loadMasterBundle(server.value);
            lookups.value = masterLookups(bundle.value);
            bundleServer.value = server.value;
        } catch (e) {
            progressText.value = '';
            toast.error(apiErrorMessage(e, '游戏数据加载失败，请刷新后重试'));
            return;
        }
        progressText.value = '';
    }
    const picks: RecognitionPick[] = [];
    for (const shot of shots.value) {
        if (shot.status !== 'done' || !shot.result) continue;
        for (const pick of pickedOf(shot)) {
            picks.push({ kind: shot.result.kind, cardId: pick.cardId, level: pick.level });
        }
    }
    if (!picks.length) {
        toast.warn('还没有可导入的卡片：先识别，再勾选（或补选）要导入的格');
        return;
    }
    const merged = draftFromRecognition(bundle.value!, server.value, picks);
    draft.value = merged.draft;
    flags.value = merged.flags;
    const levelMissing = picks.filter(p => p.level === null).length;
    toast.success(
        `已合并 ${picks.length} 张（成员 ${merged.draft.members.length}、留影 ${merged.draft.supports.length}）；` +
            (levelMissing ? `${levelMissing} 张没有等级（按 1 级兜底、已标黄）` : '等级都有读数') +
            '，请在校对编辑器里核对'
    );
    requestAnimationFrame(() => editorEl.value?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
}

function onSaved(account: GameAccountSummary | null): void {
    resetAll();
    emit('imported', account);
}
</script>

<template>
    <div class="shot">
        <p class="xs muted note">
            <b>截图会上传到本站做识别</b>（仅用于生成你的卡库；识别完即用即弃，不落盘）。
            成员卡列表与留影卡列表<b>可以混着传</b>（自动判别），滚动截多张、重复的卡会自动去重。
            识别结果就在下面<b>直接改</b>：认错的「换卡」、等级随手改、没认出的「选卡」补上；
            全部改完再「合并到编辑器」做最终校对。
        </p>

        <div class="row">
            <BaseField label="识别方式" hint="默认自动判别列表类型；认错了再手动指定（改了会需要重新识别）">
                <select v-model="kind" :disabled="busy" @change="onKindChange">
                    <option value="auto">自动（成员 / 留影都行）</option>
                    <option value="members">成员卡列表（團員名單）</option>
                    <option value="snapshots">留影卡列表（快照清單）</option>
                </select>
            </BaseField>
            <BaseField label="所属服务器" hint="卡面按服的素材比对；选错了会大量认不出">
                <select v-model="server" :disabled="busy" @change="onServerChange">
                    <option v-for="s in SERVER_LIST" :key="s" :value="s">{{ SERVER_LABELS[s] }}</option>
                </select>
            </BaseField>
        </div>

        <div
            class="drop"
            :class="{ over: dragging }"
            @dragenter.prevent="dragging = true"
            @dragover.prevent="dragging = true"
            @dragleave.prevent="dragging = false"
            @drop.prevent="onDrop"
        >
            <b>把截图拖到这里</b>
            <span class="muted xs">PNG / JPEG / WebP，最多 {{ MAX_IMAGES }} 张、每张 ≤{{ MAX_FILE_MB }}MB</span>
            <input ref="fileEl" type="file" accept="image/png,image/jpeg,image/webp" multiple class="sr-only" @change="onPickFile" />
            <BaseButton size="sm" :disabled="busy" @click="fileEl?.click()">选择截图</BaseButton>
        </div>

        <div v-if="shots.length" class="thumbs">
            <figure v-for="(shot, i) in shots" :key="i" class="thumb">
                <img :src="shot.dataUrl" :alt="shot.file.name" />
                <figcaption class="xs">
                    <span v-if="shot.status === 'pending'">待识别</span>
                    <span v-else-if="shot.status === 'running'">识别中…</span>
                    <span v-else-if="shot.status === 'error'" class="err">{{ shot.error }}</span>
                    <span v-else>
                        {{ shot.result?.kind === 'members' ? '成员' : '留影' }} ·
                        {{ pickedOf(shot).length }} 张<template v-if="(shot.result?.observations ?? []).some((_, oi) => effCard(shot, oi) === null)">
                            · 未定 {{ (shot.result?.observations ?? []).filter((_, oi) => effCard(shot, oi) === null).length }} 格</template>
                    </span>
                </figcaption>
                <button type="button" class="del" :disabled="busy" title="移除这张" @click="removeShot(i)">×</button>
            </figure>
        </div>

        <div class="row actions">
            <BaseButton variant="primary" :disabled="!shots.length || busy" :loading="busy" @click="recognizeAll">
                开始识别
            </BaseButton>
            <BaseButton variant="ghost" :disabled="busy" @click="resetAll">清空</BaseButton>
            <span v-if="progressText" class="xs muted">{{ progressText }}</span>
        </div>

        <!-- 逐图结果（可直接改） -->
        <template v-for="(shot, si) in shots" :key="`r${si}`">
            <div v-if="shot.status === 'done' && shot.result" class="result">
                <h4 class="xs">
                    第 {{ si + 1 }} 张：{{ shot.result.kind === 'members' ? '成员卡列表' : '留影卡列表' }} ·
                    {{ shot.result.grid ? `${shot.result.grid.cols} 列 × ${shot.result.grid.rows} 行` : '未识别出卡牌列表' }}
                </h4>
                <p v-for="(note, ni) in shot.result.notes" :key="ni" class="xs warn-text">{{ note }}</p>
                <div v-if="shot.result.observations.length" class="grid">
                    <div
                        v-for="(_obs, oi) in shot.result.observations"
                        :key="oi"
                        class="cell"
                        :class="{ off: shot.excluded.has(oi), unknown: effCard(shot, oi) === null }"
                    >
                        <input
                            v-if="effCard(shot, oi) !== null"
                            type="checkbox"
                            :checked="!shot.excluded.has(oi)"
                            :title="shot.excluded.has(oi) ? '不导入这张' : '导入这张'"
                            @change="shot.excluded.has(oi) ? shot.excluded.delete(oi) : shot.excluded.add(oi)"
                        />
                        <img
                            v-if="effCard(shot, oi) !== null"
                            :src="cardThumb(shot.result.kind, effCard(shot, oi)!)"
                            :alt="cardName(shot.result.kind, effCard(shot, oi)!)"
                            loading="lazy"
                        />
                        <span v-else class="ph" title="这格没认出卡：点「选卡」手动补">?</span>
                        <span class="name">
                            {{ effCard(shot, oi) !== null ? cardName(shot.result.kind, effCard(shot, oi)!) : '未识别出卡牌' }}
                        </span>
                        <label class="lv-row xs">
                            等级
                            <input
                                class="num"
                                type="number"
                                min="1"
                                max="200"
                                :value="effLevel(shot, oi) ?? ''"
                                :placeholder="effLevel(shot, oi) === null ? '未识别' : ''"
                                @change="setLevel(si, oi, ($event.target as HTMLInputElement).value)"
                            />
                        </label>
                        <div class="cell-actions">
                            <button type="button" class="mini" :disabled="busy" @click="picker = { shot: si, obs: oi }">
                                {{ effCard(shot, oi) !== null ? '换卡' : '选卡' }}
                            </button>
                            <button
                                v-if="shot.edits[oi]?.cardId !== undefined"
                                type="button"
                                class="mini"
                                :disabled="busy"
                                @click="setCard(si, oi, shot.result!.observations[oi].cardId)"
                            >
                                还原
                            </button>
                        </div>
                    </div>
                </div>
            </div>
        </template>

        <div v-if="totalPicked || unrecognizedTotal" class="row actions">
            <BaseButton variant="primary" :disabled="busy || !totalPicked" @click="mergeToEditor">
                合并 {{ totalPicked }} 张卡到编辑器
            </BaseButton>
            <span v-if="unrecognizedTotal" class="xs muted">{{ unrecognizedTotal }} 格还没定（可以「选卡」补上，或不管它）</span>
        </div>

        <StateBlock v-if="draft === null && !shots.length" state="empty" title="还没有截图" description="在游戏里打开「團員名單」或「快照清單」，滚动截图（保证每行都完整）后拖进来；两种列表可以混着传。" />

        <div v-if="draft" ref="editorEl" class="editor-wrap">
            <p class="xs muted note">
                下面是合并后的结果（成员与留影都在这一份里）；<b>标黄的字段</b>是没读出来/按等级推定的值，
                请核对（等级不对就改等级；特训与技能等级可以用工具栏的「批量设值」）。核对完点「创建记录」。
                回上面改了识别结果的话，再点一次「合并」会按最新结果重建这份草稿。
            </p>
            <AccountEditor :draft="draft" :flags="flags" :server="server" @saved="onSaved" @cancel="draft = null" />
        </div>

        <!-- 结果里「换卡 / 选卡」用的弹层；类别跟随这张图判出来的列表类型 -->
        <EditorCardPicker
            v-if="picker && bundle && shots[picker.shot]?.result"
            :kind="shots[picker.shot].result!.kind === 'members' ? 'members' : 'supports'"
            :bundle="bundle"
            :server="server"
            :exclude="new Set<number>()"
            @pick="ids => { setCard(picker!.shot, picker!.obs, ids[0] ?? null); picker = null; }"
            @close="picker = null"
        />
    </div>
</template>

<style scoped>
.shot { display: flex; flex-direction: column; gap: var(--space-3); }
.note { line-height: 1.7; }
.row { display: flex; align-items: flex-end; gap: var(--space-3); flex-wrap: wrap; }
.row > * { min-width: 160px; }
.actions { align-items: center; }
.actions > * { min-width: 0; }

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

.thumbs { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.thumb { position: relative; width: 150px; display: flex; flex-direction: column; gap: 2px; }
.thumb img { width: 100%; border-radius: var(--radius-sm); border: 1px solid var(--border); }
.thumb .err { color: var(--danger); }
.del {
    position: absolute;
    top: 2px;
    right: 4px;
    width: 20px;
    height: 20px;
    border: none;
    border-radius: 50%;
    background: rgba(8, 10, 20, 0.6);
    color: #fff;
    cursor: pointer;
    line-height: 1;
}

.result { display: flex; flex-direction: column; gap: var(--space-2); padding: var(--space-2); border: 1px solid var(--border); border-radius: var(--radius); }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(104px, 1fr)); gap: var(--space-2); }
.cell {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 2px;
    padding: var(--space-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg-elev-2);
    position: relative;
}
.cell > input[type='checkbox'] { position: absolute; top: 4px; left: 4px; }
.cell.off { opacity: 0.45; }
.cell.unknown { border-style: dashed; border-color: var(--warn); }
.cell img, .cell .ph {
    width: 100%;
    aspect-ratio: 3 / 4;
    object-fit: cover;
    border-radius: var(--radius-sm);
    background: var(--bg-elev-3);
}
.cell .ph { display: flex; align-items: center; justify-content: center; color: var(--text-mute); font-size: var(--text-lg); }
.cell .name { font-size: var(--text-xs); text-align: center; line-height: 1.3; }
.lv-row { display: flex; align-items: center; gap: 2px; color: var(--text-mute); }
.lv-row .num {
    width: 56px;
    height: 22px;
    padding: 0 4px;
    font-size: var(--text-xs);
    color: var(--text);
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
}
.cell-actions { display: flex; gap: 4px; }
.mini {
    font-size: var(--text-xs);
    padding: 1px 6px;
    color: var(--text-dim);
    background: var(--bg-elev-3);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    cursor: pointer;
}
.mini:hover { border-color: var(--accent); color: var(--text); }
.warn-text { color: var(--warn); }
.editor-wrap { display: flex; flex-direction: column; gap: var(--space-2); }
</style>
