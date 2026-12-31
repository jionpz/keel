import type { Result } from './errors.js'

export type RequiredCheckSource = 'check_run' | 'commit_status'

export interface RequiredCheckFailureSummary {
  readonly name: string
  readonly source: RequiredCheckSource | 'none'
  readonly conclusion: string
  readonly detailsUrl: string | null
  readonly title?: string
  readonly summary?: string
  readonly excerpt?: string
  readonly failedSteps?: readonly string[]
  readonly workflowRunId?: number
  readonly workflowRunAttempt?: number
}

export interface RequiredCheckFact {
  readonly name: string
  readonly source: RequiredCheckSource
  readonly conclusion: string
  readonly externalId: string | null
  readonly detailsUrl: string | null
  readonly failureTitle?: string
  readonly failureSummary?: string
  readonly failureExcerpt?: string
  readonly failedSteps?: readonly string[]
  readonly workflowRunId?: number
  readonly workflowRunAttempt?: number
}

export interface RequiredCheckObservationInput {
  readonly repoId: string
  readonly remoteUrl: string
  readonly prNumber: number
  readonly expectedHeadSha?: string
  readonly observeUnstartedWorkflow?: true
  readonly requiredChecks: readonly string[]
  readonly observedAt: string
}

export interface RequiredCheckSnapshot {
  readonly repoId: string
  readonly repo: string
  readonly remoteUrl: string
  readonly prNumber: number
  readonly prUrl: string
  readonly prState: 'open' | 'closed'
  readonly prMerged?: boolean
  readonly prMergeable?: boolean | null
  readonly prMergeableState?: string | null
  readonly headBranch: string
  readonly baseBranch: string
  readonly headSha: string
  readonly baseSha?: string | null
  readonly mergeCommitSha?: string | null
  readonly integrationTreeSha?: string | null
  readonly observedAt: string
  /** 只提示等待；与 required checks 结论、授权、证据摘要无关。 */
  readonly activePullRequestWorkflow?: true
  readonly checks: readonly RequiredCheckFact[]
}

export interface RequiredCheckRerunInput {
  readonly repoId: string
  readonly remoteUrl: string
  readonly prNumber: number
  readonly headSha: string
  readonly workflowRunId: number
  readonly workflowRunAttempt: number
}

export interface RequiredCheckGateway {
  observeRequiredChecks(
    input: RequiredCheckObservationInput,
  ): Promise<Result<RequiredCheckSnapshot>>
  rerunFailedCheckRun?(input: RequiredCheckRerunInput): Promise<Result<boolean>>
}
