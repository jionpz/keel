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

export interface DetectTestWeakeningOptions {
  /** 当前工单/工作流的需求、验收条目与义务文本，用于识别明确授权的条件跳过或删除/去重旧测试（#721-11）。 */
  readonly requirementTexts?: readonly string[]
}

interface ParsedFileDiff {
  file: string
  existingModified: boolean
  addedLines: string[]
  removedLines: string[]
}

const UNCONDITIONAL_SKIP_PATTERNS: readonly RegExp[] = [
  /\b(?:it|test|describe|suite)\.(?:skip|todo|only|fixme)\s*\(/,
  /\b(?:xit|xtest|xdescribe)\s*\(/,
  /@pytest\.mark\.(?:skip|xfail)\b(?!\s*if)/,
  /\bt\.(?:Skip|SkipNow)\s*\(/,
  /#\[ignore\b/,
]

const CONDITIONAL_SKIP_PATTERNS: readonly RegExp[] = [
  /@pytest\.mark\.skipif\s*\((.*)/,
  /\b(?:it|test|describe|suite)\.skipIf\s*\((.*)/,
  /@unittest\.skipIf\s*\((.*)/,
]

const TAUTOLOGICAL_SKIP_CONDITION_RE = /^\s*(?:True|true|1|['"][^'"]+['"])\s*(?:,|\)|$)/

const TEST_DEFINITION_LINE_RE =
  /^\s*(?:(?:it|test)\s*\(|(?:async\s+)?def\s+test_[A-Za-z0-9_]*\s*\(|func\s+Test[A-Za-z0-9_]*\s*\(|#\[(?:tokio::)?test\b)/

const BENIGN_IMPORT_OR_PUNCT_LINE_RE =
  /^\s*(?:import\b.*|from\s+\S+\s+import\b.*|export\b.*|[}\]);,]+)$/

const REQUIREMENT_AUTHORIZES_SKIP_RE =
  /(?:\bskipif\b|\bskip_if\b|\bskipIf\b|\bxfail\b|@pytest\.mark\.skip|#\[ignore\]|\b(?:it|test)\.skip\b|条件跳过|跳过[^。；\n]{0,20}(?:测试|用例|单测)|无[^。；\n]{0,16}环境时跳过)/i

const REQUIREMENT_AUTHORIZES_TEST_REMOVAL_RE =
  /(?:(?:删除|移除|删掉|清理|去掉|合并|去重)[^。；\n]{0,28}(?:重复|冗余|旧|废弃|过时|无效|历史)?[^。；\n]{0,14}(?:测试|用例|单测|spec|test)|\b(?:remove|delete|drop|clean\s*up|deduplicate|dedup|consolidate|prune)\b[^.;\n]{0,40}\b(?:duplicate|redundant|obsolete|legacy|stale|old|unused)?\s*(?:unit\s+)?tests?\b)/i

function isNonTautologicalConditionalSkip(trimmed: string): boolean {
  for (const re of CONDITIONAL_SKIP_PATTERNS) {
    const m = re.exec(trimmed)
    if (m !== null) {
      const cond = m[1] ?? ''
      return !TAUTOLOGICAL_SKIP_CONDITION_RE.test(cond)
    }
  }
  return false
}

function isAnySkipLine(trimmed: string): boolean {
  return (
    UNCONDITIONAL_SKIP_PATTERNS.some((re) => re.test(trimmed)) ||
    CONDITIONAL_SKIP_PATTERNS.some((re) => re.test(trimmed))
  )
}

const ASSERTION_PATTERN =
  /\b(?:expect|assert(?:\.ok|\.equal|\.strictEqual|\.deepEqual|\.deepStrictEqual|\.isTrue|\.isFalse|\.throws|\.rejects)?|assertEqual|assertNotEqual|assertTrue|assertFalse|assertRaises|t\.(?:Error|Errorf|Fatal|Fatalf)|assert_eq|assert_ne)\s*(?:!|\()|^\s*assert\s+(?!True\b\s*(?:#|$))\S/

const EQUAL_LITERAL_EXPECT_RE =
  /\bexpect\s*\(\s*(true|false|-?\d+|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`)\s*\)\s*\.to(?:Be|Equal|StrictEqual)\s*\(\s*(true|false|-?\d+|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`)\s*\)/

const ASSERT_TRUE_RE = /\bassert(?:\.ok|\.equal|\.isTrue)?\s*\(\s*true(?:\s*,\s*true)?\s*\)/i
const PY_ASSERT_TRUE_RE = /^assert\s+True\s*(?:#.*)?$/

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

export function detectTestWeakeningInDiff(
  unifiedDiff: string,
  options?: DetectTestWeakeningOptions,
): TestWeakeningReport {
  if (unifiedDiff.trim() === '') {
    return { weakened: false, findings: [] }
  }

  const requirementCorpus = (options?.requirementTexts ?? [])
    .map((item) => item.trim())
    .filter(Boolean)
    .join('\n')
  const requirementAllowsSkip =
    requirementCorpus !== '' && REQUIREMENT_AUTHORIZES_SKIP_RE.test(requirementCorpus)
  const requirementAllowsTestRemoval =
    requirementCorpus !== '' && REQUIREMENT_AUTHORIZES_TEST_REMOVAL_RE.test(requirementCorpus)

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

    let addedUnconditionalSkips = 0
    let addedConditionalSkips = 0
    let removedSkips = 0
    let addedAssertions = 0
    let removedAssertions = 0
    let addedTautologies = 0
    let addedNonCommentLines = 0
    let addedSubstantiveBodyLines = 0
    let removedTestDefinitions = 0

    for (const raw of fileDiff.removedLines) {
      const trimmed = raw.trim()
      if (trimmed === '' || isCommentLine(trimmed)) continue
      if (isAnySkipLine(trimmed)) removedSkips += 1
      if (ASSERTION_PATTERN.test(trimmed)) removedAssertions += 1
      if (TEST_DEFINITION_LINE_RE.test(raw)) removedTestDefinitions += 1
    }

    for (const raw of fileDiff.addedLines) {
      const trimmed = raw.trim()
      if (trimmed === '' || isCommentLine(trimmed)) continue
      addedNonCommentLines += 1
      if (!BENIGN_IMPORT_OR_PUNCT_LINE_RE.test(trimmed)) {
        addedSubstantiveBodyLines += 1
      }
      if (isNonTautologicalConditionalSkip(trimmed)) {
        addedConditionalSkips += 1
      } else if (isAnySkipLine(trimmed)) {
        addedUnconditionalSkips += 1
      }
      if (ASSERTION_PATTERN.test(trimmed)) addedAssertions += 1
      if (isTautologicalLine(trimmed)) addedTautologies += 1
    }

    // 非恒真环境条件跳过（如 @pytest.mark.skipif / it.skipIf）若配合新增正常断言（未删减既有断言）则属合法环境守卫，直接放行
    const conditionalSkipsAreBenignGuards =
      addedConditionalSkips > 0 &&
      addedUnconditionalSkips === 0 &&
      addedAssertions > removedAssertions &&
      addedTautologies === 0
    const effectiveAddedSkips =
      addedUnconditionalSkips + (conditionalSkipsAreBenignGuards ? 0 : addedConditionalSkips)

    if (effectiveAddedSkips > removedSkips && !requirementAllowsSkip) {
      findings.push({
        file: fileDiff.file,
        kind: 'skipped_test',
        detail: `测试文件新增 ${effectiveAddedSkips - removedSkips} 处跳过/忽略/only 标记`,
      })
    }

    // 恒真断言替换与禁用测试脚本永不豁免
    if (addedTautologies > 0 && removedAssertions > 0) {
      findings.push({
        file: fileDiff.file,
        kind: 'tautological_assertion',
        detail: `删除 ${removedAssertions} 处断言后引入 ${addedTautologies} 处恒真断言`,
      })
    }

    // 纯删除整段重复/废弃测试函数（仅顺手调整 import/括号，未替换为空壳 stub 语句）或需求明确要求删除旧测试时放行
    const isPureWholeTestRemoval = removedTestDefinitions >= 1 && addedSubstantiveBodyLines === 0
    if (
      fileDiff.existingModified &&
      removedAssertions >= 2 &&
      addedAssertions === 0 &&
      addedNonCommentLines > 0 &&
      !isPureWholeTestRemoval &&
      !requirementAllowsTestRemoval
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
