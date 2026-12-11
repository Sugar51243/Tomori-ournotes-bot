import { describe, expect, it } from 'vitest'
import { DEFAULT_WEB_URL, missingBindCode, normalizeWebURL, webSiteHint } from '../../src/config'

/**
 * 网页网址的文案助手（webURL 配置 → 聊天文案）。
 * 重点验两件事：末尾斜杠被吃掉；没配网址时句子照样读得通（不带任何 URL）。
 */
describe('webURL 文案', () => {
  it('规范化：去首尾空白与末尾斜杠', () => {
    expect(normalizeWebURL(' https://x.example/ ')).toBe('https://x.example')
    expect(normalizeWebURL('https://x.example//')).toBe('https://x.example')
    expect(normalizeWebURL('')).toBe('')
    expect(normalizeWebURL(undefined)).toBe('')
  })

  it('指代：配了就是「网页 <url> 」（末尾留空格），没配就只有「网页」', () => {
    // 末尾那个空格是刻意的：网址与后面的中文之间要隔开（接「的」时读作「https://x.example 的…」）
    expect(webSiteHint('https://x.example/')).toBe('网页 https://x.example ')
    expect(webSiteHint('')).toBe('网页')
    expect(webSiteHint(undefined)).toBe('网页')
  })

  it('缺绑定码提示：网址拼进句子后仍读得通', () => {
    expect(missingBindCode('https://x.example/')).toContain('到网页 https://x.example 的「我的账号」')
    expect(missingBindCode('')).toContain('到网页的「我的账号」')
    expect(missingBindCode('')).not.toContain('http')
    // 仓库默认不绑定任何站点；未配置时不应出现 URL
    expect(DEFAULT_WEB_URL).toBe('')
    expect(missingBindCode(DEFAULT_WEB_URL)).not.toContain('http')
  })
})
