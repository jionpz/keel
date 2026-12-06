/**
 * `post_validate` 路径的 JSON 提取 —— 纯函数。
 *
 * OMP 无 `CAP-STRUCTURED_OUTPUT`（实测确认），因此提案只能从自由文本里提取。
 * 见 docs/05-contracts/harness-adapter.md §2 的降级矩阵。
 *
 * **不用正则暴力匹配**：正则在嵌套 JSON 上会悄悄取错，
 * 而取错的后果是「校验通过但内容是错的」—— 比提取失败更糟。
 * 这里用平衡括号扫描。
 */

export type ExtractResult =
  | { readonly ok: true; readonly value: unknown; readonly strategy: ExtractStrategy }
  | { readonly ok: false; readonly reason: string }

export type ExtractStrategy = 'json-fence' | 'any-fence' | 'balanced-scan'

/** 按优先级尝试三种策略 */
export function extractJson(text: string): ExtractResult {
  let anyFence: ExtractResult | undefined
  const outsideFences: string[] = []
  let offset = 0
  for (const fence of fences(text)) {
    const { value, strategy } = fence
    if (value !== undefined) {
      const result = { ok: true, value, strategy } as const
      if (strategy === 'json-fence') return result
      anyFence ??= result
    }
    outsideFences.push(text.slice(offset, fence.start))
    offset = fence.end
  }
  if (anyFence !== undefined) return anyFence

  outsideFences.push(text.slice(offset))
  for (const segment of outsideFences) {
    for (const object of balancedObjects(segment)) {
      const value = tryParse(object)
      if (value !== undefined) return { ok: true, value, strategy: 'balanced-scan' }
    }
  }
  return {
    ok: false,
    reason: '未能从输出中提取 JSON（已尝试 ```json 围栏、任意围栏、平衡括号扫描）',
  }
}

type Fence = {
  start: number
  end: number
  value: unknown
  strategy: 'json-fence' | 'any-fence'
}

function* fences(text: string): Generator<Fence> {
  const opening = /```([a-z]*)\s*\n/gi
  // 跳过完整的行内字符串，并区分独占一行的闭合符、有标签的开头和行内反引号。
  const tokens =
    /"(?:[^"\\\r\n]|\\[^\r\n])*"|\\["\\]|(?<close>^[ \t]*```[ \t]*\r?$)|(?<open>^[ \t]*```[a-z]+(?=\s*\n))|```/gim
  for (let match = opening.exec(text); match !== null; match = opening.exec(text)) {
    const bodyStart = opening.lastIndex
    tokens.lastIndex = bodyStart
    let inlineEnd: number | undefined
    let end: number | undefined
    let value: unknown
    for (let token = tokens.exec(text); token !== null; token = tokens.exec(text)) {
      if (token.groups?.open !== undefined) {
        // 上一段缺少明确闭合符时，从新的有标签开头重新尝试。
        opening.lastIndex = token.index
        break
      }
      if (token.groups?.close !== undefined) {
        end = tokens.lastIndex
        if (inlineEnd === undefined) value = tryParse(text.slice(bodyStart, token.index))
        break
      }
      if (token[0] !== '```' || inlineEnd !== undefined) continue

      value = tryParse(text.slice(bodyStart, token.index))
      if (value !== undefined) {
        end = tokens.lastIndex
        break
      }
      // 代码注释也可能含行内反引号，优先以独占一行的闭合符结束。
      inlineEnd = tokens.lastIndex
    }
    end ??= inlineEnd
    if (end === undefined) continue

    opening.lastIndex = end
    const strategy = match[1]?.toLowerCase() === 'json' ? 'json-fence' : 'any-fence'
    yield { start: match.index, end, value, strategy }
  }
}

/** 按出现顺序产出完整的顶层对象，忽略字符串内的括号与转义字符。 */
function* balancedObjects(text: string): Generator<string> {
  let start = 0
  let depth = 0
  let inString = false

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (ch === '\\') i++
      else if (ch === '"') inString = false
    } else if (ch === '{') {
      if (depth === 0) start = i
      depth++
    } else if (depth > 0 && ch === '"') {
      inString = true
    } else if (depth > 0 && ch === '}') {
      depth--
      if (depth === 0) yield text.slice(start, i + 1)
    }
  }
}

function tryParse(s: string): unknown {
  try {
    return JSON.parse(s.trim())
  } catch {
    return undefined
  }
}
