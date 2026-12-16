import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ok, type Result } from '../../contracts/errors.js'
import type {
  DeleteBranchInput,
  PullRequestCloseInput,
  PullRequestGateway,
  PullRequestInfo,
  PullRequestInput,
  PullRequestMergeGateway,
  PullRequestMergeInput,
  PullRequestMergeResult,
} from '../../contracts/git-provider.js'
import type {
  PullRequestState,
  PullRequestStateGateway,
  PullRequestStateInput,
} from '../../contracts/pull-request-state.js'
import type {
  RequiredCheckGateway,
  RequiredCheckObservationInput,
  RequiredCheckSnapshot,
} from '../../contracts/required-checks.js'
import { CLAUDE_TOOL_INVENTORY_2_1_314 } from '../../execution/adapters/claude-code.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { GitCliPushGateway } from '../../fact/git-push.js'
import type { DelegationPolicyVersion, JstackRoutePackage } from '../../generated/managed.js'
import { sha256Text } from '../../shared/canonical-json.js'
import {
  commitPolicyFromRow,
  normalizeCommitSubjectForPolicy,
  validateCommitPolicy,
} from '../../shared/commit-policy.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import { runActionGatewayOnce } from './action-gateway.js'
import { getRepoBinding } from './action-store.js'
import { runCheckGatewayOnce } from './check-gateway.js'
import { recordDelegationPolicy } from './decision-store.js'
import { resolveManagedPrDecision } from './pr-decision-control.js'
import { buildReviewDiffSegments } from './ticket-context.js'
import { getManagedTicket, type ManagedTicketWorker } from './ticket-runtime.js'
import { diffDigest, getCommitTreeSha } from './ticket-workspace.js'
import {
  createManagedWorkflow,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 30_000 })

const run = promisify(execFile)
const NOW = '2026-12-03T00:00:00.000Z'
const MERGE_SHA = '7'.repeat(40)

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await run('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    },
  })
  return result.stdout.trim()
}

function zeroTouchPolicy(projectId: string, remoteUrl: string): DelegationPolicyVersion {
  return {
    schema_version: '1.0',
    id: randomUUID(),
    policy_id: 'zero-touch-delivery',
    version: 1,
    project_id: projectId,
    approved_by_owner: 'owner-test',
    approved_at: '2026-11-01T00:00:00.000Z',
    valid_from: '2026-11-01T00:00:00.000Z',
    rules: [
      {
        id: 'push-and-pr',
        decision_kinds: ['approval'],
        actions: ['push_and_pr'],
        resource_selectors: ['*'],
        environments: ['production'],
        reversibility: 'reversible',
        impact_limits: {
          environments: ['production'],
          reversibilities: ['reversible'],
          max_affected_resources: 8,
        },
        budget_limits: {},
        required_evidence: [],
        required_checks: ['ci/test'],
        mode: 'delegated',
      },
      {
        id: 'merge-pr',
        decision_kinds: ['approval'],
        actions: ['merge_pr'],
        resource_selectors: [remoteUrl, 'base:main'],
        environments: ['production'],
        reversibility: 'partially_reversible',
        impact_limits: {
          environments: ['production'],
          reversibilities: ['partially_reversible'],
          max_affected_resources: 4,
        },
        budget_limits: { max_attempts: 4 },
        required_evidence: ['diff', 'verify', 'review', 'checks'],
        required_checks: ['ci/test'],
        mode: 'delegated',
      },
    ],
    created_at: '2026-11-01T00:00:00.000Z',
  } as unknown as DelegationPolicyVersion
}

class FakePrGateway
  implements
    PullRequestGateway,
    PullRequestStateGateway,
    PullRequestMergeGateway,
    RequiredCheckGateway
{
  readonly createCalls: PullRequestInput[] = []
  readonly mergeCalls: PullRequestMergeInput[] = []
  headSha = ''
  headBranch = ''
  prNumber = 77
  prUrl = 'https://github.com/acme/widget/pull/77'
  merged = false

  async createPullRequest(input: PullRequestInput): Promise<Result<PullRequestInfo>> {
    this.createCalls.push(input)
    this.headBranch = input.headBranch
    return ok({ number: this.prNumber, url: this.prUrl, created: true })
  }

  async observeRequiredChecks(
    input: RequiredCheckObservationInput,
  ): Promise<Result<RequiredCheckSnapshot>> {
    this.headSha = input.expectedHeadSha ?? this.headSha
    return ok({
      repoId: input.repoId,
      repo: 'acme/widget',
      remoteUrl: input.remoteUrl,
      prNumber: input.prNumber,
      prUrl: this.prUrl,
      prState: 'open',
      headBranch: this.headBranch,
      baseBranch: 'main',
      headSha: this.headSha,
      observedAt: input.observedAt,
      checks: [
        {
          name: 'ci/test',
          source: 'check_run',
          conclusion: 'success',
          externalId: `cr-${this.headSha.slice(0, 8)}`,
          detailsUrl: 'https://github.com/acme/widget/runs/1',
        },
      ],
    })
  }

  async getPullRequest(_input: PullRequestStateInput): Promise<Result<PullRequestState>> {
    return ok({
      number: this.prNumber,
      url: this.prUrl,
      state: this.merged ? 'closed' : 'open',
      merged: this.merged,
      mergedAt: this.merged ? NOW : null,
      mergeSha: this.merged ? MERGE_SHA : null,
      closedAt: this.merged ? NOW : null,
      headSha: this.headSha,
      headBranch: this.headBranch,
      baseBranch: 'main',
      mergeableState: 'clean',
    })
  }

  async mergePullRequest(input: PullRequestMergeInput): Promise<Result<PullRequestMergeResult>> {
    this.mergeCalls.push(input)
    this.merged = true
    return ok({ merged: true, sha: MERGE_SHA, message: 'Merged' })
  }

  async closePullRequest(_input: PullRequestCloseInput): Promise<Result<boolean>> {
    return ok(true)
  }

  async deleteBranch(_input: DeleteBranchInput): Promise<Result<boolean>> {
    return ok(true)
  }

  async listPullRequestFiles() {
    return ok([])
  }
}

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

describe('managed 分支提交规范闭环与合并提交模板校验 (#247)', () => {
  it('#589 提交配置的实际 SQL 形状和数目限制分开，允许合法当前配置而非放宽身份', async () => {
    const repoId = randomUUID()
    await asOwner((c) =>
      c.query(
        "INSERT INTO repo(id,provider,remote_url,default_branch) VALUES($1,'github',$2,'main')",
        [repoId, `https://example.test/fixture/commit-shape-${repoId}.git`],
      ),
    )
    const liveConstraints = await asOwner(
      async (c) =>
        (
          await c.query<{ conname: string; convalidated: boolean }>(
            `SELECT conname,convalidated FROM pg_constraint
         WHERE conrelid='public.repo'::regclass AND conname=ANY($1::text[]) ORDER BY conname`,
            [['repo_commit_author_valid', 'repo_commit_template_valid']],
          )
        ).rows,
    )
    expect(liveConstraints).toEqual([
      { conname: 'repo_commit_author_valid', convalidated: true },
      { conname: 'repo_commit_template_valid', convalidated: true },
    ])

    const authorSuffix = ' <fixture@example.test>'
    const validAuthor = 'a'.repeat(320 - authorSuffix.length) + authorSuffix
    const tooLongAuthor = `b${validAuthor}`
    const wrongAuthor = `${'a'.repeat(319)}>`
    const setAuthor = (author: string | null) =>
      asOwner((c) => c.query('UPDATE repo SET commit_author=$2 WHERE id=$1', [repoId, author]))
    expect(validAuthor).toHaveLength(320)
    expect(wrongAuthor).toHaveLength(validAuthor.length)
    expect(validateCommitPolicy({ commit_author: validAuthor }).ok).toBe(true)
    await setAuthor(validAuthor)
    for (const author of [wrongAuthor, tooLongAuthor]) {
      await expect(setAuthor(author)).rejects.toMatchObject({
        code: '23514',
        constraint: 'repo_commit_author_valid',
      })
    }

    const format = '{type}({scope}): {summary}'
    const validTemplate = format + 'x'.repeat(100 - format.length)
    const multilineTemplate = `${validTemplate.slice(0, -1)}\n`
    const types = ['feat']
    const scopes = ['fixture']
    const setTemplate = (
      template: string | null,
      typesValue: string[] | null,
      scopesValue: string[] | null,
    ) =>
      asOwner((c) =>
        c.query(
          'UPDATE repo SET commit_message_template=$2,commit_types=$3,commit_scopes=$4 WHERE id=$1',
          [repoId, template, typesValue, scopesValue],
        ),
      )
    expect(
      validateCommitPolicy({
        commit_message_template: validTemplate,
        commit_types: types,
        commit_scopes: scopes,
      }).ok,
    ).toBe(true)
    await setTemplate(validTemplate, types, scopes)
    const candidates = [
      [multilineTemplate, types, scopes],
      [`${validTemplate}x`, types, scopes],
      [validTemplate, null, scopes],
      [validTemplate, types, null],
    ] as const
    expect(multilineTemplate).toHaveLength(validTemplate.length)
    for (const [template, presentTypes, presentScopes] of candidates) {
      await expect(setTemplate(template, presentTypes, presentScopes)).rejects.toMatchObject({
        code: '23514',
        constraint: 'repo_commit_template_valid',
      })
    }
    // 单行 SQL 合法并不保证配置语义：仍由正常配置校验拒绝未包含全部变量的样例。
    expect(
      validateCommitPolicy({
        commit_message_template: 'literal',
        commit_types: types,
        commit_scopes: scopes,
      }).ok,
    ).toBe(false)
    const current = await asOwner(
      async (c) =>
        (
          await c.query(
            'SELECT commit_author,commit_message_template,commit_types,commit_scopes FROM repo WHERE id=$1',
            [repoId],
          )
        ).rows[0],
    )
    expect(current).toEqual({
      commit_author: validAuthor,
      commit_message_template: validTemplate,
      commit_types: types,
      commit_scopes: scopes,
    })
    await setAuthor(null)
    await setTemplate(null, null, null)
    const absent = await getRepoBinding(repoId)
    expect(absent?.commit_policy).toEqual({})
    expect(absent?.commit_policy_error).toBeNull()
    const saved = await setTemplate('literal', types, scopes)
    expect(saved.rowCount).toBe(1)
    const malformed = (
      await asRole('keel_control', (c) =>
        c.query('SELECT commit_message_template,commit_types,commit_scopes FROM repo WHERE id=$1', [
          repoId,
        ]),
      )
    ).rows[0]
    expect(malformed).toMatchObject({ commit_message_template: 'literal' })
    expect(commitPolicyFromRow(malformed).ok).toBe(false)
    const invalidBinding = await getRepoBinding(repoId)
    expect(invalidBinding?.commit_policy).toEqual({})
    expect(invalidBinding?.commit_policy_error).toBeTruthy()
    await setTemplate(validTemplate, types, scopes)
    const correctedFixture = await getRepoBinding(repoId)
    expect(correctedFixture?.commit_policy_error).toBeNull()
    expect(correctedFixture?.commit_policy).toMatchObject({
      commit_message_template: validTemplate,
      commit_types: types,
      commit_scopes: scopes,
    })
    console.info(
      JSON.stringify({
        fixture: 'invalid-stored-commit-policy-action-binding-read-v1',
        shape_accepted_by_sql: true,
        semantic_parser_rejected: true,
        invalid_binding_exposes_error: true,
        valid_control_visible: true,
        runtime_effect_attempted: false,
      }),
    )

    // #594 配对动作门实证：未配置与合法更正可推进，已存语义错误模板在动作门直接 fail-closed 阻断且不触发远端写。
    const {
      createManagedTicketTask: createCommitPolicyTask,
      getManagedTicket: getCommitPolicyTask,
    } = await import('./ticket-runtime.js')
    const { enqueueActionIntent: enqueueCommitAction } = await import('./action-store.js')
    const { diffDigest: computeCommitDiff } = await import('./ticket-workspace.js')
    const { fixtureTicketPackage: makeCommitPkg } = await import(
      '../../test-support/ticket-test-utils.js'
    )
    const gwBase = await mkdtemp(join(tmpdir(), 'keel-594-commit-gw-'))
    const gwRemote = join(gwBase, 'remote.git')
    const gwRoot = join(gwBase, 'repo')
    await run('git', ['init', '--bare', gwRemote])
    await run('git', ['--git-dir', gwRemote, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
    await run('git', ['init', '-b', 'main', gwRoot])
    await git(gwRoot, 'config', 'user.name', 'Keel Test')
    await git(gwRoot, 'config', 'user.email', 'keel@example.test')
    await writeFile(join(gwRoot, 'README.md'), '# gw\n')
    await git(gwRoot, 'add', '-A')
    await git(gwRoot, 'commit', '-m', 'init')
    const gwBaseSha = await git(gwRoot, 'rev-parse', 'HEAD')
    await git(gwRoot, 'push', '-u', gwRemote, 'main')
    await git(gwRoot, 'checkout', '-b', 'ai/cp-594')
    await asOwner((c) =>
      c.query('UPDATE repo SET remote_url=$2, local_path=$3 WHERE id=$1', [
        repoId,
        `file://${gwRemote}`,
        gwRoot,
      ]),
    )
    await setTemplate(null, null, null)
    const gwPkgPath = join(gwBase, 'pkg.json')
    await writeFile(gwPkgPath, JSON.stringify(makeCommitPkg({ ticketId: 'JT-CP-594' })))
    const createdTask = await createCommitPolicyTask(repoId, gwPkgPath, gwRoot)
    if (!createdTask.ok) throw createdTask.error
    await writeFile(join(gwRoot, 'feature.ts'), 'export const cp = 1\n')
    await git(gwRoot, 'add', '-A')
    await git(gwRoot, 'commit', '-m', 'feat(fixture): add feature')
    const gwHeadSha = await git(gwRoot, 'rev-parse', 'HEAD')
    const gwDiff = await computeCommitDiff(gwRoot, gwBaseSha, gwHeadSha)
    if (!gwDiff.ok) throw gwDiff.error
    const policyRes = await recordDelegationPolicy({
      schema_version: '1.0',
      id: randomUUID(),
      policy_id: 'pol-cp-594',
      version: 1,
      approved_by_owner: 'owner-cp',
      created_at: '2026-12-01T00:00:00.000Z',
      project_id: repoId,
      valid_from: '2026-12-01T00:00:00.000Z',
      approved_at: '2026-12-01T00:00:00.000Z',
      rules: [
        {
          id: 'r-cp-594',
          decision_kinds: ['approval'],
          actions: ['push_and_pr'],
          resource_selectors: ['*'],
          environments: ['production'],
          reversibility: 'reversible',
          impact_limits: {
            environments: ['production'],
            reversibilities: ['reversible'],
            max_affected_resources: 4,
          },
          budget_limits: { max_attempts: 5 },
          required_evidence: [],
          required_checks: [],
          mode: 'delegated',
        },
      ],
    })
    if (!policyRes.ok) throw policyRes.error
    let prCalls = 0
    const prGw: PullRequestGateway = {
      async createPullRequest() {
        prCalls += 1
        return ok({ number: prCalls, url: `https://example.test/pr/${prCalls}`, created: true })
      },
    }
    const pushGw = new GitCliPushGateway(null)
    // Case A: 已存语义无效模板 ('literal') -> 动作门 BLOCKED 且零外部写
    await setTemplate('literal', types, scopes)
    await asRole('keel_control', async (c) => {
      await c.query(`UPDATE managed_ticket_task SET status='RUNNING' WHERE id=$1`, [
        createdTask.value,
      ])
      await enqueueCommitAction(c, {
        task_id: createdTask.value,
        project_id: repoId,
        repo_id: repoId,
        remote_url: `file://${gwRemote}`,
        base_branch: 'main',
        head_branch: 'ai/cp-594',
        head_sha: gwHeadSha,
        diff_digest: gwDiff.value,
        environment: 'production',
        reversibility: 'reversible',
        affected_resources: [`file://${gwRemote}`, 'branch:ai/cp-594', 'base:main'],
        pr_title: 'feat(fixture): invalid cfg test',
        pr_body: 'body',
        created_at: NOW,
      })
    })
    const invalidGwRes = await runActionGatewayOnce({
      push: pushGw,
      pullRequests: prGw,
      now: () => NOW,
    })
    expect(invalidGwRes).toMatchObject({ ok: true, value: { status: 'BLOCKED' } })
    expect(prCalls).toBe(0)
    expect(await getCommitPolicyTask(createdTask.value)).toMatchObject({
      ok: true,
      value: { status: 'PAUSED', last_error: expect.stringContaining('ACTION_BLOCKED:') },
    })

    // Case B: 修正为合法模板并恢复 WAITING_GATEWAY 后重新入队 -> 动作门放行并成功创建 PR
    await setTemplate(format, types, scopes)
    await asRole('keel_control', async (c) => {
      await c.query(
        `UPDATE managed_ticket_task SET status='READY', control_generation=control_generation+1, last_error=NULL WHERE id=$1`,
        [createdTask.value],
      )
    })
    await writeFile(join(gwRoot, 'feature.ts'), 'export const cp = 2\n')
    await git(gwRoot, 'add', '-A')
    await git(gwRoot, 'commit', '-m', 'feat(fixture): valid feature')
    const gwHeadSha2 = await git(gwRoot, 'rev-parse', 'HEAD')
    const gwDiff2 = await computeCommitDiff(gwRoot, gwBaseSha, gwHeadSha2)
    if (!gwDiff2.ok) throw gwDiff2.error
    await asRole('keel_control', async (c) => {
      await c.query(`UPDATE managed_ticket_task SET status='RUNNING' WHERE id=$1`, [
        createdTask.value,
      ])
      await enqueueCommitAction(c, {
        task_id: createdTask.value,
        project_id: repoId,
        repo_id: repoId,
        remote_url: `file://${gwRemote}`,
        base_branch: 'main',
        head_branch: 'ai/cp-594',
        head_sha: gwHeadSha2,
        diff_digest: gwDiff2.value,
        environment: 'production',
        reversibility: 'reversible',
        affected_resources: [`file://${gwRemote}`, 'branch:ai/cp-594', 'base:main'],
        pr_title: 'feat(fixture): valid cfg test',
        pr_body: 'body',
        created_at: '2026-12-08T12:01:00.000Z',
      })
    })
    const validGwRes = await runActionGatewayOnce({
      push: pushGw,
      pullRequests: prGw,
      now: () => '2026-12-08T12:01:00.000Z',
    })
    expect(validGwRes).toMatchObject({ ok: true, value: { status: 'SUCCEEDED' } })
    expect(prCalls).toBe(1)
  })

  it('execute 注入 commit_author 并拦截违规提交触发 COMMIT_POLICY_VIOLATION 返工；合入时按模板渲染 commitTitle 与 commitMessage', async () => {
    const base = await mkdtemp(join(tmpdir(), 'keel-t4-commit-'))
    const remote = join(base, 'remote.git')
    const root = join(base, 'repo')
    const worktreeRoot = join(base, 'worktrees')
    await mkdir(worktreeRoot, { recursive: true })
    await run('git', ['init', '--bare', remote])
    await run('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
    await run('git', ['init', '-b', 'main', root])
    await git(root, 'config', 'user.name', 'Keel Test')
    await git(root, 'config', 'user.email', 'keel@example.test')
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'src', 'index.ts'), 'export const base = true\n')
    await git(root, 'add', '-A')
    await git(root, 'commit', '-m', 'initial')
    await git(root, 'remote', 'add', 'origin', remote)
    await git(root, 'push', '-u', 'origin', 'main')

    const repoId = randomUUID()
    const remoteUrl = `file://${remote}`
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo(
           id,provider,remote_url,default_branch,local_path,issue_writeback,
           merge_method,delete_branch_on_merge,protected_paths,max_auto_merge_files,
           commit_author,commit_message_template,commit_message_check,commit_types,commit_scopes,
           merge_commit_title_template,merge_commit_body_template
         ) VALUES($1,'github',$2,'main',$3,'comment_and_close','squash',true,NULL,30,
                  'Keel Release Bot <release@keel.test>',
                  '{type}({scope}): {summary}',
                  '^(feat|fix)\\(control\\): ',
                  $4,$5,
                  '{type}({scope}): {summary} (#{issue_number})',
                  'Closes #{issue_number} · PR #{pr_number}')`,
        [repoId, remoteUrl, root, ['feat', 'fix'], ['control', 'fact']],
      ),
    )
    const recorded = await recordDelegationPolicy(zeroTouchPolicy(repoId, remoteUrl))
    if (!recorded.ok) throw new Error(recorded.error.detail)

    const routePkg = fixtureRoutePackage({
      completionTarget: 'merged',
      capabilityMode: 'needs-only',
    }) as unknown as JstackRoutePackage
    const packagePath = join(base, 'route-package.json')
    await writeFile(packagePath, JSON.stringify(routePkg))

    const created = await createManagedWorkflow(repoId, packagePath, '完成提交模板闭环', {
      scopePaths: ['src'],
      worktreeRoot,
      externalIssue: 'acme/widget#247',
    })
    if (!created.ok) throw new Error(created.error.detail)

    let executeRound = 0
    let observedCommitAuthor: { readonly name: string; readonly email: string } | undefined
    let sawPolicyReworkSection = false
    const stageWorker = {
      harness: 'pi',
      toolInventory: ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash'],
      run: async (input: Parameters<ManagedTicketWorker['run']>[0]) => {
        if (input.stage === 'execute') {
          executeRound += 1
          observedCommitAuthor = input.commit_author
          if (input.context.sections.some((s) => s.id === 'commit_policy_rework')) {
            sawPolicyReworkSection = true
          }
          if (executeRound === 1) {
            const full = join(input.workspace_path, 'src', 'feature.ts')
            await mkdir(dirname(full), { recursive: true })
            await writeFile(full, 'export const feature = 1\n')
            await git(input.workspace_path, 'add', '-A')
            await git(input.workspace_path, 'commit', '-m', 'wip bad commit message')
          } else {
            await git(input.workspace_path, 'reset', '--soft', input.input_commit)
            const full = join(input.workspace_path, 'src', 'feature.ts')
            await writeFile(full, 'export const feature = 2\n')
            await git(input.workspace_path, 'add', '-A')
            await git(input.workspace_path, 'commit', '-m', 'feat(control): add template support')
          }
          const sha = await git(input.workspace_path, 'rev-parse', 'HEAD')
          return {
            ok: true as const,
            value: {
              usage: {
                tokens_in: 50,
                tokens_out: 25,
                cost_usd: 0.01,
                cost_basis: 'billed' as const,
              },
              output: {
                schema_version: '1.0' as const,
                stage: 'execute' as const,
                status: 'completed' as const,
                summary: `round ${executeRound}`,
                commit: sha,
              },
            },
          }
        }
        if (input.stage === 'verify') {
          return {
            ok: true as const,
            value: {
              usage: {
                tokens_in: 40,
                tokens_out: 20,
                cost_usd: 0.01,
                cost_basis: 'billed' as const,
              },
              output: {
                schema_version: '1.0' as const,
                stage: 'verify' as const,
                status: 'completed' as const,
                summary: 'verify ok',
                worktree_head: input.input_commit,
                checks: [
                  {
                    command: 'pnpm test',
                    exit_code: 0,
                    passed: true,
                    output_digest: sha256Text('ok'),
                    output_excerpt: 'ok',
                  },
                ],
              },
            },
          }
        }
        if (input.stage === 'review') {
          const digest = await diffDigest(
            input.workspace_path,
            input.baseline_commit,
            input.input_commit,
          )
          if (!digest.ok) throw new Error(digest.error.detail)
          return {
            ok: true as const,
            value: {
              usage: {
                tokens_in: 40,
                tokens_out: 20,
                cost_usd: 0.01,
                cost_basis: 'billed' as const,
              },
              output: {
                schema_version: '1.0' as const,
                stage: 'review' as const,
                status: 'completed' as const,
                summary: 'review ok',
                review: {
                  reviewed_commit: input.input_commit,
                  diff_digest: digest.value,
                  findings: [],
                },
              },
            },
          }
        }
        const branch = await git(input.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
        return {
          ok: true as const,
          value: {
            usage: { tokens_in: 20, tokens_out: 10, cost_usd: 0.01, cost_basis: 'billed' as const },
            output: {
              schema_version: '1.0' as const,
              stage: 'land' as const,
              status: 'completed' as const,
              summary: 'land ok',
              land: {
                commit: input.input_commit,
                branch,
                action_intent: {
                  kind: 'push_and_pr' as const,
                  remote: 'origin',
                  pr_title: 'feat(control): add template support',
                  pr_body: 'PR body',
                },
              },
            },
          },
        }
      },
    }

    const claudeReviewWorker = {
      ...stageWorker,
      harness: 'claude-code',
      toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
    }
    const gateway = new FakePrGateway()
    const workflowId = created.value
    const worker: ManagedWorkflowWorker = {
      ...stageWorker,
      selectStage: (stage) => (stage === 'review' ? claudeReviewWorker : stageWorker),
      pullRequests: gateway,
      plan: async () => ({
        ok: true as const,
        value: {
          usage: { tokens_in: 50, tokens_out: 25, cost_usd: 0.005, cost_basis: 'billed' as const },
          output: {
            ...fixtureRoutePlan('XS', 1),
            tickets: [
              {
                key: 'ticket-1',
                ticket_id: 'JT-T4-1',
                title: '完成提交模板闭环',
                size: 'XS',
                depends_on: [],
                scope_paths: ['src'],
                acceptance: ['commit policy passed'],
              },
            ],
          },
        },
      }),
    }

    let tickMs = Date.parse(NOW)
    const nextIso = () => new Date(++tickMs).toISOString()
    const actionDeps = {
      push: new GitCliPushGateway(null),
      pullRequests: gateway,
      pullRequestMerge: gateway,
      pullRequestStates: gateway,
      now: nextIso,
    }
    const checkDeps = { checks: gateway, pullRequestStates: gateway, now: nextIso }

    for (let i = 0; i < 10; i++) {
      const t = await tickManagedWorkflow(worker, workflowId)
      if (!t.ok) throw new Error(t.error.detail)
      if (t.value?.status === 'PAUSED' || t.value?.status === 'FAILED') {
        throw new Error(`unexpected halt: ${t.value.status} ${t.value.error ?? ''}`)
      }
      if (t.value?.status === 'WAITING_GATEWAY') break
    }
    expect(executeRound).toBe(2)
    expect(sawPolicyReworkSection).toBe(true)
    expect(observedCommitAuthor).toEqual({ name: 'Keel Release Bot', email: 'release@keel.test' })

    await runActionGatewayOnce(actionDeps)
    await runCheckGatewayOnce(checkDeps)

    const taskRow = await asRole('keel_control', (c) =>
      c.query<{ id: string }>(
        `SELECT ticket_task_id AS id FROM managed_workflow_node WHERE workflow_id=$1 LIMIT 1`,
        [workflowId],
      ),
    )
    const taskId = taskRow.rows[0]?.id ?? ''
    const readyTask = await getManagedTicket(taskId)
    expect(readyTask.ok && readyTask.value.status).toBe('MERGING')
    const headRow = await asRole('keel_control', (c) =>
      c.query<{ head_sha: string }>(
        `SELECT head_sha FROM managed_check_target WHERE task_id=$1 AND status='READY' LIMIT 1`,
        [taskId],
      ),
    )
    gateway.headSha = headRow.rows[0]?.head_sha ?? ''

    // 验证实际 branch commit author 为仓库配置身份。
    const ticketAfterPush = await getManagedTicket(taskId)
    if (!ticketAfterPush.ok) throw new Error('missing ticket')
    const gitAuthor = await git(
      ticketAfterPush.value.worktree_path,
      'log',
      '-1',
      '--format=%an <%ae>',
      gateway.headSha,
    )
    expect(gitAuthor).toBe('Keel Release Bot <release@keel.test>')

    // 运行 merge_pr 并确认 commit_title / commit_message 按模板渲染传入 GitHub。
    await runActionGatewayOnce(actionDeps)
    expect(gateway.mergeCalls).toHaveLength(1)
    expect(gateway.mergeCalls[0]?.commitTitle).toBe('feat(control): add template support (#247)')
    expect(gateway.mergeCalls[0]?.commitMessage).toBe('Refs #247 · PR #77')
    const mergedTask = await getManagedTicket(taskId)
    expect(mergedTask.ok && mergedTask.value.status).toBe('MERGED')
  })

  it('merge_pr 合前模板或 commit_message_check 校验失败时禁止合并、阻塞 outbox 并降级 WAITING_HUMAN 回写原因', async () => {
    const base = await mkdtemp(join(tmpdir(), 'keel-t4-fail-'))
    const remote = join(base, 'remote.git')
    const root = join(base, 'repo')
    const worktreeRoot = join(base, 'worktrees')
    await mkdir(worktreeRoot, { recursive: true })
    await run('git', ['init', '--bare', remote])
    await run('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
    await run('git', ['init', '-b', 'main', root])
    await git(root, 'config', 'user.name', 'Keel Test')
    await git(root, 'config', 'user.email', 'keel@example.test')
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'src', 'index.ts'), 'export const base = true\n')
    await git(root, 'add', '-A')
    await git(root, 'commit', '-m', 'initial')
    await git(root, 'remote', 'add', 'origin', remote)
    await git(root, 'push', '-u', 'origin', 'main')

    const repoId = randomUUID()
    const remoteUrl = `file://${remote}`
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo(
           id,provider,remote_url,default_branch,local_path,issue_writeback,
           merge_method,delete_branch_on_merge,protected_paths,max_auto_merge_files,
           commit_types,commit_scopes,merge_commit_title_template
         ) VALUES($1,'github',$2,'main',$3,'comment_and_close','squash',true,NULL,30,$4,$5,$6)`,
        [repoId, remoteUrl, root, ['feat'], ['control'], '{type}({scope}): {summary}'],
      ),
    )
    await recordDelegationPolicy(zeroTouchPolicy(repoId, remoteUrl))
    const routePkg = fixtureRoutePackage({
      completionTarget: 'merged',
      capabilityMode: 'needs-only',
    }) as unknown as JstackRoutePackage
    const packagePath = join(base, 'route-package.json')
    await writeFile(packagePath, JSON.stringify(routePkg))

    // 无 externalIssue 的任务，稍后管理员把 merge_commit_title_template 改成需要 {issue_number}。
    const created = await createManagedWorkflow(
      repoId,
      packagePath,
      '缺少 issue_number 的模板失败测试',
      {
        scopePaths: ['src'],
        worktreeRoot,
        externalIssue: 'acme/widget#247',
      },
    )
    if (!created.ok) throw new Error(created.error.detail)

    const gateway = new FakePrGateway()
    const stageWorker = {
      harness: 'pi',
      toolInventory: ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash'],
      run: async (input: Parameters<ManagedTicketWorker['run']>[0]) => {
        if (input.stage === 'execute') {
          await writeFile(join(input.workspace_path, 'src', 'file.ts'), 'export const x = 1\n')
          await git(input.workspace_path, 'add', '-A')
          await git(input.workspace_path, 'commit', '-m', 'feat(control): change')
          const sha = await git(input.workspace_path, 'rev-parse', 'HEAD')
          return {
            ok: true as const,
            value: {
              usage: {
                tokens_in: 10,
                tokens_out: 10,
                cost_usd: 0.01,
                cost_basis: 'billed' as const,
              },
              output: {
                schema_version: '1.0' as const,
                stage: 'execute' as const,
                status: 'completed' as const,
                summary: 'ok',
                commit: sha,
              },
            },
          }
        }
        if (input.stage === 'verify') {
          return {
            ok: true as const,
            value: {
              usage: {
                tokens_in: 10,
                tokens_out: 10,
                cost_usd: 0.01,
                cost_basis: 'billed' as const,
              },
              output: {
                schema_version: '1.0' as const,
                stage: 'verify' as const,
                status: 'completed' as const,
                summary: 'ok',
                worktree_head: input.input_commit,
                checks: [
                  {
                    command: 'pnpm test',
                    exit_code: 0,
                    passed: true,
                    output_digest: sha256Text('ok'),
                    output_excerpt: 'ok',
                  },
                ],
              },
            },
          }
        }
        if (input.stage === 'review') {
          const digest = await diffDigest(
            input.workspace_path,
            input.baseline_commit,
            input.input_commit,
          )
          if (!digest.ok) throw new Error(digest.error.detail)
          return {
            ok: true as const,
            value: {
              usage: {
                tokens_in: 10,
                tokens_out: 10,
                cost_usd: 0.01,
                cost_basis: 'billed' as const,
              },
              output: {
                schema_version: '1.0' as const,
                stage: 'review' as const,
                status: 'completed' as const,
                summary: 'ok',
                review: {
                  reviewed_commit: input.input_commit,
                  diff_digest: digest.value,
                  findings: [],
                },
              },
            },
          }
        }
        const branch = await git(input.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
        return {
          ok: true as const,
          value: {
            usage: { tokens_in: 10, tokens_out: 10, cost_usd: 0.01, cost_basis: 'billed' as const },
            output: {
              schema_version: '1.0' as const,
              stage: 'land' as const,
              status: 'completed' as const,
              summary: 'ok',
              land: {
                commit: input.input_commit,
                branch,
                action_intent: {
                  kind: 'push_and_pr' as const,
                  remote: 'origin',
                  pr_title: 'feat(control): change',
                  pr_body: 'body',
                },
              },
            },
          },
        }
      },
    }
    const worker: ManagedWorkflowWorker = {
      ...stageWorker,
      selectStage: (s) =>
        s === 'review'
          ? {
              ...stageWorker,
              harness: 'claude-code',
              toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
            }
          : stageWorker,
      pullRequests: gateway,
      plan: async () => ({
        ok: true as const,
        value: {
          usage: { tokens_in: 10, tokens_out: 10, cost_usd: 0.01, cost_basis: 'billed' as const },
          output: {
            ...fixtureRoutePlan('XS', 1),
            tickets: [
              {
                key: 'ticket-1',
                ticket_id: 'JT-T4-2',
                title: '模板失败降级测试',
                size: 'XS',
                depends_on: [],
                scope_paths: ['src'],
                acceptance: ['ok'],
              },
            ],
          },
        },
      }),
    }
    let tickMs = Date.parse(NOW)
    const nextIso = () => new Date(++tickMs).toISOString()
    const actionDeps = {
      push: new GitCliPushGateway(null),
      pullRequests: gateway,
      pullRequestMerge: gateway,
      pullRequestStates: gateway,
      now: nextIso,
    }
    const checkDeps = { checks: gateway, pullRequestStates: gateway, now: nextIso }

    for (let i = 0; i < 6; i++) {
      const t = await tickManagedWorkflow(worker, created.value)
      if (!t.ok) throw new Error(t.error.detail)
      if (t.value?.status === 'WAITING_GATEWAY') break
    }
    await runActionGatewayOnce(actionDeps)
    await runCheckGatewayOnce(checkDeps)

    const taskId =
      (
        await asRole('keel_control', (c) =>
          c.query<{ id: string }>(
            `SELECT ticket_task_id AS id FROM managed_workflow_node WHERE workflow_id=$1`,
            [created.value],
          ),
        )
      ).rows[0]?.id ?? ''
    gateway.headSha =
      (
        await asRole('keel_control', (c) =>
          c.query<{ head_sha: string }>(
            `SELECT head_sha FROM managed_check_target WHERE task_id=$1`,
            [taskId],
          ),
        )
      ).rows[0]?.head_sha ?? ''

    // 合并前管理员将 commit_message_check 设为严格不匹配的前缀，强制合前模板校验失败。
    await asOwner((c) =>
      c.query(`UPDATE repo SET commit_message_check=$2 WHERE id=$1`, [
        repoId,
        '^\\[REQUIRED-PREFIX\\] ',
      ]),
    )

    const mergeAttempt = await runActionGatewayOnce(actionDeps)
    expect(mergeAttempt.ok).toBe(true)
    expect(mergeAttempt.ok && mergeAttempt.value?.status).toBe('BLOCKED')
    expect(gateway.mergeCalls).toHaveLength(0)

    const downgraded = await getManagedTicket(taskId)
    expect(downgraded.ok && downgraded.value.status).toBe('WAITING_HUMAN')
    const writeback = await asOwner((c) =>
      c.query<{ body: string }>(
        `SELECT body FROM issue_delivery WHERE repo_id=$1 AND event_name='waiting_human' ORDER BY id DESC LIMIT 1`,
        [repoId],
      ),
    )
    expect(writeback.rows[0]?.body).toContain('commit_policy')
    expect(writeback.rows[0]?.body).toContain('commit_message_check')

    // 若人工显式 approve 覆写，可以放行完成合并。
    const approved = await resolveManagedPrDecision({
      taskId,
      decision: 'approve',
      headSha: gateway.headSha,
      reason: '人工确认放行模板例外',
      now: nextIso(),
    })
    expect(approved.ok).toBe(true)
    const afterApprove = await runActionGatewayOnce(actionDeps)
    expect(afterApprove.ok && afterApprove.value?.status).toBe('SUCCEEDED')
    expect(gateway.mergeCalls).toHaveLength(1)
  })

  it('merge_pr 按 merge_commit_title_max_length 收缩描述保留 (#issue)，无法收缩时阻断合并', async () => {
    const base = await mkdtemp(join(tmpdir(), 'keel-t4-maxlen-'))
    const remote = join(base, 'remote.git')
    const root = join(base, 'repo')
    const worktreeRoot = join(base, 'worktrees')
    await mkdir(worktreeRoot, { recursive: true })
    await run('git', ['init', '--bare', remote])
    await run('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
    await run('git', ['init', '-b', 'main', root])
    await git(root, 'config', 'user.name', 'Keel Test')
    await git(root, 'config', 'user.email', 'keel@example.test')
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'src', 'index.ts'), 'export const base = true\n')
    await git(root, 'add', '-A')
    await git(root, 'commit', '-m', 'initial')
    await git(root, 'remote', 'add', 'origin', remote)
    await git(root, 'push', '-u', 'origin', 'main')

    const repoId = randomUUID()
    const remoteUrl = `file://${remote}`
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo(
           id,provider,remote_url,default_branch,local_path,issue_writeback,
           merge_method,delete_branch_on_merge,protected_paths,max_auto_merge_files,
           commit_types,commit_scopes,merge_commit_title_template,merge_commit_title_max_length
         ) VALUES($1,'github',$2,'main',$3,'comment_and_close','squash',true,NULL,30,$4,$5,$6,$7)`,
        [
          repoId,
          remoteUrl,
          root,
          ['feat'],
          ['control'],
          '{type}({scope}): {summary} (#{issue_number})',
          50,
        ],
      ),
    )
    await recordDelegationPolicy(zeroTouchPolicy(repoId, remoteUrl))
    const routePkg = fixtureRoutePackage({
      completionTarget: 'merged',
      capabilityMode: 'needs-only',
    }) as unknown as JstackRoutePackage
    const packagePath = join(base, 'route-package.json')
    await writeFile(packagePath, JSON.stringify(routePkg))

    const created = await createManagedWorkflow(repoId, packagePath, '限长收缩测试', {
      scopePaths: ['src'],
      worktreeRoot,
      externalIssue: 'acme/widget#247',
    })
    if (!created.ok) throw new Error(created.error.detail)

    const gateway = new FakePrGateway()
    const stageWorker = {
      harness: 'pi',
      toolInventory: ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash'],
      run: async (input: Parameters<ManagedTicketWorker['run']>[0]) => {
        if (input.stage === 'execute') {
          await writeFile(join(input.workspace_path, 'src', 'file.ts'), 'export const x = 1\n')
          await git(input.workspace_path, 'add', '-A')
          await git(
            input.workspace_path,
            'commit',
            '-m',
            `feat(control): ${'very-long-summary-segment-'.repeat(3)}end`,
          )
          const sha = await git(input.workspace_path, 'rev-parse', 'HEAD')
          return {
            ok: true as const,
            value: {
              usage: {
                tokens_in: 10,
                tokens_out: 10,
                cost_usd: 0.01,
                cost_basis: 'billed' as const,
              },
              output: {
                schema_version: '1.0' as const,
                stage: 'execute' as const,
                status: 'completed' as const,
                summary: 'ok',
                commit: sha,
              },
            },
          }
        }
        if (input.stage === 'verify') {
          return {
            ok: true as const,
            value: {
              usage: {
                tokens_in: 10,
                tokens_out: 10,
                cost_usd: 0.01,
                cost_basis: 'billed' as const,
              },
              output: {
                schema_version: '1.0' as const,
                stage: 'verify' as const,
                status: 'completed' as const,
                summary: 'ok',
                worktree_head: input.input_commit,
                checks: [
                  {
                    command: 'pnpm test',
                    exit_code: 0,
                    passed: true,
                    output_digest: sha256Text('ok'),
                    output_excerpt: 'ok',
                  },
                ],
              },
            },
          }
        }
        if (input.stage === 'review') {
          const digest = await diffDigest(
            input.workspace_path,
            input.baseline_commit,
            input.input_commit,
          )
          if (!digest.ok) throw new Error(digest.error.detail)
          return {
            ok: true as const,
            value: {
              usage: {
                tokens_in: 10,
                tokens_out: 10,
                cost_usd: 0.01,
                cost_basis: 'billed' as const,
              },
              output: {
                schema_version: '1.0' as const,
                stage: 'review' as const,
                status: 'completed' as const,
                summary: 'clean',
                review: {
                  reviewed_commit: input.input_commit,
                  diff_digest: digest.value,
                  findings: [],
                },
              },
            },
          }
        }
        const branch = await git(input.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
        return {
          ok: true as const,
          value: {
            usage: { tokens_in: 10, tokens_out: 10, cost_usd: 0.01, cost_basis: 'billed' as const },
            output: {
              schema_version: '1.0' as const,
              stage: 'land' as const,
              status: 'completed' as const,
              summary: 'pr',
              land: {
                branch,
                commit: input.input_commit,
                action_intent: {
                  kind: 'push_and_pr' as const,
                  remote: 'origin',
                  pr_title: 'feat(control): concise pr title',
                  pr_body: 'body',
                },
              },
            },
          },
        }
      },
    }
    const worker: ManagedWorkflowWorker = {
      ...stageWorker,
      selectStage: (s) =>
        s === 'review'
          ? {
              ...stageWorker,
              harness: 'claude-code',
              toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
            }
          : stageWorker,
      pullRequests: gateway,
      plan: async () => ({
        ok: true as const,
        value: {
          usage: { tokens_in: 10, tokens_out: 10, cost_usd: 0.01, cost_basis: 'billed' as const },
          output: {
            ...fixtureRoutePlan('XS', 1),
            tickets: [
              {
                key: 'ticket-1',
                ticket_id: 'JT-T4-3',
                title: '限长收缩测试',
                size: 'XS',
                depends_on: [],
                scope_paths: ['src'],
                acceptance: ['ok'],
              },
            ],
          },
        },
      }),
    }
    let tickMs = Date.parse(NOW)
    const nextIso = () => new Date(++tickMs).toISOString()
    const actionDeps = {
      push: new GitCliPushGateway(null),
      pullRequests: gateway,
      pullRequestMerge: gateway,
      pullRequestStates: gateway,
      now: nextIso,
    }
    const checkDeps = { checks: gateway, pullRequestStates: gateway, now: nextIso }

    for (let i = 0; i < 6; i++) {
      const t = await tickManagedWorkflow(worker, created.value)
      if (!t.ok) throw new Error(t.error.detail)
      if (t.value?.status === 'WAITING_GATEWAY') break
    }
    await runActionGatewayOnce(actionDeps)
    await runCheckGatewayOnce(checkDeps)

    const taskId =
      (
        await asRole('keel_control', (c) =>
          c.query<{ id: string }>(
            `SELECT ticket_task_id AS id FROM managed_workflow_node WHERE workflow_id=$1`,
            [created.value],
          ),
        )
      ).rows[0]?.id ?? ''
    gateway.headSha =
      (
        await asRole('keel_control', (c) =>
          c.query<{ head_sha: string }>(
            `SELECT head_sha FROM managed_check_target WHERE task_id=$1`,
            [taskId],
          ),
        )
      ).rows[0]?.head_sha ?? ''

    // 先把模板改为不可收缩骨架（固定长度 > 20）确认阻断合并，再改回可收缩模板确认合并保留 (#247)。
    await asOwner((c) =>
      c.query(
        `UPDATE repo SET merge_commit_title_template=$2, merge_commit_title_max_length=20 WHERE id=$1`,
        [repoId, 'release/{type}({scope}): #{issue_number}'],
      ),
    )
    const blocked = await runActionGatewayOnce(actionDeps)
    expect(blocked.ok && blocked.value?.status).toBe('BLOCKED')
    expect(gateway.mergeCalls).toHaveLength(0)

    await asOwner((c) =>
      c.query(
        `UPDATE repo SET merge_commit_title_template=$2, merge_commit_title_max_length=50 WHERE id=$1`,
        [repoId, '{type}({scope}): {summary} (#{issue_number})'],
      ),
    )
    const approved = await resolveManagedPrDecision({
      taskId,
      decision: 'approve',
      headSha: gateway.headSha,
      reason: '恢复可收缩模板并放行合并',
      now: nextIso(),
    })
    expect(approved.ok).toBe(true)
    const merged = await runActionGatewayOnce(actionDeps)
    expect(merged.ok && merged.value?.status).toBe('SUCCEEDED')
    expect(gateway.mergeCalls).toHaveLength(1)
    const mergedTitle = gateway.mergeCalls[0]?.commitTitle ?? ''
    expect([...mergedTitle].length).toBeLessThanOrEqual(50)
    expect(mergedTitle.endsWith(' (#247)')).toBe(true)
  })

  it('#509 high_autonomy 确定性规范化提交作者、机械标题格式与 PR 标题并重绑新 SHA；规则矛盾时诚实拒绝；超过 20 文件生成全覆盖评审分片', async () => {
    // 1. >20 文件评审分片覆盖 100% 变更文件，无静默遗漏
    const files45 = Array.from(
      { length: 45 },
      (_, i) => `src/area-${Math.floor(i / 5)}/file-${i}.ts`,
    )
    const segments = buildReviewDiffSegments(files45, 'base1234', 'head5678')
    expect(segments.map((s) => s.files.length)).toEqual([20, 20, 5])
    expect(segments.flatMap((s) => s.files)).toEqual(files45)
    expect(segments.every((s) => s.diffCommand.includes('git diff base1234..head5678 --'))).toBe(
      true,
    )

    // 2. 相同非规范机械输入在可调和规则下自动规范化，在矛盾规则下诚实失败（不伪造通过）
    const reconcilablePolicy = validateCommitPolicy({
      commit_author: 'Keel Release Bot <release@keel.test>',
      commit_message_template: '{type}({scope}): {summary}',
      commit_message_check: '^feat\\(control\\): ',
      commit_types: ['feat', 'fix'],
      commit_scopes: ['control'],
    })
    const contradictoryPolicy = validateCommitPolicy({
      commit_message_template: '{type}({scope}): {summary}',
      commit_message_check: '^JIRA-[0-9]+:',
      commit_types: ['feat'],
      commit_scopes: ['control'],
    })
    if (!reconcilablePolicy.ok || !contradictoryPolicy.ok) {
      throw new Error('unexpected invalid fixture policy')
    }
    const rawMechanicalTitle = 'FEAT（control）：  deliver   batch export  \n'
    expect(
      normalizeCommitSubjectForPolicy(reconcilablePolicy.value, rawMechanicalTitle),
    ).toMatchObject({
      ok: true,
      value: { subject: 'feat(control): deliver batch export', changed: true },
    })
    expect(normalizeCommitSubjectForPolicy(contradictoryPolicy.value, rawMechanicalTitle).ok).toBe(
      false,
    )

    // 3. 端到端 PG + Git：同一原始坏作者/坏格式提交在 high_autonomy + 可调和策略下自动重放并保留精确树摘要、
    //    重绑新 SHA 通过 verify/review/push_and_pr/merge_pr，且 PR 标题也被确定性规范化
    const base = await mkdtemp(join(tmpdir(), 'keel-509-norm-'))
    const remote = join(base, 'remote.git')
    const root = join(base, 'repo')
    const worktreeRoot = join(base, 'worktrees')
    await mkdir(worktreeRoot, { recursive: true })
    await run('git', ['init', '--bare', remote])
    await run('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
    await run('git', ['init', '-b', 'main', root])
    await git(root, 'config', 'user.name', 'Developer Local')
    await git(root, 'config', 'user.email', 'dev@local.test')
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'src', 'index.ts'), 'export const base = true\n')
    await git(root, 'add', '-A')
    await git(root, 'commit', '-m', 'initial')
    await git(root, 'remote', 'add', 'origin', remote)
    await git(root, 'push', '-u', 'origin', 'main')

    const repoId = randomUUID()
    const remoteUrl = `file://${remote}`
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo(
           id,provider,remote_url,default_branch,local_path,issue_writeback,
           merge_method,delete_branch_on_merge,protected_paths,max_auto_merge_files,
           autonomy_preset,commit_author,commit_message_template,commit_message_check,
           commit_types,commit_scopes,merge_commit_title_template,merge_commit_body_template
         ) VALUES($1,'github',$2,'main',$3,'comment_and_close','squash',true,'[]'::jsonb,0,
                  'high_autonomy','Keel Release Bot <release@keel.test>',
                  '{type}({scope}): {summary}','^feat\\(control\\): ',$4,$5,
                  '{type}({scope}): {summary} (#{issue_number})','PR #{pr_number}')`,
        [repoId, remoteUrl, root, ['feat', 'fix'], ['control']],
      ),
    )
    const recorded = await recordDelegationPolicy(zeroTouchPolicy(repoId, remoteUrl))
    if (!recorded.ok) throw new Error(recorded.error.detail)

    const routePkg = fixtureRoutePackage({
      completionTarget: 'merged',
      capabilityMode: 'needs-only',
    }) as unknown as JstackRoutePackage
    const packagePath = join(base, 'route-package.json')
    await writeFile(packagePath, JSON.stringify(routePkg))

    const created = await createManagedWorkflow(repoId, packagePath, '自动规范化提交元数据', {
      scopePaths: ['src'],
      worktreeRoot,
      externalIssue: 'acme/widget#509',
    })
    if (!created.ok) throw new Error(created.error.detail)

    let initialExecuteSha = ''
    let initialTreeSha = ''
    let verifySawHead = ''
    let reviewSawHead = ''
    let staleReplayRejected = false

    const stageWorker = {
      harness: 'pi',
      toolInventory: ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash'],
      run: async (input: Parameters<ManagedTicketWorker['run']>[0]) => {
        if (input.stage === 'execute') {
          const full = join(input.workspace_path, 'src', 'batch.ts')
          await mkdir(dirname(full), { recursive: true })
          await writeFile(full, 'export const batch = 31\n')
          await git(input.workspace_path, 'add', '-A')
          await git(input.workspace_path, 'config', 'user.name', 'Wrong Author')
          await git(input.workspace_path, 'config', 'user.email', 'wrong@local.test')
          await git(
            input.workspace_path,
            'commit',
            '-m',
            'FEAT（control）：  deliver  31 files cleanly',
          )
          initialExecuteSha = await git(input.workspace_path, 'rev-parse', 'HEAD')
          initialTreeSha = (await getCommitTreeSha(input.workspace_path, initialExecuteSha)) ?? ''
          return {
            ok: true as const,
            value: {
              usage: {
                tokens_in: 20,
                tokens_out: 10,
                cost_usd: 0.01,
                cost_basis: 'billed' as const,
              },
              output: {
                schema_version: '1.0' as const,
                stage: 'execute' as const,
                status: 'completed' as const,
                summary: 'committed unnormalized metadata',
                commit: initialExecuteSha,
              },
            },
          }
        }
        if (input.stage === 'verify') {
          verifySawHead = input.input_commit
          return {
            ok: true as const,
            value: {
              usage: {
                tokens_in: 20,
                tokens_out: 10,
                cost_usd: 0.01,
                cost_basis: 'billed' as const,
              },
              output: {
                schema_version: '1.0' as const,
                stage: 'verify' as const,
                status: 'completed' as const,
                summary: 'verify ok on normalized head',
                worktree_head: input.input_commit,
                checks: [
                  {
                    command: 'pnpm test',
                    exit_code: 0,
                    passed: true,
                    output_digest: sha256Text('ok'),
                    output_excerpt: 'ok',
                  },
                ],
              },
            },
          }
        }
        if (input.stage === 'review') {
          if (!staleReplayRejected) {
            staleReplayRejected = input.input_commit !== initialExecuteSha
          }
          reviewSawHead = input.input_commit
          const digest = await diffDigest(
            input.workspace_path,
            input.baseline_commit,
            input.input_commit,
          )
          if (!digest.ok) throw new Error(digest.error.detail)
          return {
            ok: true as const,
            value: {
              usage: {
                tokens_in: 20,
                tokens_out: 10,
                cost_usd: 0.01,
                cost_basis: 'billed' as const,
              },
              output: {
                schema_version: '1.0' as const,
                stage: 'review' as const,
                status: 'completed' as const,
                summary: 'review ok',
                review: {
                  reviewed_commit: input.input_commit,
                  diff_digest: digest.value,
                  findings: [],
                },
              },
            },
          }
        }
        const branch = await git(input.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
        return {
          ok: true as const,
          value: {
            usage: { tokens_in: 10, tokens_out: 5, cost_usd: 0.01, cost_basis: 'billed' as const },
            output: {
              schema_version: '1.0' as const,
              stage: 'land' as const,
              status: 'completed' as const,
              summary: 'land ok',
              land: {
                commit: input.input_commit,
                branch,
                action_intent: {
                  kind: 'push_and_pr' as const,
                  remote: 'origin',
                  pr_title: 'FEAT: deliver 31 files cleanly',
                  pr_body: 'PR body',
                },
              },
            },
          },
        }
      },
    }

    const gateway = new FakePrGateway()
    const worker: ManagedWorkflowWorker = {
      ...stageWorker,
      selectStage: () => stageWorker,
      pullRequests: gateway,
      plan: async () => ({
        ok: true as const,
        value: {
          usage: { tokens_in: 20, tokens_out: 10, cost_usd: 0.005, cost_basis: 'billed' as const },
          output: {
            ...fixtureRoutePlan('S', 1),
            tickets: [
              {
                key: 'ticket-1',
                ticket_id: 'JT-509-1',
                title: '自动规范化提交',
                size: 'S',
                depends_on: [],
                scope_paths: ['src'],
                acceptance: ['commit normalized'],
              },
            ],
          },
        },
      }),
    }

    for (let i = 0; i < 8; i++) {
      const t = await tickManagedWorkflow(worker, created.value)
      if (!t.ok) throw new Error(t.error.detail)
      if (t.value?.status === 'WAITING_GATEWAY') break
    }

    const taskId =
      (
        await asRole('keel_control', (c) =>
          c.query<{ id: string }>(
            `SELECT ticket_task_id AS id FROM managed_workflow_node WHERE workflow_id=$1`,
            [created.value],
          ),
        )
      ).rows[0]?.id ?? ''
    const taskRes = await getManagedTicket(taskId)
    expect(taskRes.ok).toBe(true)
    const normalizedHeadSha = verifySawHead
    expect(normalizedHeadSha).not.toBe('')
    expect(normalizedHeadSha).not.toBe(initialExecuteSha)
    expect(reviewSawHead).toBe(normalizedHeadSha)
    expect(staleReplayRejected).toBe(true)

    // 验证重放后树摘要精确一致，且提交作者/标题与归一化事件已落盘
    const wtPath = taskRes.ok ? (taskRes.value.worktree_path ?? '') : ''
    expect(await getCommitTreeSha(wtPath, normalizedHeadSha)).toBe(initialTreeSha)
    const finalLog = await git(wtPath, 'show', '-s', '--format=%an <%ae> | %s', normalizedHeadSha)
    expect(finalLog).toBe(
      'Keel Release Bot <release@keel.test> | feat(control): deliver 31 files cleanly',
    )
    const normEvents = await asRole('keel_control', (c) =>
      c.query<{ payload: { previousHeadSha: string; newHeadSha: string } }>(
        `SELECT payload FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedTicketCommitMetadataNormalized'`,
        [taskId],
      ),
    )
    expect(normEvents.rows[0]?.payload).toMatchObject({
      previousHeadSha: initialExecuteSha,
      newHeadSha: normalizedHeadSha,
    })

    let seq = 0
    const nextIso = () => new Date(Date.parse(NOW) + ++seq * 1000).toISOString()
    const actionDeps = {
      push: new GitCliPushGateway(null),
      pullRequests: gateway,
      pullRequestMerge: gateway,
      pullRequestStates: gateway,
      now: nextIso,
    }
    const checkDeps = { checks: gateway, pullRequestStates: gateway, now: nextIso }

    expect((await runActionGatewayOnce(actionDeps)).ok).toBe(true)
    expect(gateway.createCalls[0]?.title).toBe('feat(control): deliver 31 files cleanly')
    gateway.headSha = normalizedHeadSha
    await runCheckGatewayOnce(checkDeps)
    const merged = await runActionGatewayOnce(actionDeps)
    expect(merged.ok && merged.value?.status).toBe('SUCCEEDED')
    expect(gateway.mergeCalls[0]?.commitTitle).toBe(
      'feat(control): deliver 31 files cleanly (#509)',
    )
  })
})
