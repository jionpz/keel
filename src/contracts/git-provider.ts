/**
 * Git 托管方网关 —— 创建 PR 等写操作。
 *
 * 与 HarnessAdapter 一样，Control Plane 只依赖接口，不依赖具体实现。
 * v0.1 的 GitHub 实现放在 src/fact/github-provider.ts；本文件不包含实现。
 */

import type { MergeMethod } from '../shared/redline-policy.js'
import type { Result } from './errors.js'

export interface PullRequestInput {
  readonly repoId: string
  /** 远程仓库 URL，例如 https://github.com/owner/repo.git */
  readonly remoteUrl: string
  /** PR 目标分支（通常是 repo.default_branch） */
  readonly baseBranch: string
  /**
   * PR 源分支（必须是 ai/* 命名空间）。**调用前必须已 push 到远程** ——
   * 幂等查询按 `owner:branch` 过滤,GitHub 只在 head 分支可解析时返回已有 PR。
   */
  readonly headBranch: string
  /** 已推送的 intent 提交；提供时可找回相同交付已合并的 PR。 */
  readonly expectedHeadSha?: string
  readonly title: string
  readonly body: string
}

export interface PullRequestInfo {
  readonly number: number
  readonly url: string
  /** true = 本次新建;false = 该 head 分支已有 PR,复用 */
  readonly created: boolean
}

export interface PullRequestMergeInput {
  readonly repoId: string
  readonly remoteUrl: string
  readonly prNumber: number
  readonly expectedHeadSha: string
  readonly mergeMethod: MergeMethod
  readonly commitTitle?: string
  readonly commitMessage?: string
}

export interface PullRequestMergeResult {
  readonly merged: boolean
  readonly sha: string
  readonly message: string
}

export interface PullRequestUpdateBranchInput {
  readonly repoId: string
  readonly remoteUrl: string
  readonly prNumber: number
  readonly expectedHeadSha: string
}

export interface PullRequestUpdateBranchResult {
  readonly updated: boolean
  readonly message: string
}

export interface DeleteBranchInput {
  readonly repoId: string
  readonly remoteUrl: string
  readonly branch: string
}

export interface PullRequestMergeQueueEnqueueInput {
  readonly repoId: string
  readonly remoteUrl: string
  readonly prNumber: number
  readonly expectedHeadSha: string
  readonly expectedBaseBranch: string
}

export interface PullRequestMergeQueueEnqueueResult {
  readonly state: 'enqueued' | 'already_queued'
  readonly entryId: string | null
  readonly entryState: string
  readonly position: number | null
  readonly headSha: string
  readonly baseBranch: string
}

export interface PullRequestMergeQueueDequeueInput {
  readonly repoId: string
  readonly remoteUrl: string
  readonly prNumber: number
  readonly expectedHeadSha?: string
  readonly entryId?: string | null
}

export interface PullRequestMergeQueueDequeueResult {
  readonly state: 'dequeued' | 'not_queued'
  readonly entryId: string | null
}

/**
 * 创建 PR 的网关。
 *
 * 必须幂等：同一 head 分支已有 PR 时返回已有 PR，而不是再建一个。
 * `findExistingPullRequest` 为可选只读回查接口。缺失、暂时不可用或证据不全时保持 UNCERTAIN，
 * 只有完整查询确认没有对应 PR 才返回 null；新动作仍由执行网关签发当前许可。
 */
/** 仅进程内执行方持有；不能由 PullRequestInput 或外部回执提供。 */
interface PullRequestDispatchControl {
  readonly checkCurrentAuthority: (
    target: Pick<
      PullRequestInput,
      'repoId' | 'remoteUrl' | 'baseBranch' | 'headBranch' | 'expectedHeadSha'
    >,
  ) => Promise<Result<void>>
}

export interface PullRequestGateway {
  findExistingPullRequest?(input: PullRequestInput): Promise<Result<PullRequestInfo | null>>
  /** 只在准备发送新建 PR 请求时检查；复用已存在的 PR 是只读观察。 */
  createPullRequest(
    input: PullRequestInput,
    dispatch: PullRequestDispatchControl,
  ): Promise<Result<PullRequestInfo>>
}

export interface PullRequestCloseInput {
  readonly repoId: string
  readonly remoteUrl: string
  readonly prNumber: number
}

/** 受控 PR 合并与分支同步/清理网关。 */
export interface PullRequestMergeGateway {
  mergePullRequest(input: PullRequestMergeInput): Promise<Result<PullRequestMergeResult>>
  enqueuePullRequestMergeQueue?(
    input: PullRequestMergeQueueEnqueueInput,
  ): Promise<Result<PullRequestMergeQueueEnqueueResult>>
  dequeuePullRequestMergeQueue?(
    input: PullRequestMergeQueueDequeueInput,
  ): Promise<Result<PullRequestMergeQueueDequeueResult>>
  updatePullRequestBranch?(
    input: PullRequestUpdateBranchInput,
  ): Promise<Result<PullRequestUpdateBranchResult>>
  deleteBranch?(input: DeleteBranchInput): Promise<Result<boolean>>
  closePullRequest?(input: PullRequestCloseInput): Promise<Result<boolean>>
}
