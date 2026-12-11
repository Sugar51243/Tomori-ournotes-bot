# 文件说明

本文件为《BanG Dream! Our Notes》的后端 API 服务（项目代号 **Tomori**）相关端点说明。

## 响应约定

除 `GET /health` 与公告推送（SSE）外，全部为 POST，请求体为 JSON。响应统一几种：

| 情况 | HTTP | 响应体 |
| --- | --- | --- |
| 成功（图片类） | 200 | `[{type:'string'\|'base64', string}]`（与 tsugu 一致） |
| 成功（JSON 类，如 `/songChartData`） | 200 | `{status:'success', data:…}` |
| 领域错误（无数据、参数合法但查不到等） | 200 | `['错误: …']` 字符串数组 / `{status:'failed', data:'错误: …'}` |
| 参数校验失败 | 400 | `{status:'failed', data:'参数错误', error:[…字段级原因]}` |
| 内部错误 | 500 | `{status:'failed', data:'内部错误'}` |

- **`compress`**：可选布尔，`true` 出 JPEG，`false` / 不传 出 PNG。
- **服务器参数**统一为 `displayedServerList`：单个（`"jp"`）或数组（`["jp","tw"]`）都接受，可缺省；区域可写 `tw` / `jp` / `kr` / `en` 或别名 `hk-tw-mo` / `hk`，其余值一律 400。单服端点取首个，单服回退端点按输入顺序依次查询，多服端点全部使用；缺省时单服用默认服、其余用全部四服。
- **查询输入统一规则**（简化传参）：实体端点的查询输入按优先级取**第一个有值**的字段 —— `id`（通用别名）> 端点专属 ID 字段（`songId` / `gachaId` / `stampId` / `cardId` / `characterId` / `bandId` / `eventId`）> `text` > `fuzzySearchResult`。ID 字段可传数字或字符串：纯数字按 ID 直查，其它文本自动走模糊搜索（**不必**先调 `/fuzzySearch`）；文本里还可以写**类型前缀 ID**（`event1` = 活动 1、`bank3` / `band3` = 乐团 3、`song100106` 等）或**全部查询**（`text:"all"` / `全部`，卡片端点可写 `角色 all` / `留影 all`），详见 [fuzzySearch.md](fuzzySearch.md)；多个字段同时给定时按上述优先级取用（不再 422）；一个都没有时才报错。调用方只需记住一个字段即可查一切。
- 出图语言与素材以所选服务器为准；详情图中各服信息「该服自己有就用自己的，没有才回退港澳台」。
- 文字搜索可搜什么、怎么匹配，见 [fuzzySearch.md](fuzzySearch.md)。

## 公告 (announcement)

Tomori提供基础的游戏公告订阅及查询服务，以下为相关端点:

**一次性公告查询** 
`POST /announcements`
| 变量名 | 种类/可用参数 | 是否必选 | 说明 |
| --- | --- | --- | --- |
| displayedServerList | 'tw' / 'jp' / 'kr' / 'en'（单个或数组） | 否 | 查询的游戏服务器，取首个；不传用默认服 |
| id | int | 否 | 要查的对应公告ID，留空即返回公告列表 |
| compress | bool | 否 | 输出格式为PNG还是JPEG(false为JPEG) |

**公告推送** 
`GET /announcementStream/{Server}` 此功能使用SSE长连接推送，每个服务器各使用一个端点，以下为端点参考:
| 端点 | 服务器 |
| --- | --- |
| /tw | 台服 |
| /jp | 日服 |
| /kr | 韩服 |
| /en | 国际服 |

- **只在公告新增或修改时**推送 `announcement` 事件（含该条公告的详情图 base64，与其它接口的 `{type,string}` 同构）；连接时不发快照，下架也不推 —— 需要全量列表请用上面的一次性查询接口
- 连接后先收到 `ready` 握手事件（含轮询间隔），之后有心跳保活；同一服支持任意多个客户端同时连接

## 乐团 (band)

Tomori提供基础的游戏乐团查询服务，以下为相关端点:

**查询** 
`POST /searchBand` 查询输入四选一即可（优先级 id > bandId > text > fuzzySearchResult，见上方统一规则）
| 变量名 | 种类/可用参数 | 是否必选 | 说明 |
| --- | --- | --- | --- |
| displayedServerList | 'tw' / 'jp' / 'kr' / 'en'（单个或数组） | 否 | 只决定主体(名称/素材/语言)的取数服：按输入顺序取首个收录该乐团的服；图内恒列四服对比 |
| id / bandId | int / string | 否 | 乐团ID；传文本时走模糊搜索，也可**按角色名**搜索(出该角色所属乐团) |
| fuzzySearchResult | FuzzySearchResult | 否 | 经`/fuzzySearch`端点模糊搜索的结果 |
| text | string | 否 | 搜索文本；纯数字字符串时按乐团ID直接查详情 |
| compress | bool | 否 | 输出格式为PNG还是JPEG(false为PNG) |

## 歌曲 (song)

Tomori提供游戏歌曲的查询、谱面渲染、随机点歌与排行服务，以下为相关端点:

**歌曲查询** 
`POST /searchSong` 查询输入四选一即可（优先级 id > songId > text > fuzzySearchResult，见上方统一规则）
| 变量名 | 种类/可用参数 | 是否必选 | 说明 |
| --- | --- | --- | --- |
| displayedServerList | 'tw' / 'jp' / 'kr' / 'en'（单个或数组） | 否 | 只决定主体(曲名/素材/语言)的取数服：按输入顺序取首个收录该曲的服；图内恒列四服对比 |
| id / songId | int / string | 否 | 歌曲ID；传文本时走模糊搜索，也可按**乐团/角色/活动名**搜索(出对应歌曲) |
| fuzzySearchResult | FuzzySearchResult | 否 | 经`/fuzzySearch`端点模糊搜索的结果 |
| text | string | 否 | 搜索文本；纯数字字符串时按歌曲ID直接查详情 |
| singleDraw | 'detail' / 'chart' | 否 | 唯一命中(按ID查或模糊搜索唯一结果)时的出图方式：detail出歌曲详情(默认)，chart直接出该曲谱面图 |
| difficultyId | int (0-3) | 否 | singleDraw=chart时的难度：0=EASY / 1=NORMAL / 2=HARD / 3=EXPERT(默认) |
| mirror | bool | 否 | singleDraw=chart时镜像谱面 |
| noteSpeed / speed | float (1.00-12.00) | 否 | singleDraw=chart时的预览流速，默认7.50 |
| compress | bool | 否 | 输出格式为PNG还是JPEG(false为PNG) |

按ID查询或模糊搜索唯一命中时出歌曲详情图(下方附各服信息行)；命中多个出歌曲列表图。一个查询输入都不给时返回422。

**谱面数据(JSON)** 
`POST /songChartData` 输出纯JSON，不base64；查询输入四选一即可（优先级 id > songId > text > fuzzySearchResult）
| 变量名 | 种类/可用参数 | 是否必选 | 说明 |
| --- | --- | --- | --- |
| displayedServerList | 'tw' / 'jp' / 'kr' / 'en'（单个或数组） | 否 | 按输入顺序取首个收录该曲的服；仅影响标题/难度的取数来源，谱面数据全区共享 |
| id / songId | int / string | 是 | 歌曲ID；传文本时走模糊搜索，多个命中会提示用ID精确指定 |
| text / fuzzySearchResult | string / FuzzySearchResult | 否 | 与 songId 同义的查询输入（见上方统一规则） |
| difficultyId | int (0-3) | 否 | 难度，默认3 |
| mirror | bool | 否 | 是否镜像谱面 |
| format | 'raw' / 'simple' / 'both' | 否 | 返回内容，默认simple |

成功返回`{status:'success', data:{meta, raw?, simple?}}`；歌曲/难度不存在返回`{status:'failed', data:'错误: …'}`(HTTP 200)。

**谱面图** 
`POST /songChart` 查询输入四选一即可（优先级 id > songId > text > fuzzySearchResult，见上方统一规则）
| 变量名 | 种类/可用参数 | 是否必选 | 说明 |
| --- | --- | --- | --- |
| displayedServerList | 'tw' / 'jp' / 'kr' / 'en'（单个或数组） | 否 | 按输入顺序取首个收录该曲的服 |
| id / songId | int / string | 否 | 歌曲ID；传文本时走模糊搜索 |
| text | string | 否 | 搜索文本；纯数字字符串按歌曲ID处理；也可按**乐团/角色/活动名**搜索 |
| fuzzySearchResult | FuzzySearchResult | 否 | 经`/fuzzySearch`端点模糊搜索的结果 |
| difficultyId | int (0-3) | 否 | 难度，默认3(EXPERT) |
| mirror | bool | 否 | 是否镜像谱面 |
| noteSpeed / speed | float (1.00-12.00) | 否 | 预览流速，默认7.50 |
| compress | bool | 否 | 输出格式为PNG还是JPEG(false为PNG) |

文字搜索唯一命中出该曲谱面图，多命中出歌曲列表图。

**随机歌曲** 
`POST /songRandom` 多服；查询输入四选一即可（优先级 id > songId > text > fuzzySearchResult）
| 变量名 | 种类/可用参数 | 是否必选 | 说明 |
| --- | --- | --- | --- |
| displayedServerList | 'tw' / 'jp' / 'kr' / 'en'（单个或数组） | 否 | 查询的游戏服务器，输入的服全部使用（信息行）；不传用全部四服 |
| id / songId / text | int / string | 否 | 从命中的歌曲中随机；纯数字按歌曲ID |
| fuzzySearchResult | FuzzySearchResult | 否 | 经`/fuzzySearch`端点模糊搜索的结果 |
| compress | bool | 否 | 输出格式为PNG还是JPEG(false为PNG) |

一个查询输入都不传时从全部歌曲中随机，输出随机歌曲详情图。

**歌曲排行** 
`POST /songRanking` 单服(用户动态数据)
| 变量名 | 种类/可用参数 | 是否必选 | 说明 |
| --- | --- | --- | --- |
| displayedServerList | 'tw' / 'jp' / 'kr' / 'en'（单个或数组） | 否 | 查询的游戏服务器，取首个；不传用默认服 |
| id / songId | int / string | 是 | 歌曲ID；传文本时只在该服索引里搜索，唯一命中即用，多命中出歌曲列表图 |
| compress | bool | 否 | 输出格式为PNG还是JPEG(false为PNG) |

输出该曲前十名用户的排行图(名次/玩家名/出分)。页脚标注**数据来源**（上游回退链实际供数的源，如 bdon.moe / haneoka.org）与生成时间。

**歌曲meta · 效率排行** 
`POST /songMeta` 多服，数值全服通用
| 变量名 | 种类/可用参数 | 是否必选 | 说明 |
| --- | --- | --- | --- |
| displayedServerList | 'tw' / 'jp' / 'kr' / 'en'（单个或数组） | 否 | 查询的游戏服务器，输入的服全部使用(决定曲名/乐团语言与封面取图，按输入顺序优先) |
| compress | bool | 否 | 输出格式为PNG还是JPEG(false为PNG) |

一图两榜：击奏live与自由live各自效率最高的前15张谱面，难度四难度混排。

页脚标注数据来源。效率数据走上游回退链：主源（bdon 的 music-data.json，完整种子模型）不可用时，**备用源会以降级模型顶上**（如 haneoka.org 的「乐曲分析」，直接给效率/出分等结果）——此时页面头部与页脚会注明「备用源降级数据」及模型差异（未计技能加成、无评级门槛，与 bdon 口径不同、不可直接比较）。

## 卡片 (card)

Tomori提供游戏卡片(角色卡/支援卡)的查询与原图服务，以下为相关端点:

**综合查卡** 
`POST /searchCard` 角色卡与支援卡一起查询；查询输入四选一即可（优先级 id > cardId > text > fuzzySearchResult）
| 变量名 | 种类/可用参数 | 是否必选 | 说明 |
| --- | --- | --- | --- |
| displayedServerList | 'tw' / 'jp' / 'kr' / 'en'（单个或数组） | 否 | 只决定主体(卡面/语言)的取数服：按输入顺序取首个收录该卡的服；图内恒列四服对比 |
| id / cardId | int / string | 否 | 卡片ID；传文本时走模糊搜索，也可按**角色/乐团/活动/卡池名**搜索(出对应卡片) |
| fuzzySearchResult | FuzzySearchResult | 否 | 经`/fuzzySearch`端点模糊搜索的结果 |
| text | string | 否 | 搜索文本；纯数字字符串时按卡片ID直接查详情 |
| cardType | 'member' / 'support' / 'auto' | 否 | 卡片种类，默认auto(先角色卡后支援卡) |
| compress | bool | 否 | 输出格式为PNG还是JPEG(false为PNG) |

按ID查询或模糊搜索唯一命中时出卡片详情图；命中多个出卡片列表图(按种类分区)。

**查角色卡** 
`POST /searchMemberCard` 仅查询成员卡(角色卡)；displayedServerList / id / cardId / text / fuzzySearchResult / compress 同`/searchCard`

**查支援卡** 
`POST /searchSupportCard` 仅查询支援卡；displayedServerList / id / cardId / text / fuzzySearchResult / compress 同`/searchCard`

**卡片原图** 
`POST /getCardIllustration` 原图没有「多命中列表」的表达方式，故只收数字卡片ID，不作文本搜索
| 变量名 | 种类/可用参数 | 是否必选 | 说明 |
| --- | --- | --- | --- |
| displayedServerList | 'tw' / 'jp' / 'kr' / 'en'（单个或数组） | 否 | 按输入顺序取首个收录该卡的服出图 |
| id / cardId | int / 纯数字string | 是 | 卡片ID |
| cardType | 'member' / 'support' / 'auto' | 否 | 卡片种类，默认auto(先角色卡后支援卡) |

角色卡与支援卡ID空间重叠，按ID查询时以cardType区分。输出卡面原图，无画布加工。

## 角色 (character)

Tomori提供游戏角色查询服务，以下为相关端点:

**查询** 
`POST /searchCharacter` 查询输入四选一即可（优先级 id > characterId > text > fuzzySearchResult）
| 变量名 | 种类/可用参数 | 是否必选 | 说明 |
| --- | --- | --- | --- |
| displayedServerList | 'tw' / 'jp' / 'kr' / 'en'（单个或数组） | 否 | 只决定主体(名称/立绘/语言)的取数服：按输入顺序取首个收录该角色的服；图内恒列四服对比 |
| id / characterId | int / string | 否 | 角色ID；传文本时走模糊搜索，也可按**乐团名/活动名**搜索(出对应角色) |
| fuzzySearchResult | FuzzySearchResult | 否 | 经`/fuzzySearch`端点模糊搜索的结果 |
| text | string | 否 | 搜索文本；纯数字字符串时按角色ID直接查详情 |
| compress | bool | 否 | 输出格式为PNG还是JPEG(false为PNG) |

按ID查询或模糊搜索唯一命中时出角色详情图，下方附各服信息行；命中多个出角色列表图。

## 活动 (event)

Tomori提供活动查询、活动歌榜、活动推荐曲与活动榜线服务，以下为相关端点:

**活动查询** 
`POST /searchEvent` 查询输入四选一即可（优先级 id > eventId > text > fuzzySearchResult）
| 变量名 | 种类/可用参数 | 是否必选 | 说明 |
| --- | --- | --- | --- |
| displayedServerList | 'tw' / 'jp' / 'kr' / 'en'（单个或数组） | 否 | 查询的游戏服务器，按输入顺序取首个收录该活动的服 |
| id / eventId | int / string | 否 | 活动ID；传文本时走模糊搜索；支持「进行中」等状态词与日期串 |
| fuzzySearchResult | FuzzySearchResult | 否 | 经`/fuzzySearch`端点模糊搜索的结果 |
| text | string | 否 | 搜索文本；纯数字字符串时按活动ID直接查详情；也可按**乐团/角色/卡池/卡片/歌曲**搜索(出相关活动) |
| compress | bool | 否 | 输出格式为PNG还是JPEG(false为PNG) |

渲染模式：回退链上找到收录该活动的服时出活动丰富详情图；模糊搜索命中多个活动出活动列表图；四个服都没有该活动时出多服组合表(缺的服显示「未收录」占位)，全都没有才返回「该活动不存在」。

试炼活动（`MasterEvent.eventType = 2`）的详情图额外画出：
- 「试炼任务」压成 **15 行（层）× 8 列（任务系列）** 的表格：同系列任务内容相同、只有数值与奖励不同，
  所以列头只写条件类型，单元格第一行放阈值、第二行放该任务的活动点数+道具数量、第三行放限定条件；
  EX 层整行淡金底，每层附通关奖励（条件文本按服语言取 MasterText 模板并替换阈值）；
- 「试炼曲总分奖励」三首试炼曲总分门槛 → 奖励；
- 相关曲目里的试炼曲标「试炼曲」角标（活动新曲同时是试炼曲时两个角标都标）。

**活动歌榜** 
`POST /eventSongRanking` 单服(用户动态数据)
| 变量名 | 种类/可用参数 | 是否必选 | 说明 |
| --- | --- | --- | --- |
| displayedServerList | 'tw' / 'jp' / 'kr' / 'en'（单个或数组） | 否 | 查询的游戏服务器，取首个；不传用默认服 |
| id / eventId | int / string | 否 | 数字为活动ID；传文本时走模糊搜索(命中多个返回活动列表图)。不传时取该服**进行中**的活动(上游在活动结束后仍会挂着旧活动，本服务只认阶段为「进行中」的；没有进行中的活动时返回文字提示) |
| rank | int (10/100/1000/5000/10000) | 否 | 榜线档位，取「到该名次为止的10名」(如rank=100取第91~100名)，不传即前10 |
| compress | bool | 否 | 输出格式为PNG还是JPEG(false为PNG) |

一张图画出该活动每个乐曲的榜单(名次/玩家名/综合力/出分)。上游每曲榜固定只给前100名，数据不支持的档位返回领域错误并列出可用档位，某一曲榜不足该档时只在该段标注。

活动阶段：显式带 ID 时不受阶段限制——已结束/集计中/结果公布的活动照常出图(上游仍保留其榜单)，标题与页脚标注阶段；尚未开始的活动返回文字提示(暂无榜单数据)。

页脚标注**数据来源**：取各曲榜单实际供数的源（回退链中途换源时会把多家都列出），如「数据来源：haneoka.org · 上游各曲当前排行前 10 名」。

**活动推荐曲** 
`POST /eventRecommend` 单服
| 变量名 | 种类/可用参数 | 是否必选 | 说明 |
| --- | --- | --- | --- |
| displayedServerList | 'tw' / 'jp' / 'kr' / 'en'（单个或数组） | 否 | 查询的游戏服务器，按输入顺序取首个有该活动(未指定id时为当前**进行中**的活动)的服 |
| id / eventId | int / string | 否 | 数字为活动ID；传文本时走模糊搜索(命中多个返回活动列表图)。不传时取当前**进行中**的活动(同活动歌榜，没有则返回文字提示)；显式带 ID 时已结束/未开始的活动也可查(推荐曲是静态数据) |
| compress | bool | 否 | 输出格式为PNG还是JPEG(false为PNG) |

一张图三截：击奏live、自由live(各按目标评级SS/S/A/B分段，每段所需综合力最低的前10张)与挑战live(只能选活动挑战曲)，只收HD/EX难度。

效率数据只认完整种子模型（bdon music-data.json）：回退到降级数据（如 haneoka.org「乐曲分析」，缺技能权重与评级门槛）时**不出推荐曲**，返回文字提示；页脚标注数据来源。

**活动榜线** 
`POST /cutoffAll` 单服(用户动态数据，各档分数随时间的折线图)
| 变量名 | 种类/可用参数 | 是否必选 | 说明 |
| --- | --- | --- | --- |
| displayedServerList | 'tw' / 'jp' / 'kr' / 'en'（单个或数组） | 否 | 查询的游戏服务器，取首个；不传用默认服 |
| id / eventId | int / string | 否 | 数字为活动ID；传文本时走模糊搜索(命中多个返回活动列表图)。不传时取该服**进行中**的活动(没有则返回文字提示，并提示上游仍保留着哪个活动可带 ID 查往期) |
| rank | int (10/100/1000/5000/10000) | 否 | 只画某一档榜线，不传则画全部支持的档位 |
| compress | bool | 否 | 输出格式为PNG还是JPEG(false为PNG) |

上游没有历史接口，数据由本服务按小时自行采样(落库顺序：数据库 API → SQLite 兜底 → 仅进程内存；MongoDB 只是旧数据的一次性只读迁移源，经数据库 API 扫描)。档位按数据适配：上游每曲榜只有前100名，实际可用10/100两档。

活动阶段：显式带 ID 时已结束/集计中/结果公布的活动照常出图(历史数据仍有价值)，标题与页脚标注阶段；尚未开始的活动返回文字提示。**采样只对进行中的活动进行**——已结束的活动榜已定格，既不触发查询采样、定时采样也会跳过。

出图：横轴铺满整个活动时长；**纵轴恒以 0 为基准**，只按数据动态挑刻度间隔（1/2/2.5/5×10^k 的「好看」步长，约 4 段）。每曲一格各自定标，三曲同图取三曲合起来的刻度（保留曲间高低关系）。三曲同图满宽显示，图例自动折行、不丢条目。

**异常数据**：历史里的脏数据（上游偶发，例如值顶到 int32 极限、与现有分数差几个数量级）不参与纵轴定标 —— 画的时候**贴顶用 ▲ 标出，超出表格的部分不渲染**，并在页脚报出个数。所有采样都会画出（最新数据自然在内）。

**数据新鲜度与数据来源**：页脚会标出「上游数据更新 …（上游时间）」与「Tomori 记录 …」两个时间，以及**数据来源**——每条采样落库时记录实际供数的源（回退链标出），页脚把所画数据的来源去重列出（如「数据来源 haneoka.org / bdon.moe」）；本字段上线前的老数据标「未记录（历史数据）」。进行中的活动，查询会顺带触发一次采样，但受冷却限制（`CUTOFF_QUERY_RECORD_MIN_INTERVAL_S`，默认 300 秒），冷却内的重复查询直接复用上次采样结果；已结束的活动不触发采样。

## 卡池 (gacha)

Tomori提供游戏卡池查询与抽卡模拟服务，以下为相关端点:

**卡池查询** 
`POST /searchGacha` 查询输入四选一即可（优先级 id > gachaId > text > fuzzySearchResult）
| 变量名 | 种类/可用参数 | 是否必选 | 说明 |
| --- | --- | --- | --- |
| displayedServerList | 'tw' / 'jp' / 'kr' / 'en'（单个或数组） | 否 | 按输入顺序取首个收录该卡池的服 |
| id / gachaId | int / string | 否 | 卡池ID；传文本时走模糊搜索 |
| text | string | 否 | 搜索文本；纯数字字符串按卡池ID处理；也可按**卡片/乐团/角色/活动名**搜索(出相关卡池) |
| fuzzySearchResult | FuzzySearchResult | 否 | 经`/fuzzySearch`端点模糊搜索的结果 |
| compress | bool | 否 | 输出格式为PNG还是JPEG(false为PNG) |

唯一命中出卡池详情图，多命中出卡池列表图。

**抽卡模拟** 
`POST /gachaSimulate` 单服
| 变量名 | 种类/可用参数 | 是否必选 | 说明 |
| --- | --- | --- | --- |
| displayedServerList | 'tw' / 'jp' / 'kr' / 'en'（单个或数组） | 否 | 查询的游戏服务器，取首个；不传用默认服 |
| times | int | 否 | 抽卡次数，默认10，上限10000 |
| id / gachaId | int / string | 否 | 卡池ID；传文本时只在该服索引里搜索，唯一命中即用，多命中报错。不传时取该服当前开放卡池 |
| compress | bool | 否 | 输出格式为PNG还是JPEG(false为PNG) |

按真实概率模拟(含UP权重)，10连保底；不超过10次逐个展示，超过则计数汇总。

## 账号 (player)

Tomori提供玩家账号档案查询服务，以下为相关端点:

**账号查询** 
`POST /searchPlayer` 单服(用户动态数据)
| 变量名 | 种类/可用参数 | 是否必选 | 说明 |
| --- | --- | --- | --- |
| playerId | number / string | 否 | 玩家ID，数字与纯数字字符串都接受；**省略 = 用绑定**（需 userId）：不带 index 取默认账号，带 index 取第 N 条 |
| userId | string | 否 | QQ 号（与社区功能同一套弱鉴权）；playerId 省略时用它取绑定记录 |
| index | int | 否 | 绑定列表序号（1 起，与 `/playerBind/list` 的行号一致）；playerId 省略时取**第 N 条绑定**，不传 index 才是默认那条 |
| displayedServerList | 'tw' / 'jp' / 'kr' / 'en'（单个或数组） | 否 | 查询的游戏服务器，取首个；不传时按ID首位推断(2→tw、3→en、4→kr) |
| compress | bool | 否 | 输出格式为PNG还是JPEG(false为PNG) |

输出玩家档案图(最爱卡面大图 + 服名 + 名称/等级/应援数/经验，**名片只出当前使用的那一张**，其余用 /playerCard 查)。
JP没有ID前缀规则，必须显式传`jp`。页脚标注**数据来源**（实际供数的源）与取数时间。

**数据组合**（上游档案 × 网页账号包，见「网页平台对接」节）：

| 上游档案 | 网页账号包 | 输出 |
| --- | --- | --- |
| 有 | 有 | 档案图 **+ 账号包图**（歌曲完成状态 LC/FC/AP · 乐队道具 · 各乐队理论最高综合力队伍） |
| 有 | 无 | 只出档案图 |
| 没有 | 有 | **只出账号包图**（页脚注明上游档案查不到/暂不可用） |
| 没有 | 无 | 文字提示（含去网页绑定/公开的引导） |

账号包数据遵循网页的**公开开关**（卡片/道具/歌曲各自是否公开）——隐藏的类别不显示，绑定本人也一样。

**查名片** 
`POST /playerCard` 单服(用户动态数据；名片原图直出，不加框不加字)
| 变量名 | 种类/可用参数 | 是否必选 | 说明 |
| --- | --- | --- | --- |
| playerId | number / string | 否 | 同账号查询（省略 = 用默认绑定） |
| userId | string | 否 | 同账号查询 |
| page | int | 否 | 只出第 N 页（1~3）；不传则按页依次出全部原图 |
| compress | bool | 否 | 输出 PNG 还是 JPEG(false为PNG) |

上游玩家档案只给**当前使用的一套**名片的 1~3 页图（见上游换算层）。

**B25 计分榜** 
`POST /b25` 单服(数据来自网页账号包，非实时)
| 变量名 | 种类/可用参数 | 是否必选 | 说明 |
| --- | --- | --- | --- |
| playerId / userId | 同上 | 否 | 省略 = 用默认绑定 |
| compress | bool | 否 | 输出格式 |

Top 25 表（封面/曲名/难度/等级/计入值/分数/总计值）。计入值 = AP 记谱面等级、FC 记等级-1（与网页同口径）。
**需要该账号包的歌曲公开**，隐藏时提示去网页调整。

**组卡工具** 
`POST /deckBuilder` 单服(与网页组卡器**同逻辑**：算法逐字移植，数值一致性有对照脚本)
| 变量名 | 种类/可用参数 | 是否必选 | 说明 |
| --- | --- | --- | --- |
| playerId / userId | 同上 | 否 | 省略 = 用默认绑定 |
| mode | 'normal' / 'event' / 'auto' | 否 | auto(默认)：有进行中的活动则活动模式；normal：最高综合力 + 效率曲；event：活动收益最大化 |
| eventId / id | int | 否 | **活动模式指定某期活动**（往期/未开始也行——报酬表来自主数据）；传了即强制活动模式。不传 = 用进行中的活动 |
| compress | bool | 否 | 输出格式 |

**活动模式（event）**：以**实际收益**为目标——收益 = 该评级报酬 ×(1+活动加成) × 局/时（点数吃活动点加成、
道具吃交换所加成；**单局收益按游戏口径下取整**：点数整笔、道具逐种类，时薪再用取整后的单局值乘局/时 ——
用户 2026-10-11 口径，web 与 bot 同），**同评级下加成高者胜**，不同评级×加成直接比乘积，不按综合力排序。
一次出三块榜（每行都自带它自己的编队，图上用编号引用）：

| 榜 | 曲池 | 行数 |
| --- | --- | --- |
| 自由live · 全曲池 | 混池：按 (乐团 × 属性) 分组、每组效率前 5 首的并集 | 3 首（点数+道具相加最大） |
| 自由live · 活动加成乐队 | 混池 ∩ 活动加成乐队曲目（不与全池榜重复） | 1 首 |
| 挑战live · 活动挑战曲 | 活动挑战曲（MasterChallengeMusic），只用挑战演出报酬 | 1 首 |

- **试炼活动（eventType=2）没有挑战曲**：上面三块榜只出自由live 的两块；另加一块
  **「试炼曲 · 最大出分（逐键模拟）」**——取活动试炼曲（MasterTryMusic，3 首），每首四难度各求一次
  **出分最大**的编队（逐键模拟、激奏 off / 100% PERFECT / 满血、强制全量模型），bot 图按曲取最高分那一行
  （3 行）。逐键计分套件走网页平台 `/api/game-accounts/live-score-kit`（公开端点），取不到时只少这一块。
  试炼曲也参与自由live 收益榜（它们本来就是普通曲目）。**活动新曲还没进 music-data 时**仍按逐键谱面
  求出分最大的队伍，只是行上的评级显示「—」（缺评级门槛/分率；music-data 更新后自动补齐）。
- 自由live 的 parameter（综合力）加成**不计入**综合力；挑战live / 试炼曲最大出分计入（活动对特定属性/卡片有综合力加成）。
- 相加分 = 点数/本组点数基准 + 道具/本组道具基准（基准 = 该组内所有 (编队,歌曲) 对的最大值；组内可比、跨组不可比）。
- 评级只算每首歌「卡库天花板」往下 2 档，两档混在一起按收益乘积排序（低一档凭更高加成可以反超高一档）。
- 网页组卡器出完整的三张收益表（点数/道具/相加）× 三范围，**自由live 两组榜另加第四张
  「最高可达评级」**：每曲取该曲可达的最高评级、编队取同评级里加成（活动点+交换所）最高的那套；
  行按评级优先、同级时长最短排（不按收益）。挑战榜不出这张表。bot 图只出「相加最大」这一张表（减负）。
- 技能基准：**普通模式的评级一律按各队各槽的实际 live 技能基准**（各卡在该卡技能等级下的
  **无条件**得分比率）算，与搜索方案、精度档无关 —— 普通模式没有「基准取序」这回事。
  搜索方案**只作用于活动·自由live**（**按精准度降序编号，0 最准**）：bot 固定**方案4**（基准取序，各槽默认 +60%）；
  网页组卡器可选 0~5：0 全曲+实际基准（全曲全难度） / **1 暴力枚举（候选 = 全部 HD/EX 谱面，EZ/NM 不参与；
  不对谱面池做任何剪枝 —— 不混池、不按曲长截断，每张谱面对候选编队求一遍最佳编队与产出）** /
  2 均值基准取序（卡库练度识别） / 3 曲长前 50（池子只取最短 50 首，挑队口径与其它方案相同）/ 4 基准取序（可自定义）/ 5 队伍反采（web 专用）。**评级与收益永远按各队各槽的实际 live 技能算**
  （与方案、精度档无关）；方案自己的技能基准（方案4 手填值、非全量档 +50%、方案2 的权力加权中位数）
  **只用于初步排序**（选池/取序）—— 所以**方案0/1/2/3/4 产出的队伍完全一致**（实测同曲同表 27/27），
  它们之间**只有收录的歌曲不同**（池子口径不同：方案0 全曲、方案1 只收 HD/EX、方案3 曲长前 50 等）。
  **方案5 例外**：它是以**队伍**为基准的反采（先编队伍、再反推歌曲），与其他「以歌曲为基准」的方案
  队伍不同是预期内的（用户 2026-10-10 口径）；又因每档只取 2 张代表、单链贪心，产出通常偏弱。
  默认方案2；精准度/效率对照见网页组卡器的「搜索方案」选项。
  网页组卡器的这个选择器**只在活动·自由live 显示**：普通模式固定**方案0**（全曲 + 实际基准），
  挑战live 固定**方案1 暴力枚举**（活动挑战曲的 HD/EX 谱面全部参与、不做池剪枝）——
  这两种模式的选择器隐藏（见 web 侧 DeckBuilder.vue 的 effectiveScheme）。

没有进行中的活动且未指定 eventId 时提示带 eventId 或用 normal。
**需要该账号包的卡片与道具公开**；谱面效率是降级数据（缺技能权重）时拒绝出图。
算法对照：改了 `bot/src/deck/{optimize,eventOptimize}.ts` 或 `web/client/src/accountPackage/{optimize,eventOptimize}.ts`
任一侧，都要同步另一侧，再 `cd web/server && npx tsx ../scripts/regen-deck-fixture.ts`，
最后到 bot 侧 `npx tsx scripts/verify-deck-port.ts`（应 8/8 通过；regen 会先挡一道：普通模式的
**队伍部分**必须与旧期望一致，挑歌表随技能基准变化是预期内的）。

**玩家绑定管理** 
`POST /playerBind/bind` · `/playerBind/list` · `/playerBind/unbind` · `/playerBind/use`（需 `ENABLE_DB`）
| 变量名 | 种类/可用参数 | 是否必选 | 说明 |
| --- | --- | --- | --- |
| userId | string | 是 | QQ 号（弱鉴权，同社区功能） |
| code | string | bind 时必填 | 网页生成的绑定码（8 位，一次性、15 分钟） |
| playerId / index | string / int | unbind / use 时二选一 | 目标账号的玩家 ID 或绑定列表序号 |

一个 QQ 可绑多个账号；`/playerBind/use` 切换默认账号（不传 ID 的玩家状态/发名片/b25/组卡 用它）。
绑定只证明账号归属，**不解锁任何隐藏数据**。

## 贴纸 (stamp)

Tomori提供贴纸查询服务，以下为相关端点:

**查询** 
`POST /getStampImage`
| 变量名 | 种类/可用参数 | 是否必选 | 说明 |
| --- | --- | --- | --- |
| displayedServerList | 'tw' / 'jp' / 'kr' / 'en'（单个或数组） | 否 | 按输入顺序取首个收录该贴纸(有搜索结果)的服 |
| id / stampId | int / string | 否 | 纯数字按贴纸ID直出原图；传文本时走模糊搜索(列表图) |
| text | string | 否 | 搜索文本，支持贴纸名、**角色名、团体名、活动名** |
| fuzzySearchResult | FuzzySearchResult | 否 | 经`/fuzzySearch`端点模糊搜索的结果 |
| stampType | 'all' / 'character' / 'band' | 否 | 关键词只认哪一类名称，默认all(贴纸名/角色名/团体名都认) |
| compress | bool | 否 | 输出格式为PNG还是JPEG(false为PNG) |

传数字ID时直出官方贴纸原图；传文本或fuzzySearchResult时模糊搜索，一个查询输入都不传时列出该服全部贴纸，两种搜索都出列表图(带ID与名称)，结果多时按`STAMPS_PER_PAGE`分页返回多张图。

## 模糊搜索 (fuzzySearch)

**搜索** 
`POST /fuzzySearch`
| 变量名 | 种类/可用参数 | 是否必选 | 说明 |
| --- | --- | --- | --- |
| text | string | 是 | 搜索文本 |

返回`{status:'success', data: FuzzySearchResult}`(类型键 → ID数组)，可直接作为其它端点的fuzzySearchResult字段传入。

各实体端点的文字搜索（自信息与关联维度、优先级、匹配细则）见 [fuzzySearch.md](fuzzySearch.md)；均为多命中出该种类的列表图，唯一命中出端点的单查结果。

## 社区 (friend / keyword / station)

以下端点需要启用数据库(ENABLE_DB=true 且数据库 API 可用)，否则统一返回404占位`{status:'fail', data:'错误: 服务器未启用数据库'}`。写操作均为弱鉴权：以自报`userId`(QQ号)为准，没有访问鉴权。

**上传交友信息** 
`POST /friend/upload`
| 变量名 | 种类/可用参数 | 是否必选 | 说明 |
| --- | --- | --- | --- |
| userId | string | 是 | 上传者QQ号，按此upsert，一人一条 |
| userName | string (1-32) | 是 | 上传者昵称 |
| playerId | string (纯数字，1-15位) | 是 | 游戏ID |
| server | 'tw' / 'jp' / 'kr' / 'en' | 是 | 游戏服务器(兼容别名'hk-tw-mo'/'hk') |
| avatarUrl | string (≤512) | 否 | 头像地址，仅`https://` + qlogo.cn域可拉取 |

**删除交友信息** 
`POST /friend/delete`
| 变量名 | 种类/可用参数 | 是否必选 | 说明 |
| --- | --- | --- | --- |
| userId | string | 是 | 上传者QQ号 |

**交友列表** 
`POST /friend/list`
| 变量名 | 种类/可用参数 | 是否必选 | 说明 |
| --- | --- | --- | --- |
| compress | bool | 否 | 输出格式为PNG还是JPEG(false为PNG) |

出列表图(头像 + QQ名 + QQ号 + 游戏ID + 服务器)，分页返回。

**上传关键词** 
`POST /keyword/upload` 为角色/角色卡/支援卡/歌曲/乐团挂检索别名
| 变量名 | 种类/可用参数 | 是否必选 | 说明 |
| --- | --- | --- | --- |
| userId | string (1-32) | 是 | 上传者QQ号 |
| entityType | 'character' / 'card' / 'supportCard' / 'song' / 'band' | 是 | 关键词挂载的实体类型 |
| entityId | int (≥1) | 是 | 实体ID |
| keyword | string (1-32) | 是 | 关键词原文 |

上传时查重：同类型可多实体共用、不可跨类型共用、不得与任何实体名/别名重合、同一实体不可重复上传（详见 [fuzzySearch.md](fuzzySearch.md)）。

**删除关键词** 
`POST /keyword/delete` 参数同`/keyword/upload`，只能删自己(`userId`相同)上传的关键词

**上传车牌** 
`POST /station/submitRoomNumber` 同房号重复提交即刷新有效期
| 变量名 | 种类/可用参数 | 是否必选 | 说明 |
| --- | --- | --- | --- |
| number | int | 是 | 房间号 |
| rawMessage | string (1-500) | 是 | 原始消息文本 |
| platform | string | 是 | 来源平台，onebot/red/chronocat/llonebot/napcat归一为qq |
| userId | string (1-32) | 是 | 上传者QQ号 |
| userName | string (1-64) | 是 | 上传者昵称 |
| time | int | 是 | 消息时间，秒/毫秒都接受并自动归一 |
| avatarUrl | string (≤512) | 否 | 头像地址 |

**车站查询** 
`GET|POST /station/queryAllRoom` 无参数，返回未过期房间的JSON列表`{status:'success', data:[…]}`

**车站列表图** 
`POST /roomList`
| 变量名 | 种类/可用参数 | 是否必选 | 说明 |
| --- | --- | --- | --- |
| roomList | 数组(≤200项) | 否 | tsugu兼容的现成房间列表，传入则直接渲染不查库；每项number/rawMessage/userId必填，source/userName/time/avatarUrl可选 |
| compress | bool | 否 | 输出格式为PNG还是JPEG(false为PNG) |

不传roomList时查询本服务数据库的未过期房间出图。

## 服务状态 (health)

**状态查询** 
`GET /health` 无参数，返回JSON：ok、defaultServer、servers、各服dataVersion/resourceVersion(regions)、playerGateway是否已配置、运行时长(upTimeS)、webPlatform(网页平台是否已接入connected / 对外网址siteUrl；主数据故障走 500 时该字段在顶层一并返回)。