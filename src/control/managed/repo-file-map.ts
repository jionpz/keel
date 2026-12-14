/**
 * 作用域受限的仓库文件地图生成器（#488）。
 *
 * 为 execute 阶段提供从当前 `inputCommit` 按 `git ls-tree -r --name-only -z` 抽取、
 * 并严格经过 `scopeAllows` 过滤的文件清单，减少盲搜/目录试探轮次，同时不泄露 scope 外文件。
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { scopeAllows } from './ticket-scope.js'

const runExec = promisify(execFile)

export const DEFAULT_REPO_FILE_MAP_MAX_CHARS = 12_000

function isolatedGitEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  }
}

export interface BuildScopedRepoFileMapInput {
  readonly worktreePath: string
  readonly commit: string
  readonly scopePaths: readonly string[]
  readonly maxChars?: number
}

/**
 * 读取提交中落入 `scopePaths` 的已跟踪文件路径清单（按 UTF-8 码位确定性排序，截断于 `maxChars`）。
 * 若工作区尚非有效 Git 仓库或提交不存在（如轻量单测夹具），返回 `null` 以平滑跳过。
 */
export async function buildScopedRepoFileMap(
  input: BuildScopedRepoFileMapInput,
): Promise<string | null> {
  const maxChars = input.maxChars ?? DEFAULT_REPO_FILE_MAP_MAX_CHARS
  if (input.scopePaths.length === 0 || maxChars <= 0) return null

  let stdout: string
  try {
    const out = await runExec(
      'git',
      ['-C', input.worktreePath, 'ls-tree', '-r', '--name-only', '-z', input.commit],
      {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        env: isolatedGitEnv(),
      },
    )
    stdout = out.stdout
  } catch {
    return null
  }

  const paths = stdout
    .split('\0')
    .filter((p) => p.length > 0 && input.scopePaths.some((scope) => scopeAllows(scope, p)))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

  const header = `作用域文件地图（基线 ${input.commit.slice(0, 12)}，scope=[${input.scopePaths.join(', ')}]，共 ${paths.length} 个已跟踪文件）：\n`
  if (paths.length === 0) {
    return `${header}（当前 scope 内暂无已提交文件）`.slice(0, maxChars)
  }

  if (header.length >= maxChars) {
    return header.slice(0, maxChars)
  }

  const footerReserve = 120
  const lines: string[] = []
  let used = header.length
  let truncated = false
  for (const filePath of paths) {
    const line = `${filePath}\n`
    if (used + line.length + footerReserve > maxChars) {
      truncated = true
      break
    }
    lines.push(line)
    used += line.length
  }

  if (!truncated) {
    return `${header}${lines.join('').trimEnd()}`
  }

  const footer = `\n...（已截断：展示 ${lines.length}/${paths.length} 个文件，其余请使用 Glob / Grep 检索）`
  return `${header}${lines.join('').trimEnd()}${footer}`.slice(0, maxChars)
}
