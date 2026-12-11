<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';

/**
 * 游戏素材图块：一张图 + 角标 + 悬停详情。
 *
 * 卡库/道具这类列表里一堆图，光看图认不出是哪张（同角色不同卡面很像），
 * 所以悬停必须给出**种类 + ID** —— 那是唯一能精确定位到游戏内实体的东西。
 * 用自绘的浮层而不是原生 `title`：原生提示有延迟、不能排版、手机上也不出来。
 *
 * 浮层用 Teleport **挂到 body 上**，不再留在图块内部：这些格子都躺在
 * `overflow-y: auto` 的网格里（见 AccountDataView 的 `.grid`），浮层是往上冒的，
 * 留在里面的话**第一行**的浮层一冒头就被滚动容器裁掉 —— 悬停看着就像坏了。
 * 挂出去之后按视口坐标自己定位：上面放不下就翻到下面，左右再夹一下别出屏。
 */

const props = withDefaults(
    defineProps<{
        src?: string;
        name?: string;
        /** 种类标签，如「成员卡」「道具」—— 和 id 一起构成悬停里的标识 */
        kind?: string;
        /** 游戏内的 master id */
        id?: number;
        /** 图块下方的常显小字（等级/数量之类） */
        caption?: string;
        /** 悬停浮层里的补充行 */
        detail?: string[];
        /** 置灰（未解锁等） */
        dim?: boolean;
    }>(),
    { src: '', name: '', kind: '', id: undefined, caption: '', detail: () => [], dim: false }
);

const failed = ref(false);
// 换图（列表筛选/翻页复用组件实例）时要把失败标记清掉，否则新图会一直显示占位
watch(
    () => props.src,
    () => {
        failed.value = false;
    }
);

const initial = computed(() => (props.name || '?').slice(0, 1));

const tileEl = ref<HTMLElement | null>(null);
const tipEl = ref<HTMLElement | null>(null);
const open = ref(false);
const tipStyle = ref<Record<string, string>>({});

/** 浮层离图块的空隙 */
const GAP = 6;
/** 离视口边缘至少留这么宽，免得贴着边被切 */
const EDGE = 6;

/**
 * 定一次位。
 *
 * 上下：优先放上面（不挡图）；上面塞不下就翻到下面 —— 注意**按视口判断**而不是
 * 按滚动容器判断，因为浮层已经是 fixed 的了，容器裁不到它。
 * 左右：居中于图块，再夹进视口。
 */
function place(): void {
    const tile = tileEl.value;
    const tip = tipEl.value;
    if (!tile || !tip) return;
    const t = tile.getBoundingClientRect();
    const box = tip.getBoundingClientRect();
    const above = t.top - box.height - GAP;
    const top = above >= EDGE ? above : Math.min(t.bottom + GAP, window.innerHeight - box.height - EDGE);
    const left = Math.max(EDGE, Math.min(t.left + t.width / 2 - box.width / 2, window.innerWidth - box.width - EDGE));
    tipStyle.value = { top: `${Math.round(top)}px`, left: `${Math.round(left)}px` };
}

function show(): void {
    open.value = true;
    // 浮层要挂上去量得到宽高才谈得上定位
    void nextTick(place);
}

function hide(): void {
    open.value = false;
}

/**
 * 触屏没有 hover：点一下切换显示。
 * 「种类 + ID」是卡库/道具列表里唯一能对上游戏实体的信息，触屏拿不到等于闭眼翻。
 * 鼠标用户点一下也无副作用（本来就是 hover 常显）。
 */
function toggle(): void {
    if (open.value) hide();
    else show();
}

// 定位是按视口算的一次性结果，页面一滚就作废 —— 直接收起来，比拖着一个错位的浮层好。
// capture 是为了连**网格内部**的滚动也听得到（scroll 事件不冒泡）。
function hideOnViewportChange(): void {
    if (open.value) hide();
}

window.addEventListener('scroll', hideOnViewportChange, true);
window.addEventListener('resize', hideOnViewportChange);

onBeforeUnmount(() => {
    window.removeEventListener('scroll', hideOnViewportChange, true);
    window.removeEventListener('resize', hideOnViewportChange);
});
</script>

<template>
    <div
        ref="tileEl"
        class="tile"
        :class="{ dim }"
        @mouseenter="show"
        @mouseleave="hide"
        @click="toggle"
        @focusin="show"
        @focusout="hide"
    >
        <div class="frame">
            <!--
                ⚠ **不要**给这张图加 `crossorigin`。
                看着像是"为了导出到 canvas 不被污染应该加上"，实际会**把页面上的图弄挂**：
                这些图页面早就用普通 `<img>`（不带 crossorigin）拉过，那种请求不带 Origin、
                上游也就不回 ACAO，于是浏览器把它按**非 CORS** 存进 HTTP 缓存，而它带着
                `max-age=31536000`（一年）。之后改成带 crossorigin 去要同一张图，浏览器会
                直接命中那条不合规的缓存项、**报 CORS 失败且不去重新拉**（实测线上就是这么挂的）。
                导出那条路已经改成走 fetch + 缓存串兜底（见 accountPackage/resultImage.ts），
                完全不依赖这里的加载方式 —— 所以这里保持普通 <img> 即可。
            -->
            <img v-if="src && !failed" :src="src" :alt="name" loading="lazy" @error="failed = true" />
            <span v-else class="placeholder">{{ initial }}</span>
            <slot name="badge" />
        </div>
        <span v-if="caption" class="caption">{{ caption }}</span>

        <!--
            浮层挂在 body 上：留在图块里会被网格的 overflow 裁掉（第一行尤其明显）。

            ⚠ 这个 Teleport **必须留在 .tile 里面**，不能挪出去当第二个根节点。
            Vue 对**多根**组件**不做属性透传**（还会只在开发模式下悄悄警告一句），
            于是调用方写的 `class="mini"` 会被整条丢掉 —— 每个活动榜行首那张队长缩略图
            正是靠 `.ranks .mini { width: 40px }` 定尺寸的，class 一丢它就撑满整行，
            把后面的队伍信息挤出视野（表现为"队伍部分不见了"）。踩过一次。
        -->
        <Teleport to="body">
            <span v-if="open" ref="tipEl" class="tile-tip" :style="tipStyle" role="tooltip">
                <b v-if="kind || id !== undefined" class="tip-kind">
                    {{ kind }}<template v-if="id !== undefined"> · #{{ id }}</template>
                </b>
                <span v-if="name" class="tip-name">{{ name }}</span>
                <span v-for="(line, i) in detail" :key="i" class="tip-line">{{ line }}</span>
            </span>
        </Teleport>
    </div>
</template>

<style scoped>
.tile {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 2px;
    min-width: 0;
}
.tile.dim .frame { opacity: 0.4; filter: grayscale(1); }

.frame {
    position: relative;
    width: 100%;
    aspect-ratio: 1;
    border-radius: var(--radius-sm);
    overflow: hidden;
    background: var(--bg-elev-3);
    border: 1px solid var(--border);
    transition: border-color var(--transition), transform var(--transition);
}
.tile:hover .frame { border-color: var(--accent); transform: translateY(-2px); }
.frame img { width: 100%; height: 100%; object-fit: cover; display: block; }
/* 注意 cover 是**裁**不是缩：方形格子里 3:4 的成员卡会切掉上下，16:9 的留影卡会切掉左右。
   这是有意的（列表要整齐），只是别再把它当成"铺满不裁"——两边都改过一版，留个准话。 */
.placeholder {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    height: 100%;
    font-size: var(--text-lg);
    color: var(--text-mute);
}

.caption {
    font-size: var(--text-xs);
    color: var(--text-dim);
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* ---- 悬停浮层 ----
   虽然是 Teleport 出去的，但元素还是这个组件渲染的、带着同一个 scope 属性，
   所以 scoped 照样生效，不必为它单开一个全局样式块。 */
.tile-tip {
    position: fixed;
    z-index: var(--z-dropdown);
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 120px;
    max-width: 220px;
    padding: var(--space-2) var(--space-3);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    background: var(--bg-elev-3);
    box-shadow: var(--shadow);
    text-align: left;
    /* 只是个提示，别把鼠标事件从底下的东西手上抢走 */
    pointer-events: none;
}
.tip-kind { font-size: var(--text-xs); color: var(--accent); font-weight: 600; }
.tip-name { font-size: var(--text-sm); color: var(--text); }
.tip-line { font-size: var(--text-xs); color: var(--text-mute); }
</style>
