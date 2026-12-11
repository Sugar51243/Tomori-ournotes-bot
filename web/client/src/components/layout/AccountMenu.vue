<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { useAuthStore } from '@/stores/auth';
import { useToastStore } from '@/stores/toast';
import { useNotificationStore } from '@/stores/notification';
import UserAvatar from '@/components/ui/UserAvatar.vue';
import RoleBadge from '@/components/ui/RoleBadge.vue';
import BaseButton from '@/components/ui/BaseButton.vue';
import NavIcon from './NavIcon.vue';

/** 标题栏右侧的账号入口: 未登录给登录/注册, 已登录给头像 + 下拉菜单 */
const auth = useAuthStore();
const notifications = useNotificationStore();
const toast = useToastStore();
const router = useRouter();

const open = ref(false);
const root = ref<HTMLElement | null>(null);

function onDocClick(e: MouseEvent): void {
    if (!open.value) return;
    if (root.value && !root.value.contains(e.target as Node)) open.value = false;
}
function onKey(e: KeyboardEvent): void {
    if (e.key === 'Escape') open.value = false;
}

onMounted(() => {
    document.addEventListener('click', onDocClick);
    document.addEventListener('keydown', onKey);
});
onBeforeUnmount(() => {
    document.removeEventListener('click', onDocClick);
    document.removeEventListener('keydown', onKey);
});

async function logout(): Promise<void> {
    open.value = false;
    await auth.logout();
    toast.success('已退出登录');
    router.push('/');
}
</script>

<template>
    <div ref="root" class="account">
        <template v-if="!auth.isLoggedIn">
            <BaseButton size="sm" @click="router.push('/login')">登录</BaseButton>
            <BaseButton v-if="auth.allowRegister" size="sm" variant="primary" @click="router.push('/register')">注册</BaseButton>
        </template>

        <template v-else>
            <button class="trigger" :aria-expanded="open" @click="open = !open">
                <UserAvatar :name="auth.user!.nickname" :src="auth.user!.avatarUrl" :seed="auth.user!.username" :size="28" />
                <span class="name">{{ auth.user!.nickname }}</span>
                <NavIcon name="down" :size="14" />
            </button>

            <Transition name="fade">
                <div v-if="open" class="dropdown">
                    <div class="head">
                        <UserAvatar :name="auth.user!.nickname" :src="auth.user!.avatarUrl" :seed="auth.user!.username" :size="38" />
                        <div class="meta">
                            <div class="nick">
                                {{ auth.user!.nickname }}
                                <RoleBadge :role="auth.user!.role" />
                            </div>
                            <div class="user mono">@{{ auth.user!.username }}</div>
                        </div>
                    </div>

                    <div class="divider" />

                    <button class="item" @click="open = false; router.push('/notifications')">
                        <NavIcon name="bell" :size="16" /> 通知
                        <span v-if="notifications.hasUnread" class="count" aria-label="有未读通知">•</span>
                    </button>
                    <button class="item" @click="open = false; router.push('/profile')">
                        <NavIcon name="user" :size="16" /> Profile
                    </button>
                    <button class="item" @click="open = false; router.push(`/u/${auth.user!.id}`)">
                        <NavIcon name="external" :size="16" /> 我的公开主页
                    </button>
                    <button v-if="auth.isAdmin" class="item" @click="open = false; router.push('/admin')">
                        <NavIcon name="shield" :size="16" /> 管理后台
                    </button>

                    <div class="divider" />

                    <button class="item danger" @click="logout">
                        <NavIcon name="logout" :size="16" /> 退出登录
                    </button>
                </div>
            </Transition>
        </template>
    </div>
</template>

<style scoped>
.account { position: relative; display: flex; align-items: center; gap: var(--space-2); }

.trigger {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    background: none;
    border: 1px solid transparent;
    border-radius: var(--radius-pill);
    padding: 3px var(--space-2) 3px 3px;
    color: var(--text);
    transition: background var(--transition), border-color var(--transition);
}
.trigger:hover { background: var(--bg-hover); border-color: var(--border); }
.name { max-width: 10ch; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--text-sm); }

.dropdown {
    position: absolute;
    top: calc(100% + 8px);
    right: 0;
    z-index: var(--z-dropdown);
    width: 240px;
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-lg);
    padding: var(--space-2);
    overflow: hidden;
}
.head { display: flex; gap: var(--space-3); padding: var(--space-2); align-items: center; }
.meta { min-width: 0; }
.nick { font-weight: 600; display: flex; align-items: center; gap: var(--space-2); }
.user { font-size: var(--text-xs); color: var(--text-mute); overflow: hidden; text-overflow: ellipsis; }

.item {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    width: 100%;
    background: none;
    border: 0;
    border-radius: var(--radius);
    padding: var(--space-2) var(--space-3);
    color: var(--text-dim);
    font-size: var(--text-sm);
    text-align: left;
    transition: background var(--transition), color var(--transition);
}
.item:hover { background: var(--bg-hover); color: var(--text); }
.item.danger:hover { color: var(--danger); background: var(--danger-soft); }

/* 菜单里的未读点：往右顶到边，与顶栏铃铛是同一个意思（有没有新东西，而不是有几条） */
.item .count {
    margin-left: auto;
    color: var(--danger);
    font-size: var(--text-lg);
    line-height: 1;
}
</style>
