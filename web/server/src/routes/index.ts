import { Router } from 'express';
import { authRouter } from './authRoutes';
import { avatarRouter } from './avatarRoutes';
import { profileRouter } from './profileRoutes';
import { announcementRouter, noticeRouter } from './announcementRoutes';
import { notificationRouter } from './notificationRoutes';
import { chatRouter } from './chatRoutes';
import { cutoffRouter } from './cutoffRoutes';
import { friendRouter } from './friendRoutes';
import { stationRouter } from './stationRoutes';
import { forumRouter } from './forumRoutes';
import { forumMediaRouter } from './forumMediaRoutes';
import { searchRouter } from './searchRoutes';
import { chartRouter } from './chartRoutes';
import { puzzleRouter } from './puzzleRoutes';
import { gameAccountRouter } from './gameAccountRoutes';
import { botRouter } from './botRoutes';
import { adminRouter } from './adminRoutes';
import { healthRouter } from './healthRoutes';
import { usageRouter } from './usageRoutes';

/** 全部业务路由挂到 /api 下 */
export const apiRouter = Router();

apiRouter.use('/health', healthRouter);
// 网页使用统计: 前端页面访问上报(接口请求计数在 app.ts 的中间件里)
apiRouter.use('/usage', usageRouter);
apiRouter.use('/auth', authRouter);
// 头像不放 /auth 下面: 它不需要登录, 前缀放在一起容易让人以为要走鉴权
apiRouter.use('/avatars', avatarRouter);
apiRouter.use('/profile', profileRouter);
apiRouter.use('/announcements', announcementRouter);
apiRouter.use('/notices', noticeRouter);
// 用户通知(被艾特/被回复): 与上面的站内公告是两套东西, 路径也刻意分开
apiRouter.use('/notifications', notificationRouter);
apiRouter.use('/chat', chatRouter);
apiRouter.use('/cutoff', cutoffRouter);
apiRouter.use('/friend', friendRouter);
apiRouter.use('/station', stationRouter);
// 媒体在 /forum 之前挂: 它不需要登录(帖子对游客开放), 上传端点自己 requireAuth
apiRouter.use('/forum/media', forumMediaRouter);
apiRouter.use('/forum', forumRouter);
// 社区快速搜索: 跨帖子/用户/交友/车站一次查完
apiRouter.use('/search', searchRouter);
// 谱面: 歌曲列表 / 官方谱面原数据 / 上游音频 / 自制谱草稿与发布
apiRouter.use('/charts', chartRouter);
// 华容道关卡: 发布到论坛 / 按关卡或帖子查询
apiRouter.use('/puzzles', puzzleRouter);
// 游戏账号包导入: 主数据 bundle / 导入结果 / 可见性与绑定
apiRouter.use('/game-accounts', gameAccountRouter);
// 反向给 bot 用: 按玩家 ID 查账号包 / 分类明细 / 绑定码兑换(X-Bot-Token 鉴权, 未配置则 404)
apiRouter.use('/bot', botRouter);
apiRouter.use('/admin', adminRouter);

/** 未匹配的 /api 路径返回 JSON 404, 而不是掉进 SPA 回退给出一个 HTML 页面 */
apiRouter.use((_req, res) => {
    res.status(404).send({ ok: false, error: { code: 'NOT_FOUND', message: '接口不存在' } });
});
