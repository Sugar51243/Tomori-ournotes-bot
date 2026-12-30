<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue';
import { gameAccountApi } from '@/api/gameAccount';
import { apiErrorMessage } from '@/utils/errorState';
import {
    GAME_ACCOUNT_CATEGORIES,
    GAME_ACCOUNT_CATEGORY_LABELS,
    type B25TopEntry,
    type GameAccountCardsData,
    type GameAccountCategory,
    type GameAccountItemsData,
    type GameAccountSongsData,
    type GameAccountSummary,
    type SongResultEntry,
} from '@/types/api';
import { masterLookups, type MasterLookups } from '@/accountPackage/analyze';
import { DIFFICULTY_LONG, difficultyLongLabel, rarityLabel, rarityTone } from '@/accountPackage/labels';
import { loadMasterBundle } from '@/accountPackage/master';
import { cardThumbUrl, supportThumbUrl, itemIconUrl, bandSmallIconUrl, jacketUrl } from '@/accountPackage/assets';
import type { MasterBundle } from '@/accountPackage/types';
import BaseButton from '@/components/ui/BaseButton.vue';
import StateBlock from '@/components/ui/StateBlock.vue';
import AssetTile from '@/components/ui/AssetTile.vue';

/**
 * 一条导入记录的明细展示。**只读** —— 私人和公开页面共用这一份。
 *
 * 明细按需拉: 展开某个类别时才请求它的那一列, 服务端对未公开的类别会直接 404。
 */

const props = defineProps<{ account: GameAccountSummary }>();

const active = ref<GameAccountCategory | null>(null);
const loading = ref(false);
const error = ref<string | null>(null);

const cards = ref<GameAccountCardsData | null>(null);
const items = ref<GameAccountItemsData | null>(null);
const songs = ref<GameAccountSongsData | null>(null);

/**
 * 查表数据（bundle）用 **shallowRef**：它是只读表、只在换服时整体替换，deep reactive 没有任何
 * 好处，反倒让每次查表都过 Proxy —— 分类列表逐条查名字（一条记录成百上千张卡），量大时明显拖慢。
 * 组卡页有一份更硬的证据：同样的穷举，deep 代理下 31 秒、原对象 1.6 秒（会弹「页面无响应」）。
 */
const bundle = shallowRef<MasterBundle | null>(null);
const lookups = computed<MasterLookups | null>(() => (bundle.value ? masterLookups(bundle.value) : null));

/** 公开类别才给按钮; 关掉的类别服务端也不会返回明细 */
const available = computed(() => GAME_ACCOUNT_CATEGORIES.filter(c => props.account.visible[c]));

/** 逐曲列表的筛选与分页 —— 一个好几百首, 一次全渲会卡 */
const songQuery = ref('');
const songDiff = ref<number | -1>(-1);
const songState = ref<'all' | 'fc' | 'ap' | 'cleared'>('all');
const songPage = ref(0);
const SONG_PAGE_SIZE = 50;

/** 素材 URL 全部按这条记录的服务器来拼（不同服的语言目录不一样） */
const server = computed(() => props.account.server);

/** 稀有度 → 角标配色（与手动编辑器的稀有度标签共用同一套映射） */
function rarityClass(rarity: number): string {
    return rarityTone(rarity);
}

/**
 * 主数据里查不到的卡。
 *
 * 最典型的成因是**记录选错了服务器** —— 比如港澳台的号按日服导入，
 * 而港澳台独有的卡（如留影卡 70）在日服主数据里根本不存在。
 * 这时卡名与素材都取不到，界面上本来只会显示一个没头没尾的「?」，
 * 所以这里单独挑出来，明说是「不在当前服务器的主数据里」，并提示可以改服务器。
 */
const unknownMembers = computed(() => (cards.value?.members ?? []).filter(m => !lookups.value?.cardName(m[0])));
const unknownSupports = computed(() => (cards.value?.supports ?? []).filter(s => !lookups.value?.supportName(s[0])));

/** 通关状态原始值的可读解释(刻度本身是推断值, 所以显示时带上原始数字) */
function statusLabel(status: number): string {
    if (status >= 30) return 'AP';
    if (status >= 20) return 'FC';
    if (status >= 10) return '完成';
    return '未通关';
}

function statusClass(status: number): string {
    if (status >= 30) return 'ap';
    if (status >= 20) return 'fc';
    if (status >= 10) return 'cleared';
    return 'none';
}

async function ensureBundle(): Promise<void> {
    if (bundle.value) return;
    // 名字都在主数据里; 公开页的访客也会走这一步(客户端缓存过就不用再下)
    bundle.value = await loadMasterBundle(props.account.server);
}

async function open(category: GameAccountCategory): Promise<void> {
    if (active.value === category) {
        active.value = null;
        return;
    }
    active.value = category;
    error.value = null;
    const already =
        (category === 'cards' && cards.value) || (category === 'items' && items.value) || (category === 'songs' && songs.value);
    if (already) return;

    loading.value = true;
    try {
        await ensureBundle();
        const res = await gameAccountApi.detail(props.account.id, category);
        if (category === 'cards') cards.value = res.data as GameAccountCardsData;
        else if (category === 'items') items.value = res.data as GameAccountItemsData;
        else songs.value = res.data as GameAccountSongsData;
    } catch (e) {
        error.value = apiErrorMessage(e, '读取失败');
    } finally {
        loading.value = false;
    }
}

// ---- 歌曲列表 ----

const filteredSongs = computed<SongResultEntry[]>(() => {
    const all = songs.value?.results ?? [];
    const q = songQuery.value.trim().toLowerCase();
    return all.filter(row => {
        const [musicId, highScore, per] = row;
        // 只显示有记录的
        if (!(highScore > 0 || per.some(([s]) => s > 0))) return false;
        if (q) {
            const title = lookups.value?.songTitle(musicId) ?? '';
            if (!title.toLowerCase().includes(q)) return false;
        }
        if (songDiff.value >= 0) {
            const [score, status] = per[songDiff.value] ?? [0, 0];
            if (!score) return false;
            if (songState.value === 'fc' && status < 20) return false;
            if (songState.value === 'ap' && status < 30) return false;
            if (songState.value === 'cleared' && status < 10) return false;
        } else if (songState.value !== 'all') {
            if (songState.value === 'fc' && !per.some(([, s]) => s >= 20)) return false;
            if (songState.value === 'ap' && !per.some(([, s]) => s >= 30)) return false;
            if (songState.value === 'cleared' && !per.some(([, s]) => s >= 10)) return false;
        }
        return true;
    });
});

const songPageCount = computed(() => Math.max(1, Math.ceil(filteredSongs.value.length / SONG_PAGE_SIZE)));
const pagedSongs = computed(() =>
    filteredSongs.value.slice(songPage.value * SONG_PAGE_SIZE, (songPage.value + 1) * SONG_PAGE_SIZE)
);

function resetSongPage(): void {
    songPage.value = 0;
}

/**
 * 明细接口给的是**上传时的原样数据**(只有 top 与 totalRating);
 * 聚合数字(count / ratingAvg / fcCount…)是服务端重算后存在 stats 里的。
 * 所以这里要把两边拼起来 —— 别直接用明细里的值, 那份是客户端算的、没经过服务端。
 */
const b25 = computed(() => {
    const computedStats = props.account.stats.songs?.b25;
    const top = songs.value?.b25.top ?? [];
    if (!computedStats) return null;
    return { ...computedStats, top: top.length ? top : computedStats.top };
});

function b25Level(entry: B25TopEntry): number {
    return entry[3];
}
</script>

<template>
    <div class="detail">
        <div class="tabs">
            <BaseButton
                v-for="cat in available"
                :key="cat"
                size="sm"
                :active="active === cat"
                @click="open(cat)"
            >
                {{ GAME_ACCOUNT_CATEGORY_LABELS[cat] }}
                <span v-if="cat === 'cards' && account.stats.cards" class="count">{{ account.stats.cards.members }}</span>
                <span v-else-if="cat === 'items' && account.stats.items" class="count">{{ account.stats.items.kinds }}</span>
                <span v-else-if="cat === 'songs' && account.stats.songs" class="count">{{ account.stats.songs.total }}</span>
            </BaseButton>
        </div>

        <StateBlock v-if="loading" state="loading" />
        <p v-else-if="error" class="error">{{ error }}</p>

        <!-- 卡库 -->
        <div v-else-if="active === 'cards' && cards" class="body">
            <p class="summary">
                成员卡 <b>{{ cards.members.length }}</b> 张 · 留影卡 <b>{{ cards.supports.length }}</b> 张 ·
                角色 <b>{{ cards.characters.length }}</b> 位
            </p>

            <p v-if="unknownMembers.length || unknownSupports.length" class="warn">
                有 {{ unknownMembers.length + unknownSupports.length }} 张卡不在<b>当前服务器</b>的主数据里
                （{{ [...unknownMembers, ...unknownSupports].map(c => `#${c[0]}`).join('、') }}）。
                常见原因是这条记录的服务器选错了 —— 港澳台的号里会有日服主数据没有的卡。
                在「导入记录」里把服务器改成正确的那个即可，不用重新导入。
            </p>

            <h5>成员卡</h5>
            <div class="grid">
                <AssetTile
                    v-for="m in cards.members"
                    :key="m[0]"
                    :src="lookups?.cardName(m[0]) ? cardThumbUrl(server, m[0]) : ''"
                    :name="lookups?.cardName(m[0]) || `未知成员卡 #${m[0]}`"
                    kind="成员卡"
                    :id="m[0]"
                    :caption="`Lv.${m[1]}`"
                    :detail="[`角色 ${lookups?.cardCharacter(m[0]) || '—'}`, `特训 ${m[2]} · 觉醒 ${m[3] + 1}`, `技能 ${m[4]} / ${m[5]}`]"
                    :dim="!lookups?.cardName(m[0])"
                >
                    <template #badge>
                        <span v-if="lookups?.cardRarity(m[0])" class="badge-corner" :class="rarityClass(lookups?.cardRarity(m[0]) ?? 0)">
                            {{ rarityLabel(lookups?.cardRarity(m[0]) ?? 0) }}
                        </span>
                    </template>
                </AssetTile>
            </div>

            <h5>留影卡</h5>
            <div class="grid">
                <AssetTile
                    v-for="s in cards.supports"
                    :key="s[0]"
                    :src="lookups?.supportName(s[0]) ? supportThumbUrl(server, lookups?.supportAssetId(s[0]) ?? 0) : ''"
                    :name="lookups?.supportName(s[0]) || `未知留影卡 #${s[0]}`"
                    kind="留影卡"
                    :id="s[0]"
                    :caption="`Lv.${s[1]}`"
                    :detail="[`角色 ${lookups?.supportCharacters(s[0]) || '—'}`, `限界突破 ${s[2] + 1}`]"
                    :dim="!lookups?.supportName(s[0])"
                >
                    <template #badge>
                        <span v-if="lookups?.supportRarity(s[0])" class="badge-corner" :class="rarityClass(lookups?.supportRarity(s[0]) ?? 0)">
                            {{ rarityLabel(lookups?.supportRarity(s[0]) ?? 0) }}
                        </span>
                    </template>
                </AssetTile>
            </div>
        </div>

        <!-- 道具 -->
        <div v-else-if="active === 'items' && items" class="body">
            <p class="summary">
                道具 <b>{{ items.items.length }}</b> 种 · 乐队道具
                <b>{{ items.bandItems.filter(b => b[1] > 0).length }}</b> 件已升级
            </p>

            <div class="grid">
                <AssetTile
                    v-for="it in items.items"
                    :key="it[0]"
                    :src="itemIconUrl(server, lookups?.itemImagePath(it[0]) ?? '')"
                    :name="lookups?.itemName(it[0])"
                    kind="道具"
                    :id="it[0]"
                    :caption="it[1].toLocaleString()"
                />
            </div>

            <h5>乐队道具</h5>
            <p class="xs muted">
                乐队道具没有单独的图标素材，用所属乐团的小图标代替；未解锁的置灰。
            </p>
            <div class="grid">
                <AssetTile
                    v-for="b in items.bandItems"
                    :key="b[0]"
                    :src="bandSmallIconUrl(server, lookups?.bandItemBandId(b[0]) ?? 0)"
                    :name="lookups?.bandItemName(b[0])"
                    kind="乐队道具"
                    :id="b[0]"
                    :caption="b[1] > 0 ? `Lv.${b[1]}` : '未解锁'"
                    :dim="b[1] <= 0"
                />
            </div>
        </div>

        <!-- 歌曲完成状态 -->
        <div v-else-if="active === 'songs' && songs" class="body">
            <p class="summary">
                有记录 <b>{{ b25?.totalSongs ?? account.stats.songs?.total ?? 0 }}</b> 首
                <template v-if="b25 && b25.count">
                    · FC <b>{{ b25.fcCount }}</b> · AP <b>{{ b25.apCount }}</b>
                </template>
            </p>

            <!-- B25 成绩卡 -->
            <div v-if="b25 && b25.count" class="b25">
                <div class="b25-head">
                    <div>
                        <span class="b25-label">B25 Rating</span>
                        <b class="b25-value">{{ b25.ratingAvg ?? '—' }}</b>
                        <span class="b25-note">谱面等级平均（AP 记原值，FC 记原值 − 1）</span>
                    </div>
                    <div class="b25-side">
                        <div><b>{{ b25.count }}</b><span>首入榜</span></div>
                        <div><b>{{ b25.totalRating }}</b><span>HIGH SCORE RATING</span></div>
                    </div>
                </div>
                <ol class="b25-list">
                    <li v-for="(e, i) in b25.top" :key="`${e[0]}-${e[1]}`">
                        <span class="rank">{{ i + 1 }}</span>
                        <AssetTile
                            class="b25-cover"
                            :src="jacketUrl(server, lookups?.songJacket(e[0]) ?? '')"
                            :name="lookups?.songTitle(e[0])"
                            kind="乐曲"
                            :id="e[0]"
                        />
                        <span class="name">{{ lookups?.songTitle(e[0]) || `乐曲 ${e[0]}` }}</span>
                        <span class="diff">{{ difficultyLongLabel(e[1]) }}</span>
                        <span class="level">{{ b25Level(e) }}</span>
                        <span class="score mono">{{ e[4].toLocaleString() }}</span>
                    </li>
                </ol>
            </div>

            <div class="filters">
                <input v-model="songQuery" type="search" placeholder="按曲名筛选…" @input="resetSongPage" />
                <select v-model.number="songDiff" @change="resetSongPage">
                    <option :value="-1">全部难度</option>
                    <option v-for="(d, i) in DIFFICULTY_LONG" :key="d" :value="i">{{ d }}</option>
                </select>
                <select v-model="songState" @change="resetSongPage">
                    <option value="all">全部状态</option>
                    <option value="fc">FC 及以上</option>
                    <option value="ap">AP</option>
                    <option value="cleared">已通关</option>
                </select>
            </div>

            <div class="scroll">
                <table>
                    <thead>
                        <tr><th>乐曲</th><th>难度</th><th>等级</th><th>最高分</th><th>状态</th></tr>
                    </thead>
                    <tbody>
                        <template v-for="row in pagedSongs" :key="row[0]">
                            <tr v-for="(cell, d) in row[2]" :key="`${row[0]}-${d}`" :class="{ dim: !cell[0] }">
                                <td class="name">
                                    <!-- 一首歌占四行，封面只在第一行出现，靠 CSS 让它看起来是一组 -->
                                    <template v-if="d === 0">
                                        <AssetTile
                                            class="song-cover"
                                            :src="jacketUrl(server, lookups?.songJacket(row[0]) ?? '')"
                                            :name="lookups?.songTitle(row[0])"
                                            kind="乐曲"
                                            :id="row[0]"
                                        >
                                            <template #badge>
                                                <span class="badge-corner score-badge mono">{{ row[1].toLocaleString() }}</span>
                                            </template>
                                        </AssetTile>
                                        <span class="song-name">{{ lookups?.songTitle(row[0]) || `乐曲 ${row[0]}` }}</span>
                                    </template>
                                </td>
                                <td>{{ difficultyLongLabel(d) }}</td>
                                <td>{{ lookups?.songLevels(row[0])[d] || '—' }}</td>
                                <td class="mono">{{ cell[0] ? cell[0].toLocaleString() : '—' }}</td>
                                <td>
                                    <span v-if="cell[0]" class="badge" :class="statusClass(cell[1])">
                                        {{ statusLabel(cell[1]) }}
                                        <span class="raw">({{ cell[1] }})</span>
                                    </span>
                                    <span v-else class="muted">—</span>
                                </td>
                            </tr>
                        </template>
                    </tbody>
                </table>
                <p v-if="!filteredSongs.length" class="muted small">没有符合筛选条件的歌曲。</p>
            </div>

            <div v-if="songPageCount > 1" class="pager">
                <BaseButton size="sm" :disabled="songPage === 0" @click="songPage--">上一页</BaseButton>
                <span class="muted xs">{{ songPage + 1 }} / {{ songPageCount }}</span>
                <BaseButton size="sm" :disabled="songPage >= songPageCount - 1" @click="songPage++">下一页</BaseButton>
            </div>

            <p class="note xs">
                FC / AP 由账号包里的通关状态推断（原始值已一并列出，见括号）。
                该刻度没有官方文档，仅供参考 —— 如果你看到的状态和游戏里对不上，以游戏为准。
            </p>
        </div>

        <p v-else-if="!available.length" class="muted small">这个账号没有公开任何数据。</p>
        <p v-else class="muted small">点上面的类别查看明细。</p>
    </div>
</template>

<style scoped>
.detail { display: flex; flex-direction: column; gap: var(--space-3); }
.tabs { display: flex; gap: var(--space-2); flex-wrap: wrap; }
.count {
    margin-left: 4px;
    font-size: var(--text-xs);
    color: var(--text-mute);
}
.body { display: flex; flex-direction: column; gap: var(--space-2); }
.summary { font-size: var(--text-sm); color: var(--text-dim); }
.summary b { color: var(--text); }

h5 { font-size: var(--text-sm); color: var(--text-dim); margin-top: var(--space-2); }

.warn {
    font-size: var(--text-xs);
    line-height: 1.7;
    color: var(--warn);
    background: var(--warn-soft);
    border-radius: var(--radius);
    padding: var(--space-2) var(--space-3);
}

/* ---- 图片网格（卡库 / 道具 / 乐队道具）---- */
.grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(76px, 1fr));
    gap: var(--space-3) var(--space-2);
    max-height: 460px;
    overflow-y: auto;
    padding: var(--space-1);
}

/* 图上角标：稀有度 / 最高分 */
.badge-corner {
    position: absolute;
    top: 2px;
    right: 2px;
    z-index: 1;
    font-size: 10px;
    line-height: 1;
    padding: 2px 4px;
    border-radius: var(--radius-sm);
    background: var(--bg-overlay);
    color: var(--text);
    backdrop-filter: blur(2px);
}
.badge-corner.ssr { color: var(--accent-3); font-weight: 700; }
.badge-corner.sr { color: var(--accent-2); font-weight: 600; }
.badge-corner.ex { color: var(--warn); font-weight: 700; }
.badge-corner.bd { color: var(--danger); font-weight: 700; }
.badge-corner.r { color: var(--text-dim); }
.score-badge { font-size: 9px; }

/* ---- B25 封面 ---- */
.b25-cover { width: 34px; flex: none; }
.b25-cover :deep(.frame) { border-radius: var(--radius-sm); }

/* ---- 逐曲列表里的封面 ---- */
.song-cover { width: 40px; flex: none; }
.song-name { min-width: 0; }

.scroll { max-height: 420px; overflow: auto; border: 1px solid var(--border); border-radius: var(--radius); }
table { width: 100%; border-collapse: collapse; font-size: var(--text-sm); }
th, td { padding: var(--space-1) var(--space-3); text-align: left; white-space: nowrap; }
thead th {
    position: sticky;
    top: 0;
    background: var(--bg-elev-3);
    color: var(--text-dim);
    font-weight: 500;
    font-size: var(--text-xs);
    z-index: 1;
}
tbody tr + tr { border-top: 1px solid var(--border); }
td.name {
    white-space: normal;
    min-width: 140px;
    /* 封面与曲名并排；空单元格（同一首歌的第 2~4 行）不受影响 */
    display: flex;
    align-items: center;
    gap: var(--space-2);
}
tr.dim td { opacity: 0.45; }

.badge {
    display: inline-block;
    border-radius: var(--radius-pill);
    padding: 0 var(--space-2);
    font-size: var(--text-xs);
}
.badge.ap { background: var(--accent-soft); color: var(--accent); }
.badge.fc { background: var(--info-soft); color: var(--info); }
.badge.cleared { background: var(--ok-soft); color: var(--ok); }
.badge.none { background: var(--bg-elev-3); color: var(--text-mute); }
.badge .raw { opacity: 0.6; }

.b25 {
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-elev-2);
    padding: var(--space-3);
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
}
.b25-head { display: flex; justify-content: space-between; gap: var(--space-4); flex-wrap: wrap; }
.b25-label { display: block; font-size: var(--text-xs); color: var(--text-mute); }
.b25-value { font-size: var(--text-xl); color: var(--accent-3); }
.b25-note { display: block; font-size: var(--text-xs); color: var(--text-mute); }
.b25-side { display: flex; gap: var(--space-4); }
.b25-side > div { display: flex; flex-direction: column; align-items: flex-end; }
.b25-side b { font-size: var(--text-md); }
.b25-side span { font-size: var(--text-xs); color: var(--text-mute); }

.b25-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 2px; }
.b25-list li { display: flex; align-items: center; gap: var(--space-2); font-size: var(--text-sm); }
.b25-list .rank { color: var(--text-mute); width: 1.6em; text-align: right; flex: none; }
.b25-list .name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.b25-list .diff { font-size: var(--text-xs); color: var(--text-mute); }
.b25-list .level { color: var(--accent); font-weight: 600; }
.b25-list .score { color: var(--text-dim); }

.filters { display: flex; gap: var(--space-2); flex-wrap: wrap; }
.filters input { flex: 1; min-width: 140px; }
.filters input,
.filters select {
    height: 30px;
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text);
    padding: 0 var(--space-2);
    font-size: var(--text-sm);
}
.filters input:focus,
.filters select:focus { outline: none; border-color: var(--accent); }

.pager { display: flex; align-items: center; justify-content: center; gap: var(--space-3); }
.note { color: var(--text-mute); line-height: 1.6; }
.error {
    font-size: var(--text-sm);
    color: var(--danger);
    background: var(--danger-soft);
    border-radius: var(--radius);
    padding: var(--space-2) var(--space-3);
}
</style>
