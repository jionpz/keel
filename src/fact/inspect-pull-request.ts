import { type ErrorKind, err, makeError, ok, type Result } from '../contracts/errors.js'
import type { PullRequestStateInput } from '../contracts/pull-request-state.js'
import { resolveGitHubToken } from './github-auth.js'
import type {
  PullRequestMergeQueueInput,
  PullRequestMergeQueueSnapshot,
} from './github-merge-queue-read.js'
import { GitHubProvider, validHeadSha } from './github-provider.js'

/** 该显式只读视图只复用已配置凭据，不调用 gh 或切换账号。 */
export async function inspectPullRequestMergeQueue(
  input: PullRequestMergeQueueInput,
): Promise<Result<PullRequestMergeQueueSnapshot>> {
  return new GitHubProvider({
    tokenResolver: (host) => resolveGitHubToken(host, { runGh: async () => undefined }),
  }).readPullRequestMergeQueue(input)
}

export interface InspectPullRequestCheck {
  readonly status: string
  readonly check_run?: string
  readonly commit_status?: string
}

export interface InspectPullRequestSnapshot {
  readonly number: number
  readonly disposition: 'OPEN' | 'CLOSED' | 'MERGED'
  readonly headSha: string
  readonly checks: Readonly<Record<string, InspectPullRequestCheck>>
  readonly checksError?: ErrorKind
}

export async function inspectPullRequest(
  input: PullRequestStateInput & { readonly requiredChecks: readonly string[] },
): Promise<Result<InspectPullRequestSnapshot>> {
  const github = new GitHubProvider()
  const before = await github.getPullRequest(input)
  if (!before.ok) return before
  const { headSha, number, merged, state } = before.value
  if (!validHeadSha(headSha)) return err(makeError('PROTOCOL_ERROR', 'PR 缺少完整 head SHA'))
  const snapshot = {
    number,
    disposition: merged ? 'MERGED' : state === 'closed' ? 'CLOSED' : 'OPEN',
    headSha,
  } satisfies Omit<InspectPullRequestSnapshot, 'checks'>
  const requiredChecks = [...new Set(input.requiredChecks)]
  if (requiredChecks.length === 0) return ok({ ...snapshot, checks: {} })

  const checkEvidence = await github.getRequiredCheckEvidence({
    remoteUrl: input.remoteUrl,
    prNumber: number,
    headSha,
    requiredChecks,
  })
  const after = await github.getPullRequest(input)
  if (!after.ok) return after
  if (
    after.value.headSha !== headSha ||
    after.value.state !== state ||
    after.value.merged !== merged ||
    after.value.headBranch !== before.value.headBranch ||
    after.value.baseBranch !== before.value.baseBranch ||
    after.value.baseSha !== before.value.baseSha
  )
    return err(makeError('CONFLICT', 'PR 在观测期间发生变化，本次 check 证据作废'))

  if (!checkEvidence.ok) {
    const kind = checkEvidence.error.kind
    const status = kind === 'STALE_EVIDENCE' ? 'stale' : 'unavailable'
    return ok({
      ...snapshot,
      checks: Object.fromEntries(requiredChecks.map((name) => [name, { status }])),
      checksError: kind,
    })
  }

  const checks = Object.fromEntries(
    requiredChecks.map((name): [string, InspectPullRequestCheck] => {
      const facts = checkEvidence.value.evidence.get(name)
      const issue = checkEvidence.value.issues.get(name)
      if (issue || !facts) return [name, { status: issue ?? 'missing' }]
      const status = facts.every((fact) => fact.conclusion === facts[0].conclusion)
        ? facts[0].conclusion
        : 'ambiguous'
      return [name, { status, ...Object.fromEntries(facts.map((fact) => [fact.source, fact.id])) }]
    }),
  )
  return ok({ ...snapshot, checks })
}
