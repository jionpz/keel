import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const css = readFileSync(new URL('../../web/src/styles/app.css', import.meta.url), 'utf8')

// 直接取生产样式中的 HEX 值；避免测试通过而实际主题已变色。
function luminance(block: string, token: string): number {
  const hex = new RegExp(`--keel-${token}: #([a-f\\d]{6});`, 'i').exec(block)?.[1]
  if (!hex) throw new Error(`缺少状态色：${token}`)
  return [0.2126, 0.7152, 0.0722].reduce((sum, weight, i) => {
    const channel = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16) / 255
    return (
      sum + weight * (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
    )
  }, 0)
}

function contrast(block: string, fg: string, bg: string): number {
  const a = luminance(block, fg)
  const b = luminance(block, bg)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

describe('任务目录与标签的状态色', () => {
  it.each([':root {', ':root[data-theme="dark"] {'])('%s 状态文字和信号点有足够对比度', (theme) => {
    const block = css.split(theme)[1]?.split('}')[0]
    if (!block) throw new Error('找不到主题')
    for (const color of ['blue', 'success', 'amber', 'red']) {
      for (const bg of [
        'bg',
        'surface',
        'surface-subtle',
        'surface-well',
        'surface-hover',
        `${color}-wash`,
      ]) {
        expect(contrast(block, color, bg), `${color} on ${bg}`).toBeGreaterThanOrEqual(3)
        expect(contrast(block, `${color}-ink`, bg), `${color}-ink on ${bg}`).toBeGreaterThanOrEqual(
          4.5,
        )
        expect(contrast(block, 'ink-3', bg), `ink-3 on ${bg}`).toBeGreaterThanOrEqual(4.5)
      }
    }
  })
})
