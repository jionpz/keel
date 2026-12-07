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
}

export interface CreateIssueInput {
  readonly title: string
  readonly body: string
  readonly labels?: readonly string[]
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
  createIssueComment(remoteUrl: string, number: number, body: string): Promise<Result<IssueComment>>
  updateIssueComment?(
    remoteUrl: string,
    commentId: number,
    body: string,
  ): Promise<Result<IssueComment>>
  listOpenBlockingIssueNumbers?(
    remoteUrl: string,
    number: number,
  ): Promise<Result<readonly number[]>>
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
