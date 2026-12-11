# 代码地图

面向维护者的模块索引。**不要在这里抄写具体实现**；只记录职责、数据流与跨模块约束。

## 子项目

| 目录 | 职责 | 入口 |
| --- | --- | --- |
| `bot/` | QQ bot 后端：聚合上游游戏数据、出图 / JSON、社区与榜线接口 | `bot/src/app.ts` |
| `database/` | 唯一持有 MySQL / MongoDB 凭据的数据库 API | `database/src/index.ts` |
| `koishi plugin/` | Koishi 聊天插件：把 bot 的 HTTP 端点包装成指令（独立 npm 包） | `koishi plugin/src/index.ts` |
| `web/` | 网页平台：Vue 3 前端 + Express 后端（社区、账号包、自制谱、Sonolus） | `web/client/src/main.ts` / `web/server/src/index.ts` |

调用方向：`koishi plugin` / `web/client` → `bot` 或 `web/server` → `database`。`bot` 与 `web/server` 不直接持有数据库凭据。

## web/client：账号包与组卡器

`src/accountPackage/` 是浏览器侧的数据与算法层：

| 文件 | 职责 |
| --- | --- |
| `master.ts` | 主数据 bundle 的获取、ETag 校核与 IndexedDB 离线兜底 |
| `deckDataCache.ts` | 组卡输入（bundle / 谱面效率 / 账号明细 / 逐键套件）的会话内 TTL 缓存 |
| `decode.ts` / `zip.ts` / `rijndael.ts` | 账号包解包与解密 |
| `analyze.ts` / `edit.ts` | 账号包换算、编辑器草稿与校验 |
| `deck.ts` | 卡力、队伍综合力、活动加成、技能基准、期望得分 |
| `optimize.ts` | 模式分发（普通 / 活动）与普通模式搜索 |
| `eventOptimize.ts` / `deckFirst.ts` | 活动收益搜索、方案 5 队伍反采、挑战最大出分 |
| `liveScore.ts` | 挑战「最大出分」的逐键模拟 |
| `resultImage.ts` | 结果 PNG 的 canvas 绘制 |
| `labels.ts` | 难度 / 模式标签（纯常量，勿引入 Vue/DOM） |
| `deckDefaults.ts` | 搜索方案 / 判定 / 技能 / 难度的默认值 |

`components/account/DeckBuilder.vue` 是这些模块的界面编排层：只组装输入、调用 `optimize`、渲染结果，不承载算法。

## bot：组卡引擎

`bot/src/deck/` 与 `web/client/src/accountPackage/` 的 `deck.ts` / `optimize.ts` / `eventOptimize.ts` / `types.ts` 是**有意保留的两份实现**：bot 不能在运行时依赖网页仓库。改动任何一侧的算法，必须同步另一侧，并跑：

```bash
cd bot && npx tsx scripts/verify-deck-port.ts   # 期望 8/8
```

`bot/scripts/deck-fixture.json` 是两侧共同的黄金夹具；不要在没有确认旧夹具的情况下重新生成它。

## web/server：网页平台后端

| 目录 | 职责 |
| --- | --- |
| `routes/` | REST 端点；`gameAccountRoutes.ts` 覆盖账号包导入、编辑、导出与组卡数据 |
| `services/` | 业务编排、媒体、截图识别 |
| `db/repos/` | 对 `database/` 的语义化调用（不直连数据库） |
| `upstream/` | 上游主数据 / bundle / 谱面源 / bot 客户端 |
| `auth/` | JWT、Cookie、密码、权限守卫 |
| `sonolus/` | Sonolus 服务器与谱面转换 |

## 验证

```bash
cd bot && npm run typecheck && npx tsx scripts/verify-deck-port.ts && npx tsx scripts/_check-deck-legality.ts
cd web/client && npm run typecheck && npm run build
cd web/server && npm run typecheck && npm run build
cd database && npm run typecheck && npm run build
cd "koishi plugin" && npm test -- test/unit && npm run typecheck && npm run typecheck:loose
```

`web/client` 的 `vue-tsc` 有一个历史遗留的 `vite.config.ts` 缺 `node:url` 类型报错；以 `vite build` 成功为准。

## 注意事项

- `bot/scripts/` 与 `测试结果/` 都被 Git 忽略；删除前先确认是否需要备份。
- `测试结果/` 可能含真实账号数据，**不要提交、不要复制进夹具**。
- `.env` 含数据库 / 网页平台凭据，只存在于部署机。
- 组卡算法文件里的 `float32` 往返、队长位（3 号位）、技能槽顺序都是游戏口径，不要“化简”。
- `web/scripts/` 在当前工作区被删除；是否恢复由维护者决定。
