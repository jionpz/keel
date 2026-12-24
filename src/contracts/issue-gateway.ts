import type { Result } from './errors.js'

export interface IssueComment {
  readonly id: number
  readonly body: string
  readonly author: string
  readonly authorAssociation?: string
  readonly createdAt: string
}

export interface IssueCommentPage {
  readonly comments: readonly IssueComment[]
  readonly truncated: boolean
}

export type IssueStateReason = 'completed' | 'not_planned' | 'reopened' | 'duplicate' | null

export interface IssueLinkedPullRequestRef {
  readonly number: number
  readonly url?: string
  readonly state?: 'open' | 'closed'
  readonly merged?: boolean
  readonly mergeCommitSha?: string | null
  readonly headSha?: string | null
  readonly baseBranch?: string
  readonly headBranch?: string
}

export interface IssueBodySnapshot {
  readonly number: number
  readonly title: string
  readonly body: string
  readonly state: 'open' | 'closed'
  readonly stateReason?: IssueStateReason
  readonly labels?: readonly string[]
  readonly closedAt?: string | null
  readonly linkedPullRequests?: readonly IssueLinkedPullRequestRef[]
  readonly author?: string
  readonly authorAssociation?: string
  readonly updatedAt?: string
  readonly commentsCount?: number
}

export interface CreateIssueInput {
  readonly title: string
  readonly body: string
  readonly labels?: readonly string[]
}

export interface OpenBlockingIssue {
  readonly number: number
  readonly title: string
  readonly labels: readonly string[]
  readonly state: string
  readonly htmlUrl: string | null
  readonly repoFullName?: string | null
}

export const ISSUE_COMMENT_DEADLINE_PASSED = 'Issue 评论发送期限已到，未发起请求'

/** 进程内 performance.now() 的最晚发起时间；凭据准备完成后、实际写请求前复查。 */
export interface IssueCommentSendDeadline {
  readonly sendBeforeMonotonicMs: number
}

export interface IssueGateway {
  getIssue?(remoteUrl: string, number: number): Promise<Result<IssueBodySnapshot>>
  createIssue?(remoteUrl: string, input: CreateIssueInput): Promise<Result<IssueBodySnapshot>>
  findOpenIssueByMarker?(
    remoteUrl: string,
    marker: string,
  ): Promise<Result<IssueBodySnapshot | null>>
  listLinkedPullRequests?(
    remoteUrl: string,
    number: number,
  ): Promise<Result<readonly IssueLinkedPullRequestRef[]>>
  createIssueComment(
    remoteUrl: string,
    number: number,
    body: string,
    deadline?: IssueCommentSendDeadline,
  ): Promise<Result<IssueComment>>
  updateIssueComment?(
    remoteUrl: string,
    commentId: number,
    body: string,
  ): Promise<Result<IssueComment>>
  listOpenBlockingIssueNumbers?(
    remoteUrl: string,
    number: number,
  ): Promise<Result<readonly number[]>>
  listOpenBlockingIssues?(
    remoteUrl: string,
    number: number,
  ): Promise<Result<readonly OpenBlockingIssue[]>>
  closeIssue(
    remoteUrl: string,
    number: number,
    reason: 'completed' | 'not_planned',
  ): Promise<Result<void>>
  listIssueComments(
    remoteUrl: string,
    number: number,
    since?: string,
  ): Promise<Result<IssueCommentPage>>
  issueActor(remoteUrl: string): Promise<Result<string>>
}
