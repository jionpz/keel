import { describe, expect, it } from 'vitest'
import { extractRequirementObligations } from './requirement-obligations.js'

const extract = (text: string) =>
  extractRequirementObligations({
    text,
    fallbackTitle: '任务列表',
    sourceKind: 'intake',
    sourceRevision: 2,
  })

describe('验收段格式不改变交付义务', () => {
  const stable = '任务状态不变时，列表顺序必须保持稳定。'
  const usage = '展示累计 token。'

  it('混排与列表等价，并保留原文范围', () => {
    const text = ['## 验收标准', stable, '', '- 展示累计', '  token。'].join('\n')
    const mixed = extract(text)
    const list = extract(['## 验收标准', `- ${stable}`, `- ${usage}`].join('\n'))
    expect(mixed.obligations.map((item) => item.text)).toEqual([stable, usage])
    expect(mixed.obligations.map((item) => item.text_digest)).toEqual(
      list.obligations.map((item) => item.text_digest),
    )
    const [first, second] = mixed.obligations
    expect(first?.source_ref).toMatchObject({ source_revision: 2, line_start: 2, line_end: 2 })
    expect(second?.source_ref).toMatchObject({ source_revision: 2, line_start: 4, line_end: 5 })
  })

  it('不把同段围栏里的 Markdown 示例、背景或非目标当成义务', () => {
    const source = [
      '## 背景',
      '- 以前按内部活动排序。',
      '## 验收标准',
      stable,
      '~~~markdown',
      '## 假标题',
      '- 示例并非义务。',
      '```',
      '- 仍在示例内部。',
      '~~~',
      `- ${usage}`,
      '## 非目标',
      '- 不替换执行引擎。',
    ].join('\n')
    const result = extract(source)
    expect(result.obligations.map((item) => item.text)).toEqual([stable, usage])
    expect(result.nonGoals.map((item) => item.text)).toEqual(['不替换执行引擎。'])
  })
})
