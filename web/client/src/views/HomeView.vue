<script setup lang="ts">
import { computed, onMounted } from 'vue';
import { healthApi } from '@/api/game';
import { useAsync } from '@/composables/useAsync';
import { useAuthStore } from '@/stores/auth';
import { formatDuration } from '@/utils/format';
import NavIcon from '@/components/layout/NavIcon.vue';
import BaseButton from '@/components/ui/BaseButton.vue';

/**
 * 主页: 项目简介 + 版块入口 + 系统状态。
 * 状态卡是刻意放在首页的 —— 后端或机器人挂了要第一眼看得见, 而不是等用户点进某个版块才报错。
 */
const auth = useAuthStore();
const health = useAsync(() => healthApi.get());

/**
 * 首页的版块入口。
 * ⚠ 有新版块时**两处都要加**：这里（带一句说明）与 `router/nav.ts`（侧边栏/抽屉）。
 * 首页是唯一"全部功能一览"的地方 —— 曾经漏了谱面、自制谱、搜索、华容道与组卡，
 * 从首页出发根本找不到它们。
 */
const SECTIONS = [
    {
        group: '游戏信息',
        items: [
            { to: '/game/notice', icon: 'info', title: '公告', desc: '四个服务器的游戏公告，以及本站的站点公告' },
            { to: '/game/chart', icon: 'chart', title: '谱面', desc: '浏览全部曲目的谱面，看下落预览与难度定级' },
            { to: '/game/query', icon: 'search', title: '查询', desc: '查歌曲、谱面、卡片、角色、活动、卡池与玩家档案' },
            { to: '/game/cutoff', icon: 'chart', title: '榜线', desc: '活动各档位分数线随时间的变化，可交互查看' },
            { to: '/game/puzzle', icon: 'game', title: '华容道', desc: '拿曲绘或自己的图片当底图的滑块拼图，可自选曲目与自定义关卡' },
        ],
    },
    {
        group: '社区',
        items: [
            { to: '/community/search', icon: 'search', title: '搜索', desc: '一次搜遍论坛帖子与用户' },
            { to: '/community/friend', icon: 'user', title: '交友平台', desc: '登记你的游戏 ID，找到一起玩的人' },
            { to: '/community/station', icon: 'community', title: '车站', desc: '分享当前的车站房号，实时更新' },
            { to: '/community/forum', icon: 'game', title: '论坛', desc: '讨论游戏内容、分享心得、反馈问题' },
            { to: '/community/selfmade', icon: 'edit', title: '自制谱', desc: '用浏览器里的编辑器做谱，发布后 Sonolus 里就能玩' },
        ],
    },
    {
        group: '工具',
        items: [
            { to: '/deck', icon: 'game', title: '组卡', desc: '导入账号包后算综合力、比活动收益、导出编队图' },
            { to: '/credits', icon: 'info', title: '关联与鸣谢', desc: '数据、素材与算法的出处' },
        ],
    },
];

onMounted(() => void health.run());

/** https 自动引导的现状: 让「跳没跳、为什么跳」在页面上看得见 */
const httpsProbeText = computed(() => {
    const probe = health.data.value?.config.httpsProbe;
    if (!probe?.enabled) return '未启用';
    const local = probe.local;
    // 证书过期/还没生效: 本机 https 在听也不会引导过去
    if (local?.enabled && !local.usable) {
        const why = local.cert === 'expired' ? '证书已过期' : local.cert === 'not-yet-valid' ? '证书还没生效' : '证书无法核对';
        return `本机 https ${why}（不做引导）`;
    }
    if (probe.available === undefined) return '探测中';
    if (!probe.available) return `https 不可用（https 会跳 ${probe.redirect?.http ?? 'http'}）`;
    if (local?.enabled) return `https 可用（本机 :${local.port}，http 会跳 ${probe.redirect?.https ?? 'https'}）`;
    return `https 可用（http 会跳 ${probe.redirect?.https ?? 'https'}）`;
});

const SERVICE_LABELS: Record<string, string> = { mysql: '数据库', mongo: '社区数据', bot: '查询服务' };
</script>

<template>
    <div class="page">
        <section class="hero">
            <div class="hero-text">
                <p class="eyebrow">BanG Dream! Our Notes</p>
                <h1 class="hero-title">Tomori偷摸零平台</h1>
                <p class="hero-desc">
                    这里是《BanG Dream! Our Notes》的资讯查询与玩家社区。游戏数据实时取自
                    <a href="https://bdon.moe" target="_blank" rel="noopener noreferrer">bdon.moe</a>
                    与备用源
                    <a href="https://haneoka.org" target="_blank" rel="noopener noreferrer">haneoka.org</a>，
                    与 QQ 机器人「偷摸零」共用同一批数据源 —— 网页上查到的和机器人在群里发的，是同一份。
                </p>
                <div class="hero-actions">
                    <BaseButton variant="primary" size="lg" @click="$router.push('/game/query')">
                        <NavIcon name="search" :size="16" /> 去查点什么
                    </BaseButton>
                    <BaseButton size="lg" @click="$router.push(auth.isLoggedIn ? '/community/forum' : '/register')">
                        {{ auth.isLoggedIn ? '逛逛论坛' : '注册账号' }}
                    </BaseButton>
                </div>
            </div>
        </section>

        <section v-for="section in SECTIONS" :key="section.group" class="section">
            <h2 class="section-title">{{ section.group }}</h2>
            <div class="grid">
                <RouterLink v-for="item in section.items" :key="item.to" :to="item.to" class="tile">
                    <span class="tile-icon"><NavIcon :name="item.icon" :size="20" /></span>
                    <span class="tile-body">
                        <span class="tile-title">{{ item.title }}</span>
                        <span class="tile-desc">{{ item.desc }}</span>
                    </span>
                    <NavIcon name="chevron" :size="16" class="tile-arrow" />
                </RouterLink>
            </div>
        </section>

        <section class="section">
            <h2 class="section-title">系统状态</h2>
            <div class="card status-card">
                <template v-if="health.loading.value">
                    <p class="muted small">正在检查…</p>
                </template>

                <template v-else-if="health.data.value">
                    <div class="services">
                        <div v-for="(svc, key) in health.data.value.services" :key="key" class="service" :class="{ down: !svc.ok }">
                            <span class="dot" />
                            <span class="svc-name">{{ SERVICE_LABELS[key] ?? key }}</span>
                            <span class="svc-state">{{ svc.ok ? '正常' : '不可用' }}</span>
                        </div>
                    </div>
                    <div class="status-meta small muted">
                        <span>已运行 {{ formatDuration(health.data.value.upTimeS) }}</span>
                        <span>默认服务器：{{ health.data.value.defaultServer }}</span>
                        <span>https 引导：{{ httpsProbeText }}</span>
                        <span v-if="!health.data.value.ok" class="warn">
                            部分服务当前不可用，相关版块可能会报错
                        </span>
                    </div>
                </template>

                <template v-else>
                    <p class="small warn">无法获取系统状态：{{ health.error.value }}</p>
                    <BaseButton size="sm" @click="health.run()">重试</BaseButton>
                </template>
            </div>
        </section>

        <section class="section">
            <h2 class="section-title">关于这个站</h2>
            <div class="card prose">
                <p>
                    本站是 Tomori 后端的网页前端。后端本身是为 QQ 机器人渲染图片而写的，网页这一层把同一批数据用
                    HTML 重新呈现出来，并补上了机器人做不了的社区功能。
                </p>
                <p>
                    <strong>浏览不需要登录</strong>；要在社区里发布、评论或点赞，注册一个账号即可。游戏素材版权归
                    Bushiroad 及官方所有，本站与官方无任何关联。
                </p>
            </div>
        </section>
    </div>
</template>

<style scoped>
.hero {
    padding: var(--space-6) 0 var(--space-7);
    border-bottom: 1px solid var(--border-subtle);
    margin-bottom: var(--space-6);
}
.hero-text { max-width: 640px; }
.eyebrow {
    font-size: var(--text-xs);
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: var(--accent);
    font-weight: 600;
    margin-bottom: var(--space-2);
}
.hero-title {
    font-size: clamp(26px, 4.5vw, 38px);
    line-height: 1.2;
    margin-bottom: var(--space-3);
    background: linear-gradient(120deg, var(--text) 30%, var(--accent) 100%);
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
}
.hero-desc { color: var(--text-dim); margin-bottom: var(--space-5); }
.hero-actions { display: flex; flex-wrap: wrap; gap: var(--space-3); }

.section { margin-bottom: var(--space-6); }
.section-title {
    font-size: var(--text-lg);
    margin-bottom: var(--space-4);
    padding-left: var(--space-3);
    border-left: 3px solid var(--accent);
    line-height: 1.2;
}

.grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
    gap: var(--space-3);
}

.tile {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    padding: var(--space-4);
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    color: var(--text);
    transition: border-color var(--transition), transform var(--transition), background var(--transition);
}
.tile:hover {
    color: var(--text);
    border-color: var(--accent);
    background: var(--bg-elev-2);
    transform: translateY(-2px);
}
.tile-icon {
    display: grid;
    place-items: center;
    width: 38px;
    height: 38px;
    flex: none;
    border-radius: var(--radius);
    background: var(--accent-soft);
    color: var(--accent);
}
.tile-body { display: flex; flex-direction: column; min-width: 0; flex: 1; }
.tile-title { font-weight: 600; }
.tile-desc { font-size: var(--text-xs); color: var(--text-mute); line-height: 1.5; }
.tile-arrow { color: var(--text-mute); flex: none; }

.status-card { display: flex; flex-direction: column; gap: var(--space-3); }
.services { display: flex; flex-wrap: wrap; gap: var(--space-4); }
.service { display: flex; align-items: center; gap: var(--space-2); font-size: var(--text-sm); }
.service .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--ok);
    box-shadow: 0 0 0 3px var(--ok-soft);
}
.service.down .dot { background: var(--danger); box-shadow: 0 0 0 3px var(--danger-soft); }
.svc-name { color: var(--text-dim); }
.svc-state { color: var(--text-mute); }
.service.down .svc-state { color: var(--danger); }

.status-meta { display: flex; flex-wrap: wrap; gap: var(--space-4); }
.warn { color: var(--warn); }

.prose { display: flex; flex-direction: column; gap: var(--space-3); color: var(--text-dim); }
.prose strong { color: var(--text); }
</style>
