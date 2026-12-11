import { onScopeDispose, watch, type Ref } from 'vue';

const SUFFIX = ' · Tomori偷摸零平台';

/**
 * 详情页把实体名写进标签页标题。
 *
 * 路由守卫只按 `meta.title` 写静态标题（"曲目详情"），所以多开几个标签页
 * 完全分不清谁是谁。详情页拿到数据后调它覆盖一次即可：
 *
 * ```ts
 * useTitle(() => (song.value ? `${song.value.title} ${DIFFICULTY_LABELS[difficulty.value]}` : null));
 * ```
 * 传 null 表示"还没有数据"，此时保持路由给的标题不动。
 */
export function useTitle(title: Ref<string | null> | (() => string | null)): void {
    const get = typeof title === 'function' ? title : () => title.value;
    const stop = watch(
        get,
        v => {
            if (v) document.title = `${v}${SUFFIX}`;
        },
        { immediate: true }
    );
    // 离开页面时不需要恢复：路由守卫的 afterEach 会用 meta.title 覆盖回去
    onScopeDispose(stop);
}
