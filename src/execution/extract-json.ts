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
  for (const [strategy, candidate] of candidates(text)) {
    const parsed = tryParse(candidate)
    if (parsed !== undefined) return { ok: true, value: parsed, strategy }
  }
  return {
    ok: false,
    reason: '未能从输出中提取 JSON（已尝试 ```json 围栏、任意围栏、平衡括号扫描）',
  }
}

function* candidates(text: string): Generator<[ExtractStrategy, string]> {
  const fencePatterns = [
    ['json-fence', /```json\s*\n([\s\S]*?)```/gi],
    ['any-fence', /```[a-z]*\s*\n([\s\S]*?)```/gi],
  ] as const
  for (const [strategy, pattern] of fencePatterns) {
    for (const [, body] of text.matchAll(pattern)) {
      if (body !== undefined) yield [strategy, body]
    }
  }

  for (const object of balancedObjects(text)) yield ['balanced-scan', object]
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
