# 上游数据源接入规范

本文说明 `bot/src/upstream/` 的分层、各源公开接口的对应关系，以及**新增一个上游端点 / 一个新数据源**
时按什么顺序改、改哪里、怎么验。目标是：客户端只认一套规范化 URL，源之间的差异全部收口在翻译层。

## 1. 四层结构

| 层 | 位置 | 职责 |
| --- | --- | --- |
| 端点层 | `src/upstream/endpoints.ts` | 拼**规范化 URL**（bdon rankd 布局 `/api/v1/{server}/…`）。全项目只在这里拼上游 URL |
| 客户端层 | `src/upstream/{events,ranking,announcements,player,musicData,chart}/client.ts` | 业务语义（取什么、缓存键、TTL、错误分类），**不关心实际是哪个源供数** |
| 调度层 | `src/upstream/sources/chain.ts` | 按数据角色（`SourceRole`）选源、回退、磁盘缓存键按源隔离、补齐 `origin` / `upstreamAt` |
| 翻译层 | `src/upstream/sources/{haneoka,yume}.ts` | 纯函数：把规范化 URL 翻译成该源的真实 URL + 响应转换（原始字节 → 规范化形状） |

`src/upstream/adapter.ts` 是对外门面：业务代码只 import 它，不直接碰上面几层。

## 2. 数据角色与源

| 角色 | 内容 | bdon.moe | haneoka.org | bdon.yatta.moe |
| --- | --- | --- | --- | --- |
| `meta` | `current_version.json` + master 表 | ✓ | —— | ✓ |
| `asset` | 游戏图片素材 / 谱面站资源 | ✓ | —— | ✓（部分种类） |
| `gameApi` | 公告、活动、活动/曲榜排行 | ✓ | ✓（同一份数据） | —— |
| `site` | 玩家公开档案 | ✓（仅站内绑定公开账号） | ✓（任意日服玩家） | —— |
| `musicData` | 谱面效率数据 | ✓（完整种子模型） | ✓（降级：直接给结果，无技能权重/门槛） | —— |
| `chartSite` | 谱面站清单与谱面文件 | ✓ | —— | —— |

回退顺序：`DATA_SOURCE → BACKUP_SOURCE → bdon.moe`（去重，bdon 恒为最终兜底）。
每个源只发起一次网络尝试（单源重试归零、单次超时 10s），失败就换下一个源；某个源刚出现瞬时故障（网络/超时/5xx）后冷却 30 秒，期间请求跳过它。
**所有源都试过且失败后**才用本地快照（按源前缀落盘的旧缓存，标 `stale`）；全是干净的 4xx 时不翻快照，保留「未追踪/没有」语义。
`PLAYER_SOURCE` 只把**玩家查询（site 角色）**的源置顶，不影响其它角色。

## 3. 公开接口（2026-12 起的官方文档）

### haneoka.org

- 文档：<https://docs.haneoka.org/zh-cn/>；OpenAPI：`GET https://haneoka.org/api/v1/openapi.json`
- 全部公开、匿名只读，不需要密钥。**剧透保险**：本服务只访问发行数据集
  （catalog 固定 `intl`，game records 只用 `jp/tw/kr/en`），从不请求 `-cbt` / `-test`。
- 游戏记录（`/api/v1/game/records/{region}/…`）：
  - `events/current`、`songs/{musicId}/ranking`
  - `events/{eventId}/challenges/{challengeId}/ranking` / `…/latest`
  - `events/{eventId}/total/latest`、`events/{eventId}/latest`（积分榜）
  - `players/{profileId}`（首次读取可能返回 **503 `{error:{kind:'pending',retryAfter}}`**，按提示重试）
  - 行里的大数优先用 `scoreExact`（十进制字符串）；积分榜用 `point`。翻译层已统一收口到 `score`。
- Catalog（`/api/v1/{resource}`、`/api/v1/servers/{server}/catalog` 等）：资源名以 manifest 为准；
  活动实体带 `eventType`、`sourceTables`、加成/报酬等。**注意 catalog 的 `events` 目前没有
  试炼任务/试炼曲**——它们仍在 master 表（`MasterTry*`）里，由 bot 直接读。
- 乐曲分析（`/api/v1/servers/intl/song-meta`）：降级模型，只在 bdon 效率数据不可用时顶上。

### moenotes / bdon.moe

- 游戏数据（rankd）：`https://api.bdon.moe/api/v1/{server}/…`，公开只读；
  活动对象带 `eventType`（1=挑战live、2=试炼live）与 `displayEndAt`。
- 主数据 / 版本：`https://metadata.bdon.moe/current_version.json` 与
  `https://metadata.bdon.moe/{region}/master/{Master表}.json`（表名大小写敏感）；
  根 `/index.json` 有各区域**全部 master 表名**的清单，新增表（如 `MasterTryMusic`）可从那里确认。
- 图片素材：`https://storage-next.bdon.moe/moenotes-assets/current/{zh-cn|zh-tw|ja-jp|en-us|ko-kr}/…`；谱面站 `…/current/chart-site/…`；谱面效率 `…/current/music/zh-cn/music-data.json`。（2026-12-27 起统一迁至 storage-next；旧 `assets.bdon.moe/{region}/{locale}/…` 与 `storage.bdon.moe/moenotes/…` 仅保留 14 天过渡。）

### 当前活动没有挑战曲的「试炼」模式

`MasterEvent.eventType = 2` 时：

- 试炼曲 = `MasterTryMusic.liveMusicId`（3 首）
- 试炼任务 = `MasterTryMission`（15 层 × 8 项），层奖励 `MasterTryLevelReward`，
  三首总分奖励 `MasterTryMusicTotalScoreReward`；层/总分奖励的 id 指向 `MasterReward`，
  任务奖励的 id 指向 `MasterMissionReward`（两套 id 空间，别混）

## 4. 新增一个上游端点（按顺序）

1. **端点层**：在 `src/upstream/endpoints.ts` 加一个函数，返回 bdon 布局的规范化 URL。
2. **翻译层**：在 `src/upstream/sources/haneoka.ts` 的 `haneokaFetchPlan` 里识别这个规范化 URL，
   给出：
   - `url`：haneoka 的真实端点；
   - `transform`：把它的响应转成 bdon 形状（抛错 = 视同该源失败，链继续下一个源）；
   - `deriveUpstreamAt`：如果响应自带 `fetchedAtMs`，用它（见 `haneokaUpstreamAt`）。
3. **客户端层**：在对应 client 里 import 端点函数，按业务选择缓存键/TTL；不要自己拼字符串。
4. **验证**：`bot/scripts/verify-haneoka-chain.ts` 增加 URL 映射与 transform 形状的断言；
   运行 `npx tsx scripts/verify-haneoka-chain.ts`。

> 只在 bdon 存在的端点（如公告）不需要改 haneoka 翻译层：链会在 haneoka 上「不认识 → 跳过」，
> 自动只走 bdon。

## 5. 新增一个数据源（按顺序）

1. 在 `src/config/sources.ts` 的 `DATA_SOURCES` 里加档案：`layout`、`roles`、各 base URL。
2. 若 `layout` 不是 `bdon`，在 `src/upstream/sources/` 新建 `<layout>.ts`，实现
   `xxxFetchPlan(canonicalUrl, role, profile): SourceFetchPlan | undefined`（纯函数，不发请求）。
3. `src/upstream/sources/chain.ts` 的 `planFor` 里登记这个 layout。
4. `.env` 用 `DATA_SOURCE` / `BACKUP_SOURCE` / `PLAYER_SOURCE` 选择它；未知名字会告警跳过。
5. 验证：`verify-haneoka-chain.ts` 的假上游用例（可以照抄 haneoka 的那组断言）。

## 6. 缓存与失败语义

- 走磁盘缓存的取数都带 ETag 重验证；缓存键按源前缀隔离（`{源名}/{原键}`），源之间不串数据。
- 任一源失败（含 404 / 200 但非 JSON / transform 抛错）都会切下一个源：
  - 全部失败且最后一个是 4xx → 原样抛出（保留「空表 / 未被追踪 / 查无此人」语义）
  - 否则抛 `UpstreamCrashedError`（「上游崩溃」）。
- 成功结果带 `origin`（实际供数的源）与 `upstreamAt`（上游数据时间），出图页脚据此标注。
- 带鉴权的自建网关（`MOENOTES_API_BASE`）**不走链**，避免把令牌发给其它源。
