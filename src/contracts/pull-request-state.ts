/**
 * PR 合并/关闭状态的外部事实源。
 *
 * CI 通过只说明代码可交付，不说明交付已完成；对用户而言，
 * 「完成」是 PR 已合并。Control Plane 通过本接口观察 PR 的最终状态，
 * 再把外部事实转成 `PRMerged` / `PRClosed` 事件。
 *
 * 与 `PullRequestGateway` 分开：创建 PR 是写操作，本接口只读。
 * v0.1 的 GitHub 实现：`src/fact/github-provider.ts`。
 */

import type { Result } from './errors.js'

export interface PullRequestStateInput {
  readonly repoId: string
  /** 远程仓库 URL，例如 https://github.com/owner/repo.git */
  readonly remoteUrl: string
  readonly number: number
  /** UNCERTAIN 只读对账使用独立于普通读取/写入的限流域。 */
  readonly reconciliationObservation?: true
}

export interface PullRequestState {
  readonly number: number
  readonly url: string
  readonly state: 'open' | 'closed'
  readonly merged: boolean
  /** GitHub 返回的合并时间；未合并时为 null */
  readonly mergedAt: string | null
  /** GitHub 返回的 merge commit SHA；未合并或响应缺失时为 null */
  readonly mergeSha: string | null
  /** GitHub 返回的关闭时间；仍 open 时为 null */
  readonly closedAt: string | null
  /** PR 当前 head SHA；响应缺失时为 null */
  readonly headSha: string | null
  /** PR 目标 base 分支当前 SHA；响应缺失时为 null */
  readonly baseSha?: string | null
  readonly headBranch?: string
  readonly baseBranch?: string
  readonly mergeable?: boolean | null
  /** GitHub 返回的 mergeable_state（例如 clean / behind / dirty / blocked） */
  readonly mergeableState?: string | null
}

export interface PullRequestFile {
  readonly filename: string
  /** 改名/移动前的旧路径；未改名时为 null。 */
  readonly previousFilename: string | null
}

/** 远端提交来源审计信息，用于分支头变更时核对提交作者与仓库权限。 */
export interface PullRequestCommitProvenance {
  readonly sha: string
  readonly authorLogin: string | null
  readonly committerLogin: string | null
  readonly authorName: string | null
  readonly authorEmail: string | null
  readonly authorAssociation?: string | null
  readonly permission?: 'admin' | 'maintain' | 'write' | 'triage' | 'read' | 'none' | null
  readonly verified?: boolean
  readonly parentShas: readonly string[]
}

export interface PullRequestCommitInput {
  readonly repoId: string
  readonly remoteUrl: string
  readonly sha: string
}

export interface MergeIntegrationCapabilityInput {
  readonly repoId: string
  readonly remoteUrl: string
  readonly baseBranch: string
}

export interface MergeIntegrationCapability {
  readonly mode:
    | 'native_merge_queue'
    | 'strict_required_checks'
    | 'rest_expected_head'
    | 'rest_expected_head_unverified'
  readonly atomicBaseBinding: boolean
  readonly nativeMergeQueueEnabled: boolean
  readonly strictRequiredStatusChecks: boolean | null
  readonly residualRisk: 'external_base_advance_between_precheck_and_put' | null
  readonly reason: string
}

export interface PullRequestStateGateway {
  /** 返回绑定请求仓库与 PR 编号的外部事实；身份无法核实时返回错误。 */
  getPullRequest(input: PullRequestStateInput): Promise<Result<PullRequestState>>
  listPullRequestFiles?(input: PullRequestStateInput): Promise<Result<readonly PullRequestFile[]>>
  inspectCommit?(input: PullRequestCommitInput): Promise<Result<PullRequestCommitProvenance>>
  probeMergeIntegrationCapability?(
    input: MergeIntegrationCapabilityInput,
  ): Promise<Result<MergeIntegrationCapability>>
}
