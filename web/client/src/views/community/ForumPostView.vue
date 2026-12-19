<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { forumApi } from '@/api/forum';
import { puzzleApi, type PuzzleLevel } from '@/api/puzzle';
import { ApiError } from '@/api/http';
import { useAuthStore } from '@/stores/auth';
import { useToastStore } from '@/stores/toast';
import { renderMarkdown } from '@/composables/useMarkdown';
import type { Comment, PostDetail } from '@/types/api';
import { formatDate, relativeTime } from '@/utils/format';
import BaseButton from '@/components/ui/BaseButton.vue';
import StateBlock from '@/components/ui/StateBlock.vue';
import { errorBlockOf, errorCodeOf } from '@/utils/errorState';
import { useTitle } from '@/composables/useTitle';
import UserAvatar from '@/components/ui/UserAvatar.vue';
import RoleBadge from '@/components/ui/RoleBadge.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import RequireLogin from '@/components/ui/RequireLogin.vue';
import NavIcon from '@/components/layout/NavIcon.vue';
import MediaUploadButtons from '@/components/community/MediaUploadButtons.vue';
import MarkdownMediaEditor from '@/components/community/MarkdownMediaEditor.vue';
import PuzzleLevelCard from '@/components/puzzle/PuzzleLevelCard.vue';

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const toast = useToastStore();

const postId = computed(() => Number(route.params.id));
const post = ref<PostDetail | null>(null);
// 标签页标题带上帖子标题（多开几个标签页时能分清）
useTitle(() => (post.value ? post.value.title : null));
const comments = ref<Comment[]>([]);
/** 帖子若关联了华容道关卡，在正文上方显示可玩卡片 */
const puzzleLevel = ref<PuzzleLevel | null>(null);
const loading = ref(true);
const error = ref<string | null>(null);
const errorCode = ref<string | null>(null);

const replyText = ref('');
const replyTo = ref<Comment | null>(null);
const sending = ref(false);
const replyEl = ref<InstanceType<typeof MarkdownMediaEditor> | null>(null);
/** 评论里上传完的图片/视频插到光标处（与发帖编辑器同一套：媒体落成预览块） */
const insertReplySnippet = (text: string): void => replyEl.value?.insertText(text);
const confirmTarget = ref<{ kind: 'post' | 'comment'; id: number; label: string } | null>(null);

const canEdit = computed(() => {
    if (!post.value || !auth.user) return false;
    return post.value.author.id === auth.user.id;
});
const canModerate = computed(() => auth.isAdmin);

/**
 * 从通知点进来时地址上带着 `#comment-99`，要滚到那条评论上。
 *
 * 路由的 scrollBehavior 试过一次，但那会儿评论还没渲染出来、必然落空，
 * 所以加载完这里再滚一次。找不到锚点就当没这回事（评论可能已经被删了）。
 */
async function scrollToHash(): Promise<void> {
    const id = route.hash.replace(/^#/, '');
    if (!id) return;
    await nextTick();
    document.getElementById(id)?.scrollIntoView({ block: 'center', behavior: 'auto' });
}

async function load(): Promise<void> {
    loading.value = true;
    error.value = null;
    errorCode.value = null;
    try {
        const [p, c, pz] = await Promise.all([
            forumApi.post(postId.value),
            forumApi.comments(postId.value),
            // 关联关卡查不到/接口失败不影响读帖：普通帖子本来就没有关卡
            puzzleApi.byPost(postId.value).catch(() => ({ level: null as PuzzleLevel | null })),
        ]);
        post.value = p.post;
        comments.value = c.items;
        puzzleLevel.value = pz.level;
        void scrollToHash();
    } catch (e) {
        error.value = e instanceof ApiError ? e.message : '加载失败';
        errorCode.value = errorCodeOf(e);
        post.value = null;
        puzzleLevel.value = null;
    } finally {
        loading.value = false;
    }
}

async function toggleLike(): Promise<void> {
    if (!post.value) return;
    if (!auth.isLoggedIn) return void router.push({ path: '/login', query: { next: route.fullPath } });
    try {
        const res = await forumApi.like('post', post.value.id);
        post.value.liked = res.liked;
        post.value.likeCount = res.count;
    } catch (e) {
        toast.error(e instanceof ApiError ? e.message : '操作失败');
    }
}

async function likeComment(c: Comment): Promise<void> {
    if (!auth.isLoggedIn) return void router.push({ path: '/login', query: { next: route.fullPath } });
    try {
        const res = await forumApi.like('comment', c.id);
        c.liked = res.liked;
        c.likeCount = res.count;
    } catch (e) {
        toast.error(e instanceof ApiError ? e.message : '操作失败');
    }
}

async function sendComment(): Promise<void> {
    const content = replyText.value.trim();
    if (!content || !post.value) return;
    sending.value = true;
    try {
        const res = await forumApi.createComment(post.value.id, {
            content,
            parentId: replyTo.value?.id,
        });
        comments.value.push(res.comment);
        post.value.commentCount += 1;
        replyText.value = '';
        replyTo.value = null;
        toast.success('已发布');
    } catch (e) {
        toast.error(e instanceof ApiError ? e.message : '发布失败');
    } finally {
        sending.value = false;
    }
}

async function doDelete(): Promise<void> {
    const target = confirmTarget.value;
    if (!target) return;
    try {
        if (target.kind === 'post') {
            await forumApi.removePost(target.id);
            toast.success('帖子已删除');
            router.replace(`/community/forum/board/${post.value?.boardSlug ?? 'general'}`);
        } else {
            await forumApi.removeComment(target.id);
            comments.value = comments.value.filter(c => c.id !== target.id);
            if (post.value) post.value.commentCount = Math.max(0, post.value.commentCount - 1);
            toast.success('评论已删除');
        }
        confirmTarget.value = null;
    } catch (e) {
        toast.error(e instanceof ApiError ? e.message : '删除失败');
    }
}

async function toggleFlag(flag: 'pinned' | 'locked'): Promise<void> {
    if (!post.value) return;
    const next = flag === 'pinned' ? !post.value.pinned : !post.value.locked;
    try {
        await forumApi.setFlags(post.value.id, { [flag]: next });
        if (flag === 'pinned') post.value.pinned = next;
        else post.value.locked = next;
        toast.success(flag === 'pinned' ? (next ? '已置顶' : '已取消置顶') : next ? '已锁定' : '已解锁');
    } catch (e) {
        toast.error(e instanceof ApiError ? e.message : '操作失败');
    }
}

/** 回复时把被回复人的楼层信息显示出来 */
function parentOf(c: Comment): Comment | undefined {
    return c.parentId ? comments.value.find(x => x.id === c.parentId) : undefined;
}

function startReply(c: Comment): void {
    replyTo.value = c;
    void router.replace({ hash: '#composer' });
    document.getElementById('composer')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

onMounted(() => void load());
</script>

<template>
    <div class="page">
        <StateBlock v-if="loading" state="loading" />
        <!-- 帖子被删是空态，不是"加载失败"（重试一辈子也不会成功） -->
        <StateBlock v-else-if="error" v-bind="errorBlockOf(errorCode, error, '帖子不存在或已被删除')" @retry="load" />

        <template v-else-if="post">
            <nav class="crumbs xs">
                <RouterLink to="/community/forum">论坛</RouterLink>
                <NavIcon name="chevron" :size="12" />
                <RouterLink :to="`/community/forum/board/${post.boardSlug}`">{{ post.boardName }}</RouterLink>
            </nav>

            <article class="card post" :class="post.author.role === 'user' ? '' : `by-${post.author.role}`">
                <header class="post-head">
                    <h1 class="title">
                        <NavIcon v-if="post.pinned" name="pin" :size="16" class="pin" />
                        <NavIcon v-if="post.locked" name="lock" :size="16" class="lock" />
                        {{ post.title }}
                    </h1>

                    <div class="byline">
                        <UserAvatar :name="post.author.nickname" :src="post.author.avatarUrl" :seed="String(post.author.id)" :size="32" />
                        <div class="byline-text">
                            <div class="author">
                                <RouterLink :to="`/u/${post.author.id}`">{{ post.author.nickname }}</RouterLink>
                                <RoleBadge :role="post.author.role" strong />
                            </div>
                            <div class="xs muted">
                                发布于 {{ formatDate(post.createdAt) }}
                                <template v-if="post.lastActivityAt && post.lastActivityAt !== post.createdAt">
                                    · 最后活动 {{ relativeTime(post.lastActivityAt) }}
                                </template>
                                · {{ post.viewCount }} 次浏览
                            </div>
                        </div>
                    </div>
                </header>

                <PuzzleLevelCard v-if="puzzleLevel" :level="puzzleLevel" />

                <div class="md post-body" v-html="renderMarkdown(post.content)" />

                <footer class="post-foot">
                    <button class="like" :class="{ on: post.liked }" @click="toggleLike">
                        <NavIcon name="heart" :size="16" />
                        {{ post.likeCount || '赞' }}
                    </button>

                    <div class="spacer" />

                    <template v-if="canEdit || canModerate">
                        <BaseButton v-if="canEdit" size="sm" @click="router.push(`/community/forum/edit/${post.id}`)">
                            <NavIcon name="edit" :size="14" /> 编辑
                        </BaseButton>
                        <BaseButton size="sm" variant="danger" @click="confirmTarget = { kind: 'post', id: post.id, label: '这个帖子' }">
                            <NavIcon name="trash" :size="14" /> 删除
                        </BaseButton>
                    </template>
                    <template v-if="canModerate">
                        <BaseButton size="sm" :active="post.pinned" @click="toggleFlag('pinned')">
                            <NavIcon name="pin" :size="14" /> {{ post.pinned ? '取消置顶' : '置顶' }}
                        </BaseButton>
                        <BaseButton size="sm" :active="post.locked" @click="toggleFlag('locked')">
                            <NavIcon name="lock" :size="14" /> {{ post.locked ? '解锁' : '锁定' }}
                        </BaseButton>
                    </template>
                </footer>
            </article>

            <!-- 评论区 -->
            <section class="comments">
                <h2 class="section-title">
                    评论
                    <span v-if="post.commentCount" class="count">{{ post.commentCount }}</span>
                </h2>

                <StateBlock v-if="!comments.length" state="empty" title="还没有评论" description="说点什么吧" />

                <div v-else class="comment-list">
                    <article v-for="c in comments" :id="`comment-${c.id}`" :key="c.id" class="comment">
                        <UserAvatar :name="c.author.nickname" :src="c.author.avatarUrl" :seed="String(c.author.id)" :size="32" />
                        <div class="c-body">
                            <div class="c-head">
                                <RouterLink :to="`/u/${c.author.id}`" class="c-author">{{ c.author.nickname }}</RouterLink>
                                <RoleBadge :role="c.author.role" strong />
                                <span v-if="parentOf(c)" class="c-reply xs">
                                    回复 <b>{{ parentOf(c)!.author.nickname }}</b>
                                </span>
                                <span class="spacer" />
                                <span class="xs mute-2">{{ relativeTime(c.createdAt) }}</span>
                            </div>

                            <div class="md c-content" v-html="renderMarkdown(c.content)" />

                            <div class="c-actions">
                                <button class="c-act" :class="{ on: c.liked }" @click="likeComment(c)">
                                    <NavIcon name="heart" :size="13" /> {{ c.likeCount || '赞' }}
                                </button>
                                <button class="c-act" @click="startReply(c)">
                                    <NavIcon name="community" :size="13" /> 回复
                                </button>
                                <button
                                    v-if="auth.user && (c.author.id === auth.user.id || canModerate)"
                                    class="c-act danger"
                                    @click="confirmTarget = { kind: 'comment', id: c.id, label: '这条评论' }"
                                >
                                    <NavIcon name="trash" :size="13" /> 删除
                                </button>
                            </div>
                        </div>
                    </article>
                </div>

                <!-- 发表评论 -->
                <div id="composer" class="card composer">
                    <RequireLogin text="登录后即可参与讨论">
                        <div v-if="replyTo" class="replying xs">
                            正在回复 <b>{{ replyTo.author.nickname }}</b>
                            <button class="cancel-reply" @click="replyTo = null">取消</button>
                        </div>
                        <MarkdownMediaEditor
                            ref="replyEl"
                            v-model="replyText"
                            class="input"
                            :rows="3"
                            :maxlength="2000"
                            :placeholder="
                                post.locked
                                    ? '该帖子已锁定，无法回复'
                                    : '写下你的看法…（支持 Markdown，可插入图片/视频；打 @ 可以艾特别人）'
                            "
                            :disabled="post.locked"
                        />
                        <div class="composer-actions">
                            <MediaUploadButtons :disabled="post.locked" @insert="insertReplySnippet" />
                            <span class="spacer" />
                            <span class="xs mute-2">{{ replyText.length }} / 2000</span>
                            <BaseButton
                                variant="primary"
                                size="sm"
                                :loading="sending"
                                :disabled="post.locked || !replyText.trim()"
                                @click="sendComment"
                            >
                                <NavIcon name="send" :size="14" /> 发表
                            </BaseButton>
                        </div>
                    </RequireLogin>
                </div>
            </section>
        </template>

        <ConfirmDialog
            :open="!!confirmTarget"
            title="确认删除"
            :message="`确定要删除${confirmTarget?.label ?? ''}吗？删除后无法恢复。`"
            confirm-text="删除"
            danger
            @confirm="doDelete"
            @cancel="confirmTarget = null"
        />
    </div>
</template>

<style scoped>
.crumbs { display: flex; align-items: center; gap: var(--space-2); color: var(--text-mute); margin-bottom: var(--space-3); }
.crumbs a { color: var(--text-mute); }
.crumbs a:hover { color: var(--accent-2); }

.post { margin-bottom: var(--space-5); }
/* 管理员的帖子: 内阴影色条 + 淡底, 一眼能认出来 */
.post.by-admin_low {
    box-shadow: inset 3px 0 0 var(--role-admin-low);
    background: color-mix(in srgb, var(--role-admin-low) 5%, var(--bg-elev-1));
}
.post.by-admin_high {
    box-shadow: inset 3px 0 0 var(--role-admin-high);
    background: color-mix(in srgb, var(--role-admin-high) 6%, var(--bg-elev-1));
}
.post-head { border-bottom: 1px solid var(--border-subtle); padding-bottom: var(--space-4); margin-bottom: var(--space-4); }
.title { font-size: var(--text-xl); display: flex; align-items: center; gap: var(--space-2); margin-bottom: var(--space-3); }
.pin { color: var(--accent); flex: none; }
.lock { color: var(--text-mute); flex: none; }

.byline { display: flex; align-items: center; gap: var(--space-3); }
.byline-text { min-width: 0; }
.author { display: flex; align-items: center; gap: var(--space-2); font-weight: 500; }

.post-body { min-height: 60px; }

.post-foot {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-2);
    margin-top: var(--space-5);
    padding-top: var(--space-4);
    border-top: 1px solid var(--border-subtle);
}

.like {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    border: 1px solid var(--border);
    background: var(--bg-elev-2);
    color: var(--text-dim);
    border-radius: var(--radius-pill);
    padding: 5px var(--space-4);
    font-size: var(--text-sm);
    transition: all var(--transition);
}
.like:hover { border-color: var(--accent); color: var(--accent); }
.like.on { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); font-weight: 600; }

.comments { margin-top: var(--space-5); }
.section-title {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    font-size: var(--text-lg);
    margin-bottom: var(--space-4);
    padding-left: var(--space-3);
    border-left: 3px solid var(--accent);
    line-height: 1.2;
}
.count { font-size: var(--text-xs); background: var(--accent-soft); color: var(--accent); border-radius: var(--radius-pill); padding: 1px 8px; }

.comment-list { display: flex; flex-direction: column; gap: var(--space-3); margin-bottom: var(--space-4); }
.comment { display: flex; gap: var(--space-3); padding: var(--space-3) var(--space-4); background: var(--bg-elev-1); border: 1px solid var(--border); border-radius: var(--radius-lg); }
.c-body { flex: 1; min-width: 0; }
.c-head { display: flex; align-items: center; gap: var(--space-2); margin-bottom: var(--space-1); }
.c-author { font-weight: 500; color: var(--text); }
.c-author:hover { color: var(--accent-2); }
.c-reply { color: var(--text-mute); }
.c-content { font-size: var(--text-base); }

.c-actions { display: flex; gap: var(--space-3); margin-top: var(--space-2); }
.c-act {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    background: none;
    border: 0;
    padding: 0;
    color: var(--text-mute);
    font-size: var(--text-xs);
}
.c-act:hover { color: var(--accent); }
.c-act.on { color: var(--accent); }
.c-act.danger:hover { color: var(--danger); }

.composer { display: flex; flex-direction: column; gap: var(--space-3); }
.replying { display: flex; align-items: center; gap: var(--space-2); color: var(--accent-2); }
.cancel-reply { background: none; border: 0; color: var(--text-mute); font-size: var(--text-xs); text-decoration: underline; }

.input {
    width: 100%;
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: var(--space-2) var(--space-3);
    line-height: 1.6;
    resize: vertical;
    color: var(--text);
}
.input:focus { outline: none; border-color: var(--accent); box-shadow: var(--shadow-focus); }
.input:disabled { opacity: 0.6; }

.composer-actions { display: flex; align-items: center; justify-content: space-between; }
</style>
