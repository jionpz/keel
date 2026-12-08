import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'

const ROOT = process.cwd()

const ACTIVE_FORBIDDEN_REFS: readonly { readonly pattern: RegExp; readonly hint: string }[] = [
  {
    pattern: /v01-criterion/i,
    hint: '已退役的 legacy v0.1 验收套件名，现役套件见 src/acceptance/README.md',
  },
  {
    pattern: /\bkeel_commit_artifact\b/,
    hint: '已在迁移 043 退役的数据库函数，现役证据见 managed_workflow_evidence',
  },
  {
    pattern: /\bmanaged_automation_token\b/,
    hint: '已依据 ADR-0022 并在迁移 043 退役的自动化令牌表',
  },
  {
    pattern: /\bkeel run-issue\b/,
    hint: '已依据 ADR-0020 退役的旧 CLI 命令，现役入口为 keel serve / keel managed',
  },
  {
    pattern: /docs\/04-state-machine\.md/,
    hint: '已归档的旧状态机路径，现役状态机请引用 docs/managed-state-machine.md',
  },
]

function collectMarkdownFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...collectMarkdownFiles(full))
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(full)
    }
  }
  return out
}

const files = [
  ...collectMarkdownFiles(resolve(ROOT, 'docs')),
  resolve(ROOT, 'src/acceptance/README.md'),
].filter((file) => existsSync(file) && statSync(file).isFile())

if (files.length === 0) {
  console.error('✗ check:docs 扫描到 0 个 Markdown 文件 —— 拒绝以「无违规」通过')
  process.exit(1)
}

const violations: string[] = []
const linkRe = /(?<!!)\[[^\]]+\]\(([^)\s]+(?:\s+"[^"]*")?)\)/g

for (const file of files) {
  const relFile = relative(ROOT, file)
  const isHistoricalDoc =
    relFile.startsWith('docs/adr/') ||
    relFile.startsWith('docs/archive/') ||
    relFile.startsWith('docs/spec/guides/')
  const lines = readFileSync(file, 'utf8').split(/\r?\n/)
  let inFence = false

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (/^\s*```/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue

    const stripped = line.replace(/`[^`]*`/g, '')
    for (const match of stripped.matchAll(linkRe)) {
      const rawTarget = (match[1] ?? '').trim().replace(/\s+"[^"]*"$/, '')
      if (!rawTarget || /^(?:https?:|mailto:|#)/i.test(rawTarget)) continue
      const targetPath = rawTarget.split('#')[0] ?? ''
      if (!targetPath) continue
      const resolved = resolve(dirname(file), targetPath)
      if (!existsSync(resolved)) {
        violations.push(
          `${relFile}:${i + 1} 断链 Markdown 目标「${rawTarget}」不存在 -> 请更新为现役文件路径或移除失效链接`,
        )
      }
    }

    if (!isHistoricalDoc) {
      for (const rule of ACTIVE_FORBIDDEN_REFS) {
        if (rule.pattern.test(line)) {
          violations.push(
            `${relFile}:${i + 1} 包含已退役引用「${rule.pattern.source}」-> ${rule.hint}`,
          )
        }
      }
    }
  }
}

if (violations.length > 0) {
  console.error(`✗ check:docs 发现 ${violations.length} 处文档断链或退役引用：`)
  for (const v of violations) {
    console.error(`  - ${v}`)
  }
  process.exit(1)
}

console.log(`✓ 文档断链与退役引用检查通过（扫描 ${files.length} 个 Markdown 文件）`)
