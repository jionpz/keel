/**
 * Git 原生纯机械合并证明与能力探测（Fact Plane）。
 *
 * 设计约束：
 * - 同时兼容 Git 2.34.1（Ubuntu 22.04 官方源，支持 `git merge -s ort` 但无 `merge-tree --write-tree`）
 *   与 Git 2.38+（支持 `merge-tree --write-tree`）。
 * - 证明只在受控临时目录中运行，通过 `GIT_ALTERNATE_OBJECT_DIRECTORIES` 只读源对象库，
 *   屏蔽不可信 repo/global/system 配置、hooks、merge driver、filter、replace refs 与外部凭据，
 *   绝不修改真实工作树、HEAD、refs 或对象库。
 * - 区分三态结果：`VERIFIED_PURE`（确认纯机械合并）、`VERIFIED_NOT_PURE`（确认树不一致或冲突合并）、
 *   `UNKNOWN`（工具不支持/缺对象/浅历史/超时/环境异常）。任何未知故障绝不伪报为 evil merge，也不得静默放行。
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const VALID_SHA = /^[a-f0-9]{40}$/
const DEFAULT_PROOF_TIMEOUT_MS = 15_000
const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024

export type MechanicalMergeProofMethod = 'merge_tree_write_tree' | 'isolated_ort_worktree'

export type MechanicalMergeProofUnknownCode =
  | 'GIT_CAPABILITY_UNSUPPORTED'
  | 'GIT_OBJECT_MISSING'
  | 'GIT_SHALLOW_UNSUPPORTED'
  | 'GIT_TIMEOUT'
  | 'GIT_EXEC_ERROR'
  | 'GIT_CONFIG_OR_OWNERSHIP_ERROR'
  | 'GIT_UNTRUSTED_ENVIRONMENT'

export type MechanicalMergeProofVerdict =
  | {
      readonly status: 'VERIFIED_PURE'
      readonly method: MechanicalMergeProofMethod
      readonly strategy: 'ort'
      readonly actualTreeSha: string
      readonly computedTreeSha: string
    }
  | {
      readonly status: 'VERIFIED_NOT_PURE'
      readonly reason: 'tree_mismatch' | 'conflict_merge'
      readonly method: MechanicalMergeProofMethod
      readonly strategy: 'ort'
      readonly actualTreeSha: string
      readonly computedTreeSha?: string
      readonly extraFiles: readonly string[]
      readonly detail: string
    }
  | {
      readonly status: 'UNKNOWN'
      readonly code: MechanicalMergeProofUnknownCode
      readonly method?: MechanicalMergeProofMethod
      readonly detail: string
      readonly retryable: boolean
    }

export interface ProveMechanicalMergeInput {
  readonly worktreePath: string
  readonly commitSha: string
  readonly firstParent: string
  readonly secondParent: string
  readonly gitBin?: string
  readonly mode?: 'auto' | MechanicalMergeProofMethod
  readonly timeoutMs?: number
  readonly pathEnv?: string
}

export interface ComputeIntegrationProofInput {
  readonly worktreePath: string
  readonly baseSha: string
  readonly headSha: string
  readonly gitBin?: string
  readonly mode?: 'auto' | MechanicalMergeProofMethod
  readonly timeoutMs?: number
  readonly pathEnv?: string
}

export type IntegrationProofVerdict =
  | {
      readonly status: 'CLEAN'
      readonly method: MechanicalMergeProofMethod
      readonly integrationTreeSha: string
    }
  | {
      readonly status: 'CONFLICT'
      readonly method: MechanicalMergeProofMethod
      readonly conflictFiles: readonly string[]
      readonly detail: string
    }
  | {
      readonly status: 'UNKNOWN'
      readonly code: MechanicalMergeProofUnknownCode
      readonly method?: MechanicalMergeProofMethod
      readonly detail: string
      readonly retryable: boolean
    }

export interface GitVersionInfo {
  readonly raw: string
  readonly major: number
  readonly minor: number
  readonly patch: number
}

export interface GitMergeProofCapability {
  readonly ready: boolean
  readonly gitBin: string
  readonly resolvedPath: string | null
  readonly versionText: string | null
  readonly version: GitVersionInfo | null
  readonly mergeTreeWriteTreeSupported: boolean
  readonly isolatedOrtSupported: boolean
  readonly preferredMethod: MechanicalMergeProofMethod | null
  readonly minimumRequiredVersion: string
  readonly fingerprint: string
  readonly probedAt: string
  readonly detail: string
}

interface ExecGitOutput {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly killed: boolean
  readonly timedOut: boolean
  readonly errorCode?: string
  readonly spawnErrorMessage?: string
}

interface FastCapabilityCacheEntry {
  readonly capability: GitMergeProofCapability
  readonly resolvedPath: string
  readonly dev: number
  readonly ino: number
  readonly mtimeMs: number
  readonly size: number
}

const capabilityCache = new Map<string, GitMergeProofCapability>()
const fastCapabilityCache = new Map<string, FastCapabilityCacheEntry>()

export function resetGitCapabilityCache(): void {
  capabilityCache.clear()
  fastCapabilityCache.clear()
}

function recordCapabilityCache(
  cacheKey: string,
  fastKey: string,
  cap: GitMergeProofCapability,
): void {
  capabilityCache.set(cacheKey, cap)
  if (cap.resolvedPath !== null) {
    try {
      const st = statSync(cap.resolvedPath)
      fastCapabilityCache.set(fastKey, {
        capability: cap,
        resolvedPath: cap.resolvedPath,
        dev: st.dev,
        ino: st.ino,
        mtimeMs: st.mtimeMs,
        size: st.size,
      })
    } catch {
      fastCapabilityCache.delete(fastKey)
    }
  }
}

export function parseGitVersion(raw: string): GitVersionInfo | null {
  const match = /\b(\d+)\.(\d+)(?:\.(\d+))?\b/.exec(raw)
  if (match === null) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3] ?? '0')
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null
  }
  return { raw: raw.trim(), major, minor, patch }
}

export function compareGitVersion(a: GitVersionInfo, b: readonly [number, number, number]): number {
  if (a.major !== b[0]) return a.major - b[0]
  if (a.minor !== b[1]) return a.minor - b[1]
  return a.patch - b[2]
}

function buildIsolatedBaseEnv(pathEnv?: string): NodeJS.ProcessEnv {
  return {
    PATH: pathEnv ?? process.env.PATH ?? '/usr/bin:/bin',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_ASKPASS: '/usr/bin/false',
    GIT_ASKPASS_REQUIRE: 'never',
    GIT_OPTIONAL_LOCKS: '0',
    LANG: 'C',
    LC_ALL: 'C',
  }
}

function runGitCapture(
  gitBin: string,
  args: readonly string[],
  options: {
    readonly env: NodeJS.ProcessEnv
    readonly cwd?: string
    readonly timeoutMs: number
  },
): Promise<ExecGitOutput> {
  return new Promise((resolve) => {
    execFile(
      gitBin,
      args,
      {
        cwd: options.cwd,
        env: options.env,
        encoding: 'utf8',
        maxBuffer: DEFAULT_MAX_BUFFER,
        timeout: options.timeoutMs,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({
            exitCode: 0,
            stdout: stdout ?? '',
            stderr: stderr ?? '',
            killed: false,
            timedOut: false,
          })
          return
        }
        const errObj = error as NodeJS.ErrnoException & {
          readonly code?: string | number
          readonly killed?: boolean
          readonly signal?: string | null
        }
        const killed = errObj.killed === true
        const timedOut =
          errObj.code === 'ETIMEDOUT' ||
          (killed && (errObj.signal === 'SIGTERM' || errObj.signal === 'SIGKILL'))
        const exitCode = typeof errObj.code === 'number' ? errObj.code : 128
        const errorCode = typeof errObj.code === 'string' ? errObj.code : undefined
        resolve({
          exitCode,
          stdout: stdout ?? '',
          stderr: stderr ?? '',
          killed,
          timedOut,
          ...(errorCode === undefined ? {} : { errorCode }),
          spawnErrorMessage: errObj.message,
        })
      },
    )
  })
}

function classifyGitError(
  output: ExecGitOutput,
  fallbackDetail: string,
  method?: MechanicalMergeProofMethod,
): Extract<MechanicalMergeProofVerdict, { readonly status: 'UNKNOWN' }> {
  const combined = `${output.stderr}\n${output.stdout}\n${output.spawnErrorMessage ?? ''}`.trim()
  const detail = combined === '' ? fallbackDetail : `${fallbackDetail}：${combined.slice(0, 600)}`

  if (output.timedOut || output.killed) {
    return {
      status: 'UNKNOWN',
      code: 'GIT_TIMEOUT',
      ...(method === undefined ? {} : { method }),
      detail,
      retryable: true,
    }
  }
  if (output.errorCode === 'ENOENT') {
    return {
      status: 'UNKNOWN',
      code: 'GIT_CAPABILITY_UNSUPPORTED',
      ...(method === undefined ? {} : { method }),
      detail,
      retryable: false,
    }
  }
  if (/dubious ownership|safe\.directory/i.test(combined)) {
    return {
      status: 'UNKNOWN',
      code: 'GIT_CONFIG_OR_OWNERSHIP_ERROR',
      ...(method === undefined ? {} : { method }),
      detail,
      retryable: false,
    }
  }
  if (
    /unknown option|unknown subcommand|unknown rev --write-tree|usage:\s*git merge-tree/i.test(
      combined,
    ) ||
    output.exitCode === 129
  ) {
    return {
      status: 'UNKNOWN',
      code: 'GIT_CAPABILITY_UNSUPPORTED',
      ...(method === undefined ? {} : { method }),
      detail,
      retryable: false,
    }
  }
  if (/unrelated histories|shallow/i.test(combined)) {
    return {
      status: 'UNKNOWN',
      code: 'GIT_SHALLOW_UNSUPPORTED',
      ...(method === undefined ? {} : { method }),
      detail,
      retryable: false,
    }
  }
  if (
    /bad object|not a valid object|missing|does not exist|bad revision|ambiguous argument|needed a single revision/i.test(
      combined,
    )
  ) {
    return {
      status: 'UNKNOWN',
      code: 'GIT_OBJECT_MISSING',
      ...(method === undefined ? {} : { method }),
      detail,
      retryable: false,
    }
  }
  return {
    status: 'UNKNOWN',
    code: 'GIT_EXEC_ERROR',
    ...(method === undefined ? {} : { method }),
    detail,
    retryable: true,
  }
}

async function createIsolatedProofEnvironment(input: {
  readonly objectsDir: string
  readonly shallowPath: string | null
}): Promise<{
  readonly rootDir: string
  readonly gitDir: string
  readonly env: NodeJS.ProcessEnv
}> {
  const rootDir = await mkdtemp(join(tmpdir(), 'keel-merge-proof-'))
  const gitDir = join(rootDir, 'git')
  const workDir = join(rootDir, 'work')
  const homeDir = join(rootDir, 'home')
  const indexFile = join(rootDir, 'index')

  await Promise.all([
    mkdir(join(gitDir, 'objects'), { recursive: true }),
    mkdir(join(gitDir, 'refs'), { recursive: true }),
    mkdir(workDir, { recursive: true }),
    mkdir(homeDir, { recursive: true }),
  ])
  await Promise.all([
    writeFile(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n'),
    writeFile(
      join(gitDir, 'config'),
      [
        '[core]',
        '\trepositoryformatversion = 0',
        '\tfilemode = true',
        '\tbare = false',
        '\thooksPath = /dev/null',
        '\tfsmonitor = false',
        '\tautocrlf = false',
        '\tattributesFile = /dev/null',
        '[rerere]',
        '\tenabled = false',
        '[merge]',
        '\trenormalize = false',
        '\tconflictStyle = merge',
        '[submodule]',
        '\trecurse = false',
        '[gc]',
        '\tauto = 0',
        '[commit]',
        '\tgpgsign = false',
        '[protocol "file"]',
        '\tallow = never',
        '',
      ].join('\n'),
    ),
  ])

  if (input.shallowPath !== null && existsSync(input.shallowPath)) {
    await copyFile(input.shallowPath, join(gitDir, 'shallow'))
  }

  const env: NodeJS.ProcessEnv = {
    ...buildIsolatedBaseEnv(),
    HOME: homeDir,
    GIT_DIR: gitDir,
    GIT_WORK_TREE: workDir,
    GIT_INDEX_FILE: indexFile,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: input.objectsDir,
    GIT_AUTHOR_NAME: 'Keel Proof',
    GIT_AUTHOR_EMAIL: 'keel-proof@invalid',
    GIT_COMMITTER_NAME: 'Keel Proof',
    GIT_COMMITTER_EMAIL: 'keel-proof@invalid',
  }

  return { rootDir, gitDir, env }
}

const BUILTIN_MERGE_DRIVERS = new Set(['text', 'binary', 'union'])

function gitAttrPatternToRegex(pattern: string): RegExp {
  let out = '^'
  let i = 0
  while (i < pattern.length) {
    const ch = pattern[i] ?? ''
    if (ch === '*' && pattern[i + 1] === '*') {
      if (pattern[i + 2] === '/') {
        out += '(?:.*/)?'
        i += 3
        continue
      }
      out += '.*'
      i += 2
      continue
    }
    if (ch === '*') {
      out += '[^/]*'
    } else if (ch === '?') {
      out += '[^/]'
    } else if ('\\.^$+{}()|[]'.includes(ch)) {
      out += `\\${ch}`
    } else {
      out += ch
    }
    i += 1
  }
  out += '$'
  return new RegExp(out)
}

function matchesGitAttrRule(attrDirPrefix: string, pattern: string, filePath: string): boolean {
  if (attrDirPrefix !== '' && !filePath.startsWith(`${attrDirPrefix}/`)) {
    return false
  }
  const relPath = attrDirPrefix === '' ? filePath : filePath.slice(attrDirPrefix.length + 1)
  const normalizedPattern = pattern.startsWith('/') ? pattern.slice(1) : pattern
  if (normalizedPattern === '') return false
  const regex = gitAttrPatternToRegex(normalizedPattern)
  if (normalizedPattern.includes('/')) {
    return regex.test(relPath)
  }
  const baseName = relPath.split('/').at(-1) ?? relPath
  return regex.test(baseName)
}

function candidateGitAttributesPaths(files: readonly string[]): readonly string[] {
  const candidates = new Set<string>(['.gitattributes'])
  for (const file of files) {
    const parts = file.split('/')
    for (let i = 1; i < parts.length; i += 1) {
      candidates.add(`${parts.slice(0, i).join('/')}/.gitattributes`)
    }
  }
  return [...candidates]
}

/**
 * 仅在计算树与实际提交树不一致时，检查差异文件本身是否命中所在目录链 `.gitattributes` 中的自定义 merge/filter 驱动。
 * 这样既避免在正常纯合并上全库扫描 `.gitattributes`，也不会被无关目录的 `filter=lfs` 掩盖对敏感路径（如 `.github/workflows/ci.yml`）的篡改。
 */
async function extraFilesAffectedByCustomAttributes(
  gitBin: string,
  env: NodeJS.ProcessEnv,
  parentShas: readonly [string, string],
  extraFiles: readonly string[],
  timeoutMs: number,
): Promise<readonly string[]> {
  if (extraFiles.length === 0) return []
  const candidateAttrs = candidateGitAttributesPaths(extraFiles)
  const checkedBlobs = new Set<string>()
  const affected = new Set<string>()

  for (const parentSha of parentShas) {
    const listed = await runGitCapture(
      gitBin,
      ['ls-tree', '-z', '--full-tree', parentSha, ...candidateAttrs],
      { env, timeoutMs },
    )
    if (listed.exitCode !== 0) continue
    const entries = listed.stdout.split('\0').filter((item) => item !== '')
    for (const entry of entries) {
      const tabIdx = entry.indexOf('\t')
      if (tabIdx <= 0) continue
      const meta = entry.slice(0, tabIdx)
      const attrPath = entry.slice(tabIdx + 1)
      const parts = meta.split(/\s+/)
      const blobSha = parts[2]
      if (blobSha === undefined || !VALID_SHA.test(blobSha)) continue
      const cacheKey = `${attrPath}:${blobSha}`
      if (checkedBlobs.has(cacheKey)) continue
      checkedBlobs.add(cacheKey)

      const content = await runGitCapture(gitBin, ['cat-file', '-p', blobSha], { env, timeoutMs })
      if (content.exitCode !== 0) continue
      const slashIdx = attrPath.lastIndexOf('/')
      const attrDirPrefix = slashIdx > 0 ? attrPath.slice(0, slashIdx) : ''

      for (const rawLine of content.stdout.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (line === '' || line.startsWith('#')) continue
        const split = line.split(/\s+/)
        const pattern = split[0]
        if (pattern === undefined || pattern === '') continue
        const tokens = split.slice(1)
        const hasCustomDriver = tokens.some((token) => {
          if (token.startsWith('merge=')) {
            const driver = token.slice('merge='.length).trim()
            return driver !== '' && !BUILTIN_MERGE_DRIVERS.has(driver)
          }
          if (token.startsWith('filter=')) {
            const filterName = token.slice('filter='.length).trim()
            return filterName !== ''
          }
          return false
        })
        if (!hasCustomDriver) continue
        for (const extraFile of extraFiles) {
          if (matchesGitAttrRule(attrDirPrefix, pattern, extraFile)) {
            affected.add(extraFile)
          }
        }
      }
    }
  }
  return [...affected].sort()
}

async function diffTreeNames(
  gitBin: string,
  env: NodeJS.ProcessEnv,
  fromTree: string,
  toTree: string,
  timeoutMs: number,
): Promise<readonly string[]> {
  const res = await runGitCapture(
    gitBin,
    ['diff-tree', '-r', '--name-only', '-z', '--no-renames', fromTree, toTree],
    { env, timeoutMs },
  )
  if (res.exitCode !== 0) return []
  return [...new Set(res.stdout.split('\0'))].filter((item) => item !== '').sort()
}

function parseMergeTreeConflictFiles(stdout: string): readonly string[] {
  const files = new Set<string>()
  const lines = stdout.split(/\r?\n/)
  // merge-tree --write-tree 冲突输出格式：第一行为 tree SHA，随后为 `<mode> <oid> <stage>\t<path>`，直到空行
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (line === '') break
    const tabIdx = line.indexOf('\t')
    if (tabIdx > 0) {
      const filePath = line.slice(tabIdx + 1).trim()
      if (filePath !== '') files.add(filePath)
    }
  }
  return [...files].sort()
}

function parseUnmergedIndexFiles(stdout: string): readonly string[] {
  const files = new Set<string>()
  for (const entry of stdout.split('\0')) {
    if (entry === '') continue
    const tabIdx = entry.indexOf('\t')
    if (tabIdx > 0) {
      const filePath = entry.slice(tabIdx + 1).trim()
      if (filePath !== '') files.add(filePath)
    }
  }
  return [...files].sort()
}

async function proveWithMergeTreeWriteTree(input: {
  readonly gitBin: string
  readonly env: NodeJS.ProcessEnv
  readonly firstParent: string
  readonly secondParent: string
  readonly actualTreeSha: string | null
  readonly timeoutMs: number
}): Promise<{ readonly unsupported?: boolean; readonly verdict: MechanicalMergeProofVerdict }> {
  const res = await runGitCapture(
    input.gitBin,
    ['merge-tree', '--write-tree', input.firstParent, input.secondParent],
    { env: input.env, timeoutMs: input.timeoutMs },
  )
  const firstLine = (res.stdout.split(/\r?\n/)[0] ?? '').trim()

  if (res.exitCode === 0 && VALID_SHA.test(firstLine)) {
    if (input.actualTreeSha === null || firstLine === input.actualTreeSha) {
      return {
        verdict: {
          status: 'VERIFIED_PURE',
          method: 'merge_tree_write_tree',
          strategy: 'ort',
          actualTreeSha: input.actualTreeSha ?? firstLine,
          computedTreeSha: firstLine,
        },
      }
    }
    const extraFiles = await diffTreeNames(
      input.gitBin,
      input.env,
      firstLine,
      input.actualTreeSha,
      input.timeoutMs,
    )
    const affectedByAttrs = await extraFilesAffectedByCustomAttributes(
      input.gitBin,
      input.env,
      [input.firstParent, input.secondParent],
      extraFiles,
      input.timeoutMs,
    )
    if (affectedByAttrs.length > 0) {
      return {
        verdict: {
          status: 'UNKNOWN',
          code: 'GIT_CAPABILITY_UNSUPPORTED',
          method: 'merge_tree_write_tree',
          detail: `差异文件 [${affectedByAttrs.join(', ')}] 命中 .gitattributes 自定义 merge/filter 驱动，隔离证明环境不执行外部驱动`,
          retryable: false,
        },
      }
    }
    return {
      verdict: {
        status: 'VERIFIED_NOT_PURE',
        reason: 'tree_mismatch',
        method: 'merge_tree_write_tree',
        strategy: 'ort',
        actualTreeSha: input.actualTreeSha,
        computedTreeSha: firstLine,
        extraFiles,
        detail: `合并提交实际树 ${input.actualTreeSha.slice(0, 7)} 与纯机械 ort 合并树 ${firstLine.slice(0, 7)} 不一致`,
      },
    }
  }

  if (res.exitCode === 1 && VALID_SHA.test(firstLine)) {
    const conflictFiles = parseMergeTreeConflictFiles(res.stdout)
    if (conflictFiles.length > 0 || /\bCONFLICT\b/.test(res.stdout)) {
      return {
        verdict: {
          status: 'VERIFIED_NOT_PURE',
          reason: 'conflict_merge',
          method: 'merge_tree_write_tree',
          strategy: 'ort',
          actualTreeSha: input.actualTreeSha ?? firstLine,
          computedTreeSha: firstLine,
          extraFiles: conflictFiles,
          detail: `纯机械合并存在冲突（${conflictFiles.length} 个文件）`,
        },
      }
    }
  }

  const classified = classifyGitError(
    res,
    'git merge-tree --write-tree 失败',
    'merge_tree_write_tree',
  )
  return {
    unsupported: classified.code === 'GIT_CAPABILITY_UNSUPPORTED',
    verdict: classified,
  }
}

async function proveWithIsolatedOrtWorktree(input: {
  readonly gitBin: string
  readonly env: NodeJS.ProcessEnv
  readonly firstParent: string
  readonly secondParent: string
  readonly actualTreeSha: string | null
  readonly timeoutMs: number
}): Promise<MechanicalMergeProofVerdict> {
  const initHead = await runGitCapture(
    input.gitBin,
    ['update-ref', '--no-deref', 'HEAD', input.firstParent],
    { env: input.env, timeoutMs: input.timeoutMs },
  )
  if (initHead.exitCode !== 0) {
    return classifyGitError(initHead, '初始化隔离证明 HEAD 失败', 'isolated_ort_worktree')
  }

  const readTree = await runGitCapture(
    input.gitBin,
    ['read-tree', '--reset', '-u', input.firstParent],
    { env: input.env, timeoutMs: input.timeoutMs },
  )
  if (readTree.exitCode !== 0) {
    return classifyGitError(readTree, '检出隔离证明工作树失败', 'isolated_ort_worktree')
  }

  const merged = await runGitCapture(
    input.gitBin,
    ['merge', '-s', 'ort', '--no-commit', '--no-ff', input.secondParent],
    { env: input.env, timeoutMs: input.timeoutMs },
  )

  if (merged.exitCode === 0) {
    const written = await runGitCapture(input.gitBin, ['write-tree'], {
      env: input.env,
      timeoutMs: input.timeoutMs,
    })
    if (written.exitCode !== 0) {
      return classifyGitError(written, '写入隔离证明树失败', 'isolated_ort_worktree')
    }
    const computedTreeSha = written.stdout.trim()
    if (!VALID_SHA.test(computedTreeSha)) {
      return {
        status: 'UNKNOWN',
        code: 'GIT_EXEC_ERROR',
        method: 'isolated_ort_worktree',
        detail: `git write-tree 返回无效树 SHA：${computedTreeSha}`,
        retryable: true,
      }
    }
    if (input.actualTreeSha === null || computedTreeSha === input.actualTreeSha) {
      return {
        status: 'VERIFIED_PURE',
        method: 'isolated_ort_worktree',
        strategy: 'ort',
        actualTreeSha: input.actualTreeSha ?? computedTreeSha,
        computedTreeSha,
      }
    }
    const extraFiles = await diffTreeNames(
      input.gitBin,
      input.env,
      computedTreeSha,
      input.actualTreeSha,
      input.timeoutMs,
    )
    const affectedByAttrs = await extraFilesAffectedByCustomAttributes(
      input.gitBin,
      input.env,
      [input.firstParent, input.secondParent],
      extraFiles,
      input.timeoutMs,
    )
    if (affectedByAttrs.length > 0) {
      return {
        status: 'UNKNOWN',
        code: 'GIT_CAPABILITY_UNSUPPORTED',
        method: 'isolated_ort_worktree',
        detail: `差异文件 [${affectedByAttrs.join(', ')}] 命中 .gitattributes 自定义 merge/filter 驱动，隔离证明环境不执行外部驱动`,
        retryable: false,
      }
    }
    return {
      status: 'VERIFIED_NOT_PURE',
      reason: 'tree_mismatch',
      method: 'isolated_ort_worktree',
      strategy: 'ort',
      actualTreeSha: input.actualTreeSha,
      computedTreeSha,
      extraFiles,
      detail: `合并提交实际树 ${input.actualTreeSha.slice(0, 7)} 与纯机械 ort 合并树 ${computedTreeSha.slice(0, 7)} 不一致`,
    }
  }

  if (merged.exitCode === 1) {
    const unmerged = await runGitCapture(input.gitBin, ['ls-files', '-u', '-z'], {
      env: input.env,
      timeoutMs: input.timeoutMs,
    })
    if (unmerged.exitCode === 0) {
      const conflictFiles = parseUnmergedIndexFiles(unmerged.stdout)
      if (conflictFiles.length > 0) {
        return {
          status: 'VERIFIED_NOT_PURE',
          reason: 'conflict_merge',
          method: 'isolated_ort_worktree',
          strategy: 'ort',
          actualTreeSha: input.actualTreeSha ?? input.firstParent,
          extraFiles: conflictFiles,
          detail: `纯机械合并存在冲突（${conflictFiles.length} 个文件）`,
        }
      }
    }
  }

  return classifyGitError(merged, '执行 git merge -s ort 证明失败', 'isolated_ort_worktree')
}

async function verifyParentCommitsExist(input: {
  readonly gitBin: string
  readonly env: NodeJS.ProcessEnv
  readonly shallowPath: string | null
  readonly parentShas: readonly string[]
  readonly timeoutMs: number
}): Promise<Extract<MechanicalMergeProofVerdict, { readonly status: 'UNKNOWN' }> | null> {
  for (const parentSha of input.parentShas) {
    const verifyParent = await runGitCapture(
      input.gitBin,
      ['rev-parse', '--verify', `${parentSha}^{commit}`],
      { env: input.env, timeoutMs: input.timeoutMs },
    )
    if (verifyParent.exitCode !== 0) {
      const err = classifyGitError(verifyParent, `父提交 ${parentSha.slice(0, 7)} 在对象库中不可用`)
      if (input.shallowPath !== null && err.code === 'GIT_OBJECT_MISSING') {
        return {
          status: 'UNKNOWN',
          code: 'GIT_SHALLOW_UNSUPPORTED',
          detail: `浅历史仓库缺少父提交 ${parentSha.slice(0, 7)}，无法证明纯机械合并`,
          retryable: false,
        }
      }
      return err
    }
  }
  return null
}

async function runOrtProofStrategy(input: {
  readonly gitBin: string
  readonly env: NodeJS.ProcessEnv
  readonly baseEnv: NodeJS.ProcessEnv
  readonly firstParent: string
  readonly secondParent: string
  readonly actualTreeSha: string | null
  readonly mode: 'auto' | MechanicalMergeProofMethod
  readonly timeoutMs: number
}): Promise<MechanicalMergeProofVerdict> {
  if (input.mode === 'merge_tree_write_tree' || input.mode === 'auto') {
    const shouldTryMergeTree =
      input.mode === 'merge_tree_write_tree' ||
      (await isMergeTreeWriteTreeLikelySupported(input.gitBin, input.baseEnv, input.timeoutMs))
    if (shouldTryMergeTree) {
      const mergeTreeAttempt = await proveWithMergeTreeWriteTree({
        gitBin: input.gitBin,
        env: input.env,
        firstParent: input.firstParent,
        secondParent: input.secondParent,
        actualTreeSha: input.actualTreeSha,
        timeoutMs: input.timeoutMs,
      })
      if (input.mode === 'merge_tree_write_tree' || mergeTreeAttempt.unsupported !== true) {
        return mergeTreeAttempt.verdict
      }
    }
  }

  return await proveWithIsolatedOrtWorktree({
    gitBin: input.gitBin,
    env: input.env,
    firstParent: input.firstParent,
    secondParent: input.secondParent,
    actualTreeSha: input.actualTreeSha,
    timeoutMs: input.timeoutMs,
  })
}

async function resolveWorktreeGitPaths(input: {
  readonly gitBin: string
  readonly worktreePath: string
  readonly env: NodeJS.ProcessEnv
  readonly timeoutMs: number
}): Promise<
  | { readonly ok: true; readonly objectsDir: string; readonly shallowPath: string | null }
  | {
      readonly ok: false
      readonly verdict: Extract<MechanicalMergeProofVerdict, { readonly status: 'UNKNOWN' }>
    }
> {
  const safeArgs = [
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.hooksPath=/dev/null',
    '-C',
    input.worktreePath,
  ]
  const objectsRes = await runGitCapture(
    input.gitBin,
    [...safeArgs, 'rev-parse', '--path-format=absolute', '--git-path', 'objects'],
    { env: input.env, timeoutMs: input.timeoutMs },
  )
  if (objectsRes.exitCode !== 0) {
    return {
      ok: false,
      verdict: classifyGitError(objectsRes, '解析工作区 Git 对象库路径失败'),
    }
  }
  const objectsDir = objectsRes.stdout.trim()
  if (objectsDir === '' || !existsSync(objectsDir)) {
    return {
      ok: false,
      verdict: {
        status: 'UNKNOWN',
        code: 'GIT_EXEC_ERROR',
        detail: `工作区 Git 对象库目录不存在：${objectsDir}`,
        retryable: false,
      },
    }
  }

  const shallowRes = await runGitCapture(
    input.gitBin,
    [...safeArgs, 'rev-parse', '--path-format=absolute', '--git-path', 'shallow'],
    { env: input.env, timeoutMs: input.timeoutMs },
  )
  const shallowCandidate = shallowRes.exitCode === 0 ? shallowRes.stdout.trim() : ''
  const shallowPath =
    shallowCandidate !== '' && existsSync(shallowCandidate) ? shallowCandidate : null

  return { ok: true, objectsDir, shallowPath }
}

/**
 * 在隔离临时环境中使用只读对象库证明双父提交是否为纯机械 ort 合并。
 */
export async function proveMechanicalMerge(
  input: ProveMechanicalMergeInput,
): Promise<MechanicalMergeProofVerdict> {
  if (
    !VALID_SHA.test(input.commitSha) ||
    !VALID_SHA.test(input.firstParent) ||
    !VALID_SHA.test(input.secondParent)
  ) {
    return {
      status: 'UNKNOWN',
      code: 'GIT_OBJECT_MISSING',
      detail: '合并证明要求完整 40 位 commit/parent SHA',
      retryable: false,
    }
  }

  const gitBin = input.gitBin ?? 'git'
  const timeoutMs = input.timeoutMs ?? DEFAULT_PROOF_TIMEOUT_MS
  const baseEnv = buildIsolatedBaseEnv(input.pathEnv)

  const paths = await resolveWorktreeGitPaths({
    gitBin,
    worktreePath: input.worktreePath,
    env: baseEnv,
    timeoutMs,
  })
  if (!paths.ok) return paths.verdict

  const isolated = await createIsolatedProofEnvironment({
    objectsDir: paths.objectsDir,
    shallowPath: paths.shallowPath,
  })
  const env: NodeJS.ProcessEnv = {
    ...isolated.env,
    PATH: baseEnv.PATH,
  }

  try {
    const commitMeta = await runGitCapture(
      gitBin,
      ['show', '-s', '--format=%T%x01%P', input.commitSha],
      { env, timeoutMs },
    )
    if (commitMeta.exitCode !== 0) {
      return classifyGitError(commitMeta, `读取合并提交 ${input.commitSha.slice(0, 7)} 元数据失败`)
    }
    const [rawTree = '', rawParents = ''] = commitMeta.stdout.replace(/\r?\n$/, '').split('\x01')
    const actualTreeSha = rawTree.trim()
    const parents = rawParents
      .split(/\s+/)
      .map((item) => item.trim())
      .filter((item) => item !== '')
    if (!VALID_SHA.test(actualTreeSha)) {
      return {
        status: 'UNKNOWN',
        code: 'GIT_OBJECT_MISSING',
        detail: `提交 ${input.commitSha.slice(0, 7)} 缺少有效 tree SHA`,
        retryable: false,
      }
    }
    if (paths.shallowPath !== null && parents.length === 0) {
      return {
        status: 'UNKNOWN',
        code: 'GIT_SHALLOW_UNSUPPORTED',
        detail: `提交 ${input.commitSha.slice(0, 7)} 处于浅克隆边界，父提交历史已被截断`,
        retryable: false,
      }
    }
    if (
      parents.length !== 2 ||
      parents[0] !== input.firstParent ||
      parents[1] !== input.secondParent
    ) {
      return {
        status: 'UNKNOWN',
        code: 'GIT_EXEC_ERROR',
        detail: `提交 ${input.commitSha.slice(0, 7)} 的父提交拓扑 [${parents.join(', ')}] 与预期 [${input.firstParent}, ${input.secondParent}] 不一致`,
        retryable: false,
      }
    }

    const parentErr = await verifyParentCommitsExist({
      gitBin,
      env,
      shallowPath: paths.shallowPath,
      parentShas: [input.firstParent, input.secondParent],
      timeoutMs,
    })
    if (parentErr !== null) return parentErr

    return await runOrtProofStrategy({
      gitBin,
      env,
      baseEnv,
      firstParent: input.firstParent,
      secondParent: input.secondParent,
      actualTreeSha,
      mode: input.mode ?? 'auto',
      timeoutMs,
    })
  } finally {
    await rm(isolated.rootDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

/**
 * 在隔离临时环境中使用只读对象库计算 `(baseSha, headSha)` 的预期集成树 SHA，
 * 用于合并队列并发冲突探测与目标 base SHA 集成证据绑定；绝不触碰真实工作区。
 */
export async function computeIntegrationProof(
  input: ComputeIntegrationProofInput,
): Promise<IntegrationProofVerdict> {
  if (!VALID_SHA.test(input.baseSha) || !VALID_SHA.test(input.headSha)) {
    return {
      status: 'UNKNOWN',
      code: 'GIT_OBJECT_MISSING',
      detail: '集成树计算要求完整 40 位 base/head commit SHA',
      retryable: false,
    }
  }

  const gitBin = input.gitBin ?? 'git'
  const timeoutMs = input.timeoutMs ?? DEFAULT_PROOF_TIMEOUT_MS
  const baseEnv = buildIsolatedBaseEnv(input.pathEnv)

  const paths = await resolveWorktreeGitPaths({
    gitBin,
    worktreePath: input.worktreePath,
    env: baseEnv,
    timeoutMs,
  })
  if (!paths.ok) return paths.verdict

  const isolated = await createIsolatedProofEnvironment({
    objectsDir: paths.objectsDir,
    shallowPath: paths.shallowPath,
  })
  const env: NodeJS.ProcessEnv = {
    ...isolated.env,
    PATH: baseEnv.PATH,
  }

  try {
    const parentErr = await verifyParentCommitsExist({
      gitBin,
      env,
      shallowPath: paths.shallowPath,
      parentShas: [input.baseSha, input.headSha],
      timeoutMs,
    })
    if (parentErr !== null) return parentErr

    const verdict = await runOrtProofStrategy({
      gitBin,
      env,
      baseEnv,
      firstParent: input.baseSha,
      secondParent: input.headSha,
      actualTreeSha: null,
      mode: input.mode ?? 'auto',
      timeoutMs,
    })

    if (verdict.status === 'VERIFIED_PURE') {
      return {
        status: 'CLEAN',
        method: verdict.method,
        integrationTreeSha: verdict.computedTreeSha,
      }
    }
    if (verdict.status === 'VERIFIED_NOT_PURE') {
      return {
        status: 'CONFLICT',
        method: verdict.method,
        conflictFiles: verdict.extraFiles,
        detail: verdict.detail,
      }
    }
    return verdict
  } finally {
    await rm(isolated.rootDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function isMergeTreeWriteTreeLikelySupported(
  gitBin: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<boolean> {
  const versionOut = await runGitCapture(gitBin, ['--version'], { env, timeoutMs })
  if (versionOut.exitCode !== 0) return false
  const parsed = parseGitVersion(versionOut.stdout)
  if (parsed === null) return false
  return compareGitVersion(parsed, [2, 38, 0]) >= 0
}

async function resolveExecutableRealPath(
  gitBin: string,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  if (gitBin.includes('/')) {
    try {
      return await realpath(gitBin)
    } catch {
      return null
    }
  }
  const whichCmd = process.platform === 'win32' ? 'where' : 'which'
  const located = await new Promise<string | null>((resolve) => {
    execFile(whichCmd, [gitBin], { env, encoding: 'utf8', timeout: 5_000 }, (err, stdout) => {
      if (err !== null) {
        resolve(null)
        return
      }
      const first = stdout.trim().split(/\r?\n/)[0]?.trim() ?? ''
      resolve(first === '' ? null : first)
    })
  })
  if (located === null) return null
  try {
    return await realpath(located)
  } catch {
    return located
  }
}

/**
 * 在隔离临时夹具中实测当前运行 Git 二进制的机械合并证明能力（覆盖 Git 2.34.1 与 2.38+）。
 * 按 gitBin + resolvedPath + versionText + PATH 缓存，环境改变时自动失效。
 */
export async function probeGitMergeProofCapability(opts?: {
  readonly gitBin?: string
  readonly env?: NodeJS.ProcessEnv
  readonly forceRefresh?: boolean
  readonly timeoutMs?: number
}): Promise<GitMergeProofCapability> {
  const gitBin = opts?.gitBin ?? 'git'
  const pathEnv = opts?.env?.PATH ?? process.env.PATH ?? '/usr/bin:/bin'
  const fastKey = JSON.stringify({ gitBin, pathEnv })
  if (opts?.forceRefresh !== true) {
    const fast = fastCapabilityCache.get(fastKey)
    if (fast !== undefined) {
      try {
        const st = statSync(fast.resolvedPath)
        if (
          st.dev === fast.dev &&
          st.ino === fast.ino &&
          st.mtimeMs === fast.mtimeMs &&
          st.size === fast.size
        ) {
          return fast.capability
        }
      } catch {
        // 文件被移动/删除则穿透重新探测
      }
      fastCapabilityCache.delete(fastKey)
    }
  }

  const baseEnv = buildIsolatedBaseEnv(pathEnv)
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_PROOF_TIMEOUT_MS
  const probedAt = new Date().toISOString()

  const versionRes = await runGitCapture(gitBin, ['--version'], { env: baseEnv, timeoutMs })
  const versionText = versionRes.exitCode === 0 ? versionOutText(versionRes.stdout) : null
  const version = versionText === null ? null : parseGitVersion(versionText)
  const resolvedPath = await resolveExecutableRealPath(gitBin, baseEnv)

  const cacheKey = JSON.stringify({ gitBin, resolvedPath, versionText, pathEnv })
  if (opts?.forceRefresh !== true) {
    const cached = capabilityCache.get(cacheKey)
    if (cached !== undefined) {
      recordCapabilityCache(cacheKey, fastKey, cached)
      return cached
    }
  }

  if (versionRes.exitCode !== 0 || version === null) {
    const detail =
      versionRes.errorCode === 'ENOENT'
        ? `PATH 中未找到可执行 git 二进制（${gitBin}）`
        : `git --version 失败：${(versionRes.stderr || versionRes.spawnErrorMessage || '').trim()}`
    const cap = buildCapabilityReport({
      ready: false,
      gitBin,
      resolvedPath,
      versionText,
      version,
      mergeTreeWriteTreeSupported: false,
      isolatedOrtSupported: false,
      preferredMethod: null,
      probedAt,
      detail,
    })
    recordCapabilityCache(cacheKey, fastKey, cap)
    return cap
  }

  const fixtureRoot = await mkdtemp(join(tmpdir(), 'keel-git-cap-'))
  try {
    const repoDir = join(fixtureRoot, 'repo')
    await mkdir(repoDir, { recursive: true })
    const fixtureEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      HOME: fixtureRoot,
      GIT_AUTHOR_NAME: 'Keel Probe',
      GIT_AUTHOR_EMAIL: 'keel-probe@invalid',
      GIT_COMMITTER_NAME: 'Keel Probe',
      GIT_COMMITTER_EMAIL: 'keel-probe@invalid',
    }
    const runFixture = (args: readonly string[]) =>
      runGitCapture(gitBin, ['-C', repoDir, ...args], { env: fixtureEnv, timeoutMs })

    if ((await runFixture(['init', '-b', 'main'])).exitCode !== 0) {
      // 兼容不支持 init -b 的更旧环境
      await runFixture(['init'])
      await runFixture(['symbolic-ref', 'HEAD', 'refs/heads/main'])
    }
    await writeFile(join(repoDir, 'a.txt'), 'base-a\n')
    await writeFile(join(repoDir, 'b.txt'), 'base-b\n')
    await runFixture(['add', '.'])
    await runFixture(['commit', '-m', 'base'])
    const baseSha = (await runFixture(['rev-parse', 'HEAD'])).stdout.trim()

    await runFixture(['checkout', '-b', 'feature'])
    await writeFile(join(repoDir, 'a.txt'), 'feature-a\n')
    await runFixture(['add', 'a.txt'])
    await runFixture(['commit', '-m', 'feature change'])
    const p1 = (await runFixture(['rev-parse', 'HEAD'])).stdout.trim()

    await runFixture(['checkout', 'main'])
    await writeFile(join(repoDir, 'b.txt'), 'main-b\n')
    await runFixture(['add', 'b.txt'])
    await runFixture(['commit', '-m', 'main change'])
    const p2 = (await runFixture(['rev-parse', 'HEAD'])).stdout.trim()

    await runFixture(['checkout', 'feature'])
    const mergeRes = await runFixture(['merge', '-s', 'ort', '--no-edit', '--no-ff', 'main'])
    if (
      mergeRes.exitCode !== 0 ||
      !VALID_SHA.test(baseSha) ||
      !VALID_SHA.test(p1) ||
      !VALID_SHA.test(p2)
    ) {
      const cap = buildCapabilityReport({
        ready: false,
        gitBin,
        resolvedPath,
        versionText,
        version,
        mergeTreeWriteTreeSupported: false,
        isolatedOrtSupported: false,
        preferredMethod: null,
        probedAt,
        detail: `Git ${version.major}.${version.minor}.${version.patch} 不支持隔离 ort 合并证明：${mergeRes.stderr.trim()}`,
      })
      recordCapabilityCache(cacheKey, fastKey, cap)
      return cap
    }
    const pureMergeSha = (await runFixture(['rev-parse', 'HEAD'])).stdout.trim()

    // 构造一个额外修改的 tampered merge，防止假绿
    await runFixture(['reset', '--hard', p1])
    await runFixture(['merge', '-s', 'ort', '--no-commit', '--no-ff', 'main'])
    await writeFile(join(repoDir, 'tamper.txt'), 'evil\n')
    await runFixture(['add', 'tamper.txt'])
    await runFixture(['commit', '-m', 'tampered merge'])
    const tamperedSha = (await runFixture(['rev-parse', 'HEAD'])).stdout.trim()

    const [mtPure, mtTamper, ortPure, ortTamper] = await Promise.all([
      proveMechanicalMerge({
        worktreePath: repoDir,
        commitSha: pureMergeSha,
        firstParent: p1,
        secondParent: p2,
        gitBin,
        mode: 'merge_tree_write_tree',
        timeoutMs,
        pathEnv,
      }),
      proveMechanicalMerge({
        worktreePath: repoDir,
        commitSha: tamperedSha,
        firstParent: p1,
        secondParent: p2,
        gitBin,
        mode: 'merge_tree_write_tree',
        timeoutMs,
        pathEnv,
      }),
      proveMechanicalMerge({
        worktreePath: repoDir,
        commitSha: pureMergeSha,
        firstParent: p1,
        secondParent: p2,
        gitBin,
        mode: 'isolated_ort_worktree',
        timeoutMs,
        pathEnv,
      }),
      proveMechanicalMerge({
        worktreePath: repoDir,
        commitSha: tamperedSha,
        firstParent: p1,
        secondParent: p2,
        gitBin,
        mode: 'isolated_ort_worktree',
        timeoutMs,
        pathEnv,
      }),
    ])

    const mergeTreeWriteTreeSupported =
      mtPure.status === 'VERIFIED_PURE' &&
      mtTamper.status === 'VERIFIED_NOT_PURE' &&
      mtTamper.reason === 'tree_mismatch' &&
      mtTamper.extraFiles.includes('tamper.txt')

    const isolatedOrtSupported =
      ortPure.status === 'VERIFIED_PURE' &&
      ortTamper.status === 'VERIFIED_NOT_PURE' &&
      ortTamper.reason === 'tree_mismatch' &&
      ortTamper.extraFiles.includes('tamper.txt')

    const preferredMethod: MechanicalMergeProofMethod | null = mergeTreeWriteTreeSupported
      ? 'merge_tree_write_tree'
      : isolatedOrtSupported
        ? 'isolated_ort_worktree'
        : null

    const ready = preferredMethod !== null
    const detail = ready
      ? mergeTreeWriteTreeSupported
        ? `Git ${version.raw} 就绪（merge-tree --write-tree 与隔离 ort 均验证通过）`
        : `Git ${version.raw} 就绪（通过原生隔离 ort 合并证明，无需升级系统 Git）`
      : `Git ${version.raw} 未通过机械合并证明夹具测试`

    const cap = buildCapabilityReport({
      ready,
      gitBin,
      resolvedPath,
      versionText,
      version,
      mergeTreeWriteTreeSupported,
      isolatedOrtSupported,
      preferredMethod,
      probedAt,
      detail,
    })
    recordCapabilityCache(cacheKey, fastKey, cap)
    return cap
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true }).catch(() => undefined)
  }
}

function versionOutText(stdout: string): string | null {
  const line = stdout.trim().split(/\r?\n/)[0]?.trim() ?? ''
  return line === '' ? null : line
}

function buildCapabilityReport(input: {
  readonly ready: boolean
  readonly gitBin: string
  readonly resolvedPath: string | null
  readonly versionText: string | null
  readonly version: GitVersionInfo | null
  readonly mergeTreeWriteTreeSupported: boolean
  readonly isolatedOrtSupported: boolean
  readonly preferredMethod: MechanicalMergeProofMethod | null
  readonly probedAt: string
  readonly detail: string
}): GitMergeProofCapability {
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        ready: input.ready,
        resolvedPath: input.resolvedPath,
        versionText: input.versionText,
        mergeTreeWriteTreeSupported: input.mergeTreeWriteTreeSupported,
        isolatedOrtSupported: input.isolatedOrtSupported,
        preferredMethod: input.preferredMethod,
      }),
    )
    .digest('hex')

  return {
    ready: input.ready,
    gitBin: input.gitBin,
    resolvedPath: input.resolvedPath,
    versionText: input.versionText,
    version: input.version,
    mergeTreeWriteTreeSupported: input.mergeTreeWriteTreeSupported,
    isolatedOrtSupported: input.isolatedOrtSupported,
    preferredMethod: input.preferredMethod,
    minimumRequiredVersion: '2.34.1',
    fingerprint,
    probedAt: input.probedAt,
    detail: input.detail,
  }
}
