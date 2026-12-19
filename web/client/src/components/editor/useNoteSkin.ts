import { ref, shallowRef } from 'vue';
import { chartApi } from '@/api/chart';
import { chartSiteAsset } from '@/config/asset';
import type { ChartDifficulty, NoteSkinPack } from '@/types/chart';
import type { NoteSkinImage } from './noteSkinDraw';

/**
 * 官方音符皮肤：拿服务端解析好的精灵表 + 把图集当图片载入。
 * 载入后编辑器就能把音符画成**游戏里的样子**（tap / 划键 / 滑条各有官方贴图），
 * 而不是几个色块 —— 一眼就能看出"这个音符是什么"。
 * 拿不到皮肤（老谱面没带 / 网络问题）时自动退回色块画法。
 */
export function useNoteSkin() {
    const pack = shallowRef<NoteSkinPack | null>(null);
    const atlas = shallowRef<NoteSkinImage | null>(null);
    const loading = ref(false);
    /** 拉过一次但没拿到（这首歌的谱面没带皮肤）—— 界面据此提示"用色块画法" */
    const unavailable = ref(false);
    let currentKey = '';

    /**
     * 取图集并解码成位图。
     * 走 `fetch`（CORS 模式）而不是 `<img>`：同源 blob 画进 canvas 不受跨域限制，
     * 而且这条响应的缓存标记与官方播放器里 `fetch` 取同一张图集的方式一致；
     * 若此前有普通 `<img>` 把非 CORS 响应存进 HTTP 缓存（上游 immutable 一年），
     * 第一次 fetch 会失败 —— 换个查询串再取一次绕开那条不合规缓存（上游对多余查询串照常回 200）。
     */
    async function fetchAtlas(url: string): Promise<NoteSkinImage> {
        const get = async (u: string): Promise<Response> => {
            const res = await fetch(u);
            if (!res.ok) throw new Error(`图集加载失败（${res.status}）`);
            return res;
        };
        let res: Response;
        try {
            res = await get(url);
        } catch {
            res = await get(`${url}${url.includes('?') ? '&' : '?'}cb=${Date.now()}`);
        }
        return await createImageBitmap(await res.blob());
    }

    async function load(musicId: number, difficulty: ChartDifficulty): Promise<void> {
        const key = `${musicId}/${difficulty}`;
        if (!musicId || currentKey === key) return;
        currentKey = key;
        loading.value = true;
        try {
            const res = await chartApi.skin(musicId, difficulty);
            const img = await fetchAtlas(chartSiteAsset(res.skin.atlasAsset));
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
