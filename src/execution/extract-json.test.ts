import { describe, expect, it } from 'vitest'
import { extractJson } from './extract-json.js'

describe('extractJson', () => {
  it('优先从 ```json 围栏提取', () => {
    const r = extractJson('说明文字\n```json\n{"a":1}\n```\n收尾')
    expect(r).toEqual({ ok: true, value: { a: 1 }, strategy: 'json-fence' })
  })

  it('无 json 标签时回退任意围栏', () => {
    const r = extractJson('```\n{"a":2}\n```')
    expect(r).toEqual({ ok: true, value: { a: 2 }, strategy: 'any-fence' })
  })

  it('无围栏时回退平衡括号扫描', () => {
    const r = extractJson('好的，结果是 {"a":3} 就这样')
    expect(r).toEqual({ ok: true, value: { a: 3 }, strategy: 'balanced-scan' })
  })

  it('嵌套 JSON 对象平衡括号扫描完整取出', () => {
    const r = extractJson('{"a":{"b":{"c":1}},"d":2} 尾巴')
    expect(r).toEqual({ ok: true, value: { a: { b: { c: 1 } }, d: 2 }, strategy: 'balanced-scan' })
  })

  it('字符串字面量内的括号不干扰深度计数', () => {
    const r = extractJson('{"a":"}{","b":1}')
    expect(r).toEqual({ ok: true, value: { a: '}{', b: 1 }, strategy: 'balanced-scan' })
  })

  it('损坏的 json 围栏后取第一个有效 json 围栏，优先于更早的无标签围栏', () => {
    const text = [
      '```\n{"a":0}\n```',
      '```json\n{"a":}\n```',
      '```json\n{"a":1}\n```',
      '```json\n{"a":2}\n```',
    ].join('\n')
    expect(extractJson(text)).toEqual({ ok: true, value: { a: 1 }, strategy: 'json-fence' })
  })

  it.each([
    ['json', 'json-fence'],
    ['', 'any-fence'],
  ])('标签为 %j 的围栏保留首个有效值中的行内反引号', (tag, strategy) => {
    const opening = `\`\`\`${tag}\n`
    const value = '引号"后跟三个反引号```，再跟反斜杠\\'
    const text = [
      `${opening}"未闭合\n\`\`\``,
      `${opening}${JSON.stringify(value)}\`\`\``,
      `${opening}"后续值"\n\`\`\``,
    ].join('\n')
    expect(extractJson(text)).toEqual({ ok: true, value, strategy })
  })

  it('跳过非 JSON 的 ts 围栏，取后续无标签围栏中的 null', () => {
    const text = ['前言 {"a":0}', '```ts\nconst a = 1\n```', '```\nnull\n```'].join('\n')
    expect(extractJson(text)).toEqual({ ok: true, value: null, strategy: 'any-fence' })
  })

  it.each(['// 示例 ``` 仍在注释内', '// 示例以 ``` 结尾'])(
    '跳过含行内反引号的 ts 围栏（%s）后取首个有效无标签围栏',
    (comment) => {
      const text = [`\`\`\`ts\n${comment}\n\`\`\``, '```\nnull\n```', '```\ntrue\n```'].join('\n')
      expect(extractJson(text)).toEqual({ ok: true, value: null, strategy: 'any-fence' })
    },
  )

  it.each(['{"a":}```', '{"a":}', '{"a":}\n``` 尾注'])(
    '损坏围栏（%j）不吞掉后续有效 json 围栏的开头',
    (body) => {
      const text = [`\`\`\`json\n${body}`, '```json\nnull```', '```json\ntrue\n```'].join('\n')
      expect(extractJson(text)).toEqual({ ok: true, value: null, strategy: 'json-fence' })
    },
  )

  it.each(['{', '{"未闭合', '}'])(
    '闭合围栏中的残缺对象（%j）不影响围栏外的第一个顶层对象',
    (body) => {
      const text = [
        '前文 {not_json}',
        `\`\`\`json\n${body}\n\`\`\``,
        '结果 {"a":3}，随后 {"a":4}',
      ].join('\n')
      expect(extractJson(text)).toEqual({ ok: true, value: { a: 3 }, strategy: 'balanced-scan' })
    },
  )

  it('裸对象扫描忽略损坏围栏里完整的对象片段', () => {
    const text = '```json\n[{"a":0},]\n```\n结果 {"a":1}'
    expect(extractJson(text)).toEqual({ ok: true, value: { a: 1 }, strategy: 'balanced-scan' })
  })

  it('跳过裸示例后取第一个有效的顶层对象', () => {
    const text = '示例 {not_json}，结果 {"a":3}，随后 {"a":4}'
    expect(extractJson(text)).toEqual({ ok: true, value: { a: 3 }, strategy: 'balanced-scan' })
  })

  it('所有候选均无效时返回原有失败原因', () => {
    const text = ['```json\n{"a":}\n```', '```ts\n{bad: {"a":1}}\n```', '{not_json}'].join('\n')
    expect(extractJson(text)).toEqual({
      ok: false,
      reason: '未能从输出中提取 JSON（已尝试 ```json 围栏、任意围栏、平衡括号扫描）',
    })
  })

  it('完全无 JSON 时返回失败而非抛错', () => {
    const r = extractJson('我做完了，没有输出 JSON。')
    expect(r.ok).toBe(false)
  })
})
