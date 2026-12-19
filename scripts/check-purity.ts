/**
 * C3 第 2 层：转移函数与状态机纯度检查（禁用全局）。
 *
 * 为什么需要这一层：
 *   .dependency-cruiser.cjs 的 managed-state-machine-must-be-pure 规则拦得住 import 层面的一切
 *   （Node 内置 I/O、npm 依赖、其他平面），但 Date.now() / Math.random() / process.env
 *   是**全局**，不经 import —— 依赖图工具看不见它们。这个洞必须补，不是冗余。
 *
 * 手段的诚实评估：
 *   这是文本扫描，比 AST 分析弱。字符串字面量里出现 `//` 会让注释剥离出错。
 *   接受这个局限，理由是第 1 层已挡住绝大多数真实的不纯写法，
 *   而这一层零依赖、够用。若日后被绕过，再升级为 AST 分析。
 *
 * 见 ADR-0003、ADR-0020 与 docs/managed-state-machine.md。
 */

import { readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * 受检文件（相对仓库根）。
 *
 * 修改本清单时须同步维护 `.dependency-cruiser.cjs` 的纯度规则，
 * 避免出现 import 与全局检查范围脱节的空转。
 */
const GUARDED_FILES = ['src/control/managed/state-machine.ts']

/** 禁用的全局用法。key 用于报错信息，value 为匹配正则 */
const BANNED: ReadonlyArray<{ label: string; pattern: RegExp; why: string }> = [
  { label: 'Date.now()', pattern: /\bDate\s*\.\s*now\b/, why: '读时钟破坏可重放性' },
  { label: 'new Date()', pattern: /\bnew\s+Date\b/, why: '读时钟破坏可重放性' },
  { label: 'Date.parse()', pattern: /\bDate\s*\.\s*parse\b/, why: '应由调用方传入已解析的时间' },
  { label: 'Math.random()', pattern: /\bMath\s*\.\s*random\b/, why: '非确定性' },
  { label: 'process.*', pattern: /\bprocess\s*\./, why: '读进程环境属 I/O' },
  { label: 'require()', pattern: /\brequire\s*\(/, why: '动态加载属 I/O' },
  { label: 'dynamic import()', pattern: /\bimport\s*\(/, why: '动态加载属 I/O' },
  { label: 'globalThis', pattern: /\bglobalThis\b/, why: '可变全局状态' },
]

/** 剥离注释，避免"注释里提到 Date.now" 被误报 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, (m) => ' '.repeat(m.length))
}

export interface PurityViolation {
  readonly file: string
  readonly line: number
  readonly label: string
  readonly why: string
  readonly text: string
}

/** 扫描单份源码中的禁用全局调用（已剥离注释），供 CLI 与回归单测共用。 */
export function checkPuritySource(file: string, content: string): PurityViolation[] {
  const violations: PurityViolation[] = []
  const lines = stripComments(content).split('\n')
  lines.forEach((line, i) => {
    for (const { label, pattern, why } of BANNED) {
      if (pattern.test(line)) {
        violations.push({
          file,
          line: i + 1,
          label,
          why,
          text: line.trim(),
        })
      }
    }
  })
  return violations
}

function main(): void {
  const prodFiles = GUARDED_FILES.filter((f) => !f.endsWith('.test.ts')).map((f) => resolve(f))
  if (prodFiles.length === 0) {
    console.error('✗ GUARDED_FILES 为空 —— 拒绝以"无违规"通过')
    process.exit(1)
  }

  const violations: PurityViolation[] = []

  for (const file of prodFiles) {
    let content: string
    try {
      content = readFileSync(file, 'utf8')
    } catch {
      console.error(`✗ 受检文件不存在：${relative(process.cwd(), file)}`)
      console.error('  若文件被重命名，请同步更新本脚本与 .dependency-cruiser.cjs')
      process.exit(1)
    }
    violations.push(...checkPuritySource(relative(process.cwd(), file), content))
  }

  if (violations.length > 0) {
    console.error(
      `✗ C3 纯度检查失败：${GUARDED_FILES.join(' / ')} 中发现 ${violations.length} 处禁用全局\n`,
    )
    for (const v of violations) {
      console.error(`  ${v.file}:${v.line}  ${v.label} —— ${v.why}`)
      console.error(`    ${v.text}`)
    }
    console.error('\n状态机转移表与纯规则必须是纯函数（ADR-0003）。')
    console.error('副作用只能作为返回值中的描述，由外层执行器实施。')
    process.exit(1)
  }

  console.log(`✓ C3 纯度检查通过（扫描 ${prodFiles.length} 个文件，禁用项 ${BANNED.length} 类）`)
}

const entryPath = process.argv[1]
if (entryPath !== undefined && pathToFileURL(resolve(entryPath)).href === import.meta.url) {
  main()
}
