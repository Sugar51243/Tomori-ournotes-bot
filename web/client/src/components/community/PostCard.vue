<script setup lang="ts">
import { computed } from 'vue';
import { markdownToPlain } from '@/composables/useMarkdown';
import { relativeTime } from '@/utils/format';
import type { Post } from '@/types/api';
import UserAvatar from '@/components/ui/UserAvatar.vue';
import RoleBadge from '@/components/ui/RoleBadge.vue';
import NavIcon from '@/components/layout/NavIcon.vue';

/** 帖子列表里的一行。论坛板块页与个人主页共用。 */
const props = defineProps<{ post: Post; showBoard?: boolean }>();

const excerpt = computed(() => markdownToPlain(props.post.excerpt, 120));
/** 管理员的帖子要有明显标识 —— 用内阴影而不是 border-left, 免得和"置顶"那条边冲突 */
const adminClass = computed(() => (props.post.author.role === 'user' ? '' : `by-${props.post.author.role}`));
</script>

<template>
    <RouterLink :to="`/community/forum/post/${post.id}`" class="post" :class="[{ pinned: post.pinned }, adminClass]">
        <UserAvatar :name="post.author.nickname" :src="post.author.avatarUrl" :seed="String(post.author.id)" :size="38" />

        <div class="body">
            <div class="title-row">
                <NavIcon v-if="post.pinned" name="pin" :size="14" class="pin" />
                <NavIcon v-if="post.locked" name="lock" :size="14" class="lock" />
                <span class="title">{{ post.title }}</span>
            </div>

            <p v-if="excerpt" class="excerpt">{{ excerpt }}</p>

            <div class="meta">
                <span class="author">
                    {{ post.author.nickname }}
                    <RoleBadge :role="post.author.role" strong />
                </span>
                <RouterLink v-if="showBoard" :to="`/community/forum/board/${post.boardSlug}`" class="board" @click.stop>
                    {{ post.boardName }}
                </RouterLink>
                <span class="dot">·</span>
                <span>{{ relativeTime(post.lastActivityAt) }}</span>
                <span class="spacer" />
                <span class="stat"><NavIcon name="heart" :size="13" />{{ post.likeCount }}</span>
                <span class="stat"><NavIcon name="community" :size="13" />{{ post.commentCount }}</span>
            </div>
        </div>
    </RouterLink>
</template>

<style scoped>
.post {
    display: flex;
    gap: var(--space-3);
    padding: var(--space-4);
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    color: var(--text);
    transition: border-color var(--transition), background var(--transition);
}
.post:hover { color: var(--text); border-color: var(--accent); background: var(--bg-elev-2); }
.post.pinned { border-left: 3px solid var(--accent); }

/* 管理员的帖子: 内阴影色条 + 淡底, 与置顶的 border-left 互不干扰 */
.post.by-admin_low {
    box-shadow: inset 3px 0 0 var(--role-admin-low);
    background: color-mix(in srgb, var(--role-admin-low) 5%, var(--bg-elev-1));
}
.post.by-admin_high {
    box-shadow: inset 3px 0 0 var(--role-admin-high);
    background: color-mix(in srgb, var(--role-admin-high) 6%, var(--bg-elev-1));
}
.post.by-admin_low:hover,
.post.by-admin_high:hover { border-color: var(--border-strong); }

.body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: var(--space-1); }

.title-row { display: flex; align-items: center; gap: var(--space-2); }
.title {
    font-weight: 600;
    font-size: var(--text-md);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.pin { color: var(--accent); flex: none; }
.lock { color: var(--text-mute); flex: none; }

.excerpt {
    color: var(--text-dim);
    font-size: var(--text-sm);
    line-height: 1.55;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
}

.meta {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-2);
    font-size: var(--text-xs);
    color: var(--text-mute);
    margin-top: var(--space-1);
}
.author { display: inline-flex; align-items: center; gap: var(--space-1); color: var(--text-dim); }
.board { color: var(--accent-2); }
.dot { opacity: 0.5; }
.stat { display: inline-flex; align-items: center; gap: 3px; }

@media (max-width: 520px) {
    .post { padding: var(--space-3); }
    .title { font-size: var(--text-base); }
}
</style>
