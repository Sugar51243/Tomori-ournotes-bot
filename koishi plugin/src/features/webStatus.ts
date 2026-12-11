/**
 * 后端「网页平台」状态的启动探测。
 *
 * 需要网页平台的指令（查玩家 / 玩家状态 / 发名片 / b25 / 组卡 / 绑定管理）注册时先按真指令兜着，
 * 由本模块问后端 `/health` 要两样东西：
 * - `connected`：后端有没有接网页平台（`WEB_PLATFORM_TOKEN`）；没接就把那组指令降级（占位或不注册，
 *   由 `webStubCommands` 决定，见 index.ts）；
 * - `siteUrl`：网页的对外网址（`WEB_SITE_URL`），插件运行时采用它渲染文案（不写回配置文件）。
 *
 * **后端没起就持续重试，直到有应答** —— 两个服务各自启动，插件先于后端就绪是常态。
 * 这时猜「已接入」会把未接入时的报错当正常流程，猜「未接入」又会把好端端的功能变成占位桩，
 * 唯一正确的做法是等后端开口。
 *
 * 判定规则：
 * - **有应答（含 4xx/5xx）= 后端已就绪**，停止重试。读得到 webPlatform 字段就按它；
 *   读不到（不认识这个字段的旧后端）视作「已接入、网址未知」—— 旧后端自己的报错文案足够清楚，
 *   不该被误判成占位。
 * - **传输失败 / 超时** → 按 5s → 15s → 30s → 60s（封顶）继续试。
 */
import type { Context } from 'koishi'
import type { Config } from '../index'
import { joinURL } from '../backend'

export interface WebStatus {
  /** 后端是否接了网页平台 */
  connected: boolean
  /** 后端上报的网页对外网址（空串 = 后端没配 WEB_SITE_URL） */
  siteUrl: string
}

/** 单次探测超时（毫秒）。这是启动路径上的探测，不能拖太久 */
const PROBE_TIMEOUT_MS = 3000
/** 失败后的等待阶梯（毫秒），最后一项封顶 */
const RETRY_DELAYS = [5000, 15000, 30000, 60000]

/**
 * 从 /health 响应体里抠 webPlatform。
 * 成功路径在 `data.webPlatform`，主数据故障的 500 路径在顶层（见后端 routers/live/health.ts）。
 * 返回 undefined = 后端没报这项（旧后端）。导出供单测直接覆盖各种响应形状。
 */
export function parseWebStatus(body: unknown): WebStatus | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const envelope = body as { data?: unknown, webPlatform?: unknown }
  const data = typeof envelope.data === 'object' && envelope.data !== null ? envelope.data as { webPlatform?: unknown } : undefined
  const raw = data?.webPlatform ?? envelope.webPlatform
  if (typeof raw !== 'object' || raw === null) return undefined
  const web = raw as { connected?: unknown, siteUrl?: unknown }
  return {
    // 字段在但 connected 缺失时按「已接入」——宁可留着真指令，让后端自己报错
    connected: web.connected !== false,
    siteUrl: typeof web.siteUrl === 'string' ? web.siteUrl : '',
  }
}

/**
 * 持续探测直到有应答，然后回调 onResolved 一次（此后不再探测）。
 * 传输失败只在第一次打 warn，之后安静重试。插件 dispose 时自动停止后续重试。
 */
export function watchWebStatus(
  ctx: Context,
  config: Config,
  onResolved: (status: WebStatus | undefined) => void,
): void {
  const targets = [config.backendURL, ...(config.backupURLs ?? [])].filter(Boolean)
  const logger = ctx.logger('tomori')
  let stopped = false
  let delayIndex = 0
  let warned = false

  const tryOnce = async (): Promise<void> => {
    if (stopped) return
    let lastFailure = '无可用后端地址'
    for (const base of targets) {
      try {
        // 与 backend.ts 的 callBackend 同一套调用方式：直接调服务拿完整响应，
        // validateStatus 全放行 —— 「有应答」本身就是我们要的信息
        const response = await ctx.http(joinURL(base, '/health'), {
          method: 'GET',
          timeout: PROBE_TIMEOUT_MS,
          validateStatus: () => true,
        }) as unknown as { status: number, data: unknown }
        if (stopped) return
        const status = parseWebStatus(response.data)
        logger.debug(`探测 /health → ${response.status}${status ? `（网页平台${status.connected ? '已接入' : '未接入'}）` : '（未上报网页平台状态）'}`)
        // 回调里有指令降级这类动作，抛出去会变成静默的 unhandled rejection —— 兜住并记一条
        try {
          onResolved(status)
        } catch (error) {
          logger.warn(`处理网页平台状态时出错（指令注册可能没跟上）：${error instanceof Error ? error.message : String(error)}`)
        }
        return
      } catch (error) {
        if (stopped) return
        lastFailure = error instanceof Error ? error.message : String(error)
      }
    }
    if (stopped) return
    if (!warned) {
      warned = true
      logger.warn(`后端还没就绪（${lastFailure}），将持续探测 /health，直到后端应答`)
    }
    const delay = RETRY_DELAYS[Math.min(delayIndex, RETRY_DELAYS.length - 1)]
    delayIndex += 1
    ctx.setTimeout(() => { void tryOnce() }, delay)
  }

  ctx.on('dispose', () => { stopped = true })
  void tryOnce()
}
