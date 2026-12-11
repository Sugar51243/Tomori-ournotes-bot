/**
 * 临时：验证镜像的取数路径，以及"事件循环被堵住"导致超时时**重试能不能救回来**。
 *
 *   cd web/server && npx tsx scripts/_probe-sonolus-mirror.ts
 *
 * 判据是日志里那条 `改用本地缓存的 engines/ourNotes`：
 * 出现 = 走了兜底（这次取数算失败）；不出现 = 真从上游拿到了。
 */
import { config } from '../src/config';
import { getMirroredEngine } from '../src/sonolus/mirrorAssets';

/** 同步空转，模拟"烘焙 2048×1792 皮肤"那种把事件循环堵死的重活 */
function blockLoop(ms: number): void {
    const until = Date.now() + ms;
    while (Date.now() < until) {
        /* 空转 */
    }
}

async function main(): Promise<void> {
    // 两个场景必须各起一个进程：失败时 itemCache 会删键、但**走缓存兜底算成功**，
    // 所以 A 的结果会被 itemCache 留住，同一个进程里再跑 B 就直接命中缓存、根本没去拉。
    // （第一版就是这么被骗过去的：B 报"耗时 0ms"，其实一次网络请求都没发。）
    const which = process.argv[2] === 'b' ? 'b' : 'a';
    const attempts = which === 'b' ? 3 : 1;
    console.log(`场景 ${which.toUpperCase()}：attempts=${attempts}，先发起请求再把主线程堵 12 秒`);

    const pending = getMirroredEngine('en', attempts);
    blockLoop(12_000);
    const t = Date.now();
    const engine = await pending;
    console.log(`结果：${engine ? '拿到 ' + engine.name : '没拿到'}（await 阶段耗时 ${Date.now() - t}ms）`);
    console.log('判据：上面若出现「改用本地缓存的 engines/ourNotes」= 走了兜底（取数算失败）；没出现 = 真拉到了');
}

main().catch(e => {
    console.error(e);
    process.exit(1);
});
