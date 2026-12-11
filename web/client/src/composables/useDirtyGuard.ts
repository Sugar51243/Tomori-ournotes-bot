import { onBeforeUnmount, onMounted } from 'vue';
import { onBeforeRouteLeave } from 'vue-router';

/**
 * 「还有没保存的改动」的离开守卫。
 *
 * 以前只有谱面编辑器有（beforeunload），论坛发帖 / 建谱 / 公告编辑 / 敏感词库都是
 * 点一下"取消"就把写了半天的东西丢掉。统一到这里，各页面只需回答"脏不脏"。
 *
 * ```ts
 * useDirtyGuard({ isDirty: () => dirty.value });
 * ```
 *
 * 能在离开前挽救的（比如自动保存）用 `beforeLeave`：
 * 返回 true = 可以走了；false = 拦住（比如乐观锁冲突，得让用户自己决定）。
 * 不传 `beforeLeave` 时用一句 `confirm` 问一下。
 */
export function useDirtyGuard(opts: {
    isDirty: () => boolean;
    /** 离开前的收尾；返回 false 表示"别走" */
    beforeLeave?: () => Promise<boolean> | boolean;
    /** 没有 beforeLeave 时弹的问句 */
    message?: string;
}): void {
    const message = opts.message ?? '还有没保存的改动，确定离开吗？';

    function onBeforeUnload(e: BeforeUnloadEvent): void {
        if (opts.isDirty()) e.preventDefault();
    }

    onMounted(() => window.addEventListener('beforeunload', onBeforeUnload));
    onBeforeUnmount(() => window.removeEventListener('beforeunload', onBeforeUnload));

    onBeforeRouteLeave(async () => {
        if (!opts.isDirty()) return true;
        if (opts.beforeLeave) return await opts.beforeLeave();
        return window.confirm(message);
    });
}
