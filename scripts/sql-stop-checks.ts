/**
 * Scans explicit ADD CONSTRAINT … CHECK sites in forward migrations.
 * This is a lexical locator, not Postgres execution or migration-state inference.
 */
interface SqlToken {
  readonly raw: string
  readonly start: number
  readonly end: number
  readonly kind: 'word' | 'identifier' | 'literal' | 'punctuation'
}

function quotedEnd(sql: string, start: number, quote: string, backslashEscapes: boolean) {
  for (let index = start + 1; index < sql.length; index++) {
    if (backslashEscapes && sql[index] === '\\') {
      index++
    } else if (sql[index] === quote) {
      if (sql[index + 1] === quote) index++
      else return index + 1
    }
  }
  return sql.length
}

function commentEnd(sql: string, start: number) {
  let depth = 1
  let index = start + 2
  while (index < sql.length && depth > 0) {
    if (sql.startsWith('/*', index)) {
      depth++
      index += 2
    } else if (sql.startsWith('*/', index)) {
      depth--
      index += 2
    } else {
      index++
    }
  }
  return index
}

function upTokens(sql: string): readonly SqlToken[] {
  const tokens: SqlToken[] = []
  const lexeme = /--[^\r\n]*|\/\*|\$(?:[a-z_][a-z_0-9]*)?\$|e'|'|"|[a-z_][a-z_0-9$]*|\S/gi
  for (let match = lexeme.exec(sql); match !== null; match = lexeme.exec(sql)) {
    const start = match.index
    const head = match[0]
    if (head.startsWith('--')) {
      const lineStart = sql.lastIndexOf('\n', start - 1) + 1
      if (/^--\s*Down Migration\b/i.test(head) && sql.slice(lineStart, start).trim() === '') break
      continue
    }
    if (head === '/*') {
      lexeme.lastIndex = commentEnd(sql, start)
      continue
    }
    let kind: SqlToken['kind']
    if (head === '"') {
      kind = 'identifier'
      lexeme.lastIndex = quotedEnd(sql, start, '"', false)
    } else if (head.endsWith("'")) {
      kind = 'literal'
      lexeme.lastIndex = quotedEnd(sql, start + head.length - 1, "'", head.length > 1)
    } else if (head.startsWith('$') && head.length > 1) {
      kind = 'literal'
      const close = sql.indexOf(head, lexeme.lastIndex)
      lexeme.lastIndex = close === -1 ? sql.length : close + head.length
    } else {
      kind = /^[a-z_]/i.test(head) ? 'word' : 'punctuation'
    }
    tokens.push({ raw: sql.slice(start, lexeme.lastIndex), start, end: lexeme.lastIndex, kind })
  }
  return tokens
}

/** 仅规范 SQL 词法：保留字面值和加引号的标识符，不推断执行语义。 */
export function sqlIdentityTokens(sql: string): readonly string[] {
  return upTokens(sql).map(({ raw, kind }) => (kind === 'word' ? raw.toLowerCase() : raw))
}

function word(token: SqlToken | undefined, uppercase: string) {
  return token?.kind === 'word' && token.raw.toUpperCase() === uppercase
}

export function locateUpNamedChecks(sql: string) {
  const tokens = upTokens(sql)
  const checks: { name: string; line: number; predicate: string }[] = []
  for (const [index, token] of tokens.entries()) {
    const name = tokens[index + 2]
    const check = tokens[index + 3]
    if (
      !word(token, 'ADD') ||
      !word(tokens[index + 1], 'CONSTRAINT') ||
      (name?.kind !== 'word' && name?.kind !== 'identifier') ||
      check === undefined ||
      !word(check, 'CHECK') ||
      tokens[index + 4]?.raw !== '('
    )
      continue

    let depth = 0
    let predicate = check.raw
    let previousEnd = check.end
    for (const child of tokens.slice(index + 4)) {
      if (child.raw === '(') depth++
      if (child.raw === ')') depth--
      // Keep literal whitespace significant and never absorb another ALTER item or FK.
      if (child.start > previousEnd) predicate += ' '
      predicate += child.raw
      previousEnd = child.end
      if (depth !== 0) continue
      checks.push({
        name:
          name.kind === 'identifier'
            ? name.raw.slice(1, -1).replaceAll('""', '"')
            : name.raw.toLowerCase(),
        line: sql.slice(0, token.start).split('\n').length,
        predicate,
      })
      break
    }
  }
  return checks
}
