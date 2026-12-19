/**
 * CLI argv 解析 —— 零依赖手写(issue #27)。
 *
 * 支持:
 *   --flag           布尔(值 true)
 *   --flag value     字符串/数字值
 *   位置参数(无 -- 前缀)
 */

export interface ParsedArgs {
  readonly positionals: readonly string[]
  readonly flags: Readonly<Record<string, string | number | boolean>>
  /** 保留原始字符串值（不把 `001`、`1e3` 等文本参数误转为 number），供文本选项直接读取。 */
  readonly rawFlags: Readonly<Record<string, string | boolean>>
}

export interface ParseArgsOptions {
  /** 声明纯布尔开关（始终自动包含 `help`）：遇到 `--flag=value` 直接报错，不吞后续位置参数。 */
  readonly booleanFlags?: readonly string[]
}

/** 解析底层 argv(不含 command)。支持 `--flag`、`--flag value`、`--flag=value`。 */
export function parseArgs(argv: readonly string[], options: ParseArgsOptions = {}): ParsedArgs {
  const positionals: string[] = []
  const flags: Record<string, string | number | boolean> = {}
  const rawFlags: Record<string, string | boolean> = {}
  const booleanSet = new Set<string>(['help', ...(options.booleanFlags ?? [])])

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? ''
    if (arg === '--help' || arg === '-h') {
      flags.help = true
      rawFlags.help = true
      continue
    }
    if (arg.startsWith('--')) {
      const body = arg.slice(2)
      const eq = body.indexOf('=')
      if (eq > 0) {
        const name = body.slice(0, eq)
        const rawVal = body.slice(eq + 1)
        if (booleanSet.has(name)) {
          throw new Error(`选项 --${name} 是布尔开关，不接受赋值（请直接写 --${name}）`)
        }
        flags[name] = parseValue(rawVal)
        rawFlags[name] = rawVal
        continue
      }
      const name = body
      if (booleanSet.has(name)) {
        flags[name] = true
        rawFlags[name] = true
        continue
      }
      const next = argv[i + 1]
      // 布尔:无下一个 token 或下一个也是 --;否则取值
      if (next === undefined || next.startsWith('--')) {
        flags[name] = true
        rawFlags[name] = true
      } else {
        flags[name] = parseValue(next)
        rawFlags[name] = next
        i++
      }
      continue
    }
    positionals.push(arg)
  }

  return { positionals, flags, rawFlags }
}

function parseValue(raw: string): string | number {
  // 空白串不能先被 Number() 归成 0：`--label '   '` 与 `--label 0` 是两件事，
  // 前者必须留给下游按「空白」拒绝，而不是变成一个合法值。
  const trimmed = raw.trim()
  if (trimmed === '') return raw
  const n = Number(trimmed)
  return Number.isFinite(n) ? n : raw
}
