import { execFile } from 'node:child_process'
import { lstat, readdir, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'

export interface IsolationPolicy {
  readonly hostHome: string
  readonly hostGhConfig: string
  readonly hostSshDir: string
  readonly dockerSocket: string
}

export interface IsolationViolation {
  readonly code: string
  readonly detail: string
}

const SHARED_TEMP_ROOTS = ['/tmp', '/var/tmp', '/dev/shm'] as const

/** managed 写执行只接受仓库内的私有 Git 管理目录，不自动迁移旧现场。 */
export async function assertPrivateGitDirectory(workspace: string): Promise<void> {
  const gitDir = join(workspace, '.git')
  const info = await lstat(gitDir)
  if (!info.isDirectory() || (await realpath(gitDir)) !== gitDir)
    throw new Error('managed workspace 必须使用独立 Git 副本；拒绝 linked worktree 或外置 gitdir')
  await inspectEntries(gitDir)
  if (
    await lstat(join(gitDir, 'commondir')).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
  )
    throw new Error('managed workspace 不得共享 Git common directory')
  for (const name of ['alternates', 'http-alternates']) {
    const content = await readFile(join(gitDir, 'objects', 'info', name), 'utf8').catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return ''
        throw error
      },
    )
    if (content.trim() !== '') throw new Error('managed workspace 不得借用其他仓库的对象库')
  }
}

async function inspectEntries(path: string): Promise<void> {
  for (const name of await readdir(path)) {
    const entry = join(path, name)
    const info = await lstat(entry)
    if (info.isSymbolicLink()) throw new Error('managed Git 管理目录内不得有符号链接')
    if (info.isDirectory()) await inspectEntries(entry)
    else if (!info.isFile() || info.nlink !== 1)
      throw new Error('managed Git 管理目录内不得有硬链接或特殊文件')
  }
}

/** 校验工作区路径合法性：必须是绝对路径、非受保护目录/符号链接，且为独立 Git 仓库顶层。 */
export async function inspectWorkspaceIsolation(
  workspace: string,
  policy: IsolationPolicy,
): Promise<readonly IsolationViolation[]> {
  const workspacePath = trimTrailingSlash(workspace)
  const [canonicalPolicy, sharedTempRoots] = await Promise.all([
    canonicalizePolicy(policy),
    canonicalizeSharedTempRoots(),
  ])
  const violations: IsolationViolation[] = [
    ...findWorkspacePathViolations(workspacePath, canonicalPolicy, sharedTempRoots),
  ]

  if (!isAbsolutePath(workspacePath) || workspacePath === '/') return violations

  let realWorkspace: string
  try {
    const info = await lstat(workspacePath)
    if (info.isSymbolicLink()) {
      violations.push({
        code: 'workspace-symlink',
        detail: 'workspace 不得是指向其他目录的符号链接',
      })
    }
    realWorkspace = await realpath(workspacePath)
  } catch {
    violations.push({ code: 'workspace-realpath', detail: 'workspace 必须存在且可解析' })
    return uniqueViolations(violations)
  }

  violations.push(...findWorkspacePathViolations(realWorkspace, canonicalPolicy, sharedTempRoots))

  let gitTopLevel: string
  try {
    gitTopLevel = await readGitTopLevel(realWorkspace)
  } catch {
    violations.push({
      code: 'git-toplevel',
      detail: 'workspace 必须是 git 仓库顶层，且 git rev-parse 必须成功',
    })
    return uniqueViolations(violations)
  }

  if (gitTopLevel !== realWorkspace) {
    violations.push({
      code: 'git-toplevel',
      detail: 'workspace 必须是独立 git 顶层，不能是父仓库中的子目录',
    })
  }

  return uniqueViolations(violations)
}

function findWorkspacePathViolations(
  workspace: string,
  policy: IsolationPolicy,
  sharedTempRoots: readonly string[] = SHARED_TEMP_ROOTS,
): readonly IsolationViolation[] {
  const violations: IsolationViolation[] = []
  const normalizedWorkspace = trimTrailingSlash(workspace)

  if (!isAbsolutePath(normalizedWorkspace) || normalizedWorkspace === '/') {
    violations.push({ code: 'workspace', detail: 'workspace 必须是具体的绝对路径' })
  } else if (sharedTempRoots.some((root) => normalizedWorkspace === trimTrailingSlash(root))) {
    violations.push({
      code: 'shared-temp-workspace',
      detail: 'workspace 不能是共享临时目录根，必须是其下的独立 git 顶层',
    })
  }

  for (const protectedPath of [
    { path: policy.hostHome, rejectDescendants: false },
    { path: policy.hostGhConfig, rejectDescendants: true },
    { path: policy.hostSshDir, rejectDescendants: true },
    { path: policy.dockerSocket, rejectDescendants: true },
  ]) {
    const normalizedProtected = trimTrailingSlash(protectedPath.path)
    const isProtectedAncestor = isAncestorOf(normalizedWorkspace, normalizedProtected)
    const isProtectedDescendant =
      protectedPath.rejectDescendants && isAncestorOf(normalizedProtected, normalizedWorkspace)
    if (isProtectedAncestor || isProtectedDescendant) {
      violations.push({
        code: 'protected-workspace',
        detail: `workspace 不得与受保护路径重叠：${normalizedProtected}`,
      })
    }
  }

  return violations
}

async function canonicalizePolicy(policy: IsolationPolicy): Promise<IsolationPolicy> {
  const [hostHome, hostGhConfig, hostSshDir, dockerSocket] = await Promise.all([
    realpathIfPresent(policy.hostHome),
    realpathIfPresent(policy.hostGhConfig),
    realpathIfPresent(policy.hostSshDir),
    realpathIfPresent(policy.dockerSocket),
  ])
  return { hostHome, hostGhConfig, hostSshDir, dockerSocket }
}

async function canonicalizeSharedTempRoots(): Promise<readonly string[]> {
  const canonical = await Promise.all(SHARED_TEMP_ROOTS.map(realpathIfPresent))
  return [...new Set([...SHARED_TEMP_ROOTS, ...canonical])]
}

async function realpathIfPresent(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch {
    return trimTrailingSlash(path)
  }
}

function readGitTopLevel(workspace: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-C', workspace, 'rev-parse', '--show-toplevel'],
      {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_TERMINAL_PROMPT: '0',
        },
        maxBuffer: 64 * 1024,
        timeout: 5000,
      },
      (error, stdout) => {
        if (error !== null) {
          reject(error)
          return
        }
        resolve(stdout.trim())
      },
    )
  })
}

function uniqueViolations(
  violations: readonly IsolationViolation[],
): readonly IsolationViolation[] {
  const seen = new Set<string>()
  return violations.filter((violation) => {
    const key = `${violation.code}\0${violation.detail}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith('/') && !value.split('/').includes('..')
}

function trimTrailingSlash(value: string): string {
  const trimmed = value.replace(/\/+$/, '')
  return trimmed === '' ? '/' : trimmed
}

function isAncestorOf(ancestor: string, child: string): boolean {
  return child === ancestor || child.startsWith(`${ancestor}/`)
}
