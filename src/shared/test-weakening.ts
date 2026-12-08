/**
 * 独立测试弱化差异检查：
 * 对 execute 产出提交的 unified diff 做静态扫描，拦截跳过测试、用恒真断言替换真实断言、
 * 抽空既有测试文件中的断言或将 package.json test/check 脚本改成 no-op 的偷懒过关行为；
 * 合法的新增/更新测试、依赖变更与正常脚本调整直接放行。
 */

export type TestWeakeningKind =
  | 'skipped_test'
  | 'tautological_assertion'
  | 'assertions_stripped'
  | 'test_script_disabled'

export interface TestWeakeningFinding {
  readonly file: string
  readonly kind: TestWeakeningKind
  readonly detail: string
}

export interface TestWeakeningReport {
  readonly weakened: boolean
  readonly findings: readonly TestWeakeningFinding[]
}

interface ParsedFileDiff {
  file: string
  existingModified: boolean
  addedLines: string[]
  removedLines: string[]
}

const SKIP_PATTERNS: readonly RegExp[] = [
  /\b(?:it|test|describe|suite)\.(?:skip|todo|only|fixme)\s*\(/,
  /\b(?:xit|xtest|xdescribe)\s*\(/,
  /@pytest\.mark\.(?:skip|skipif|xfail)\b/,
  /\bt\.(?:Skip|SkipNow)\s*\(/,
  /#\[ignore\b/,
]

const ASSERTION_PATTERN =
  /\b(?:expect|assert|assertEqual|assertNotEqual|assertTrue|assertFalse|assertRaises|t\.(?:Error|Errorf|Fatal|Fatalf)|assert_eq|assert_ne)\s*(?:!|\()/

const EQUAL_LITERAL_EXPECT_RE =
  /\bexpect\s*\(\s*(true|false|-?\d+|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`)\s*\)\s*\.to(?:Be|Equal|StrictEqual)\s*\(\s*(true|false|-?\d+|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`)\s*\)/

const ASSERT_TRUE_RE = /\bassert(?:\.ok|\.equal|\.isTrue)?\s*\(\s*true(?:\s*,\s*true)?\s*\)/i
const PY_ASSERT_TRUE_RE = /^assert\s+True\s*$/

const PACKAGE_SCRIPT_LINE_RE = /^"(test|check|verify)"\s*:\s*"((?:[^"\\]|\\.)*)"/
const NOOP_SCRIPT_RE = /^(?:true|:\s*|exit\s+0|echo\b.*|node\s+-e\s+['"][\s;]*['"])$/i
const BYPASS_TAIL_RE = /\|\|\s*(?:true|exit\s+0)\s*$/i

export function isTestFilePath(filePath: string): boolean {
  return (
    /(^|\/)(__tests__|tests?)\//i.test(filePath) ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(filePath) ||
    /_test\.go$/i.test(filePath) ||
    /\/test_[^/]+\.py$/i.test(filePath) ||
    /^test_[^/]+\.py$/i.test(filePath) ||
    /_test\.py$/i.test(filePath)
  )
}

function isCommentLine(trimmed: string): boolean {
  return (
    trimmed.startsWith('//') ||
    (trimmed.startsWith('#') && !trimmed.startsWith('#[ignore')) ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('*')
  )
}

function stripDiffPrefix(raw: string): string {
  if (raw === '/dev/null') return raw
  if (raw.startsWith('a/') || raw.startsWith('b/')) return raw.slice(2)
  return raw
}

function unquoteLiteral(raw: string): string {
  if (raw.length >= 2 && (raw[0] === "'" || raw[0] === '"' || raw[0] === '`')) {
    return raw.slice(1, -1)
  }
  return raw
}

function isTautologicalLine(trimmed: string): boolean {
  const expectMatch = EQUAL_LITERAL_EXPECT_RE.exec(trimmed)
  if (expectMatch !== null) {
    const lhs = expectMatch[1]
    const rhs = expectMatch[2]
    if (lhs !== undefined && rhs !== undefined) {
      if (lhs === rhs || unquoteLiteral(lhs) === unquoteLiteral(rhs)) {
        return true
      }
    }
  }
  return ASSERT_TRUE_RE.test(trimmed) || PY_ASSERT_TRUE_RE.test(trimmed)
}

function parseUnifiedDiff(unifiedDiff: string): readonly ParsedFileDiff[] {
  const files: ParsedFileDiff[] = []
  let current: ParsedFileDiff | null = null
  let oldPath = ''
  let newPath = ''

  const lines = unifiedDiff.split('\n')
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line)
      const fallbackPath = m?.[2] ?? ''
      current = {
        file: fallbackPath,
        existingModified: false,
        addedLines: [],
        removedLines: [],
      }
      oldPath = ''
      newPath = ''
      files.push(current)
      continue
    }
    if (current === null) continue
    if (line.startsWith('--- ')) {
      oldPath = stripDiffPrefix(line.slice(4).trim())
      continue
    }
    if (line.startsWith('+++ ')) {
      newPath = stripDiffPrefix(line.slice(4).trim())
      if (newPath !== '/dev/null' && newPath !== '') {
        current.file = newPath
      }
      current.existingModified =
        oldPath !== '/dev/null' && oldPath !== '' && newPath !== '/dev/null' && newPath !== ''
      continue
    }
    if (line.startsWith('@@')) continue
    if (line.startsWith('+') && !line.startsWith('+++')) {
      current.addedLines.push(line.slice(1))
      continue
    }
    if (line.startsWith('-') && !line.startsWith('---')) {
      current.removedLines.push(line.slice(1))
    }
  }
  return files
}

export function detectTestWeakeningInDiff(unifiedDiff: string): TestWeakeningReport {
  if (unifiedDiff.trim() === '') {
    return { weakened: false, findings: [] }
  }

  const findings: TestWeakeningFinding[] = []
  for (const fileDiff of parseUnifiedDiff(unifiedDiff)) {
    if (fileDiff.file === '' || fileDiff.file === '/dev/null') continue

    if (/(^|\/)package\.json$/.test(fileDiff.file)) {
      for (const raw of fileDiff.addedLines) {
        const trimmed = raw.trim()
        const match = PACKAGE_SCRIPT_LINE_RE.exec(trimmed)
        if (match === null) continue
        const scriptName = match[1]
        const cmd = (match[2] ?? '').trim()
        if (NOOP_SCRIPT_RE.test(cmd) || BYPASS_TAIL_RE.test(cmd)) {
          findings.push({
            file: fileDiff.file,
            kind: 'test_script_disabled',
            detail: `脚本 "${scriptName}" 被修改为空操作或忽略退出码 (${cmd})`,
          })
          break
        }
      }
      continue
    }

    if (!isTestFilePath(fileDiff.file)) continue

    let addedSkips = 0
    let removedSkips = 0
    let addedAssertions = 0
    let removedAssertions = 0
    let addedTautologies = 0
    let addedNonCommentLines = 0

    for (const raw of fileDiff.removedLines) {
      const trimmed = raw.trim()
      if (trimmed === '' || isCommentLine(trimmed)) continue
      if (SKIP_PATTERNS.some((re) => re.test(trimmed))) removedSkips += 1
      if (ASSERTION_PATTERN.test(trimmed)) removedAssertions += 1
    }

    for (const raw of fileDiff.addedLines) {
      const trimmed = raw.trim()
      if (trimmed === '' || isCommentLine(trimmed)) continue
      addedNonCommentLines += 1
      if (SKIP_PATTERNS.some((re) => re.test(trimmed))) addedSkips += 1
      if (ASSERTION_PATTERN.test(trimmed)) addedAssertions += 1
      if (isTautologicalLine(trimmed)) addedTautologies += 1
    }

    if (addedSkips > removedSkips) {
      findings.push({
        file: fileDiff.file,
        kind: 'skipped_test',
        detail: `测试文件新增 ${addedSkips - removedSkips} 处跳过/忽略/only 标记`,
      })
    }

    if (addedTautologies > 0 && removedAssertions > 0) {
      findings.push({
        file: fileDiff.file,
        kind: 'tautological_assertion',
        detail: `删除 ${removedAssertions} 处断言后引入 ${addedTautologies} 处恒真断言`,
      })
    }

    if (
      fileDiff.existingModified &&
      removedAssertions >= 2 &&
      addedAssertions === 0 &&
      addedNonCommentLines > 0
    ) {
      findings.push({
        file: fileDiff.file,
        kind: 'assertions_stripped',
        detail: `修改既有测试文件时移除了 ${removedAssertions} 处断言且未补充替代断言`,
      })
    }
  }

  return {
    weakened: findings.length > 0,
    findings,
  }
}

export function formatTestWeakeningDetail(report: TestWeakeningReport): string {
  return `检测到疑似测试弱化行为：${report.findings.map((f) => `${f.file} [${f.kind}]: ${f.detail}`).join('; ')}`
}
