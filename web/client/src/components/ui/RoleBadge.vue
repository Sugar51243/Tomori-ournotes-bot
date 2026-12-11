<script setup lang="ts">
import { computed } from 'vue';
import { ROLE_LABELS, type Role } from '@/types/api';
import NavIcon from '@/components/layout/NavIcon.vue';

/**
 * 管理员身份的小徽章。「注册用户」不显示 —— 人人都是, 标出来只会让界面变吵。
 * strong 模式给帖子列表用: 带盾牌图标、字号更大, 让管理员的发言一眼能认出来。
 */
const props = withDefaults(defineProps<{ role: Role; strong?: boolean }>(), { strong: false });

const show = computed(() => props.role !== 'user');
const label = computed(() => ROLE_LABELS[props.role]);
</script>

<template>
    <span v-if="show" class="badge" :class="[role, { strong }]">
        <NavIcon v-if="strong" name="shield" :size="11" />
        {{ label }}
    </span>
</template>

<style scoped>
.badge {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    padding: 1px 6px;
    border-radius: var(--radius-sm);
    font-size: var(--text-xs);
    font-weight: 600;
    line-height: 1.5;
    white-space: nowrap;
    vertical-align: middle;
}
.badge.strong {
    padding: 2px 8px;
    font-size: var(--text-xs);
    letter-spacing: 0.3px;
}

.badge.admin_low {
    color: var(--role-admin-low);
    background: var(--info-soft);
    border: 1px solid color-mix(in srgb, var(--role-admin-low) 30%, transparent);
}
.badge.admin_high {
    color: var(--role-admin-high);
    background: var(--warn-soft);
    border: 1px solid color-mix(in srgb, var(--role-admin-high) 30%, transparent);
}
.badge.strong.admin_low { border-color: color-mix(in srgb, var(--role-admin-low) 55%, transparent); }
.badge.strong.admin_high { border-color: color-mix(in srgb, var(--role-admin-high) 55%, transparent); }
</style>
