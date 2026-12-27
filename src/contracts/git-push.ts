import type { Result } from './errors.js'

export interface GitPushInput {
  readonly worktreePath: string
  readonly remoteUrl: string
  readonly headBranch: string
  readonly headSha: string
  /** 同一分支自动返工重推时允许 fast-forward 的远端旧 HEAD SHA。 */
  readonly expectedParentSha?: string
  /** 同一分支历史上本工单已知（已推送或已采纳）的合法远端前序 HEAD SHA 集合。 */
  readonly expectedParentShas?: readonly string[]
  /** 远端 Git 传输超时毫秒数（未传时按 KEEL_GIT_REMOTE_TIMEOUT_MS / 默认 10 分钟解析）。 */
  readonly timeoutMs?: number
}

export interface GitPushResult {
  readonly headSha: string
  readonly created: boolean
}

export interface GitPushInspectInput {
  readonly worktreePath: string
  readonly remoteUrl: string
  readonly headBranch: string
  /** 远端 Git 传输超时毫秒数（未传时按 KEEL_GIT_REMOTE_TIMEOUT_MS / 默认 10 分钟解析）。 */
  readonly timeoutMs?: number
}

export interface GitPushInspectResult {
  readonly state: 'absent' | 'present'
  readonly headSha: string | null
}

export interface GitPushGateway {
  push(input: GitPushInput): Promise<Result<GitPushResult>>
  inspect(input: GitPushInspectInput): Promise<Result<GitPushInspectResult>>
}
