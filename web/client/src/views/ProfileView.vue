<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { useAuthStore } from '@/stores/auth';
import { useToastStore } from '@/stores/toast';
import { ApiError } from '@/api/http';
import { gameAccountApi } from '@/api/gameAccount';
import { SERVER_LABELS, SERVER_LIST, ROLE_LABELS, type GameAccountSummary, type ServerKey } from '@/types/api';
import { formatDate } from '@/utils/format';
import { fileToAvatarDataUrl, ImageError } from '@/utils/image';
import BaseButton from '@/components/ui/BaseButton.vue';
import BaseField from '@/components/ui/BaseField.vue';
import UserAvatar from '@/components/ui/UserAvatar.vue';
import RoleBadge from '@/components/ui/RoleBadge.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import AccountImportPanel from '@/components/account/AccountImportPanel.vue';
import AccountRecordList from '@/components/account/AccountRecordList.vue';
import DeckBuilder from '@/components/account/DeckBuilder.vue';

/** 我的账号: 改资料、改游戏信息、改密码 */
const auth = useAuthStore();
const toast = useToastStore();
const router = useRouter();

/**
 * 公开资料下面的分页。
 *
 * 拆开是因为「导入记录」加了图片之后很长，和改密码、组卡挤在一列里要滚很久；
 * 分页之后每块都能单独看，组卡器也能直接嵌进来不用跳页。
 */
type TabKey = 'password' | 'import' | 'records' | 'deck';
const TABS: Array<{ key: TabKey; label: string }> = [
    { key: 'import', label: '导入账号包' },
    { key: 'records', label: '导入记录' },
    { key: 'deck', label: '组卡工具' },
    { key: 'password', label: '修改密码' },
];
const tab = ref<TabKey>('import');

const profileForm = reactive({ nickname: '', playerId: '', server: '' as ServerKey | '', bio: '' });
const profileSaving = ref(false);
const profileError = ref<string | null>(null);

/** 账号包导入的记录 */
const accounts = ref<GameAccountSummary[]>([]);
const boundId = ref<number | null>(null);
const accountsLoading = ref(true);
const accountsError = ref<string | null>(null);

async function loadAccounts(): Promise<void> {
    accountsLoading.value = true;
    accountsError.value = null;
    try {
        const res = await gameAccountApi.mine();
        accounts.value = res.items;
        boundId.value = res.boundId;
    } catch (e) {
        // 失败别装成"没有记录"：用户会以为自己的账号包没了
        accounts.value = [];
        boundId.value = null;
        accountsError.value = e instanceof ApiError ? e.message : '导入记录加载失败';
    } finally {
        accountsLoading.value = false;
    }
}

/** 绑定/解绑改的是 profile, 而 store 里的用户是启动时拉的 —— 得重新问一次 */
async function onBindingChanged(): Promise<void> {
    await auth.reload();
    const u = auth.user;
    profileForm.playerId = u?.profile?.playerId ?? '';
    profileForm.server = u?.profile?.server ?? '';
}

/** 导入成功后：刷新记录列表，并跳到记录页让用户马上看到结果 */
function onImported(): void {
    void loadAccounts();
    tab.value = 'records';
}

/** 改了记录的服务器：绑定的那一条可能连带改了 profile，重新拉一次 */
function onServerChanged(): void {
    void onBindingChanged();
}

/** 头像: 上传走后端单独接口, 图片在浏览器里先缩到 256px */
const fileEl = ref<HTMLInputElement | null>(null);
const avatarBusy = ref(false);
const avatarUrlInput = ref('');

const pwForm = reactive({ oldPassword: '', newPassword: '', confirm: '' });
const pwSaving = ref(false);
const pwError = ref<string | null>(null);
const confirmPwOpen = ref(false);

onMounted(() => {
    void loadAccounts();
    const u = auth.user;
    if (!u) return;
    profileForm.nickname = u.nickname;
    profileForm.playerId = u.profile?.playerId ?? '';
    profileForm.server = u.profile?.server ?? '';
    profileForm.bio = u.profile?.bio ?? '';
});

async function onPickAvatar(e: Event): Promise<void> {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = ''; // 清掉, 否则选同一个文件不会再触发 change
    if (!file) return;

    avatarBusy.value = true;
    try {
        const dataUrl = await fileToAvatarDataUrl(file);
        await auth.uploadAvatar(dataUrl);
        toast.success('头像已更新');
    } catch (e) {
        toast.error(e instanceof ImageError ? e.message : e instanceof ApiError ? e.message : '头像上传失败');
    } finally {
        avatarBusy.value = false;
    }
}

async function removeAvatar(): Promise<void> {
    avatarBusy.value = true;
    try {
        await auth.removeAvatar();
        toast.success('头像已移除');
    } catch (e) {
        toast.error(e instanceof ApiError ? e.message : '移除失败');
    } finally {
        avatarBusy.value = false;
    }
}

/** 备用通道: 直接填一个外链图片地址 */
async function applyAvatarUrl(): Promise<void> {
    const url = avatarUrlInput.value.trim();
    if (!url) return;
    avatarBusy.value = true;
    try {
        await auth.updateProfile({ avatarUrl: url });
        avatarUrlInput.value = '';
        toast.success('头像已更新');
    } catch (e) {
        toast.error(e instanceof ApiError ? e.message : '保存失败');
    } finally {
        avatarBusy.value = false;
    }
}

async function saveProfile(): Promise<void> {
    if (profileSaving.value) return;
    profileError.value = null;
    profileSaving.value = true;
    try {
        await auth.updateProfile({
            nickname: profileForm.nickname.trim() || undefined,
            profile: {
                playerId: profileForm.playerId.trim() || undefined,
                server: profileForm.server || undefined,
                bio: profileForm.bio.trim() || undefined,
            },
        });
        toast.success('资料已更新');
    } catch (e) {
        profileError.value = e instanceof ApiError ? e.message : '保存失败';
    } finally {
        profileSaving.value = false;
    }
}

function askChangePassword(): void {
    pwError.value = null;
    if (!pwForm.oldPassword) return void (pwError.value = '请输入当前密码');
    if (pwForm.newPassword.length < 8) return void (pwError.value = '新密码至少 8 位');
    if (!(/[A-Za-z]/.test(pwForm.newPassword) && /\d/.test(pwForm.newPassword))) {
        return void (pwError.value = '新密码需同时包含字母和数字');
    }
    if (pwForm.newPassword !== pwForm.confirm) return void (pwError.value = '两次输入的新密码不一致');
    confirmPwOpen.value = true;
}

async function doChangePassword(): Promise<void> {
    pwSaving.value = true;
    try {
        await auth.changePassword(pwForm.oldPassword, pwForm.newPassword);
        confirmPwOpen.value = false;
        toast.success('密码已修改，请用新密码重新登录');
        router.push('/login');
    } catch (e) {
        confirmPwOpen.value = false;
        pwError.value = e instanceof ApiError ? e.message : '修改失败';
    } finally {
        pwSaving.value = false;
    }
}
</script>

<template>
    <div class="page">
        <div class="page-head">
            <div>
                <h1 class="page-title">我的账号</h1>
                <p class="page-sub">管理你的公开资料、游戏信息与登录密码</p>
            </div>
            <RouterLink v-if="auth.user" :to="`/u/${auth.user.id}`" class="link-out">查看公开主页 →</RouterLink>
        </div>

        <div v-if="auth.user" class="layout">
            <!-- 左: 账号概览 -->
            <aside class="card side">
                <UserAvatar :name="auth.user.nickname" :src="auth.user.avatarUrl" :seed="auth.user.username" :size="88" />

                <div class="avatar-actions">
                    <input ref="fileEl" type="file" accept="image/*" class="sr-only" @change="onPickAvatar" />
                    <BaseButton size="sm" :loading="avatarBusy" @click="fileEl?.click()">上传头像</BaseButton>
                    <BaseButton v-if="auth.user.avatarUrl" size="sm" variant="ghost" :disabled="avatarBusy" @click="removeAvatar">
                        移除
                    </BaseButton>
                </div>
                <p class="xs mute-2 avatar-tip">支持 PNG / JPG / WebP，会自动裁剪成正方形</p>

                <details class="url-fallback">
                    <summary class="xs">或用图片链接</summary>
                    <div class="url-row">
                        <input v-model="avatarUrlInput" type="url" class="url-input" placeholder="https://…" @keydown.enter.prevent="applyAvatarUrl" />
                        <BaseButton size="sm" :disabled="!avatarUrlInput.trim() || avatarBusy" @click="applyAvatarUrl">使用</BaseButton>
                    </div>
                </details>

                <div class="divider" />

                <div class="nick">
                    {{ auth.user.nickname }}
                    <RoleBadge :role="auth.user.role" />
                </div>
                <div class="mono muted small">@{{ auth.user.username }}</div>

                <div class="divider" />

                <dl class="facts">
                    <div><dt>身份</dt><dd>{{ ROLE_LABELS[auth.user.role] }}</dd></div>
                    <div><dt>注册于</dt><dd>{{ formatDate(auth.user.createdAt) }}</dd></div>
                    <div v-if="auth.user.postCount !== undefined"><dt>发帖</dt><dd>{{ auth.user.postCount }}</dd></div>
                </dl>
            </aside>

            <!-- 右: 两张表单 -->
            <div class="forms">
                <section class="card">
                    <h2 class="card-title">公开资料</h2>
                    <p class="card-sub">这些信息会显示在你的公开主页和社区内容旁边</p>

                    <form class="stack" @submit.prevent="saveProfile">
                        <BaseField label="昵称" hint="1~32 个字符；头像在左侧上传">
                            <input v-model="profileForm.nickname" type="text" maxlength="32" />
                        </BaseField>

                        <BaseField label="简介" hint="最多 200 字">
                            <textarea v-model="profileForm.bio" maxlength="200" placeholder="介绍一下自己…" />
                        </BaseField>

                        <div class="two">
                            <BaseField label="游戏 ID" hint="纯数字，最多 15 位">
                                <!-- maxlength 与服务端一致：后端是 slice(0,15)，不限制的话填长了会"保存成功"但被静默截断 -->
                                <input v-model="profileForm.playerId" type="text" inputmode="numeric" maxlength="15" placeholder="例如 1234567890" />
                            </BaseField>
                            <BaseField label="常驻服务器">
                                <select v-model="profileForm.server">
                                    <option value="">不指定</option>
                                    <option v-for="s in SERVER_LIST" :key="s" :value="s">{{ SERVER_LABELS[s] }}</option>
                                </select>
                            </BaseField>
                        </div>

                        <p v-if="profileError" class="error">{{ profileError }}</p>

                        <div class="actions">
                            <BaseButton type="submit" variant="primary" :loading="profileSaving">保存资料</BaseButton>
                        </div>
                    </form>
                </section>

                <!-- 分页工具栏：把长内容拆开，每块单独看 -->
                <nav class="tabs" role="tablist">
                    <button
                        v-for="t in TABS"
                        :key="t.key"
                        type="button"
                        role="tab"
                        class="tab"
                        :class="{ active: tab === t.key }"
                        :aria-selected="tab === t.key"
                        @click="tab = t.key"
                    >
                        {{ t.label }}
                        <span v-if="t.key === 'records' && accounts.length" class="tab-count">{{ accounts.length }}</span>
                    </button>
                </nav>

                <!-- 1. 导入账号包（多种模式） -->
                <section v-if="tab === 'import'" class="card">
                    <h2 class="card-title">导入账号包</h2>
                    <p class="card-sub">
                        多种导入方式：<b>存档文件</b>（浏览器里解开账号包，原件不出设备，含完整成绩）、
                        <b>StarMoe 云存档</b>（站点配置后可用）、<b>截图识别</b>（上传游戏截图，识别卡库后进编辑器校对；截图仅用于识别）、
                        <b>手动添加</b>、<b>haneoka API</b>（输入 haneoka API 令牌读取 Box 与游戏账号资料，可在导入记录里一键更新；
                        非存档来源没有歌曲成绩，歌曲默认不公开）。导入后可以随时在「导入记录」里编辑。
                    </p>

                    <p v-if="auth.user?.profile?.gameUid" class="bound-line">
                        当前绑定的游戏账号：
                        <span class="mono">{{ auth.user.profile.gameUid }}</span>
                        <template v-if="auth.user.profile.server">（{{ SERVER_LABELS[auth.user.profile.server] }}）</template>
                    </p>

                    <AccountImportPanel @imported="onImported" />
                </section>

                <!-- 2. 导入记录 + 隐藏开关。
                     这里**不套 .card**：每条记录自己就是一张卡，展示格式与公开主页一致。 -->
                <section v-else-if="tab === 'records'" class="records">
                    <h2 class="card-title">导入记录</h2>
                    <p class="card-sub">
                        每条记录的三个开关分别控制「卡库 / 道具 / 歌曲完成状态」是否出现在公开主页与公开 API 上。
                        服务器选错了会导致部分卡查不到名字与卡面，在这里改掉即可。
                    </p>
                    <p v-if="accountsError" class="load-error">
                        {{ accountsError }}
                        <BaseButton size="sm" @click="loadAccounts">重试</BaseButton>
                    </p>
                    <AccountRecordList
                        :items="accounts"
                        :bound-id="boundId"
                        :loading="accountsLoading"
                        @changed="payload => { accounts = payload.items; boundId = payload.boundId }"
                        @bind-changed="onBindingChanged"
                        @server-changed="onServerChanged"
                    />
                </section>

                <!-- 3. 组卡工具 -->
                <section v-else-if="tab === 'deck'" class="card">
                    <h2 class="card-title">组卡工具</h2>
                    <p class="card-sub">用导入的卡库算综合力与活动收益，全部在你的浏览器里计算。</p>
                    <DeckBuilder />
                </section>

                <!-- 4. 修改密码 -->
                <section v-else class="card">
                    <h2 class="card-title">修改密码</h2>
                    <p class="card-sub">修改后所有已登录的设备都会退出，需要用新密码重新登录</p>

                    <form class="stack" @submit.prevent="askChangePassword">
                        <BaseField label="当前密码" required>
                            <input v-model="pwForm.oldPassword" type="password" autocomplete="current-password" />
                        </BaseField>
                        <div class="two">
                            <BaseField label="新密码" required hint="至少 8 位，含字母和数字">
                                <input v-model="pwForm.newPassword" type="password" autocomplete="new-password" />
                            </BaseField>
                            <BaseField label="确认新密码" required>
                                <input v-model="pwForm.confirm" type="password" autocomplete="new-password" />
                            </BaseField>
                        </div>

                        <p v-if="pwError" class="error">{{ pwError }}</p>

                        <div class="actions">
                            <BaseButton type="submit">修改密码</BaseButton>
                        </div>
                    </form>
                </section>
            </div>
        </div>

        <ConfirmDialog
            :open="confirmPwOpen"
            title="确认修改密码"
            message="修改后你需要用新密码重新登录，其他设备上的登录也会失效。"
            confirm-text="确认修改"
            :loading="pwSaving"
            @confirm="doChangePassword"
            @cancel="confirmPwOpen = false"
        />
    </div>
</template>

<style scoped>
.link-out { color: var(--accent-2); font-size: var(--text-sm); }

.layout {
    display: grid;
    grid-template-columns: 240px 1fr;
    gap: var(--space-4);
    align-items: start;
}
@media (max-width: 820px) {
    .layout { grid-template-columns: 1fr; }
}

.side {
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    gap: var(--space-2);
    position: sticky;
    top: calc(var(--header-h) + var(--space-4));
}

/*
 * 单列时**必须解除 sticky**（放这里是为了排在 .side 之后生效）：左侧概览卡整块钉在顶上
 * （高约 450px，占掉手机半屏以上），下面的表单与分页内容都从它后面滚过去，等于被糊住看不见
 * （用户报「过度阻挡屏幕」）。单列里它本来就在表单上方，钉住也没有任何意义。
 */
@media (max-width: 820px) {
    .side { position: static; }
}
.avatar-actions { display: flex; gap: var(--space-2); }
.avatar-tip { text-align: center; line-height: 1.5; }

.url-fallback { width: 100%; text-align: center; }
.url-fallback summary { cursor: pointer; color: var(--accent-2); list-style: none; }
.url-fallback summary::-webkit-details-marker { display: none; }
.url-row { display: flex; gap: var(--space-2); margin-top: var(--space-2); }
.url-input {
    flex: 1;
    min-width: 0;
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    height: 28px;
    padding: 0 var(--space-2);
    font-size: var(--text-xs);
    color: var(--text);
}
.url-input:focus { outline: none; border-color: var(--accent); }

.nick { font-size: var(--text-lg); font-weight: 600; display: flex; align-items: center; gap: var(--space-2); }
.facts { width: 100%; display: flex; flex-direction: column; gap: var(--space-2); margin: 0; }
.facts > div { display: flex; justify-content: space-between; font-size: var(--text-sm); }
.facts dt { color: var(--text-mute); }
.facts dd { margin: 0; color: var(--text-dim); }

.forms { display: flex; flex-direction: column; gap: var(--space-4); }

/* ---- 分页工具栏 ---- */
.tabs {
    display: flex;
    gap: var(--space-1);
    flex-wrap: wrap;
    border-bottom: 1px solid var(--border);
    padding-bottom: 0;
}
.tab {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-2) var(--space-3);
    border: none;
    border-bottom: 2px solid transparent;
    background: none;
    color: var(--text-mute);
    font-size: var(--text-sm);
    cursor: pointer;
    transition: color var(--transition), border-color var(--transition);
    margin-bottom: -1px;
}
.tab:hover { color: var(--text); }
.tab.active { color: var(--accent); border-bottom-color: var(--accent); font-weight: 600; }
.tab-count {
    font-size: var(--text-xs);
    background: var(--bg-elev-3);
    border-radius: var(--radius-pill);
    padding: 0 var(--space-2);
    color: var(--text-dim);
}

.card-title { font-size: var(--text-md); }
.card-sub { font-size: var(--text-sm); color: var(--text-mute); margin-bottom: var(--space-4); }
.load-error {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    flex-wrap: wrap;
    color: var(--danger);
    font-size: var(--text-sm);
    margin-bottom: var(--space-3);
}
.sub-title { font-size: var(--text-sm); color: var(--text-dim); margin-bottom: var(--space-3); }

.bound-line {
    font-size: var(--text-sm);
    color: var(--text-dim);
    background: var(--accent-soft);
    border-radius: var(--radius);
    padding: var(--space-2) var(--space-3);
    margin-bottom: var(--space-3);
}

.two { display: grid; grid-template-columns: 1fr 1fr; gap: var(--space-3); }
@media (max-width: 560px) {
    .two { grid-template-columns: 1fr; }
}

.actions { display: flex; justify-content: flex-end; }
.error {
    color: var(--danger);
    font-size: var(--text-sm);
    background: var(--danger-soft);
    border-radius: var(--radius);
    padding: var(--space-2) var(--space-3);
}
</style>
