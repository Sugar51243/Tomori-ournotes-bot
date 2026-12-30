<script setup lang="ts">
import licenseApacheUrl from '@/deck/ournotes/LICENSE-APACHE?url';
import licenseMitUrl from '@/deck/ournotes/LICENSE-MIT?url';
import noticeUrl from '@/deck/ournotes/NOTICE.txt?url';
import NavIcon from '@/components/layout/NavIcon.vue';

/**
 * 关联与鸣谢。
 *
 * 这个页面存在的理由很实在：本站**几乎全部**的游戏数据、素材与算法都来自别人 ——
 * 主数据、图片、谱面、榜线、歌曲效率模型、账号包格式、卡力公式，没有一样是自己造的。
 * 所以这里不只是罗列链接，而是逐条写清「用了它的什么」，方便对账，也方便别人顺着去找原始出处。
 *
 * 新增依赖时请一并更新这里，别让这一页慢慢变成过期的摆设。
 */

interface CreditLink {
    label: string;
    url: string;
    /** 这个入口具体提供什么 */
    note: string;
}

interface CreditGroup {
    title: string;
    /** 一句话说明这组东西在本站承担的职责 */
    summary: string;
    items: CreditLink[];
}

const GROUPS: CreditGroup[] = [
    {
        title: '游戏数据与素材',
        summary: '本站所有歌曲、卡片、角色、活动、公告、榜线、图片都取自这里，本站不自建游戏数据库。',
        items: [
            {
                label: 'bdon.moe',
                url: 'https://bdon.moe',
                note:
                    '《BanG Dream! Our Notes》资料站，本站最主要的来源。' +
                    '用到它的四个服务：metadata（主数据：卡片、角色、乐曲、活动、活动加成条件、卡力成长率）、' +
                    'assets（卡面/图标/封面等图片素材与谱面站点数据）、' +
                    'api（公告、排行与活动榜线，即 rankd 公开只读接口）、' +
                    'storage（歌曲效率数据）',
            },
            {
                label: '歌曲效率数据 music-data.json',
                url: 'https://storage-next.bdon.moe/moenotes-assets/current/music/zh-cn/music-data.json',
                note: '每张谱面的时长、物量、各评级分数线与得分模型系数 —— 组卡器的效率曲与收益估算全靠它',
            },
            {
                label: 'Project Yume（bdon.yatta.moe）',
                url: 'https://bdon.yatta.moe',
                note: '备用数据源：主数据与素材的镜像，主站不可用时可顶上',
            },
            {
                label: 'haneoka.org',
                url: 'https://haneoka.org',
                note:
                    '备用数据源：《BanG Dream! Our Notes》数据库。活动与曲榜排行、玩家档案查询与「乐曲分析」' +
                    '（歌曲效率的另一套模型）；同时提供开放平台 API（Box 与绑定的游戏账号资料），' +
                    '本站的「haneoka API」导入由用户在自己的浏览器里凭个人令牌直连读取。与 bdon 同批数据、由上游回退链自动切换；' +
                    '只访问发行数据集，不接超前内容',
            },
        ],
    },
    {
        title: '账号包格式与组卡算法',
        summary:
            '「从游戏账号包导入卡库」这件事本站没有从零摸索 —— 账号包的容器格式、解密方式、' +
            '卡力公式与全量模型的各项加成，都是照着这个站点的实现读出来的；' +
            'Our Notes 1.3.1 起存档迁到应用私有目录后的读取与导出由 StarMoe Box 承担。',
        items: [
            {
                label: 'on.tabsac.com · Our Notes 配队助手',
                url: 'https://on.tabsac.com',
                note: '账号包格式与解密、卡力公式、活动加成匹配、队伍综合力模型（含队长技能/类型链接/类型加成/偏好曲/T.G.W）',
            },
            {
                label: 'StarMoe Box（StarMoe-org/StarMoe-box）',
                url: 'https://github.com/StarMoe-org/StarMoe-box',
                note:
                    'Our Notes 1.3.1 起在 Root 设备 / Android 虚拟机上读取本机存档的工具；' +
                    '本站支持导入它导出的 JSON 备份，也能把账号包记录导出成同格式。' +
                    '上传与授权指引见 bdon.moe/account/box/guide',
            },
        ],
    },
    {
        title: '精确组卡引擎（ournotes-deck）',
        summary:
            '组卡器的「精确搜索」模式直接运行开源 Rust 引擎 ournotes-deck 编译出的 WebAssembly，' +
            '不复刻评分公式：综合力、跳过分数、整场演出模拟、活动点数/挑战点数/道具与养成评估都由同一套引擎计算。',
        items: [
            {
                label: 'StarMoe-org/ournotes-deck',
                url: 'https://github.com/StarMoe-org/ournotes-deck',
                note:
                    '精确 Top-K 组卡搜索与游戏规则模型（MIT OR Apache-2.0）。本站随前端产物内置其 wasm/recommend ' +
                    '在提交 9127cf23 上构建的引擎（源码与许可文本在 src/deck/ournotes/）；支持综合力/跳过/自由/Mission/' +
                    'Battle/Arena/挑战/试炼演出、全部指标与组合指标、跨曲搜索与团队养成评估',
            },
            {
                label: 'ournotes-deck 许可文本 · MIT',
                url: licenseMitUrl,
                note: '引擎的 MIT 许可原文（随本站前端产物一同发布）',
            },
            {
                label: 'ournotes-deck 许可文本 · Apache-2.0',
                url: licenseApacheUrl,
                note: '引擎的 Apache-2.0 许可原文（随本站前端产物一同发布）',
            },
            {
                label: 'ournotes-deck NOTICE',
                url: noticeUrl,
                note: '引擎的 NOTICE 原文（随本站前端产物一同发布）',
            },
            {
                label: '歌曲数据发布（storage-next.bdon.moe/moenotes-assets）',
                url: 'https://storage-next.bdon.moe/moenotes-assets/current/music/zh-cn/build.json',
                note:
                    '精确组卡所需的 nnnotes.deck-data/1 主数据与谱面快照及其 replay manifest；' +
                    '本站服务端实时把 bdon metadata 主数据投影成 overlay 合并上去（以跟进新卡、新活动与 1.3.1 新表），' +
                    '缺失的新谱面由 chart-site 的 nnnotes.live-score/1 谱面补齐',
            },
        ],
    },
    {
        title: 'Sonolus 谱面播放',
        summary: '本站的谱面预览与 Sonolus 服务器基于这些开源项目。',
        items: [
            {
                label: 'haneoka-gakuen/sonolus-our-notes',
                url: 'https://github.com/haneoka-gakuen/sonolus-our-notes',
                note: '目标引擎：原生 Our Notes 引擎（本站的谱面按它的音符原型转换）',
            },
            {
                label: 'haneoka-gakuen/cassiopeia-plugin-sonolus',
                url: 'https://github.com/haneoka-gakuen/cassiopeia-plugin-sonolus',
                note: '谱面转换器移植来源（MPL-2.0）',
            },
            {
                label: 'UntitledCharts/sonolus-next-rush-engine',
                url: 'https://github.com/UntitledCharts/sonolus-next-rush-engine',
                note: '引擎默认资源：皮肤、打击音、粒子、背景（MIT）',
            },
            {
                label: 'haneoka.org',
                url: 'https://haneoka.org',
                note: '引擎成品素材的镜像宿主',
            },
        ],
    },
];

</script>

<template>
    <div class="page">
        <div class="page-head">
            <div>
                <h1 class="page-title">关联与鸣谢</h1>
                <p class="page-sub">本站的数据、素材与算法来自这些地方</p>
            </div>
        </div>

        <section class="card intro">
            <p>
                本站是个<b>中间层</b>：把上游已有的游戏数据取回来，重新排版、检索、出图，
                再补上社区功能（交友、车站、论坛）与谱面编辑器。
                <b>游戏数据、图片素材与核心算法都不是本站产出的</b> —— 下面逐条列出用了谁的什么，
                既是为了道谢，也是为了让你能顺着找到真正的原始出处。
            </p>
            <p class="muted">
                本站与下列各方均无隶属关系。《BanG Dream!》及相关素材的权利归原作者与权利方所有；
                本站仅在社区交流范围内引用。若你是某项内容的权利人且不希望被引用，请通过站内反馈渠道联系，我们会及时处理。
            </p>
        </section>

        <section v-for="g in GROUPS" :key="g.title" class="card group">
            <h2 class="card-title">{{ g.title }}</h2>
            <p class="card-sub">{{ g.summary }}</p>
            <ul class="links">
                <li v-for="it in g.items" :key="it.url">
                    <a :href="it.url" target="_blank" rel="noopener noreferrer">
                        <span class="name">
                            {{ it.label }}
                            <NavIcon name="external" class="ext" />
                        </span>
                        <span v-if="it.note" class="note">{{ it.note }}</span>
                    </a>
                </li>
            </ul>
        </section>

        <section class="card">
            <h2 class="card-title">关于本站自己的部分</h2>
            <p class="card-sub">
                上面之外的东西是本项目自己写的：数据代理与缓存、出图渲染、查询台的模糊搜索、
                社区与论坛、谱面编辑器与 Sonolus 服务器封装、账号包在<b>浏览器内的</b>解析与组卡计算。
            </p>
            <p class="muted xs">
                其中账号包的解密与换算全部在你的浏览器里完成，原始账号包不会上传到任何服务器。
            </p>
        </section>
    </div>
</template>

<style scoped>
.intro p { font-size: var(--text-sm); color: var(--text-dim); line-height: 1.8; }
.intro p + p { margin-top: var(--space-3); }

.group + .group,
.group + .card { margin-top: var(--space-4); }
.card-title { font-size: var(--text-md); }
.card-sub { font-size: var(--text-sm); color: var(--text-mute); margin-bottom: var(--space-4); line-height: 1.7; }

.links { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: var(--space-2); }
.links a {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: var(--space-3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-elev-2);
    text-decoration: none;
    transition: border-color var(--transition), background var(--transition);
}
.links a:hover { border-color: var(--accent); background: var(--bg-hover); }

.name {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    font-size: var(--text-sm);
    font-weight: 600;
    color: var(--accent-2);
}
.ext { width: 12px; height: 12px; opacity: 0.7; }
.note { font-size: var(--text-xs); color: var(--text-mute); line-height: 1.6; }
</style>
