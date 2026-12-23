import { beforeEach, describe, expect, it, vi } from 'vitest'
import { err, makeError, ok } from '../../contracts/errors.js'
import type {
  PullRequestState,
  PullRequestStateGateway,
} from '../../contracts/pull-request-state.js'
import { getRepoBinding, type RepoActionBinding } from './action-store.js'
import { observeBoundPullRequest } from './check-reconcile.js'
import type { ManagedCheckTargetRecord } from './check-store.js'

vi.mock('./action-store.js', () => ({ getRepoBinding: vi.fn(), getManagedActionTask: vi.fn() }))
vi.mock('./check-store.js', () => ({ listCheckEvidence: vi.fn() }))

const now = '2026-11-11T01:00:00.000Z'
const old = 'a'.repeat(40)
const next = 'b'.repeat(40)
const target: ManagedCheckTargetRecord = {
  id: 'check-target',
  action_intent_id: 'intent',
  permit_id: 'permit',
  task_id: 'ticket',
  project_id: 'repo',
  repo_id: 'repo',
  remote_url: 'https://example.test/repo.git',
  base_branch: 'main',
  head_branch: 'ci/check',
  head_sha: old,
  base_sha: null,
  integration_tree_sha: null,
  diff_digest: 'diff',
  authorization_id: 'authorization',
  authorization_version: 1,
  pr_number: 12,
  pr_url: 'https://example.test/repo/pull/12',
  required_checks: [],
  status: 'READY',
  lease_token: null,
  lease_until: null,
  attempts: 1,
  next_attempt_at: null,
  last_observed_at: now,
  deadline_at: now,
  active_deadline_at: null,
  reobserve_deadline_at: null,
  failure_kind: null,
  evidence_digest: null,
  last_error: null,
  created_at: now,
  updated_at: now,
}

const repoBinding: RepoActionBinding = {
  remote_url: target.remote_url,
  default_branch: target.base_branch,
  default_scope_paths: null,
  autonomy_preset: 'conservative',
  merge_method: 'squash',
  delete_branch_on_merge: false,
  protected_paths: null,
  max_auto_merge_files: 1,
  elevated_review: 'off',
  elevated_paths: null,
  elevated_review_profile: null,
  elevated_review_passes: 0,
  trusted_spec_authors: [],
  commit_policy: {},
}
const changed: PullRequestState = {
  number: target.pr_number,
  url: target.pr_url,
  state: 'open',
  merged: false,
  mergedAt: null,
  mergeSha: null,
  closedAt: null,
  headSha: next,
  headBranch: target.head_branch,
  baseBranch: target.base_branch,
}

describe('已绑定 PR 观测的开放换头', () => {
  beforeEach(() => vi.mocked(getRepoBinding).mockResolvedValue(repoBinding))

  it('只给同一个已绑定的开放 PR 下发有效换头事实，同时拒绝复用旧检查', async () => {
    const getPullRequest: PullRequestStateGateway['getPullRequest'] = vi.fn(async () => ok(changed))
    const observation = await observeBoundPullRequest(target, { getPullRequest })
    expect(getPullRequest).toHaveBeenCalledWith({
      number: target.pr_number,
      remoteUrl: target.remote_url,
      repoId: target.repo_id,
    })
    expect(observation).toMatchObject({
      ok: false,
      error: { kind: 'STALE_EVIDENCE' },
      changedOpenHeadSha: next,
    })
  })

  it.each([
    { number: 13 },
    { url: 'https://example.test/other/pull/12' },
    { headBranch: 'ci/other' },
    { baseBranch: 'other' },
    { headSha: null },
    { headSha: 'bad' },
    { state: 'closed' },
  ] satisfies readonly Partial<PullRequestState>[])(
    '不完整或改变身份的证据不触发恢复：%j',
    async (change) => {
      const result = await observeBoundPullRequest(target, {
        getPullRequest: async () => ok({ ...changed, ...change }),
      })
      expect(result).toMatchObject({ ok: false, error: { kind: 'STALE_EVIDENCE' } })
      expect(result).not.toHaveProperty('changedOpenHeadSha')
    },
  )

  it('当前登记仓库的分支不匹配时不访问旧目标', async () => {
    vi.mocked(getRepoBinding).mockResolvedValue({ ...repoBinding, default_branch: 'other' })
    const getPullRequest = vi.fn(async () => ok(changed))
    expect(await observeBoundPullRequest(target, { getPullRequest })).toMatchObject({
      ok: false,
      error: { kind: 'STALE_EVIDENCE' },
    })
    expect(getPullRequest).not.toHaveBeenCalled()
  })

  it('读失败不伪造换头，合法已合并的兼容观测仍成立', async () => {
    const missing = makeError('HARNESS_UNAVAILABLE', '暂时不可达')
    expect(
      await observeBoundPullRequest(target, { getPullRequest: async () => err(missing) }),
    ).toEqual({ ok: false, error: missing })
    const merged = { ...changed, state: 'closed', merged: true } as const
    expect(
      await observeBoundPullRequest(
        target,
        { getPullRequest: async () => ok(merged) },
        { allowMergedHeadMismatch: true },
      ),
    ).toMatchObject({ ok: true, value: { disposition: 'MERGED' } })
  })
})
