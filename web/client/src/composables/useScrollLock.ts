import { onScopeDispose, watch, type Ref } from 'vue';

/**
 * 浮层打开时锁住背景滚动。
 *
 * iOS 上不锁的话，手指在抽屉/弹窗上滑动会把**背后的页面**一起滚走 ——
 * 关掉弹窗后位置全乱，还会误触发"点遮罩关闭"。全站以前一处都没锁。
 *
 * 多个浮层同时开时用计数兜住：最后一个关掉才恢复。
 */
let lockCount = 0;
let savedOverflow = '';
let savedPaddingRight = '';

function lock(): void {
    if (lockCount++ > 0) return;
    const body = document.body;
    savedOverflow = body.style.overflow;
    savedPaddingRight = body.style.paddingRight;
    // 滚动条消失会让内容横向跳一下，用等宽 padding 补回来
    const gap = window.innerWidth - document.documentElement.clientWidth;
    body.style.overflow = 'hidden';
    if (gap > 0) body.style.paddingRight = `${gap}px`;
}

function unlock(): void {
    if (lockCount === 0) return;
    if (--lockCount > 0) return;
    document.body.style.overflow = savedOverflow;
    document.body.style.paddingRight = savedPaddingRight;
}

/** `open` 为真时锁定背景滚动；组件卸载时自动解开 */
export function useScrollLock(open: Ref<boolean> | (() => boolean)): void {
    const get = typeof open === 'function' ? open : () => open.value;
    let locked = false;
    const apply = (v: boolean) => {
        if (v === locked) return;
        locked = v;
        if (v) lock();
        else unlock();
    };
    watch(get, apply, { immediate: true });
    onScopeDispose(() => apply(false));
}
