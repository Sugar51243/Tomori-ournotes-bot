/**
 * koishi-plugin-tomori-ournotes
 *
 * 《BanG Dream! Our Notes》查询插件，对接 Tomori 后端。
 *
 * 与参考项目 bestdori-tsugu-extra 的关系：指令形态与消息设置保持一致，
 * 但**不做任何客户端渲染与搜索** —— 模糊搜索、24 轨谱面绘制、卡面/贴纸取图、
 * 抽卡模拟全部由 Tomori 后端完成，这里只负责「解析指令 → 组装请求体 → 渲染回复」。
 *
 * ## 服务器（区域）
 *
 * 请求体里的服务器只有一个字段 `displayedServerList`（单值/数组都收），
 * 但取法按数据性质分两类：
 * - **静态实体**（曲/卡/角色/活动/卡池/谱面/贴纸/歌表）：一图多服，请求里是**列表**，默认全部四服。
 * - **动态用户数据**（排行/玩家/公告/抽卡模拟）：单服一图，后端取**首个**、不回退，默认 `tw`。
 *
 * 用户在任何指令的任意位置写服务器短码或别名都会被抽出来（`查曲 迷星叫 jp`、`查曲 jp 100008` 都认）。
 */
import { Schema, h } from 'koishi'
import type { Context } from 'koishi'
import {
  COMPATIBILITY_NOTE,
  CUTOFF_TIERS,
  DEFAULT_BACKEND_URL,
  DEFAULT_CUTOFF_TIER,
  DEFAULT_WEB_URL,
  MAX_KEYWORD_LENGTH,
  MESSAGES,
  missingBindCode,
  normalizeWebURL,
} from './config'
import type { KeywordEntityType } from './config'
import {
  SERVER_LIST,
  normalizeServerList,
  parseServerLoose,
  pickDisplayedServers,
  pickSingleServer,
  serverHint,
} from './server'
import type { Server } from './server'
import { fromSession } from './session'
import {
  parseArgs,
  parseBindIndex,
  parseBindSelector,
  parseCardPage,
  parseDeckArgs,
  parseEventArgs,
  parseGachaArgs,
  parseKeywordType,
  parsePlayerArgs,
  toInteger,
} from './parse'
import type { ModifierKind, ParseOptions, ParsedArgs } from './parse'
import { renderList } from './backend'
import { searchSong, randomSong, songMeta } from './features/song'
import { songChart } from './features/chart'
import { cardIllustration, searchCard } from './features/card'
import { stampImage } from './features/stamp'
import { gachaSimulate, searchGacha } from './features/gacha'
import { searchCharacter } from './features/character'
import { searchBand } from './features/band'
import { eventCutoff, eventRecommend, eventSongRanking, searchEvent } from './features/event'
import { keywordDelete, keywordUpload } from './features/keyword'
import { roomList, submitRoom } from './features/station'
import { friendDelete, friendList, friendUpload } from './features/friend'
import {
  b25,
  deckBuilder,
  playerBind,
  playerBindList,
  playerCard,
  playerUnbind,
  playerUse,
  searchPlayer,
  songRanking,
} from './features/player'
import type { PlayerTarget } from './features/player' 
import {
  announcementDetail,
  announcementList,
  announcementUsage,
  toggleAnnouncements,
} from './features/announcement'
import type { SubscriptionContext } from './features/announcement'
import { registerStubCommands } from './features/stub'
import { watchWebStatus } from './features/webStatus'
import { createStreamManager } from './stream/manager'
import type { StreamDeps } from './stream/manager'
import {
  createFileStore,
  createMemoryStore,
  defaultSubscriptionPath,
} from './stream/subscription'
import type { ChannelKey, SubscriptionStore } from './stream/subscription'

export const name = 'tomori-ournotes'

/** ctx.http 由 koishi 内置的 http 服务提供，声明依赖让 Koishi 先把它准备好 */
export const inject = ['http']

export interface Config {
  /** Tomori 后端地址（不带末尾斜杠也没关系） */
  backendURL: string
  /** 备用后端地址：只在「连不上」时按顺序重试，后端返回错误状态码不会触发切换 */
  backupURLs: string[]
  /** true 出 JPEG（快、体积小），false 出 PNG（清晰）。对应后端的 compress 字段 */
  compress: boolean
  /** 是否引用回复用户的消息 */
  reply: boolean
  /** 是否 @ 用户 */
  at: boolean
  /** 静态实体查询默认展示哪些服（用户显式写了服务器就按用户的来） */
  defaultServers: Server[]
  /** 单服（排行/玩家/抽卡/公告）查询的默认服务器 */
  defaultServer: Server
  /** 是否注册 Tomori 尚未实现的占位桩指令 */
  stubCommands: boolean
  /** 是否连接后端建立公告推流（关闭时订阅仍可登记，但收不到推送） */
  announcementStream: boolean
  /** 订阅文件的落盘路径；留空则用 <baseDir>/data/tomori-ournotes/subscriptions.json */
  subscriptionFile: string
  /** 单次请求超时（毫秒）。谱面渲染较慢，不要设太小 */
  requestTimeout: number
  /** 网页平台的对外网址（给用户看的那个站点）。只用在聊天文案里；留空则文案不带网址 */
  webURL: string
  /** 后端未接入网页平台时，需要网页端的指令是否注册为占位桩；false = 直接不注册 */
  webStubCommands: boolean
}

const serverSchema = Schema.union([
  Schema.const('tw').description('港澳台服'),
  Schema.const('jp').description('日服'),
  Schema.const('kr').description('韩服'),
  Schema.const('en').description('国际服'),
])

export const Config: Schema<Config> = Schema.intersect([
  Schema.object({
    backendURL: Schema.string().default(DEFAULT_BACKEND_URL)
      .description('Tomori 后端地址。注意以你的 .env 里 PORT 为准（本插件对应的后端版本见上方分组说明）。'),
    backupURLs: Schema.array(Schema.string()).default([])
      .description('备用后端地址，仅在主地址连不上时按顺序重试。'),
    requestTimeout: Schema.number().default(120000).min(1000)
      .description('单次请求超时（毫秒）。谱面渲染要下载并绘制音符，首次可能较慢。'),
    webURL: Schema.string().default(DEFAULT_WEB_URL)
      .description('网页平台的对外网址（账号包 / 绑定码页面所在站点）。一般不用填：插件启动后会从后端 /health 读取并采用它；这里只是读不到的兜底值，留空则文案不带网址。'),
  }).description(`后端设置（${COMPATIBILITY_NOTE}）`),

  Schema.object({
    compress: Schema.boolean().default(true)
      .description('压缩图片：开启出 JPEG（更快、体积更小），关闭出 PNG（更清晰）。'),
    reply: Schema.boolean().default(true).description('是否引用回复用户的消息。'),
    at: Schema.boolean().default(true).description('是否 @ 用户。'),
    defaultServers: Schema.array(serverSchema).default([...SERVER_LIST])
      .description('静态实体查询（曲/卡/角色/乐团/活动/卡池/谱面/贴纸）默认展示的服务器，默认全部四服。'),
    defaultServer: serverSchema.default('tw')
      .description('单服查询（排行/玩家/抽卡/公告/活动榜）的默认服务器。'),
    stubCommands: Schema.boolean().default(true)
      .description('是否注册 Tomori 后端尚未实现的占位桩指令（lsycx、查试炼等）。'),
    webStubCommands: Schema.boolean().default(true)
      .description('后端未接入网页平台时，需要网页端的指令（查玩家/玩家状态/发名片/b25/组卡/绑定管理）注册为占位桩；关闭 = 直接不注册。'),
  }).description('查询设置'),

  Schema.object({
    announcementStream: Schema.boolean().default(true)
      .description('是否连接后端的公告推流（SSE）。关闭后仍可用「公告 <服务器>」登记，但收不到推送。'),
    subscriptionFile: Schema.string().default('')
      .description('公告订阅的落盘路径，留空则用 <Koishi 目录>/data/tomori-ournotes/subscriptions.json。'),
  }).description('公告推流'),
])

/** 难度选项名 → 说明，用于 --help 展示 */
const DIFFICULTY_HINT = '难度可选 ez / nm / hd / ex，省略时按 ex 处理'
/** 玩家类指令（b25 / 组卡）共用的参数说明 */
const PLAYER_ARGS_HINT = '玩家 ID 可省略（用绑定的默认账号）；服务器跟 ID 一起写，日服必须显式写 jp'
/** 查贴纸的用法 */
const STAMP_USAGE = [
  '查询 Our Notes 贴纸（四服务器相互独立）',
  '查贴纸 <数字ID> —— 直出贴纸原图',
  '查贴纸 <关键词> [角色|团体] [服务器] —— 出搜索结果列表图（带 ID 与名称）',
  '查贴纸 全部 [服务器] —— 列出该服全部贴纸',
].join('\n')

/** 服务器相关的修饰词，绝大多数指令都认 */
const ALLOW_SERVER: readonly ModifierKind[] = ['server']

/** 「公告 all」的等价写法：出的都是该服公告列表图 */
const ANNOUNCEMENT_LIST_KEYWORDS = ['all', '列表', '全部']

export function apply(ctx: Context, config: Config): void {
  /** 静态实体：用户没写就按配置的默认列表（默认四服） */
  const displayed = (explicit: Server[]): Server[] => pickDisplayedServers(explicit, config.defaultServers)
  /** 单服指令：用户没写就按配置的默认服 */
  const single = (explicit: Server[]): Server => pickSingleServer(explicit, config.defaultServer)
  /**
   * 网页平台的对外网址（规范化后；空串 = 不显示网址）。
   * 初值是配置里的兜底值，启动探测从后端 /health 拿到 siteUrl 后会覆盖（含空串 = 后端没配）——
   * 用法文本与缺绑定码提示都通过函数惰性读它，探测落定后无需重建指令。
   */
  let site = normalizeWebURL(config.webURL)

  // 启动时记一行配置摘要：出问题时先看这条，能立刻分清是「配置没生效」还是「后端的问题」
  ctx.logger('tomori').info(
    `已加载：后端 ${config.backendURL}（备用地址 ${config.backupURLs?.length ?? 0} 个）；`
    + `静态查询默认 ${displayed([]).join('、')}；单服默认 ${single([])}；`
    + `公告推流${config.announcementStream ? '开' : '关'}；占位桩${config.stubCommands ? '开' : '关'}；`
    + `网页端未接入时${config.webStubCommands !== false ? '占位' : '不注册'}（正在探测后端）`,
  )

  /**
   * 统一的「先解析、解析失败就回错误文案」包装。
   * 每个指令都走它，避免漏检 parseArgs 的失败分支。
   */
  function withArgs(
    raw: string | undefined,
    options: ParseOptions,
    run: (parsed: ParsedArgs) => Promise<h[]> | h[],
  ): Promise<h[]> | h[] {
    const parsed = parseArgs(raw, options)
    if (parsed.ok == false) {
      return [h.text(parsed.error)]
    }
    return run(parsed)
  }

  /** 交友登记用：把用户写的服务器归一，认不出来返回 undefined */
  function friendServer(token: string | undefined): Server | undefined {
    if (!token) return config.defaultServer ?? 'tw'
    return parseServerLoose(token)
  }

  /**
   * 关键词指令的三个位置参数（类型 / 实体 ID / 关键词）。
   * 校验不过时返回一句可直接发出的错误文案，过了返回解析结果。
   */
  function keywordArgs(
    type: string | undefined,
    entityId: string | undefined,
    keyword: string | undefined,
  ): { type: KeywordEntityType, id: number, keyword: string } | h[] {
    const parsed = parseKeywordType(type)
    if (!parsed) return [h.text(MESSAGES.invalidKeywordType)]

    const id = toInteger(entityId)
    if (id === undefined || id < 1) return [h.text(MESSAGES.invalidKeywordEntityId)]

    const text = (keyword ?? '').trim()
    if (!text) return [h.text(MESSAGES.missingKeyword)]
    if (text.length > MAX_KEYWORD_LENGTH) return [h.text(MESSAGES.keywordTooLong)]

    return { type: parsed, id, keyword: text }
  }

  /**
   * 玩家类指令（b25 / 组卡）的公共校验：
   * 只写了服务器、没写玩家 ID 时明确报错 —— 不写 ID 用的是绑定账号，
   * 服务器由绑定记录决定，后端会**静默忽略**显式服务器，插件不能装作接受。
   *
   * 「查玩家」必须写 ID（缺 ID 由 searchPlayerNeedsId 说明）；「发名片」只看绑定账号、不收服务器。
   */
  function serverWithoutPlayerId(args: { playerId?: string }, parsed: ParsedArgs): h[] | undefined {
    if (!args.playerId && parsed.servers.length) return [h.text(MESSAGES.serverNeedsPlayerId)]
    return undefined
  }

  //=====公告推流=====
  const subscriptionPath = config.subscriptionFile?.trim()
    || defaultSubscriptionPath((ctx as { baseDir?: string }).baseDir ?? process.cwd())
  const store: SubscriptionStore = config.announcementStream
    ? createFileStore(subscriptionPath)
    : createMemoryStore()

  let manager: ReturnType<typeof createStreamManager> | undefined
  if (config.announcementStream) {
    manager = createStreamManager(store, streamDeps(ctx), { baseURL: config.backendURL })
    // 订阅文件要先读进来，否则启动时看着像「没人订阅」而一条连接都不建
    void store.load().then(() => manager?.start())
    ctx.on('dispose', () => manager?.stop())
  }

  const subscription: SubscriptionContext = {
    store,
    sync: () => manager?.sync(),
    enabled: config.announcementStream,
  }

  function sessionKey(session: { platform?: string, channelId?: string } | undefined): ChannelKey | undefined {
    if (!session?.platform || !session.channelId) return undefined
    return { platform: session.platform, channelId: session.channelId }
  }

  //=====歌曲=====//
  // `-r` 两种位置都要认（见 parse.ts 的 RANDOM_TOKENS）：
  //   写最前面（查曲 -r）会被 Koishi 当选项接走 → 用 .option 收；
  //   写在查询词后面（查曲 迷星叫 -r）会连同查询词进 text → 由 parseArgs 自己剥。
  ctx.command('查曲 [text:text]', '歌曲详情')
    .option('random', '-r 随机来一首（可带筛选词，如：查曲 lv25 -r）')
    .usage([
      '支持歌曲 ID 或名字：命中单首出详情图，多首出列表图。',
      '写 -r 随机来一首（可带筛选词限定范围）。',
      `默认服务器：${serverHint()}`,
    ].join('\n'))
    .example('查曲 诗超绊')
    .example('查曲 迷星叫 jp')
    .example('查曲 -r')
    .example('查曲 lv25 -r')
    .action((argv, text) => withArgs(text, { allow: ['random', ...ALLOW_SERVER], keepQuery: false }, (parsed) => {
      if (parsed.random || argv.options?.random) {
        return randomSong(ctx, config, parsed.text, displayed(parsed.servers))
      }
      if (!parsed.text) return [h.text(MESSAGES.emptyText)]
      return searchSong(ctx, config, parsed.text, displayed(parsed.servers))
    }))

  // 「曲表」= 活动推荐曲（默认）+ 效率排行（写「效率」）。两张表都是单服数据。
  ctx.command('曲表 [text:text]', '推荐曲 / 效率表')
    .usage([
      '不写 = 当前活动的推荐曲（所需综合力最低的谱面，附局/小时与活动报酬估算）；活动写 ID 或名字。',
      '写「效率」= 歌曲效率排行（不接活动参数）。',
      `默认服务器：${serverHint()}`,
    ].join('\n'))
    .example('曲表')
    .example('曲表 夏日祭')
    .example('曲表 效率')
    .example('曲表 效率 tw jp')
    .action((_, text) => withArgs(text ?? '', { allow: ALLOW_SERVER, keepQuery: false }, (parsed) => {
      const tokens = parsed.text.split(/\s+/).filter(Boolean)
      if (tokens.includes('效率')) {
        // 效率排行没有查询词：多写的词明确报出来，别默默吞掉
        if (tokens.some(token => token !== '效率')) return [h.text(MESSAGES.chartEfficiencyArgsOnly)]
        return songMeta(ctx, config, displayed(parsed.servers))
      }
      const args = parseEventArgs(parsed.text, false)
      if (!args) return [h.text(MESSAGES.eventIdOnly)]
      return eventRecommend(ctx, config, single(parsed.servers), args.id)
    }))

  //=====谱面=====//
  // 这里没有用 .option('mirror')：贪心的 text 参数会把 -m 一起吞掉
  // （实测 options 拿不到值），所以镜像/难度/速度都由 parseArgs 自己剥。
  ctx.command('查谱面 <text:text>', '官方谱面图')
    .alias('查谱')
    .usage(`支持歌曲 ID 或名字，${DIFFICULTY_HINT}。\n末尾加「镜像」或 -m 出镜像谱；「速度7.5」调流速（1~12）。\n默认服务器：${serverHint()}`)
    .example('查谱面 诗超绊 ex')
    .example('查谱面 100008 镜像')
    .example('查谱面 迷星叫 ex 速度7.5 jp')
    .action((_, text) => withArgs(text, { allow: ['difficulty', 'mirror', 'speed', ...ALLOW_SERVER] }, (parsed) => {
      if (!parsed.text) return [h.text('请提供歌曲 ID 或名字')]
      return songChart(ctx, config, parsed.text, parsed.difficultyId, parsed.mirror, parsed.noteSpeed, displayed(parsed.servers))
    }))

  //=====卡牌 / 卡池=====//
  ctx.command('查卡 <text:text>', '成员卡 / 支援卡')
    .usage(`卡种可选 角色卡 / 支援卡，省略则两类一起查。\n默认服务器：${serverHint()}`)
    .example('查卡 高松灯')
    .example('查卡 高松灯 支援卡 jp')
    .action((_, text) => withArgs(text, { allow: ['cardKind', ...ALLOW_SERVER] }, parsed =>
      searchCard(ctx, config, parsed.text, 'auto', displayed(parsed.servers), parsed.cardKind)))

  ctx.command('查角色卡 <text:text>', '只看成员卡')
    .usage(`默认服务器：${serverHint()}`)
    .example('查角色卡 高松灯 jp')
    .action((_, text) => withArgs(text, { allow: ['cardKind', ...ALLOW_SERVER] }, parsed =>
      searchCard(ctx, config, parsed.text, 'member', displayed(parsed.servers))))

  ctx.command('查支援卡 <text:text>', '只看支援卡')
    .usage(`默认服务器：${serverHint()}`)
    .example('查支援卡 高松灯 jp')
    .action((_, text) => withArgs(text, { allow: ['cardKind', ...ALLOW_SERVER] }, parsed =>
      searchCard(ctx, config, parsed.text, 'support', displayed(parsed.servers))))

  ctx.command('查卡面 <cardId:string> [rest:text]', '卡面原图')
    .alias('卡面')
    .usage(`第一个参数是卡面 ID。卡种可选 角色卡 / 支援卡，省略时先按角色卡再按支援卡找。\n默认服务器：${serverHint()}`)
    .example('查卡面 1001')
    .example('查卡面 1001 支援卡 jp')
    .action((_, cardId, rest) => {
      const id = toInteger(cardId)
      if (id === undefined) return [h.text(MESSAGES.invalidCardId)]
      return withArgs(rest, { allow: ['cardKind', ...ALLOW_SERVER], keepQuery: false }, (parsed) => {
        // cardType 写错了要明确报错 —— 静默忽略会让用户以为在查支援卡，
        // 实际拿到的却是同 ID 的角色卡
        if (parsed.text) return [h.text(MESSAGES.invalidCardType)]
        return cardIllustration(ctx, config, id, displayed(parsed.servers), parsed.cardKind)
      })
    })

  ctx.command('查卡池 <text:text>', '卡池详情')
    .usage(`支持卡池 ID 或名字。\n默认服务器：${serverHint()}（默认全部四服）`)
    .example('查卡池 1 jp')
    .example('查卡池 夏日祭')
    .action((_, text) => withArgs(text, { allow: ALLOW_SERVER }, (parsed) => {
      if (!parsed.text) return [h.text(MESSAGES.emptyText)]
      return searchGacha(ctx, config, parsed.text, displayed(parsed.servers))
    }))

  ctx.command('查贴纸 [text:text]', '贴纸原图 / 搜索')
    .usage(STAMP_USAGE)
    .example('查贴纸 1')
    .example('查贴纸 高松灯 角色 jp')
    .example('查贴纸 全部')
    .action((_, text) => {
      if (!(text ?? '').trim()) return [h.text(STAMP_USAGE)]
      return withArgs(text, { allow: ['stampScope', 'stampAll', ...ALLOW_SERVER], keepQuery: false }, (parsed) => {
        const servers = displayed(parsed.servers)
        if (parsed.stampAll) return stampImage(ctx, config, {}, servers)
        const id = toInteger(parsed.text)
        if (id !== undefined) return stampImage(ctx, config, { stampId: id }, servers)
        if (!parsed.text) {
          return [h.text(parsed.stampScope ? '只给了类别，请补上关键词，例如：查贴纸 高松灯 角色' : STAMP_USAGE)]
        }
        return stampImage(ctx, config, { text: parsed.text, scope: parsed.stampScope }, servers)
      })
    })

  ctx.command('抽卡模拟 [text:text]', '模拟抽卡')
    .alias('卡池模拟', '抽卡')
    .usage(`第一个数字是次数（上限 10000），第二个是卡池 ID 或卡池名（省略则用当前开放卡池）。\n默认服务器：${serverHint()}`)
    .example('抽卡模拟 10')
    .example('抽卡模拟 10 1 jp')
    .example('抽卡模拟 10 夏日祭')
    .action((_, text) => withArgs(text ?? '', { allow: ALLOW_SERVER, keepQuery: false }, (parsed) => {
      const args = parseGachaArgs(parsed.text)
      if (!args) return [h.text(MESSAGES.invalidTimes)]
      return gachaSimulate(ctx, config, args.times, single(parsed.servers), args.gacha)
    }))

  //=====角色 / 活动=====//
  ctx.command('查角色 <text:text>', '角色信息')
    .usage(`默认服务器：${serverHint()}`)
    .example('查角色 千早爱音')
    .action((_, text) => withArgs(text, { allow: ALLOW_SERVER }, parsed =>
      searchCharacter(ctx, config, parsed.text, displayed(parsed.servers))))

  ctx.command('查乐团 <text:text>', '乐团信息')
    .usage([
      'ID/名字/关键词',
      `默认服务器：${serverHint()}`,
    ].join('\n'))
    .example('查乐团 MyGO')
    .example('查乐团 1 jp')
    .action((_, text) => withArgs(text, { allow: ALLOW_SERVER }, parsed =>
      searchBand(ctx, config, parsed.text, displayed(parsed.servers))))

  ctx.command('查活动 <text:text>', '活动信息')
    .usage([
      `默认服务器：${serverHint()}`,
    ].join('\n'))
    .example('查活动 活动名')
    .example('查活动 123 jp')
    .action((_, text) => withArgs(text, { allow: ALLOW_SERVER }, parsed =>
      searchEvent(ctx, config, parsed.text, displayed(parsed.servers))))

  ctx.command('ycx [text:text]', '活动榜线')
    .usage([
      `各档分数线随时间的折线图。档位可选 ${CUTOFF_TIERS.join(' / ')}，省略用 ${DEFAULT_CUTOFF_TIER}。`,
      '活动写 ID 或名字，省略则取当前活动。想看当前排行榜用「歌榜」。',
      `默认服务器：${serverHint()}`,
    ].join('\n'))
    .example('ycx')
    .example('ycx 100 1 jp')
    .action((_, text) => withArgs(text ?? '', { allow: ALLOW_SERVER, keepQuery: false }, (parsed) => {
      const args = parseEventArgs(parsed.text, true)
      if (!args) return [h.text(MESSAGES.cutoffArgsOnly)]
      return eventCutoff(ctx, config, single(parsed.servers), {
        rank: args.rank ?? DEFAULT_CUTOFF_TIER,
        id: args.id,
      })
    }))

  ctx.command('ycxall [text:text]', '全档位榜线')
    .usage([
      '与 ycx 同一张图，但把数据支持的档位都画上（第一个数字就是活动 ID）。',
      '活动写 ID 或名字，省略则取当前活动。',
      `默认服务器：${serverHint()}`,
    ].join('\n'))
    .example('ycxall')
    .example('ycxall 1 jp')
    .action((_, text) => withArgs(text ?? '', { allow: ALLOW_SERVER, keepQuery: false }, (parsed) => {
      const args = parseEventArgs(parsed.text, false)
      if (!args) return [h.text(MESSAGES.cutoffArgsOnly)]
      return eventCutoff(ctx, config, single(parsed.servers), { id: args.id })
    }))

  //=====排行 / 玩家=====//
  // 「歌榜」= 活动歌榜（默认）+ 单曲前十（写「单曲」）。两条都是单服数据。
  ctx.command('歌榜 [text:text]', '歌曲榜 / 单曲榜')
    .usage([
      '不写 = 当前活动的歌曲榜（名次/玩家名/综合力/出分；第一个数字是名次，每档 10 行；活动写 ID 或名字）。',
      '写「单曲」= 该曲前十榜：歌榜 单曲 <歌名或ID> [服务器]。',
      `默认服务器：${serverHint()}`,
    ].join('\n'))
    .example('歌榜')
    .example('歌榜 100 1 jp')
    .example('歌榜 单曲 迷星叫')
    .example('歌榜 单曲 100001 jp')
    .action((_, text) => withArgs(text ?? '', { allow: ALLOW_SERVER, keepQuery: false }, (parsed) => {
      const tokens = parsed.text.split(/\s+/).filter(Boolean)
      if (tokens.includes('单曲')) {
        const song = tokens.filter(token => token !== '单曲').join(' ')
        if (!song) return [h.text(MESSAGES.missingRankSong)]
        return songRanking(ctx, config, song, single(parsed.servers))
      }
      const args = parseEventArgs(parsed.text, true)
      if (!args) return [h.text(MESSAGES.eventRankArgsOnly)]
      return eventSongRanking(ctx, config, single(parsed.servers), { rank: args.rank, id: args.id })
    }))

  const cmdSearchPlayer = ctx.command('查玩家 [text:text]', '玩家档案')
    .alias('查账号')
    .usage('玩家 ID 必填；服务器可省略（按 ID 首位推断，日服要写 jp）。\n查自己绑定的账号请用「玩家状态」。')
    .example('查玩家 2000000000')
    .example('查玩家 1234567890 jp')
    .action((_, text) => withArgs(text ?? '', { allow: ALLOW_SERVER, keepQuery: false }, (parsed) => {
      const args = parsePlayerArgs(parsed.text)
      // 用 == false 而不是 !args.ok：实例的 tsconfig 常不开 strictNullChecks，
      // 那种模式下真值收窄对可辨识联合不生效（同 withArgs 里 parseArgs 的写法）
      if (args.ok == false) return [h.text(args.error)]
      // 不写 ID 不再回退绑定账号（那是「玩家状态」的事）。只写服务器的写法也被这条盖住，
      // 所以这里不再走 serverWithoutPlayerId 的「服务器得跟 ID 一起写」文案。
      if (!args.playerId) return [h.text(MESSAGES.searchPlayerNeedsId)]
      // 写了玩家 ID 但没写服务器时整个不发这个字段，让后端按 ID 首位推断
      return searchPlayer(ctx, config, {
        playerId: args.playerId,
        server: parsed.servers[0],
      })
    }))

  // 与「查玩家」拆开：这条只看**绑定记录的账号档案**，不按玩家 ID 查任意玩家。
  // 顺位与「绑定列表」（以及默认玩家/解除绑定的序号）同一套口径（1 起）。
  const cmdPlayerStatus = ctx.command('玩家状态 [target:string]', '绑定账号档案')
    .usage([
      '不写顺位 = 默认账号；写 1~3 位数字 = 「绑定列表」里第几个。',
      '按玩家 ID 查任意玩家请用「查玩家」。',
    ].join('\n'))
    .example('玩家状态')
    .example('玩家状态 2')
    .action(({ session }, target) => {
      const userId = session?.userId
      if (!userId) return [h.text(MESSAGES.sessionRequired)]
      const parsed = parseBindIndex(target)
      if (parsed.ok == false) return [h.text(parsed.error)]
      return searchPlayer(ctx, config, { index: parsed.index, userId })
    })

  // 只看**自己绑定的账号**（不发任意玩家 ID，也不收服务器 —— 服由绑定记录决定），
  // 且**一次一张**：页码写裸数字，不写发第 1 页。
  const cmdPlayerCard = ctx.command('发名片 [text:text]', '名片原图')
    .usage([
      '只发你在网页绑定的账号（**默认账号**）的名片；一次一张，页码写裸数字。',
      '不写页码 = 第 1 页；这个账号有几页由后端判定（页数超了它会告诉你）。',
      '要发另一个绑定账号，先用「默认玩家 <顺位>」切默认。',
    ].join('\n'))
    .example('发名片')
    .example('发名片 2')
    .action(({ session }, text) => {
      const userId = session?.userId
      if (!userId) return [h.text(MESSAGES.sessionRequired)]
      const parsed = parseCardPage(text)
      if (parsed.ok == false) return [h.text(parsed.error)]
      return playerCard(ctx, config, { userId }, parsed.page)
    })

  // 指令名不区分大小写（Koishi 会归一化），所以 B25 / b25 都能进
  const cmdB25 = ctx.command('b25 [text:text]', 'B25 计分榜')
    .alias('查b25')
    .usage([
      PLAYER_ARGS_HINT + '。',
      '需要账号包的歌曲公开（在网页「我的账号」里调整）。',
    ].join('\n'))
    .example('b25')
    .example('b25 2000000000')
    .action(({ session }, text) => withArgs(text ?? '', { allow: ALLOW_SERVER, keepQuery: false }, (parsed) => {
      const args = parsePlayerArgs(parsed.text)
      if (args.ok == false) return [h.text(args.error)]
      const veto = serverWithoutPlayerId(args, parsed)
      if (veto) return veto
      return b25(ctx, config, {
        playerId: args.playerId,
        server: parsed.servers[0],
        userId: session?.userId,
      })
    }))

  const cmdDeck = ctx.command('组卡 [text:text]', '队伍与收益曲')
    .alias('组队', '配队')
    // usage 用函数形式：网址是启动探测从后端拿的，渲染时现读（见 watchWebStatus）
    .usage(() => [
      '不写模式按「自动」：有进行中的活动就按活动收益排，否则出最高综合力队伍 + 效率曲。',
      '模式词：常规（最高综合力）/ 活动（活动收益）/ 自动；「活动 123」可指定某期活动。',
      PLAYER_ARGS_HINT + '。',
      '需要账号包的卡片与道具公开。',
      ...(site ? [`网页: ${site}`] : []),
    ].join('\n'))
    .example('组卡')
    .example('组卡 活动')
    .example('组卡 活动 123')
    .example('组卡 常规 1234567890 jp')
    .action(({ session }, text) => withArgs(text ?? '', { allow: ALLOW_SERVER, keepQuery: false }, (parsed) => {
      const args = parseDeckArgs(parsed.text)
      if (args.ok == false) return [h.text(args.error)]
      const veto = serverWithoutPlayerId(args, parsed)
      if (veto) return veto
      return deckBuilder(ctx, config, {
        playerId: args.playerId,
        server: parsed.servers[0],
        userId: session?.userId,
      }, { mode: args.mode, eventId: args.eventId })
    }))

  //=====绑定管理=====//
  // 绑定码在网页「我的账号」里按账号包生成（一次性、15 分钟有效）。
  // 绑定只做两件事：免输玩家 ID + 证明账号归属，**不解锁任何隐藏数据**。
  const cmdBind = ctx.command('绑定玩家 <code:string>', '绑定游戏账号')
    .usage(() => [
      '到网页「我的账号」生成绑定码（8 位、一次性、15 分钟），把码发过来。',
      ...(site ? [`网页: ${site}`] : []),
    ].join('\n'))
    .example('绑定玩家 AB12CD34')
    .action(({ session }, code) => {
      const userId = session?.userId
      if (!userId) return [h.text(MESSAGES.sessionRequired)]
      const value = (code ?? '').trim()
      if (!value) return [h.text(missingBindCode(site))]
      return playerBind(ctx, config, userId, value)
    })

  const cmdBindList = ctx.command('绑定列表', '已绑定账号')
    .alias('玩家状态列表')
    .usage('列出本 QQ 绑定的全部游戏账号。查某个账号的档案用「玩家状态 [顺位]」；解绑用「解除绑定」，切换默认用「默认玩家」。')
    .action(({ session }) => {
      const userId = session?.userId
      if (!userId) return [h.text(MESSAGES.sessionRequired)]
      return playerBindList(ctx, config, userId)
    })

  const cmdDefault = ctx.command('默认玩家 [target:string]', '切换默认账号')
    .usage([
      '不传 ID 的玩家状态 / 发名片 / b25 / 组卡 都用这个默认账号。',
      '序号看「绑定列表」（1 起）；1~3 位数字按序号算，更长的数字按玩家 ID 算。',
    ].join('\n'))
    .example('默认玩家 2')
    .example('默认玩家 2000000000')
    .action(({ session }, target) => {
      const userId = session?.userId
      if (!userId) return [h.text(MESSAGES.sessionRequired)]
      const selector = parseBindSelector(target)
      if (!selector) return [h.text(MESSAGES.bindSelectorUsage)]
      return playerUse(ctx, config, userId, selector)
    })

  const cmdUnbind = ctx.command('解除绑定 [target:string]', '解绑账号')
    .usage([
      '序号看「绑定列表」（1 起）；1~3 位数字按序号算，更长的数字按玩家 ID 算。',
      '默认账号被解绑时，最早绑定的那条自动升为默认。',
    ].join('\n'))
    .example('解除绑定 2')
    .example('解除绑定 2000000000')
    .action(({ session }, target) => {
      const userId = session?.userId
      if (!userId) return [h.text(MESSAGES.sessionRequired)]
      const selector = parseBindSelector(target)
      if (!selector) return [h.text(MESSAGES.bindSelectorUsage)]
      return playerUnbind(ctx, config, userId, selector)
    })

  //=====需要网页平台的这组指令：按后端状态落定=====//
  // 上面的 9 条都依赖后端接入的网页平台（账号包 / 绑定码）。注册时先按真指令来 ——
  // 后端还没起时它们报「后端不可用」本来就是实话，后端已接入时更不用换。
  // 后端就绪后由 watchWebStatus 问 /health：只要它汇报「未接入网页平台」，整组就降级。
  const webCommands = [cmdSearchPlayer, cmdPlayerStatus, cmdPlayerCard, cmdB25, cmdDeck, cmdBind, cmdBindList, cmdDefault, cmdUnbind]

  watchWebStatus(ctx, config, (status) => {
    // 后端上报了网址就用它的（含空串 = 后端没配，文案退回不带网址）；旧后端没这项字段才留配置里的兜底值
    if (status) site = status.siteUrl
    // status 为 undefined = 后端不认识 webPlatform 字段（旧后端），按已接入处理 ——
    // 它自己的报错文案本来就说清了，误判成占位反而把好端端的功能关掉
    if (status?.connected ?? true) {
      ctx.logger('tomori').info(`网页平台已接入${site ? `（${site}）` : ''}`)
      return
    }

    for (const command of webCommands) command.dispose()
    if (config.webStubCommands !== false) {
      // 占位路数与 features/stub.ts 一致；名字与别名沿用刚注册的那批。
      // 别名会被 dispose 一并撤掉（实测），所以先快照再装到占位桩上 ——
      // 用户敲「组队」「查账号」这些别名时也该看到占位提示，而不是石沉大海
      for (const command of webCommands) {
        const name = command.name
        const stub = ctx.command(name, '（需要网页平台，当前后端未接入）')
          .usage(`${MESSAGES.webStubPrefix}。\n后端接入网页平台后本指令会自动恢复。`)
          .action(() => [h.text(`${MESSAGES.webStubPrefix}（${name}）`)])
        const aliases = Object.keys((command as unknown as { _aliases?: Record<string, unknown> })._aliases ?? {})
        for (const alias of aliases) {
          if (alias !== name) stub.alias(alias)
        }
      }
      ctx.logger('tomori').warn(`后端未接入网页平台：${webCommands.length} 条指令已改为占位桩`)
    } else {
      ctx.logger('tomori').warn(`后端未接入网页平台：${webCommands.length} 条指令未注册（webStubCommands=false）`)
    }
  })

  //=====公告=====//
  // 一条指令三种用法（查详情 / 列表 / 订阅开关），按第一个词分派：
  //   数字 ID 或 最新     → 该条详情
  //   all / 列表 / 全部   → 该服列表图
  //   服务器词            → 订阅开关（已订阅则退订）
  ctx.command('公告 [first:string] [rest:text]', '公告查询 / 订阅')
    .usage([
      '公告 <公告ID> [服务器] —— 查该条公告详情图（写 最新 查该服最新一条）',
      '公告 all [服务器] —— 出该服公告列表图',
      '公告 <服务器…> —— 订阅这些服的公告推流；已订阅时再发一次即退订',
    ].join('\n'))
    .example('公告 23')
    .example('公告 23 jp')
    .example('公告 最新')
    .example('公告 all jp')
    .example('公告 tw')
    .action(({ session }, first, rest) => {
      const key = sessionKey(session)
      if (!key) return [h.text(MESSAGES.sessionRequired)]
      const arg = (first ?? '').trim()
      if (!arg) return announcementUsage()

      const lower = arg.toLowerCase()

      // 「最新」走 -1 哨兵值（读列表时跳过 TTL，见 features/announcement.ts）
      if (lower === '-1' || lower === 'new' || arg === '最新') {
        return withArgs(rest ?? '', { allow: ALLOW_SERVER, keepQuery: false }, (parsed) =>
          announcementDetail(ctx, config, '-1', single(parsed.servers)))
      }

      if (ANNOUNCEMENT_LIST_KEYWORDS.includes(lower)) {
        return withArgs(rest ?? '', { allow: ALLOW_SERVER, keepQuery: false }, (parsed) => {
          // 列表没有查询词，认不出的词就把说明回给用户，别默默吞掉
          if (parsed.text) return announcementUsage()
          return announcementList(ctx, config, single(parsed.servers))
        })
      }

      const id = toInteger(arg)
      if (id !== undefined) {
        return withArgs(rest ?? '', { allow: ALLOW_SERVER, keepQuery: false }, (parsed) =>
          announcementDetail(ctx, config, String(id), single(parsed.servers)))
      }

      // 服务器词 = 订阅开关：给出的服全部已订阅才退订，否则订阅（见 toggleAnnouncements）
      const server = parseServerLoose(arg)
      if (server) {
        return withArgs(rest ?? '', { allow: ALLOW_SERVER, keepQuery: false }, (parsed) =>
          toggleAnnouncements(subscription, key, normalizeServerList([server, ...parsed.servers])))
      }

      return announcementUsage()
    })

  //=====车站=====//
  ctx.command('车来', '车站列表')
    .alias('ycm', '有车吗')
    .action(() => roomList(ctx, config))

  ctx.command('上传车牌 <raw:text>', '发布车牌')
    .usage('房间号 5-7 位数字，后面可跟备注；同房号重复提交 = 刷新有效期。')
    .example('上传车牌 1234567 上车')
    .action(({ session }, raw) => {
      if (!raw) return [h.text(MESSAGES.missingRoomNumber)]
      if (!session) return [h.text(MESSAGES.sessionRequired)]
      return submitRoom(ctx, config, raw, fromSession(session))
    })

  //=====交友（Tomori 独有）=====//
  ctx.command('交友登记 <playerId:string> [server:string]', '登记交友名片')
    .usage(`一人一条，重复登记会覆盖。服务器：${serverHint()}。`)
    .example('交友登记 9876543210')
    .example('交友登记 9876543210 jp')
    .action(({ session }, playerId, server) => {
      if (!session) return [h.text(MESSAGES.sessionRequired)]
      const parsed = friendServer(server)
      if (server && !parsed) return [h.text(`服务器只支持 ${serverHint()}`)]
      return friendUpload(ctx, config, playerId, parsed as Server, fromSession(session))
    })

  ctx.command('解除交友', '删除交友名片')
    .alias('删除交友')
    .action(({ session }) => {
      if (!session) return [h.text(MESSAGES.sessionRequired)]
      return friendDelete(ctx, config, fromSession(session))
    })

  ctx.command('交友列表', '交友名片列表')
    .alias('交友平台')
    .action(() => friendList(ctx, config))

  //=====关键词（Tomori 独有）=====//
  // 给角色/角色卡/支援卡/歌曲挂一个别名，关键词会参与模糊搜索
  ctx.command('新增关键词 <type:string> <entityId:string> [keyword:text]', '挂检索别名')
    .alias('添加关键词')
    .usage([
      '类型：角色 / 角色卡 / 支援卡 / 歌曲 / 乐团',
      '关键词参与模糊搜索，之后「查曲 <别名>」就能搜到。',
    ].join('\n'))
    .example('新增关键词 歌曲 100001 迷星叫')
    .action(({ session }, type, entityId, keyword) => {
      if (!session) return [h.text(MESSAGES.sessionRequired)]
      const parsed = keywordArgs(type, entityId, keyword)
      if (Array.isArray(parsed)) return parsed
      return keywordUpload(ctx, config, parsed.type, parsed.id, parsed.keyword, fromSession(session))
    })

  ctx.command('删除关键词 <type:string> <entityId:string> [keyword:text]', '删除检索别名')
    .usage([
      '类型：角色 / 角色卡 / 支援卡 / 歌曲 / 乐团',
      '只能删自己上传的。',
    ].join('\n'))
    .example('删除关键词 歌曲 100001 迷星叫')
    .action(({ session }, type, entityId, keyword) => {
      if (!session) return [h.text(MESSAGES.sessionRequired)]
      const parsed = keywordArgs(type, entityId, keyword)
      if (Array.isArray(parsed)) return parsed
      return keywordDelete(ctx, config, parsed.type, parsed.id, parsed.keyword, fromSession(session))
    })


  //=====占位桩=====//
  if (config.stubCommands) registerStubCommands(ctx, config)

  //=====消息设置=====//
  // 在真正发出前给消息加上「引用回复」和「@」。
  // 注意钩子签名：第一个参数是「即将发出的会话」（elements 已填好待发内容），
  // 第二个参数 options.session 才是触发回复的用户会话。
  // 返回值必须保持 undefined —— 返回 true 会取消这次发送。
  //
  // 公告推流走 bot.sendMessage，不经过这个钩子，所以推送不会被莫名加上引用/@。
  ctx.before('send', (session, options) => {
    if (!session.elements?.length) return
    const source = options.session
    if (config.at) {
      const id = source?.userId
      if (id) session.elements.unshift(h.at(id))
    }
    if (config.reply) {
      const messageId = source?.messageId
      if (messageId) session.elements.unshift(h.quote(messageId))
    }
  })
}

/**
 * 推流的默认依赖。
 *
 * 单独抽出来是为了让 stream/manager 完全不知道 ctx 的存在 ——
 * 单测里换掉这几个依赖就能把整条链路跑通，不需要真后端，也不用 mock 平台适配器。
 */
function streamDeps(ctx: Context): StreamDeps {
  return {
    async open(url, signal) {
      // SSE 是长连接：必须显式 timeout:0，否则会被 http 服务的超时（或 koishi.yml 里
      // request.timeout）掐断。validateStatus 也要接管，免得 4xx 直接抛、拿不到状态码。
      const response = await (ctx.http as unknown as (
        url: string,
        options: Record<string, unknown>,
      ) => Promise<{ status: number, data: unknown }>)(url, {
        method: 'GET',
        responseType: 'stream',
        headers: { accept: 'text/event-stream' },
        signal,
        timeout: 0,
        validateStatus: () => true,
      })
      return { status: response.status, data: (response.data ?? null) as ReadableStream<Uint8Array> | null }
    },
    async send(target, elements) {
      const bot = ctx.bots.find(b => b.platform === target.platform)
      if (!bot) throw new Error(`没有在线的 ${target.platform} bot`)
      await bot.sendMessage(target.channelId, elements)
    },
    render(items) {
      return renderList(ctx, [...items])
    },
    log(level, message) {
      try {
        ctx.logger('tomori')[level](message)
      } catch {
        // 测试夹具里的 ctx 可能没有 logger，忽略
      }
    },
    schedule(ms, fn) {
      return ctx.setTimeout(fn, ms)
    },
  }
}
