import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { err, makeError, ok, type Result } from '../contracts/errors.js'

const run = promisify(execFile)

export interface FileObservation {
  readonly path: string
  readonly digest: string
  readonly content: string
}

const MAX_FILE = 64 * 1024
const MAX_TOTAL = 256 * 1024
const MAX_FILES = 1000
const COMMIT_SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/
const SAFE_GIT_ARGS = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'] as const
const excluded = new Set(['node_modules', 'dist', 'coverage'])

export function safeSegment(segment: string): boolean {
  const lower = segment.toLowerCase()
  return (
    segment !== '' &&
    !segment.startsWith('.') &&
    !excluded.has(lower) &&
    !/^(?:env(?:\.|$)|credentials?(?:\.|$)|secrets?(?:\.|$))/.test(lower) &&
    !/\.(?:pem|key)$/.test(lower)
  )
}

export function safePath(value: string): boolean {
  return !value.startsWith('/') && !value.includes('\\') && value.split('/').every(safeSegment)
}

function gitEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_LITERAL_PATHSPECS: '1',
  }
}

async function gitBuffer(repo: string, args: readonly string[]): Promise<Buffer> {
  const result = await run('git', [...SAFE_GIT_ARGS, '-C', repo, ...args], {
    encoding: 'buffer',
    env: gitEnv(),
    maxBuffer: 64 * 1024 * 1024,
    timeout: 15_000,
  })
  return result.stdout
}

interface SnapshotEntry {
  readonly oid: string
  readonly size: number
}

async function loadSnapshotTree(
  repo: string,
  commit: string,
): Promise<Result<ReadonlyMap<string, SnapshotEntry>>> {
  if (!COMMIT_SHA.test(commit)) {
    return err(makeError('WORKSPACE_ERROR', '快照读取需要完整的 Git commit SHA'))
  }
  let raw: string
  try {
    const stdout = await gitBuffer(repo, ['ls-tree', '-r', '-z', '-l', '--full-tree', commit])
    raw = stdout.toString('utf8')
  } catch {
    return err(makeError('WORKSPACE_ERROR', '无法读取 Git 提交树快照'))
  }
  const entries = new Map<string, SnapshotEntry>()
  for (const record of raw.split('\0')) {
    if (record === '') continue
    const tab = record.indexOf('\t')
    if (tab === -1) continue
    const meta = record.slice(0, tab)
    const filePath = record.slice(tab + 1)
    const match = /^(\d{6}) (blob|tree|commit) ([a-f0-9]{40}(?:[a-f0-9]{24})?)\s+(\d+|-)$/.exec(
      meta,
    )
    if (match === null) continue
    const [, mode, type, oid, sizeText] = match
    if (oid === undefined || type !== 'blob' || (mode !== '100644' && mode !== '100755')) continue
    if (!safePath(filePath)) continue
    const size = Number(sizeText)
    if (!Number.isSafeInteger(size) || size < 0) continue
    entries.set(filePath, { oid, size })
  }
  return ok(entries)
}

/** 索引指定 commit 树中的安全普通文件，跳过符号链接、gitlink 与敏感目录。 */
export async function indexCommittedFiles(
  repo: string,
  commit: string,
): Promise<Result<readonly string[]>> {
  const tree = await loadSnapshotTree(repo, commit)
  if (!tree.ok) return tree
  const files = [...tree.value.keys()].sort()
  if (files.length > MAX_FILES) {
    return err(makeError('CONTEXT_BUDGET_EXCEEDED', '文件索引超过 1000 项'))
  }
  return ok(files)
}

/** 从指定 commit 的 Git 对象库只读读取受控文本文件。 */
export async function readCommittedFiles(
  repo: string,
  commit: string,
  paths: readonly string[],
): Promise<Result<readonly FileObservation[]>> {
  if (!COMMIT_SHA.test(commit)) {
    return err(makeError('WORKSPACE_ERROR', '快照读取需要完整的 Git commit SHA'))
  }
  if (paths.length > 8) return err(makeError('CONTEXT_BUDGET_EXCEEDED', '每次最多读取 8 个文件'))
  if (paths.some((value) => !safePath(value)))
    return err(makeError('PERMISSION_DENIED', '文件路径不允许读取'))
  const tree = await loadSnapshotTree(repo, commit)
  if (!tree.ok) return tree
  const observations: FileObservation[] = []
  let total = 0
  for (const relative of paths) {
    const entry = tree.value.get(relative)
    if (entry === undefined)
      return err(makeError('PERMISSION_DENIED', '只允许读取快照中的普通文件'))
    if (entry.size > MAX_FILE || total + entry.size > MAX_TOTAL)
      return err(makeError('CONTEXT_BUDGET_EXCEEDED', '文件内容超出大小限制'))
    let data: Buffer
    try {
      data = await gitBuffer(repo, ['cat-file', 'blob', entry.oid])
    } catch {
      return err(makeError('WORKSPACE_ERROR', '无法读取 Git 对象内容'))
    }
    if (data.length > MAX_FILE || total + data.length > MAX_TOTAL)
      return err(makeError('CONTEXT_BUDGET_EXCEEDED', '文件内容超出大小限制'))
    if (data.some((byte) => byte < 32 && byte !== 9 && byte !== 10 && byte !== 13))
      return err(makeError('PERMISSION_DENIED', '只允许读取 UTF-8 文本'))
    let content: string
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(data)
    } catch {
      return err(makeError('PERMISSION_DENIED', '只允许读取 UTF-8 文本'))
    }
    total += data.length
    observations.push({
      path: relative,
      digest: createHash('sha256').update(data).digest('hex'),
      content,
    })
  }
  return ok(observations)
}
