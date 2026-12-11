import { config } from '../config';
import { ttl } from '../config/ttl';
import { cachedFetch } from '../upstream/cachedFetch';
import type { FetchedBuffer } from '../upstream/cachedFetch';
import { http } from '../upstream/http';
import { logger } from '../logger';
import type { Server } from '../features/types/Server';
import { BUNDLE_FORMAT } from './types';
import type { MasterBundle } from './types';

/** 网页平台返回的统一信封 */
interface BundlePayload {
    ok?: boolean;
    data?: MasterBundle;
}

/**
 * 组卡查表用的 master bundle —— 拉**网页平台**的公开端点
 *（`/api/game-accounts/master-bundle`，与网页组卡器同一份，保证「与 web 同逻辑」的输入一致）。
 *
 * 走 bot 的磁盘缓存: 该端点带 ETag, 版本没变就是一次 304 空响应; 网络故障时允许回退陈旧副本
 *（组卡是静态数据, 旧一版照样能算）。拿不到就返回 undefined, 由调用方按领域错误处理。
 *
 * ⚠ 陈旧副本只能当**最后兜底**，不能当成功结果：网页平台还没更新时，拿旧 bundle 算出来的
 * 是「活动加成全 0、新卡不参与组卡」—— 图上完全看不出异样。所以下面的首次请求只要落到
 * `source === 'stale'`，就先换「不带 fmt」的地址再问一次；仍然不行再绕过磁盘缓存直接拉，
 * 三路都失败才用旧副本，并记日志。
 */
export async function getMasterBundle(server: Server): Promise<MasterBundle | undefined> {
    const options = {
        key: `webplatform/master-bundle/${server}.json`,
        ttlS: ttl.masterBundleTtlS,
        allowStale: true,
        revalidate: true,
        /**
         * **每次都要走条件请求**。
         *
         * 只给 `revalidate` 是不够的：cachedFetch 会先看 TTL，24 小时内的副本直接当命中返回，
         * 连 If-None-Match 都不发 —— 于是游戏版本变了（新卡、活动加成条件行）这份查表数据
         * 最多会旧一天，而且**看不出任何异样**（照旧能算出结果，只是算错）。
         * cachedFetch 里那句「变更检测必须用它」说的就是这件事。
         * 版本没变时它就是一次 304 空响应，几乎不花流量。
         */
        forceRefresh: true
    } as const;
    const fetchBundle = (fmt: number | null) =>
        cachedFetch(
            `${config.webPlatformBase}/api/game-accounts/master-bundle?server=${server}${fmt === null ? '' : `&fmt=${fmt}`}`,
            options
        ).catch(() => undefined);
    /**
     * 绕过磁盘缓存直接请求（最后兜底）。
     *
     * cachedFetch 把「磁盘缓存写失败」也归进「网络失败」：写入抛错时它会回退旧副本，
     * 于是**网络明明是通的，bot 却永远拿着一份旧 bundle**（活动加成全 0、新卡不参与组卡）。
     * 这里用裸 HTTP 再拉一次，不写盘；附带时间戳参数绕开可能存在的中间缓存。
     */
    const fetchBundleDirect = async (fmt: number | null): Promise<BundlePayload | undefined> => {
        const url =
            `${config.webPlatformBase}/api/game-accounts/master-bundle?server=${server}` +
            `${fmt === null ? '' : `&fmt=${fmt}`}&_=${Date.now().toString(36)}`;
        try {
            const res = await http.requestFull(url, { timeout: config.httpTimeoutMs }, 1);
            return JSON.parse(res.data.toString('utf8')) as BundlePayload;
        } catch {
            return undefined;
        }
    };
    const parse = (res: FetchedBuffer | undefined): BundlePayload | undefined => {
        if (!res) return undefined;
        try {
            return JSON.parse(res.data.toString('utf8')) as BundlePayload;
        } catch {
            return undefined;
        }
    };
    /** 这份载荷能不能按本端口径用：形状对、格式不比本端新 */
    const usable = (payload: BundlePayload | undefined): boolean =>
        !!payload?.ok && !!payload.data && payload.data.fmt !== undefined && payload.data.fmt <= BUNDLE_FORMAT;

    // 带上本端认识的 fmt 请求; 网页平台还是旧版时会 400(只认它自己的版本) —— 退回不带 fmt 再试,
    // v3→v4 是尾部追加的可读兼容改动, 旧版数据照样能算(见 types.ts liveSkillRatios 的说明)。
    //
    // ⚠ cachedFetch 在请求失败（网络错误 / 上面的 400）时会回退**陈旧磁盘副本**并把 source
    // 标成 'stale'。以前这里只看解析出的 fmt，于是那份旧副本会被当成成功结果收下，
    // 「不带 fmt」的兜底请求永远不会发生 —— 旧版网页下 bot 的组卡数据会一直停在旧版本。
    let res = await fetchBundle(BUNDLE_FORMAT);
    let payload = parse(res);
    if (res?.source === 'stale' || !usable(payload)) {
        const fallback = await fetchBundle(null);
        if (fallback) {
            res = fallback;
            payload = parse(res);
        }
    }

    // 缓存层没给出「新鲜且可用」的数据时，再绕过磁盘缓存直接拉一次：
    //   - 网络失败：直接拉通常也失败，旧副本仍作最后兜底；
    //   - 磁盘缓存写失败（权限/只读挂载/磁盘满）：网络其实是通的，这一拉就能拿到新数据。
    let source: 'cache' | 'stale' | 'none' | 'direct' = res ? (res.source === 'stale' ? 'stale' : 'cache') : 'none';
    if (source !== 'cache' || !usable(payload)) {
        const directPayload = (await fetchBundleDirect(BUNDLE_FORMAT)) ?? (await fetchBundleDirect(null));
        if (usable(directPayload)) {
            payload = directPayload;
            source = 'direct';
        }
    }
    if (source === 'stale') {
        logger(
            'deck',
            `master bundle 取数失败，使用陈旧缓存(server=${server}, v=${payload?.data?.v ?? '?'}) —— ` +
                '游戏更新后新卡与活动加成可能没跟上'
        );
    } else if (source === 'direct') {
        logger('deck', `master bundle 已绕过磁盘缓存直接取得(server=${server}, v=${payload?.data?.v ?? '?'})`);
    }
    if (source === 'none' && !payload) return undefined;

    const bundle = payload?.data;
    if (!payload?.ok || !bundle || typeof bundle !== 'object' || !Array.isArray(bundle.mcards) || !Array.isArray(bundle.chars)) {
        logger('deck', `master bundle 形状不符合预期(server=${server})`);
        return undefined;
    }
    // 认 ≤ 本端的版本: 旧版是尾部缺字段的兼容形状(live 技能数据缺席时基准回退 60%),
    // 比本端**新**的版本才拒绝(可能缺我们读不到的字段, 硬读会错位)。
    if (bundle.fmt > BUNDLE_FORMAT) {
        logger('deck', `master bundle 版本过新(server=${server}): 本端 v${BUNDLE_FORMAT}, 拿到 v${bundle.fmt}`);
        return undefined;
    }
    if (bundle.fmt < BUNDLE_FORMAT) {
        logger('deck', `master bundle 为旧版(server=${server}): v${bundle.fmt} < v${BUNDLE_FORMAT}, 按兼容形状使用(live 技能基准回退)`);
    }
    return bundle;
}
