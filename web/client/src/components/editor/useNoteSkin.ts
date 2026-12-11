import { ref, shallowRef } from 'vue';
import { chartApi } from '@/api/chart';
import { chartSiteAsset } from '@/config/asset';
import type { ChartDifficulty, NoteSkinPack } from '@/types/chart';

/**
 * 官方音符皮肤：拿服务端解析好的精灵表 + 把图集当图片载入。
 * 载入后编辑器就能把音符画成**游戏里的样子**（tap / 划键 / 滑条各有官方贴图），
 * 而不是几个色块 —— 一眼就能看出"这个音符是什么"。
 * 拿不到皮肤（老谱面没带 / 网络问题）时自动退回色块画法。
 */
export function useNoteSkin() {
    const pack = shallowRef<NoteSkinPack | null>(null);
    const atlas = shallowRef<HTMLImageElement | null>(null);
    const loading = ref(false);
    /** 拉过一次但没拿到（这首歌的谱面没带皮肤）—— 界面据此提示"用色块画法" */
    const unavailable = ref(false);
    let currentKey = '';

    async function load(musicId: number, difficulty: ChartDifficulty): Promise<void> {
        const key = `${musicId}/${difficulty}`;
        if (!musicId || currentKey === key) return;
        currentKey = key;
        loading.value = true;
        try {
            const res = await chartApi.skin(musicId, difficulty);
            const img = new Image();
            // 图集在上游素材站（跨域），要 canvas 能读像素就得声明
            img.crossOrigin = 'anonymous';
            await new Promise<void>((resolve, reject) => {
                img.onload = () => resolve();
                img.onerror = () => reject(new Error('图集加载失败'));
                img.src = chartSiteAsset(res.skin.atlasAsset);
            });
            pack.value = res.skin;
            atlas.value = img;
            unavailable.value = false;
        } catch {
            pack.value = null;
            atlas.value = null;
            currentKey = ''; // 允许重试
            unavailable.value = true;
        } finally {
            loading.value = false;
        }
    }

    return { pack, atlas, loading, unavailable, load };
}
