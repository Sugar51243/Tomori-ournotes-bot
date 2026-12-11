/**
 * 网页平台状态探测（src/features/webStatus.ts）与「需要网页端」指令的降级。
 *
 * 后端 /health 汇报它有没有接网页平台：
 * - 已接入 → 那组指令照常注册（对外网址进用法文本）；
 * - 未接入 → 整组换成占位桩，或按 webStubCommands=false 直接不注册；
 * - 没起（传输失败）→ 持续重试，直到后端应答。
 */
import { describe, expect, it, vi } from 'vitest'
import { Context } from 'koishi'
import { createTestApp, healthReply, imageReply, ok, textReply, type Responder } from '../helpers'
import { MESSAGES } from '../../src/config'
import { parseWebStatus, watchWebStatus } from '../../src/features/webStatus'

const IMAGE = imageReply()

/** 按 endpoint 后缀路由的假后端（与 commands.test.ts 同一套写法） */
function router(routes: Record<string, unknown>): Responder {
  return (request) => {
    for (const [suffix, body] of Object.entries(routes)) {
      if (request.url.endsWith(suffix)) return ok(body)
    }
    return ok(textReply(`未预期的请求: ${request.url}`))
  }
}

describe('parseWebStatus：/health 的各种形状', () => {
  it('成功路径：data.webPlatform', () => {
    expect(parseWebStatus(healthReply({ connected: true, siteUrl: 'https://x.example' })))
      .toEqual({ connected: true, siteUrl: 'https://x.example' })
  })

  it('主数据故障的 500 路径：webPlatform 在顶层', () => {
    expect(parseWebStatus({ status: 'failed', data: '内部错误', webPlatform: { connected: false, siteUrl: '' } }))
      .toEqual({ connected: false, siteUrl: '' })
  })

  it('旧后端没这项字段、或响应根本不是 JSON → undefined', () => {
    expect(parseWebStatus(healthReply())).toBeUndefined()
    expect(parseWebStatus('404 Not Found')).toBeUndefined()
    expect(parseWebStatus(undefined)).toBeUndefined()
  })

  it('字段在但 connected 缺失 → 按已接入（宁可留着真指令，让后端自己报错）', () => {
    expect(parseWebStatus({ data: { webPlatform: {} } })).toEqual({ connected: true, siteUrl: '' })
  })
})

describe('后端状态决定指令注册', () => {
  it('已接入：需要网页端的指令照常可用', async () => {
    const app = await createTestApp(router({
      '/health': healthReply({ connected: true, siteUrl: 'https://x.example' }),
      '/searchPlayer': IMAGE,
    }))
    const replies = await app.app.mock.client('10000').receive('查玩家 2000000000')
    expect(replies.join('')).toContain('<img')
    await app.dispose()
  })

  it('未接入：整组换成占位桩（别名一起），且不再发请求', async () => {
    const app = await createTestApp(router({ '/health': healthReply({ connected: false, siteUrl: '' }) }))
    const client = app.app.mock.client('10000')

    for (const input of ['查玩家 2000000000', '查账号 2000000000', '组卡', '组队', '绑定玩家 AB12CD34', '玩家状态列表']) {
      expect((await client.receive(input)).join(''), input).toContain(MESSAGES.webStubPrefix)
    }
    expect(app.requests).toHaveLength(0)
    await app.dispose()
  })

  it('未接入 + webStubCommands=false：直接不注册', async () => {
    const app = await createTestApp(
      router({ '/health': healthReply({ connected: false, siteUrl: '' }) }),
      { webStubCommands: false },
    )
    const text = (await app.app.mock.client('10000').receive('组卡')).join('')
    expect(text).not.toContain(MESSAGES.webStubPrefix)
    expect(app.requests).toHaveLength(0)
    await app.dispose()
  })

  it('旧后端（不汇报 webPlatform）：按已接入处理', async () => {
    const app = await createTestApp(router({ '/health': healthReply(), '/searchPlayer': IMAGE }))
    const replies = await app.app.mock.client('10000').receive('查玩家 2000000000')
    expect(replies.join('')).toContain('<img')
    await app.dispose()
  })
})

describe('后端没起时的探测重试', () => {
  it('持续重试，后端应答后按它的状态落定，之后不再探测', async () => {
    vi.useFakeTimers()
    const ctx = new Context()
    const probes: string[] = []
    let up = false
    ctx.set('http', ((url: string) => {
      probes.push(url)
      if (!up) return Promise.reject(new Error('ECONNREFUSED'))
      return Promise.resolve({ status: 200, data: healthReply({ connected: true, siteUrl: 'https://x.example' }) })
    }) as never)

    let resolved: unknown
    watchWebStatus(ctx, { backendURL: 'http://backend.test', backupURLs: [] } as never, (status) => { resolved = status })

    await vi.advanceTimersByTimeAsync(0)
    expect(probes).toHaveLength(1)            // 第一次：后端没起
    up = true
    await vi.advanceTimersByTimeAsync(5000)   // 5s 后重试：这次有应答 → 落定
    expect(probes).toHaveLength(2)
    expect(resolved).toEqual({ connected: true, siteUrl: 'https://x.example' })

    await vi.advanceTimersByTimeAsync(120000) // 落定之后不再探测
    expect(probes).toHaveLength(2)
    ctx.stop()
    vi.useRealTimers()
  })
})
