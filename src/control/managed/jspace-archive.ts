/**
 * 可选单向 JSpace 归档适配器（#394 切片 E）：
 * - 默认禁用且零外部依赖：未配置或仓库未映射时不阻塞 Keel 基础交付闭环；
 * - 配置启用时调用真实 `jspace pending stage` CLI 单向投递脱敏终态/决策/教训与提交指针；
 * - 严格去重与可重试队列：不建立双向任务状态同步或第二套账本，失败仅记录可观测待归档状态。
 */

import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { redactSecretsInText } from '../../shared/redact.js'

const execFileAsync = promisify(execFile)

const PROJECT_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

export interface JspaceArchiveConfig {
  readonly enabled: boolean
  readonly workbenchDir: string | null
  readonly bin: string
  readonly projectMap: Readonly<Record<string, string>>
  readonly applyAfterStage: boolean
  readonly maxRetries: number
  readonly baseBackoffMs: number
}

export interface JspaceArchiveEntry {
  readonly taskId: string
  readonly repoId: string
  readonly remoteUrl: string
  readonly ticketTitle: string
  readonly terminalStatus: 'DONE' | 'MERGED' | 'FAILED' | 'CANCELLED'
  readonly commitSha: string | null
  readonly prUrl?: string | null
  readonly humanDecisionSummary?: string | null
  readonly lessons?: readonly string[]
  readonly evidenceRefs?: readonly string[]
  readonly completedAt: string
}

export type JspaceArchiveOutcome =
  | { readonly status: 'disabled' }
  | { readonly status: 'unmapped_repo'; readonly repoId: string }
  | { readonly status: 'already_archived'; readonly idempotencyKey: string; readonly slug: string }
  | {
      readonly status: 'archived'
      readonly idempotencyKey: string
      readonly slug: string
      readonly projectSlug: string
      readonly applied: boolean
    }
  | {
      readonly status: 'pending_retry' | 'failed'
      readonly idempotencyKey: string
      readonly slug: string
      readonly attempts: number
      readonly nextRetryAt: string | null
      readonly error: string
    }

export interface PendingJspaceArchiveState {
  readonly idempotencyKey: string
  readonly slug: string
  readonly attempts: number
  readonly nextRetryAt: string | null
  readonly lastError: string
}

export type JspaceExecFn = (
  bin: string,
  args: readonly string[],
) => Promise<{ readonly stdout: string; readonly stderr: string }>

export function resolveJspaceArchiveConfig(
  env: NodeJS.ProcessEnv = process.env,
): JspaceArchiveConfig {
  const enabledFlag = env.KEEL_JSPACE_ARCHIVE_ENABLED?.trim().toLowerCase()
  const dirRaw = env.KEEL_JSPACE_ARCHIVE_DIR?.trim() ?? ''
  const enabled = (enabledFlag === '1' || enabledFlag === 'true') && dirRaw !== ''

  let projectMap: Record<string, string> = {}
  const mapRaw = env.KEEL_JSPACE_PROJECT_MAP_JSON?.trim()
  if (mapRaw !== undefined && mapRaw !== '') {
    try {
      const parsed: unknown = JSON.parse(mapRaw)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const cleanMap: Record<string, string> = {}
        for (const [key, val] of Object.entries(parsed)) {
          if (typeof val === 'string' && PROJECT_SLUG_RE.test(val.trim())) {
            cleanMap[key] = val.trim()
          }
        }
        projectMap = cleanMap
      }
    } catch {
      projectMap = {}
    }
  }

  return {
    enabled,
    workbenchDir: dirRaw === '' ? null : dirRaw,
    bin: env.KEEL_JSPACE_BIN?.trim() || 'jspace',
    projectMap,
    applyAfterStage: env.KEEL_JSPACE_ARCHIVE_APPLY === '1',
    maxRetries: 3,
    baseBackoffMs: 30_000,
  }
}

export function resolveMappedJspaceProject(
  config: JspaceArchiveConfig,
  repoId: string,
  remoteUrl: string,
): string | null {
  const raw = config.projectMap[repoId] ?? config.projectMap[remoteUrl]
  if (raw === undefined) return null
  return PROJECT_SLUG_RE.test(raw) ? raw : null
}

export function computeJspaceArchiveIdempotencyKey(entry: JspaceArchiveEntry): string {
  const sha = entry.commitSha ?? 'no-commit'
  return `keel-archive:${entry.taskId}:${entry.terminalStatus}:${sha}`
}

export function computeJspaceArchiveSlug(projectSlug: string, entry: JspaceArchiveEntry): string {
  const taskSlug = entry.taskId
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  const sha8 = (entry.commitSha ?? 'none').slice(0, 8).toLowerCase()
  return `projects/${projectSlug}/keel-archive/${taskSlug || 'task'}-${entry.terminalStatus.toLowerCase()}-${sha8}`
}

export function renderJspaceArchiveMarkdown(
  entry: JspaceArchiveEntry,
  projectSlug: string,
): string {
  const safeTitle = redactSecretsInText(entry.ticketTitle.trim())
  const safeRemote = redactSecretsInText(entry.remoteUrl.trim())
  const lines: string[] = [
    `# [${entry.terminalStatus}] ${safeTitle}`,
    '',
    `- **Project**: \`${projectSlug}\``,
    `- **Task ID**: \`${entry.taskId}\``,
    `- **Repo**: ${safeRemote}`,
    `- **Completed At**: \`${entry.completedAt}\``,
    `- **Commit SHA**: ${entry.commitSha !== null ? `\`${entry.commitSha}\`` : 'none'}`,
  ]
  if (entry.prUrl !== undefined && entry.prUrl !== null && entry.prUrl.trim() !== '') {
    lines.push(`- **PR**: ${redactSecretsInText(entry.prUrl.trim())}`)
  }
  if (
    entry.humanDecisionSummary !== undefined &&
    entry.humanDecisionSummary !== null &&
    entry.humanDecisionSummary.trim() !== ''
  ) {
    lines.push('', '## Human Decision', '', redactSecretsInText(entry.humanDecisionSummary.trim()))
  }
  if (entry.lessons !== undefined && entry.lessons.length > 0) {
    lines.push('', '## Reusable Lessons')
    for (const lesson of entry.lessons) {
      lines.push(`- ${redactSecretsInText(lesson.trim())}`)
    }
  }
  if (entry.evidenceRefs !== undefined && entry.evidenceRefs.length > 0) {
    lines.push('', '## Evidence Pointers')
    for (const ref of entry.evidenceRefs) {
      lines.push(`- \`${redactSecretsInText(ref.trim())}\``)
    }
  }
  lines.push('')
  return lines.join('\n')
}

const defaultExec: JspaceExecFn = async (bin, args) => {
  const res = await execFileAsync(bin, [...args], { encoding: 'utf8', timeout: 15_000 })
  return { stdout: res.stdout, stderr: res.stderr }
}

export interface JspaceOneWayArchiver {
  readonly archive: (entry: JspaceArchiveEntry) => Promise<JspaceArchiveOutcome>
  readonly inspectPending: () => readonly PendingJspaceArchiveState[]
}

export function createJspaceOneWayArchiver(options: {
  readonly config: JspaceArchiveConfig
  readonly execFn?: JspaceExecFn
  readonly nowMs?: () => number
}): JspaceOneWayArchiver {
  const { config } = options
  const execFn = options.execFn ?? defaultExec
  const nowMs = options.nowMs ?? Date.now
  const archivedKeys = new Set<string>()
  const retryState = new Map<string, PendingJspaceArchiveState>()

  return {
    inspectPending(): readonly PendingJspaceArchiveState[] {
      return [...retryState.values()]
    },

    async archive(entry: JspaceArchiveEntry): Promise<JspaceArchiveOutcome> {
      if (!config.enabled || config.workbenchDir === null) {
        return { status: 'disabled' }
      }
      const projectSlug = resolveMappedJspaceProject(config, entry.repoId, entry.remoteUrl)
      if (projectSlug === null) {
        return { status: 'unmapped_repo', repoId: entry.repoId }
      }

      const idempotencyKey = computeJspaceArchiveIdempotencyKey(entry)
      const slug = computeJspaceArchiveSlug(projectSlug, entry)
      if (archivedKeys.has(idempotencyKey)) {
        return { status: 'already_archived', idempotencyKey, slug }
      }

      const markdown = renderJspaceArchiveMarkdown(entry, projectSlug)
      const tmpDir = mkdtempSync(join(tmpdir(), 'keel-jspace-archive-'))
      const contentPath = join(tmpDir, 'entry.md')
      try {
        writeFileSync(contentPath, markdown, 'utf8')
        try {
          await execFn(config.bin, [
            'pending',
            'stage',
            '--dir',
            config.workbenchDir,
            '--content',
            contentPath,
            '--producer',
            'keel',
            '--intent',
            'create',
            '--origin',
            'tool_output',
            slug,
          ])
        } catch (stageError) {
          const msg = redactSecretsInText(
            stageError instanceof Error ? stageError.message : String(stageError),
          )
          // 目标 slug 已存在时视作幂等完成，绝不重复写入或阻断 Keel
          if (/already exists/i.test(msg)) {
            archivedKeys.add(idempotencyKey)
            retryState.delete(idempotencyKey)
            return { status: 'archived', idempotencyKey, slug, projectSlug, applied: false }
          }
          const prev = retryState.get(idempotencyKey)
          const attempts = (prev?.attempts ?? 0) + 1
          const exhausted = attempts >= config.maxRetries
          const nextRetryAt = exhausted
            ? null
            : new Date(nowMs() + config.baseBackoffMs * 2 ** (attempts - 1)).toISOString()
          retryState.set(idempotencyKey, {
            idempotencyKey,
            slug,
            attempts,
            nextRetryAt,
            lastError: msg,
          })
          return {
            status: exhausted ? 'failed' : 'pending_retry',
            idempotencyKey,
            slug,
            attempts,
            nextRetryAt,
            error: msg,
          }
        }

        let applied = false
        if (config.applyAfterStage) {
          try {
            await execFn(config.bin, ['pending', 'apply', '--dir', config.workbenchDir])
            applied = true
          } catch {
            // staged 信封已落盘，apply 失败留待后续重放，绝不阻断 Keel 主流程
            applied = false
          }
        }

        archivedKeys.add(idempotencyKey)
        retryState.delete(idempotencyKey)
        return { status: 'archived', idempotencyKey, slug, projectSlug, applied }
      } finally {
        rmSync(tmpDir, { recursive: true, force: true })
      }
    },
  }
}
