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

  it('完全无 JSON 时返回失败而非抛错', () => {
    const r = extractJson('我做完了，没有输出 JSON。')
    expect(r.ok).toBe(false)
  })
})
