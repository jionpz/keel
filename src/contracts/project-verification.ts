import type { RepoVerificationContract } from '../generated/managed.js'
import type { FaultCapsule } from '../shared/fault-capsule.js'
import type { Result } from './errors.js'

export type ProjectCheck = RepoVerificationContract['checks'][number]
export type LocalProjectCheck = Extract<ProjectCheck, { kind: 'local' }>

export interface ProjectRule {
  readonly path: string
  readonly digest: string
  readonly content: string
}

export interface ProjectVerificationBinding {
  readonly baseline: string
  readonly contract: RepoVerificationContract | null
  readonly rules: readonly ProjectRule[]
}

export interface ProjectCheckResult {
  readonly id: string
  readonly argv: readonly string[]
  readonly exit_code: number
  readonly output_excerpt: string
  readonly fault_capsule?: FaultCapsule
}

// 仅宿主验证器上报，不能从检查命令的 stdout / stderr 生成。
export type ProjectVerificationProgress =
  | { readonly phase: 'started'; readonly step: number; readonly timeoutAt: number }
  | { readonly phase: 'finished'; readonly step: number; readonly exitCode: number | null }

export type ProjectVerificationRunner = (input: {
  readonly workspace: string
  readonly checks: readonly LocalProjectCheck[]
  readonly signal?: AbortSignal
  readonly timeoutMs: number
  readonly onProgress?: (progress: ProjectVerificationProgress) => void
  /** 由控制面提供，检查之间确认 HEAD 和受 Git 跟踪的候选没有变。 */
  readonly validateCandidate?: () => Promise<Result<null>>
}) => Promise<Result<readonly ProjectCheckResult[]>>
