import express from 'express';
import { body } from 'express-validator';
import { isServerInput, pickServers, withServer } from '../../features/types/Server';
import { middleware } from '../middleware';
import { Event } from '../../features/types/Event';
import { resolveCurrentEvent } from '../../upstream/adapter';
import { challengeSongIds } from '../../features/event/challengeSongs';

/**
 * 组卡器的「活动模式」上下文（给网页端，不是给聊天机器人用的）。
 *
 * 给的是当前进行中的活动 + 该活动的演出报酬表：**各得分评级能拿多少活动点数、
 * 掉哪些交换所道具**。网页端拿它乘以每小时局数、再乘活动加成，就得到「收益/小时」。
 *
 * 点数与掉落都来自主数据（MasterLiveEventPoint / MasterLiveEventReward），
 * 所以是真实数值，不是估算。活动结束后上游仍会挂着旧活动，这里按「只取进行中」处理。
 *
 * 另附组卡器要用的东西：
 * - `bonusBandIds`：本次活动加成涉及的乐队（自由live「活动乐队曲目」那组榜用它筛曲）；
 * - `challengeMusicIds`：活动挑战曲池（挑战live 只能用这几首；与 /eventRecommend 同口径）；
 * - `eventType` / `trialMusicIds`：试炼活动（eventType=2）的试炼曲池。试炼活动没有挑战曲，
 *   网页组卡器把 trialMusicIds 用于「最大出分」，与挑战活动的 challengeMusicIds 同一套算法。
 */
const router = express.Router();

router.post(
    '/',
    [body('displayedServerList').optional().custom(isServerInput)],
    middleware,
    async (req: express.Request, res: express.Response) => {
        const servers = pickServers(req.body);
        try {
            for (const server of servers) {
                const current = await resolveCurrentEvent(server);
                if (current.eventId === undefined || current.finished) continue;

                const event = withServer(new Event(current.eventId), server);
                await event.init();
                if (!event.isExist) continue;

                const toRows = (rows: typeof event.liveRewards) =>
                    rows.map(r => ({
                        scoreRank: r.scoreRank,
                        points: r.points,
                        requiredScore: r.requiredScore,
                        items: r.items.map(i => ({ kind: i.kind, name: i.name, imagePath: i.imagePath, count: i.count })),
                    }));

                res.send({
                    status: 'success',
                    data: {
                        server,
                        eventId: event.eventId,
                        eventName: event.eventName,
                        // 演出报酬：评级 → 点数 + 道具
                        liveRewards: toRows(event.liveRewards),
                        // 挑战演出报酬单列（挑战曲的收益与普通演出不是同一套表）
                        challengeRewards: toRows(event.challengeRewards),
                        // 活动加成涉及的乐队 / 活动挑战曲池（组卡器的自由·活动乐队榜与挑战live 模式要用）
                        bonusBandIds: event.bonusBandIds,
                        challengeMusicIds: event.isTrial() ? [] : await challengeSongIds(server, event.eventId).catch(() => []),
                        // 试炼活动（eventType=2）：没有挑战曲，组卡器把试炼曲用于「最大出分」
                        eventType: event.eventType,
                        trialMusicIds: event.trialSongIds,
                    },
                });
                return;
            }
            // 没有进行中的活动不是错误 —— 网页端据此把活动模式置灰
            res.send({ status: 'success', data: { event: null } });
        } catch (e) {
            console.log(e);
            res.status(500).send({ status: 'failed', data: '内部错误' });
        }
    }
);

export { router as eventDeckContextRouter };
