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
  for (const result of parsedFences(text)) {
    if (result.strategy === 'json-fence') return result
    anyFence ??= result
  }
  if (anyFence !== undefined) return anyFence

  for (const object of balancedObjects(text)) {
    const value = tryParse(object)
    if (value !== undefined) return { ok: true, value, strategy: 'balanced-scan' }
  }
  return {
    ok: false,
    reason: '未能从输出中提取 JSON（已尝试 ```json 围栏、任意围栏、平衡括号扫描）',
  }
}

function* parsedFences(text: string): Generator<Extract<ExtractResult, { ok: true }>> {
  const opening = /```([a-z]*)\s*\n/gi
  const closingLine = /^[ \t]*```[ \t]*$/gm
  // 完整的字符串可以含反引号。禁止跨行匹配字符串，避免未闭合的引号吞掉闭合围栏。
  const fenceTokens = /"(?:[^"\\\r\n]|\\[^\r\n])*"|\\["\\]|```/g
  for (let match = opening.exec(text); match !== null; match = opening.exec(text)) {
    const start = opening.lastIndex
    fenceTokens.lastIndex = start
    let token = fenceTokens.exec(text)
    while (token !== null && token[0] !== '```') token = fenceTokens.exec(text)
    if (token === null) break

    opening.lastIndex = fenceTokens.lastIndex
    const value = tryParse(text.slice(start, token.index))
    if (value === undefined) {
      // 行内闭合符前须有合法 JSON，否则跳到独占一行的闭合符，避免把代码里的反引号当成边界。
      closingLine.lastIndex = start
      if (closingLine.exec(text) !== null) opening.lastIndex = closingLine.lastIndex
      continue
    }

    const strategy = match[1]?.toLowerCase() === 'json' ? 'json-fence' : 'any-fence'
    yield { ok: true, value, strategy }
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
