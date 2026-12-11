import { ensureSuperadmin } from './auth/seeder';
import { logger, describeError } from './logger';

/**
 * 启动期准备: 首个管理员种子。
 *
 * 建表/迁移/种子(板块与欢迎公告)已随数据库操作一起移交 database/ 服务 ——
 * 它在自己启动时完成, 本站不再持有任何 DDL。
 *
 * 失败**不阻止服务启动** —— 前端要能打开并看到"数据库不可用"的提示, 而不是连页面都刷不出来。
 * 之后每 30s 重试一次, 直到成功; 期间相关接口各自返回 503。
 */
export function startBootstrap(): void {
    let done = false;

    const attempt = async (): Promise<void> => {
        try {
            await ensureSuperadmin();
            done = true;
            logger('bootstrap', '管理员种子检查完成');
        } catch (e) {
            logger('bootstrap', `启动准备失败, 30 秒后重试: ${describeError(e)}`, 'warn');
        }
    };

    void attempt().then(() => {
        if (done) return;
        const timer = setInterval(() => {
            if (done) {
                clearInterval(timer);
                return;
            }
            void attempt();
        }, 30_000);
        timer.unref?.();
    });
}
