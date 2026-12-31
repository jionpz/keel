import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerRepoMain } from '../../cli/register-repo.js'
import { ok, type Result } from '../../contracts/errors.js'
import type {
  PullRequestGateway,
  PullRequestInfo,
  PullRequestInput,
} from '../../contracts/git-provider.js'
import type { IssueComment, IssueGateway } from '../../contracts/issue-gateway.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import type {
  RequiredCheckFact,
  RequiredCheckGateway,
  RequiredCheckObservationInput,
  RequiredCheckSnapshot,
} from '../../contracts/required-checks.js'
import { ZERO_USAGE } from '../../contracts/types.js'
import { CLAUDE_TOOL_INVENTORY_2_1_314 } from '../../execution/adapters/claude-code.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { GitCliPushGateway } from '../../fact/git-push.js'
import type { JstackRoutePackage, JstackRoutePlan } from '../../generated/managed.js'
import { sha256Text } from '../../shared/canonical-json.js'
import { detectTestWeakeningInDiff } from '../../shared/test-weakening.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import {
  LEGACY_ISSUE_BODY_SUPPLEMENT_CHARS,
  sanitizeIssueBodyForSpec,
  sanitizeLegacyTruncatedIssueBodyForSpec,
} from '../trusted-comments.js'
import { runActionGatewayOnce } from './action-gateway.js'
import { publishHighAutonomyPolicy } from './autonomy-policy.js'
import { runCheckGatewayOnce } from './check-gateway.js'
import {
  answerManagedTicketDecision,
  getDecisionRequest,
  listDelegationPolicies,
  openDecisionRequestForTicket,
} from './decision-store.js'
import { evaluateAndQueueMergeForReadyTicket } from './merge-controller.js'
import {
  extractExplicitRepoFilePaths,
  extractRequiredAndDeletedRepoFilePaths,
  extractStageObligationSnapshot,
  findMissingDeliverableFiles,
  isPullRequestMetadataOnlyObligation,
  queryWorkflowObligationLedger,
  readLatestObligationLedgerInTx,
  readWorkflowSourceInTx,
  reassignManagedWorkflowObligations,
  validateStageObligationVerifications,
} from './requirement-obligations.js'
import { syncManagedSpecSupplements } from './spec-supplement-sync.js'
import { buildSanitizedDiagnosisContext } from './supervisor-actions.js'
import { resetSupervisorScanCursor, tickTianwenSupervisor } from './tianwen-supervisor.js'
import { buildTicketContext, toolPlan } from './ticket-context.js'
import {
  collectActiveReworkNotes,
  extractRelativePathsFromText,
  extractReviewFindingPaths,
  loadTicketPackage,
} from './ticket-gates.js'
import { getManagedTicket, type ManagedTicketWorker, tickManagedTicket } from './ticket-runtime.js'
import {
  effectiveNodeScopePathsInTx,
  expandManagedTicketScopeInTx,
  findSameWorkflowSiblingScopeConflictsInTx,
  prepareScopeExpansionDecisionInTx,
} from './ticket-scope.js'
import { claimManagedTicketTask, listManagedTicketStagesInTx } from './ticket-store.js'
import { diffDigest } from './ticket-workspace.js'
import {
  commitManagedWorkflowPlan,
  createManagedWorkflow,
  getManagedWorkflowProjection,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 90_000 })

const run = promisify(execFile)
const tempRoots: string[] = []

function must<T>(val: T | null | undefined, label = 'expected defined value'): T {
  if (val === null || val === undefined) {
    throw new Error(`missing ${label}`)
  }
  return val
}

async function makeTempRoot(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  tempRoots.push(dir)
  return dir
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await run('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Keel Test',
      GIT_AUTHOR_EMAIL: 'keel@example.test',
      GIT_COMMITTER_NAME: 'Keel Test',
      GIT_COMMITTER_EMAIL: 'keel@example.test',
    },
  })
  return res.stdout.trim()
}

class SimplePrGateway implements PullRequestGateway, PullRequestStateGateway {
  prNumber = 721
  prUrl = 'https://github.com/acme/batch4/pull/721'
  headBranch = ''
  baseBranch = 'main'
  headSha = ''
  state: 'open' | 'closed' = 'open'
  merged = false
  changedFiles: readonly string[] = ['src/index.ts']

  async createPullRequest(input: PullRequestInput): Promise<Result<PullRequestInfo>> {
    this.headBranch = input.headBranch
    this.baseBranch = input.baseBranch
    if (typeof input.expectedHeadSha === 'string' && input.expectedHeadSha !== '') {
      this.headSha = input.expectedHeadSha
    }
    return ok({ number: this.prNumber, url: this.prUrl, created: true })
  }

  async findExistingPullRequest(input: PullRequestInput): Promise<Result<PullRequestInfo | null>> {
    if (this.headBranch === '' || input.headBranch !== this.headBranch) return ok(null)
    if (typeof input.expectedHeadSha === 'string' && input.expectedHeadSha !== '') {
      this.headSha = input.expectedHeadSha
    }
    return ok({ number: this.prNumber, url: this.prUrl, created: false })
  }

  async getPullRequest() {
    return ok({
      number: this.prNumber,
      url: this.prUrl,
      state: this.state,
      merged: this.merged,
      mergedAt: null,
      mergeSha: null,
      closedAt: null,
      headSha: this.headSha,
      headBranch: this.headBranch,
      baseBranch: this.baseBranch,
      mergeable: true,
      mergeableState: 'clean',
    })
  }

  async listPullRequestFiles() {
    return ok(this.changedFiles.map((filename) => ({ filename, previousFilename: null })))
  }
}

class GreenChecksGateway implements RequiredCheckGateway {
  baseSha = ''
  headBranch = ''
  prUrl = 'https://github.com/acme/batch4/pull/721'

  async observeRequiredChecks(
    input: RequiredCheckObservationInput,
  ): Promise<Result<RequiredCheckSnapshot>> {
    const sha = input.expectedHeadSha ?? ''
    const checks: readonly RequiredCheckFact[] = [
      {
        name: 'ci/test',
        conclusion: 'success',
        externalId: 'run-1',
        detailsUrl: 'https://github.com/acme/batch4/actions/runs/1',
        source: 'check_run',
      },
    ]
    return ok({
      repoId: input.repoId,
      repo: 'acme/batch4',
      remoteUrl: input.remoteUrl,
      prNumber: input.prNumber,
      prUrl: this.prUrl,
      prState: 'open',
      prMerged: false,
      prMergeable: true,
      prMergeableState: 'clean',
      headBranch: this.headBranch,
      baseBranch: 'main',
      headSha: sha,
      ...(this.baseSha === '' ? {} : { baseSha: this.baseSha }),
      observedAt: input.observedAt,
      checks,
    })
  }
}

async function setupGitRepoAndRegister(input: {
  readonly baseDir: string
  readonly preset?: 'conservative' | 'high-autonomy'
  readonly files?: Readonly<Record<string, string>>
  readonly remoteUrlOverride?: string
}) {
  const remote = join(input.baseDir, 'remote.git')
  const remoteUrl = input.remoteUrlOverride ?? `file://${remote}`
  const root = join(input.baseDir, 'repo')
  const worktreeRoot = join(input.baseDir, 'worktrees')
  await mkdir(worktreeRoot, { recursive: true })
  await run('git', ['init', '--bare', remote])
  await run('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
  await run('git', ['init', '-b', 'main', root])
  await git(root, 'config', 'user.name', 'Keel Test')
  await git(root, 'config', 'user.email', 'keel@example.test')

  const initialFiles = input.files ?? { 'src/index.ts': 'export const init = 1\n' }
  for (const [rel, content] of Object.entries(initialFiles)) {
    const full = join(root, rel)
    await mkdir(join(full, '..'), { recursive: true })
    await writeFile(full, content, 'utf8')
  }
  await git(root, 'add', '-A')
  await git(root, 'commit', '-m', 'chore: initial baseline')
  if (remoteUrl.startsWith('file://')) {
    await git(root, 'remote', 'add', 'origin', remoteUrl)
    await git(root, 'push', '-u', 'origin', 'main')
  }
  const baselineSha = await git(root, 'rev-parse', 'HEAD')

  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  process.exitCode = undefined
  try {
    await registerRepoMain([
      remoteUrl,
      '--local-path',
      root,
      '--autonomy-preset',
      input.preset ?? 'conservative',
      '--owner',
      'owner-batch4',
      '--confirm',
    ])
  } finally {
    vi.restoreAllMocks()
    process.exitCode = undefined
  }

  const repoId = (
    await asOwner((c) =>
      c.query<{ id: string }>('SELECT id FROM repo WHERE remote_url=$1', [remoteUrl]),
    )
  ).rows[0]?.id
  if (repoId === undefined) throw new Error('missing registered repoId')

  return { repoId, remote, remoteUrl, root, worktreeRoot, baselineSha }
}

beforeEach(async () => {
  resetSupervisorScanCursor()
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterEach(async () => {
  vi.restoreAllMocks()
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

afterAll(closePool)

describe('Issue #721 批次四（13 项：#2, #3, #9, #11, #13, #24, #30, #34, #36, #37, #38, #39, #40）集成回归', () => {
  it('#36 规划拆票子票在 execute/review 注入独立 workflow_source_request 原文与字面代码块，超 48k 时 100% 保真代码块且不超 60k token 预算', async () => {
    const baseDir = await makeTempRoot('keel-721-36-')
    const { repoId, worktreeRoot } = await setupGitRepoAndRegister({
      baseDir,
      files: {
        'packages/auth/src/index.ts': 'export const auth = true\n',
        'packages/billing/src/index.ts': 'export const billing = true\n',
      },
    })

    const pkg = fixtureRoutePackage({
      planningContract: 'advisory',
      completionTarget: 'branch_ready',
    }) as unknown as JstackRoutePackage
    const pkgPath = join(baseDir, 'route-pkg.json')
    await writeFile(pkgPath, JSON.stringify(pkg), 'utf8')

    const literalCodeBlock = [
      '```json',
      '{',
      '  "exact_protocol_key": "KEEL_LITERAL_SPEC_721_36",',
      '  "retry_intervals_ms": [250, 1000, 4000]',
      '}',
      '```',
    ].join('\n')
    const longIrrelevantBackground = Array.from(
      { length: 1400 },
      (_, idx) => `第 ${idx + 1} 段历史背景流水账：仅作旧系统迁移记录参考，无具体代码规范要求。`,
    ).join('\n\n')
    const over48kRequest = [
      'GitHub issue acme/batch4#36：[Epic] 拆分鉴权与账单模块并严格按字面 JSON 配置落地',
      '',
      '## 历史背景',
      longIrrelevantBackground,
      '',
      '## packages/auth 字面协议常量（必须原样放入，禁止改写字段名）',
      literalCodeBlock,
      '',
      '## 验收标准',
      '- [ ] 在 `packages/auth/src/index.ts` 按原文字面常量导出配置',
      '- [ ] 在 `packages/billing/src/index.ts` 同步账单开关',
    ].join('\n')
    expect(over48kRequest.length).toBeGreaterThan(52_000)

    const created = await createManagedWorkflow(repoId, pkgPath, over48kRequest, {
      scopePaths: ['packages/auth', 'packages/billing'],
      worktreeRoot,
      externalIssue: 'acme/batch4#36',
    })
    if (!created.ok) throw created.error

    const splitPlan: JstackRoutePlan = {
      schema_version: '1.0',
      route_size: 'M',
      summary: '拆分为 auth 与 billing 两张子票',
      tickets: [
        {
          key: 'auth-node',
          ticket_id: '36-1',
          title: '实现鉴权协议配置',
          description: '规划器生成的简短摘要（不含原单字面 JSON 代码块）',
          size: 'S',
          depends_on: [],
          scope_paths: ['packages/auth'],
          acceptance: ['导出鉴权协议配置'],
        },
        {
          key: 'billing-node',
          ticket_id: '36-2',
          title: '同步账单模块开关',
          description: '规划器生成的简短账单摘要',
          size: 'S',
          depends_on: ['auth-node'],
          scope_paths: ['packages/billing'],
          acceptance: ['同步账单开关'],
        },
      ],
    }
    expect((await commitManagedWorkflowPlan(created.value, splitPlan)).ok).toBe(true)

    const noopWorker: ManagedWorkflowWorker = {
      harness: 'claude-code',
      toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
      plan: async () => ({ ok: true, value: { output: splitPlan, usage: ZERO_USAGE } }),
      run: async () => {
        throw new Error('only materialize')
      },
    }
    expect((await tickManagedWorkflow(noopWorker, created.value, { inlineTicket: false })).ok).toBe(
      true,
    )

    const authTaskRow = (
      await asOwner((c) =>
        c.query<{ ticket_task_id: string }>(
          `SELECT ticket_task_id FROM managed_workflow_node WHERE workflow_id=$1 AND node_key='auth-node'`,
          [created.value],
        ),
      )
    ).rows[0]
    const authTask = must(authTaskRow, 'authTaskRow')
    const claim = must(
      await claimManagedTicketTask(new Date().toISOString(), authTask.ticket_task_id, 300),
      'claim',
    )

    const { execCtx, revCtx } = await asRole('keel_control', async (c) => {
      const loadedPkg = await loadTicketPackage(c, claim.task.package_digest)
      if (!loadedPkg.ok) throw loadedPkg.error
      const execDef = must(
        loadedPkg.value.package.stages.find((s) => s.stage === 'execute'),
        'execDef',
      )
      const revDef = must(
        loadedPkg.value.package.stages.find((s) => s.stage === 'review'),
        'revDef',
      )
      const execPlan = toolPlan(loadedPkg.value.toolPolicy, execDef, noopWorker)
      const revPlan = toolPlan(loadedPkg.value.toolPolicy, revDef, noopWorker)
      if (!execPlan.ok) throw execPlan.error
      if (!revPlan.ok) throw revPlan.error

      const eCtx = await buildTicketContext(
        c,
        claim,
        loadedPkg.value.package,
        'execute',
        claim.task.baseline_commit,
        execPlan.value,
        null,
        null,
        null,
        ['packages/auth/src/index.ts'],
      )
      const rCtx = await buildTicketContext(
        c,
        claim,
        loadedPkg.value.package,
        'review',
        claim.task.baseline_commit,
        revPlan.value,
        null,
        null,
        null,
        ['packages/auth/src/index.ts'],
      )
      return { execCtx: eCtx, revCtx: rCtx }
    })

    for (const ctx of [execCtx, revCtx]) {
      expect(ctx.total_tokens).toBeLessThanOrEqual(60_000)
      const srcSec = ctx.sections.find((s) => s.id === 'workflow_source_request')
      expect(srcSec).toBeDefined()
      expect(srcSec?.source_kind).toBe('artifact')
      expect(srcSec?.content).toContain('"exact_protocol_key": "KEEL_LITERAL_SPEC_721_36"')
      expect(srcSec?.content).toContain('"retry_intervals_ms": [250, 1000, 4000]')
      expect(srcSec?.content).toContain('packages/auth/src/index.ts')
      // 确保未塞入 facts JSON 双倍计算 token
      const factsSec = must(
        ctx.sections.find((s) => s.id === 'facts'),
        'factsSec',
      )
      expect(factsSec.content).not.toContain('KEEL_LITERAL_SPEC_721_36')
    }
  })

  it('#39 256k 无损长正文与长评论同步：严守 DB 16000 CHECK 约束、防同修订号混拼、增量保留人工改派，且兼容 revision=0 存量 8000 字摘要', async () => {
    const baseDir = await makeTempRoot('keel-721-39-')
    const { repoId, worktreeRoot } = await setupGitRepoAndRegister({
      baseDir,
      files: {
        'packages/a/src/a.ts': 'export const a = 1\n',
        'packages/b/src/b.ts': 'export const b = 1\n',
      },
    })
    await asOwner((c) =>
      c.query(`UPDATE repo SET trusted_spec_authors = '["alice"]'::jsonb WHERE id = $1`, [repoId]),
    )
    // 将 baseline_source 兼容本地注册仓创建工作流
    const pkg = fixtureRoutePackage({
      planningContract: 'advisory',
      completionTarget: 'branch_ready',
    }) as unknown as JstackRoutePackage
    const pkgPath = join(baseDir, 'pkg-39.json')
    await writeFile(pkgPath, JSON.stringify(pkg), 'utf8')

    const filler26k = Array.from(
      { length: 750 },
      (_, idx) => `- 背景条目 ${idx + 1}：详细架构说明与线上观测日志摘要（超过八千字符基线测试）。`,
    ).join('\n')
    const initialBody30k = [
      '## 背景说明',
      filler26k,
      '',
      '## 验收标准',
      '- [ ] 完成 `packages/a/src/a.ts` 的状态持久化校验',
      '- [ ] 完成 `packages/b/src/b.ts` 的幂等重试退避',
      '- [ ] 历史兼容留档检查（拟人工豁免）',
    ].join('\n')
    expect(initialBody30k.length).toBeGreaterThan(25_000)
    expect(initialBody30k.length).toBeGreaterThan(LEGACY_ISSUE_BODY_SUPPLEMENT_CHARS)

    // 模拟升级前存量老工作流（intakeIssueBodyDigest 用旧 8000 字截断计算）
    const legacyIntakeDigest = sha256Text(sanitizeLegacyTruncatedIssueBodyForSpec(initialBody30k))
    const created = await createManagedWorkflow(
      repoId,
      pkgPath,
      `GitHub issue acme/batch4-39#39：长正文无损同步回归\n\n${initialBody30k}`,
      {
        scopePaths: ['packages/a', 'packages/b'],
        worktreeRoot,
        externalIssue: 'acme/batch4-39#39',
        intakeIssueBodyDigest: legacyIntakeDigest,
      },
    )
    if (!created.ok) throw created.error
    const workflowId = created.value

    const plan39: JstackRoutePlan = {
      schema_version: '1.0',
      route_size: 'M',
      summary: '两节点计划',
      tickets: [
        {
          key: 'node-a',
          ticket_id: '39-A',
          title: '模块 A 持久化',
          size: 'S',
          depends_on: [],
          scope_paths: ['packages/a'],
          acceptance: ['完成 `packages/a/src/a.ts` 的状态持久化校验'],
        },
        {
          key: 'node-b',
          ticket_id: '39-B',
          title: '模块 B 退避',
          size: 'S',
          depends_on: [],
          scope_paths: ['packages/b'],
          acceptance: ['完成 `packages/b/src/b.ts` 的幂等重试退避'],
        },
      ],
    }
    expect((await commitManagedWorkflowPlan(workflowId, plan39)).ok).toBe(true)

    const initLedger = await queryWorkflowObligationLedger(workflowId)
    if (!initLedger.ok) throw initLedger.error
    expect(initLedger.value.obligations).toHaveLength(3)
    const waiveTarget = must(
      initLedger.value.obligations.find((o) => o.text.includes('历史兼容留档检查')),
      'waiveTarget',
    )
    const nodeBTarget = must(
      initLedger.value.obligations.find((o) => o.text.includes('packages/b/src/b.ts')),
      'nodeBTarget',
    )

    // 人工改派第 3 条为 waived，第 2 条显式绑给 node-b
    expect(
      (
        await reassignManagedWorkflowObligations({
          workflowId,
          obligationId: waiveTarget.obligation_id,
          mode: 'waived',
          reason: 'manual_waive_keep_across_edit',
        })
      ).ok,
    ).toBe(true)
    expect(
      (
        await reassignManagedWorkflowObligations({
          workflowId,
          obligationId: nodeBTarget.obligation_id,
          mode: 'node',
          nodeKeys: ['node-b'],
          reason: 'manual_pin_to_node_b',
        })
      ).ok,
    ).toBe(true)

    let currentRemoteBody = initialBody30k
    const remoteComments: IssueComment[] = []
    const gateway: Pick<IssueGateway, 'getIssue' | 'listIssueComments'> = {
      getIssue: async () =>
        ok({
          number: 39,
          title: '长正文无损同步回归',
          body: currentRemoteBody,
          url: 'https://github.com/acme/batch4-39/issues/39',
          labels: ['keel'],
          state: 'open',
          author: 'alice',
          authorAssociation: 'OWNER',
          updatedAt: '2026-12-31T10:00:00Z',
          commentsCount: remoteComments.length,
        }),
      listIssueComments: async () => ok({ comments: remoteComments, truncated: false }),
    }

    // 1. 存量老工作流（8000 字旧摘要）在未编辑时同步：不得误触发假编辑！
    const syncNoChange = await syncManagedSpecSupplements(gateway, '2026-12-31T10:01:00Z', {
      workflowId,
    })
    expect(syncNoChange.applied).toEqual([])

    // 2. 先追加一条 18,500 字符的超长受信任评论（超过 DB 16000 限制，尾部带代码块与新验收项），
    //    再编辑 31,000 字符正文（微调勾选框/标点并在 30k 尾部新增第 4 条验收项）
    const longCommentTailCode = '```ts\nexport const COMMENT_TAIL_MARKER = "TAIL_CODE_18500"\n```'
    const over18kComment = [
      '补充长评论压测说明：',
      'x'.repeat(18_200),
      '',
      longCommentTailCode,
      '',
      '## 验收标准',
      '- [ ] 补充评论尾部要求：新增 `packages/b/src/retry-hook.ts` 钩子',
    ].join('\n')
    expect(over18kComment.length).toBeGreaterThan(17_500)
    remoteComments.push({
      id: 39001,
      author: 'alice',
      authorAssociation: 'OWNER',
      body: over18kComment,
      createdAt: '2026-12-31T10:05:00Z',
    })

    currentRemoteBody = [
      '## 背景说明',
      filler26k,
      '',
      '## 验收标准',
      '- [x] 完成 `packages/a/src/a.ts` 的状态持久化校验。',
      '- [ ] 完成 `packages/b/src/b.ts` 的幂等重试退避！',
      '- [ ] 历史兼容留档检查（拟人工豁免）',
      '- [ ] 尾部新增第 4 项：交付 `packages/a/src/audit.ts`',
    ].join('\n')

    const syncApplied = await syncManagedSpecSupplements(gateway, '2026-12-31T10:06:00Z', {
      workflowId,
    })
    expect(syncApplied.failures ?? []).toEqual([])
    expect(syncApplied.applied).toHaveLength(2)

    // 校验 DB 表行严格满足 <= 16000 CHECK 约束，同时摘要对应 256k 无损全文
    const dbRows = (
      await asOwner((c) =>
        c.query<{ source_kind: string; len: number; body_digest: string }>(
          `SELECT source_kind, length(body) AS len, body_digest
           FROM managed_spec_supplement WHERE workflow_id=$1 ORDER BY applied_at ASC, source_kind ASC`,
          [workflowId],
        ),
      )
    ).rows
    expect(dbRows).toHaveLength(2)
    for (const row of dbRows) {
      expect(row.len).toBeGreaterThanOrEqual(1)
      expect(row.len).toBeLessThanOrEqual(15_500)
    }
    const editRow = must(
      dbRows.find((r) => r.source_kind === 'issue_body_edit'),
      'editRow',
    )
    expect(editRow.body_digest).toBe(sha256Text(sanitizeIssueBodyForSpec(currentRemoteBody)))

    // 校验 readWorkflowSourceInTx 无损还原 31k 正文且绝未混入评论分片
    const restoredSrc = await asRole('keel_control', (c) => readWorkflowSourceInTx(c, workflowId))
    expect(restoredSrc.text).toContain('尾部新增第 4 项：交付 `packages/a/src/audit.ts`')
    expect(restoredSrc.text).not.toContain('COMMENT_TAIL_MARKER')
    expect(restoredSrc.totalChars).toBe(sanitizeIssueBodyForSpec(currentRemoteBody).length)

    // 校验尾部原验收标准未被前 8000 字背景冲掉，且微调标点/复选框后原 ID 与人工改派 100% 保留！
    const updatedLedger = await queryWorkflowObligationLedger(workflowId)
    if (!updatedLedger.ok) throw updatedLedger.error
    const activeAll = updatedLedger.value.obligations.filter((o) => o.status === 'ACTIVE')
    expect(activeAll.some((o) => o.text.includes('背景条目 1'))).toBe(false)

    const preservedWaived = updatedLedger.value.obligations.find(
      (o) => o.obligation_id === waiveTarget.obligation_id,
    )
    expect(preservedWaived?.status).toBe('ACTIVE')
    expect(preservedWaived?.assignment_mode).toBe('waived')
    expect(preservedWaived?.reassignment_reason).toBe('manual_waive_keep_across_edit')

    const preservedNodeB = updatedLedger.value.obligations.find(
      (o) => o.obligation_id === nodeBTarget.obligation_id,
    )
    expect(preservedNodeB?.status).toBe('ACTIVE')
    expect(preservedNodeB?.assigned_node_keys).toEqual(['node-b'])
    expect(preservedNodeB?.reassignment_reason).toBe('manual_pin_to_node_b')

    const newTailBodyObl = activeAll.find((o) => o.text.includes('packages/a/src/audit.ts'))
    expect(newTailBodyObl?.assigned_node_keys).toEqual(['node-a'])
    const newTailCommentObl = activeAll.find((o) => o.text.includes('packages/b/src/retry-hook.ts'))
    expect(newTailCommentObl?.assigned_node_keys).toEqual(['node-b'])

    // 物化节点并校验 ticket-context 从分片重装了超长评论末尾的字面代码块
    const noopWorker: ManagedWorkflowWorker = {
      harness: 'claude-code',
      toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
      plan: async () => ({ ok: true, value: { output: plan39, usage: ZERO_USAGE } }),
      run: async () => {
        throw new Error('only materialize')
      },
    }
    await tickManagedWorkflow(noopWorker, workflowId, { inlineTicket: false })
    const nodeBTask = must(
      (
        await asOwner((c) =>
          c.query<{ ticket_task_id: string }>(
            `SELECT ticket_task_id FROM managed_workflow_node WHERE workflow_id=$1 AND node_key='node-b'`,
            [workflowId],
          ),
        )
      ).rows[0],
      'nodeBTask',
    )
    const claimB = must(
      await claimManagedTicketTask(new Date().toISOString(), nodeBTask.ticket_task_id, 300),
      'claimB',
    )
    const ctxB = await asRole('keel_control', async (c) => {
      const loaded = await loadTicketPackage(c, claimB.task.package_digest)
      if (!loaded.ok) throw loaded.error
      const execDef = must(
        loaded.value.package.stages.find((s) => s.stage === 'execute'),
        'execDef',
      )
      const p = toolPlan(loaded.value.toolPolicy, execDef, noopWorker)
      if (!p.ok) throw p.error
      return buildTicketContext(
        c,
        claimB,
        loaded.value.package,
        'execute',
        claimB.task.baseline_commit,
        p.value,
        null,
        null,
        null,
        ['packages/b/src/b.ts'],
      )
    })
    const supSec = ctxB.sections.find((s) => s.id === 'spec_supplements')
    expect(supSec?.content).toContain('COMMENT_TAIL_MARKER = "TAIL_CODE_18500"')
  })

  it('#2 & #30 & #37 需求义务五级柔性归属、外部/否定路径排除、PR 元数据豁免、部分改派自动补绑孤儿与 root_only 根验收自动闭环', async () => {
    // 1. 外部仓引用、省略号截断路径与否定“不修改/保持不变”路径精准排除（#2）
    const trickyPathsText = [
      '参考外部仓库 `acme/upstream-kit` 的 `src/upstream/ref.ts` 以及 `.../src/truncated/demo.ts` 实现，',
      '交付本仓 `packages/auth/src/oauth.ts`；',
      '注意不要修改 `src/frozen/config.ts`，并保持 `packages/core/src/legacy.ts` 不变。',
    ].join('')
    expect(extractExplicitRepoFilePaths(trickyPathsText)).toEqual(['packages/auth/src/oauth.ts'])

    // 2. PR 正文/标题元数据识别与 review 阶段自动豁免（#30）
    const prMetaText = '在 PR 正文描述中写明根因分析、附上测试截图并关联 `Closes #721`'
    expect(isPullRequestMetadataOnlyObligation(prMetaText)).toBe(true)
    expect(isPullRequestMetadataOnlyObligation('新增 `src/real.ts` 并在 PR 描述说明变更原因')).toBe(
      false,
    )

    const baseDir = await makeTempRoot('keel-721-2-30-37-')
    const { repoId, root, worktreeRoot, baselineSha } = await setupGitRepoAndRegister({
      baseDir,
      files: {
        'packages/auth/src/oauth.ts': 'export const oauth = 0\n',
        'packages/billing/src/invoice.ts': 'export const invoice = 0\n',
      },
    })

    // review 阶段若模型将纯 PR 元数据标为 unsatisfied 且 0 open findings -> 自动豁免通过
    const prMetaGate = await validateStageObligationVerifications({
      stage: 'review',
      result: {
        schema_version: '1.0',
        stage: 'review',
        status: 'completed',
        summary: '代码审查通过，仅 PR 尚未创建',
        worktree_head: baselineSha,
        review: { reviewed_commit: baselineSha, diff_digest: 'a'.repeat(64), findings: [] },
        obligation_verifications: [
          {
            obligation_id: 'obl-pr-meta',
            status: 'unsatisfied',
            basis: '当前尚未开出 PR，看不到 PR 正文描述',
          },
        ],
      },
      afterHead: baselineSha,
      worktreePath: root,
      projectResults: null,
      openReviewFindingsCount: 0,
      snapshot: {
        ledgerRevision: 1,
        obligations: [
          {
            obligation_id: 'obl-pr-meta',
            text: prMetaText,
            min_valid_ledger_revision: 1,
          },
        ],
      },
    })
    expect(prMetaGate.ok).toBe(true)
    if (prMetaGate.ok) {
      expect(prMetaGate.value.satisfied[0]?.basis).toContain('pr_metadata_deferred_to_land')
    }

    // 3. 5 级柔性自动归属（planner 完全改写措辞无 [obl-xxx]）+ 部分改派防孤儿 + root_only 根验收闭环（#2 & #37）
    const pkg = fixtureRoutePackage({
      planningContract: 'advisory',
      completionTarget: 'branch_ready',
    }) as unknown as JstackRoutePackage
    const pkgPath = join(baseDir, 'pkg-2-37.json')
    await writeFile(pkgPath, JSON.stringify(pkg), 'utf8')

    const reqText = [
      'GitHub issue acme/batch4#37：[Epic] 多模块交付与根门闭环',
      '',
      '## 验收标准',
      '- [ ] 更新 `packages/auth/src/oauth.ts` 支持 PKCE 校验令牌',
      '- [ ] 实现 BillingInvoiceReconciler 账单对账导出器逻辑',
      '- [ ] 在 PR 正文写明升级注意事项并关联 Issue',
      '- [ ] 整体架构保持向后兼容且无多余副作用',
    ].join('\n')
    const wfRes = await createManagedWorkflow(repoId, pkgPath, reqText, {
      scopePaths: ['packages/auth', 'packages/billing'],
      worktreeRoot,
      externalIssue: 'acme/batch4#37',
    })
    if (!wfRes.ok) throw wfRes.error
    const wfId = wfRes.value

    const paraphrasedPlan: JstackRoutePlan = {
      schema_version: '1.0',
      route_size: 'M',
      summary: '改写措辞的两节点并行图',
      tickets: [
        {
          key: 'auth',
          ticket_id: '37-1',
          title: 'PKCE 认证改造',
          size: 'S',
          depends_on: [],
          scope_paths: ['packages/auth'],
          acceptance: ['完成 OAuth PKCE 逻辑'],
        },
        {
          key: 'billing',
          ticket_id: '37-2',
          title: '账单对账导出模块',
          description: '构建 BillingInvoiceReconciler 处理账单结算',
          size: 'S',
          depends_on: ['auth'],
          scope_paths: ['packages/billing'],
          acceptance: ['完成账单导出器对账'],
        },
      ],
    }
    expect((await commitManagedWorkflowPlan(wfId, paraphrasedPlan)).ok).toBe(true)

    const boundLedger = await queryWorkflowObligationLedger(wfId)
    if (!boundLedger.ok) throw boundLedger.error
    const obls = boundLedger.value.obligations
    const authObl = must(
      obls.find((o) => o.text.includes('packages/auth/src/oauth.ts')),
      'authObl',
    )
    const billingObl = must(
      obls.find((o) => o.text.includes('BillingInvoiceReconciler')),
      'billingObl',
    )
    const prObl = must(
      obls.find((o) => o.text.includes('PR 正文')),
      'prObl',
    )
    const globalObl = must(
      obls.find((o) => o.text.includes('整体架构保持向后兼容')),
      'globalObl',
    )

    // 验证 0 字面引用下依然精确分流，绝不全未分配倾倒给所有子票！
    expect(authObl.assigned_node_keys).toEqual(['auth'])
    expect(billingObl.assigned_node_keys).toEqual(['billing'])
    expect(prObl.assignment_mode).toBe('root_only')
    expect(globalObl.assignment_mode).toBe('root_only')
    expect(boundLedger.value.uncovered_obligation_ids).toEqual([])

    // 模拟历史遗留账本（人为构造两条 assigned_node_keys: [] 的悬空义务），验证人工只改派 1 条时其余自动补绑（#37）
    await asRole('keel_control', async (c) => {
      const cur = await readLatestObligationLedgerInTx(c, wfId)
      if (cur === null) throw new Error('missing ledger')
      const legacySnapshot = {
        ...cur,
        ledger_revision: cur.ledger_revision + 1,
        obligations: cur.obligations.map((o) => ({
          ...o,
          assigned_node_keys: [],
          assigned_node_ids: [],
          assignment_mode: 'node' as const,
          reassignment_reason: null,
        })),
      }
      await c.query(
        `INSERT INTO managed_workflow_event(workflow_id,type,payload) VALUES($1,'ManagedWorkflowObligationLedgerUpdated',$2::jsonb)`,
        [wfId, JSON.stringify(legacySnapshot)],
      )
    })
    // 人工只改派 globalObl -> root_only，其余 3 条悬空义务必须自动被补绑而不掉进黑洞！
    const partialReassign = await reassignManagedWorkflowObligations({
      workflowId: wfId,
      obligationId: globalObl.obligation_id,
      mode: 'root_only',
      reason: 'verified_at_root_integration',
    })
    expect(partialReassign.ok).toBe(true)
    if (!partialReassign.ok) throw partialReassign.error
    expect(
      partialReassign.value.obligations.find((o) => o.obligation_id === authObl.obligation_id)
        ?.assigned_node_keys,
    ).toEqual(['auth'])
    expect(
      partialReassign.value.obligations.find((o) => o.obligation_id === billingObl.obligation_id)
        ?.assigned_node_keys,
    ).toEqual(['billing'])
    expect(
      partialReassign.value.obligations.find((o) => o.obligation_id === prObl.obligation_id)
        ?.assignment_mode,
    ).toBe('root_only')

    // 完整跑完 auth -> billing 两张子票并执行根验收：root_only 义务必须在根验收自动满足为 DONE，零 delta-repair！
    const runWorker: ManagedWorkflowWorker = {
      harness: 'claude-code',
      toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
      plan: async () => ({ ok: true, value: { output: paraphrasedPlan, usage: ZERO_USAGE } }),
      run: async (stageInput) => {
        const snap = extractStageObligationSnapshot(stageInput.context)
        if (stageInput.stage === 'execute') {
          const targetFile =
            stageInput.package.ticket.id === '37-1'
              ? 'packages/auth/src/oauth.ts'
              : 'packages/billing/src/invoice.ts'
          await writeFile(
            join(stageInput.workspace_path, targetFile),
            `export const updated = "${stageInput.package.ticket.id}"\n`,
            'utf8',
          )
          await git(stageInput.workspace_path, 'add', targetFile)
          await git(
            stageInput.workspace_path,
            'commit',
            '-m',
            `feat: implement ${stageInput.package.ticket.id}`,
          )
          const headSha = await git(stageInput.workspace_path, 'rev-parse', 'HEAD')
          return {
            ok: true,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: 'implemented',
                commit: headSha,
                worktree_head: headSha,
              },
              usage: ZERO_USAGE,
            },
          }
        }
        const headSha = await git(stageInput.workspace_path, 'rev-parse', 'HEAD')
        if (stageInput.stage === 'verify') {
          const cmd = 'node -e "process.exit(0)"'
          return {
            ok: true,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: 'verified',
                worktree_head: headSha,
                checks: [
                  {
                    command: cmd,
                    exit_code: 0,
                    passed: true,
                    output_digest: sha256Text('ok'),
                    output_excerpt: 'ok',
                  },
                ],
                obligation_verifications: snap.obligations.map((o) => ({
                  obligation_id: o.obligation_id,
                  status: 'satisfied' as const,
                  basis: 'verified by check',
                  check_commands: [cmd],
                })),
              },
              usage: ZERO_USAGE,
            },
          }
        }
        if (stageInput.stage === 'review') {
          const d = await diffDigest(stageInput.workspace_path, stageInput.baseline_commit, headSha)
          if (!d.ok) throw d.error
          return {
            ok: true,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'review',
                status: 'completed',
                summary: 'clean review',
                worktree_head: headSha,
                review: { reviewed_commit: headSha, diff_digest: d.value, findings: [] },
                obligation_verifications: snap.obligations.map((o) => ({
                  obligation_id: o.obligation_id,
                  status: 'satisfied' as const,
                  basis: 'reviewed diff',
                })),
              },
              usage: ZERO_USAGE,
            },
          }
        }
        throw new Error(`unexpected stage ${stageInput.stage}`)
      },
    }

    for (let step = 0; step < 20; step += 1) {
      const ticked = await tickManagedWorkflow(runWorker, wfId)
      if (!ticked.ok) throw ticked.error
      if (ticked.value?.status === 'DONE') break
    }
    const finalProj = await getManagedWorkflowProjection(wfId)
    if (!finalProj.ok) throw finalProj.error
    expect(finalProj.value.workflow.status).toBe('DONE')
    expect(finalProj.value.nodes.some((n) => n.node_key.startsWith('delta-repair-r'))).toBe(false)
    expect(finalProj.value.obligations?.uncovered_obligation_ids).toEqual([])
    for (const oblView of finalProj.value.obligations?.obligations ?? []) {
      expect(oblView.coverage_status).toBe('SATISFIED')
    }
  })

  it('#40 review 0-finding 漏核义务自动核验文件补齐 + merge-controller 纵深补齐入队合并，缺文件新补充则显式退回 READY', async () => {
    const baseDir = await makeTempRoot('keel-721-40-')
    const { repoId, remoteUrl, worktreeRoot, baselineSha } = await setupGitRepoAndRegister({
      baseDir,
      preset: 'high-autonomy',
    })
    const policyTime = new Date(Date.now() - 60_000).toISOString()
    const pub = await publishHighAutonomyPolicy({
      projectId: repoId,
      owner: 'owner-batch4',
      requiredChecks: ['ci/test'],
      now: policyTime,
    })
    if (!pub.ok) throw pub.error

    const pkg = fixtureRoutePackage({
      planningContract: 'advisory',
      completionTarget: 'merged',
    }) as unknown as JstackRoutePackage
    const pkgPath = join(baseDir, 'pkg-40.json')
    await writeFile(pkgPath, JSON.stringify(pkg), 'utf8')

    const req40 = [
      'GitHub issue acme/batch4#40：review 漏核一条义务不卡死回归',
      '',
      '## 验收标准',
      '- [ ] 更新 `src/index.ts` 导出主逻辑',
      '- [ ] 交付 `src/helper40.ts` 辅助函数',
    ].join('\n')
    const wfRes = await createManagedWorkflow(repoId, pkgPath, req40, {
      scopePaths: ['src'],
      worktreeRoot,
      externalIssue: 'acme/batch4#40',
    })
    if (!wfRes.ok) throw wfRes.error
    const wfId = wfRes.value

    const planWorker: ManagedWorkflowWorker = {
      harness: 'claude-code',
      toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
      plan: async () => ({
        ok: true,
        value: { output: fixtureRoutePlan('S', 1), usage: ZERO_USAGE },
      }),
      run: async () => {
        throw new Error('no inline')
      },
    }
    await tickManagedWorkflow(planWorker, wfId, { inlineTicket: false })
    await tickManagedWorkflow(planWorker, wfId, { inlineTicket: false })

    const nodeRow = must(
      (
        await asOwner((c) =>
          c.query<{ id: string; ticket_task_id: string }>(
            'SELECT id, ticket_task_id FROM managed_workflow_node WHERE workflow_id=$1 LIMIT 1',
            [wfId],
          ),
        )
      ).rows[0],
      'nodeRow',
    )
    const taskId = nodeRow.ticket_task_id

    // Reviewer 故意漏填第 2 条 `src/helper40.ts` 义务，但 execute 已经真实创建了 `src/helper40.ts` 且 review 0 open findings
    const omittingReviewerWorker: ManagedTicketWorker = {
      harness: 'claude-code',
      toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
      decide: async () => {
        throw new Error('unexpected decide')
      },
      run: async (stageInput) => {
        const snap = extractStageObligationSnapshot(stageInput.context)
        if (stageInput.stage === 'execute') {
          await writeFile(join(stageInput.workspace_path, 'src/index.ts'), 'export const v = 40\n')
          await writeFile(
            join(stageInput.workspace_path, 'src/helper40.ts'),
            'export const helper40 = () => 40\n',
          )
          await git(stageInput.workspace_path, 'add', '-A')
          await git(stageInput.workspace_path, 'commit', '-m', 'feat: deliver index and helper40')
          const headSha = await git(stageInput.workspace_path, 'rev-parse', 'HEAD')
          return {
            ok: true,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: 'done',
                commit: headSha,
                worktree_head: headSha,
              },
              usage: ZERO_USAGE,
            },
          }
        }
        const headSha = await git(stageInput.workspace_path, 'rev-parse', 'HEAD')
        if (stageInput.stage === 'verify') {
          // 模拟确定性检查模式：verify 不输出 obligation_verifications
          return {
            ok: true,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: 'checks passed',
                worktree_head: headSha,
                checks: [
                  {
                    command: 'node -e "process.exit(0)"',
                    exit_code: 0,
                    passed: true,
                    output_digest: sha256Text('ok'),
                    output_excerpt: 'ok',
                  },
                ],
              },
              usage: ZERO_USAGE,
            },
          }
        }
        if (stageInput.stage === 'review') {
          const d = await diffDigest(stageInput.workspace_path, stageInput.baseline_commit, headSha)
          if (!d.ok) throw d.error
          const onlyFirst = must(snap.obligations[0], 'onlyFirst')
          return {
            ok: true,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'review',
                status: 'completed',
                summary: 'all good, 0 findings',
                worktree_head: headSha,
                review: {
                  reviewed_commit: headSha,
                  diff_digest: d.value,
                  findings: [],
                },
                // 故意少填第 2 条！
                obligation_verifications: [
                  {
                    obligation_id: onlyFirst.obligation_id,
                    status: 'satisfied',
                    basis: 'checked first item only',
                  },
                ],
              },
              usage: ZERO_USAGE,
            },
          }
        }
        throw new Error(`unexpected stage ${stageInput.stage}`)
      },
    }

    const tCycle = await tickManagedTicket(omittingReviewerWorker, taskId)
    expect(tCycle.ok && tCycle.value?.status).toBe('WAITING_GATEWAY')

    // 1. 验证 review 阶段已自动校验 src/helper40.ts 存在并补齐了漏填的第 2 条满足记录！
    const ledgerAfterReview = await queryWorkflowObligationLedger(wfId)
    if (!ledgerAfterReview.ok) throw ledgerAfterReview.error
    expect(ledgerAfterReview.value.satisfied_count).toBe(2)

    // 推过 push_and_pr 与 check_gateway 到 PR_READY
    const prGateway = new SimplePrGateway()
    prGateway.changedFiles = ['src/index.ts', 'src/helper40.ts']
    const checksGateway = new GreenChecksGateway()
    checksGateway.baseSha = baselineSha
    const pushRes = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: prGateway,
      now: () => new Date().toISOString(),
    })
    expect(pushRes.ok).toBe(true)
    checksGateway.headBranch = prGateway.headBranch
    const chkRes = await runCheckGatewayOnce({
      checks: checksGateway,
      now: () => new Date().toISOString(),
    })
    expect(chkRes.ok).toBe(true)
    const readyTask = await getManagedTicket(taskId)
    expect(readyTask.ok && readyTask.value.status).toBe('PR_READY')

    // 2. 模拟历史存量已到 PR_READY 但第 2 条 satisfied_by 为 null 的任务 -> merge-controller 现场自动补齐并推进至 MERGING！
    await asRole('keel_control', async (c) => {
      const cur = await readLatestObligationLedgerInTx(c, wfId)
      if (cur === null) throw new Error('missing ledger')
      const stripped = {
        ...cur,
        ledger_revision: cur.ledger_revision + 1,
        source_kind: 'intake' as const,
        obligations: cur.obligations.map((o, i) => (i === 1 ? { ...o, satisfied_by: null } : o)),
      }
      await c.query(
        `INSERT INTO managed_workflow_event(workflow_id,type,payload) VALUES($1,'ManagedWorkflowObligationLedgerUpdated',$2::jsonb)`,
        [wfId, JSON.stringify(stripped)],
      )
    })

    const mergeEval1 = await evaluateAndQueueMergeForReadyTicket({
      taskId,
      pullRequestStates: prGateway,
      now: () => new Date().toISOString(),
    })
    expect(mergeEval1.ok).toBe(true)
    if (!mergeEval1.ok) throw mergeEval1.error
    expect(mergeEval1.value[0]?.outcome).toBe('MERGING')

    // 3. 若在途新增了要求新交付文件 `src/post-pr-new.ts`（当前树上不存在）的补充义务且任务处于 PR_READY：
    //    merge-controller 绝不静默留 PR_READY 空转，而是显式经 MT-020 退回 READY/execute！
    const baseDir2 = await makeTempRoot('keel-721-40b-')
    const reg2 = await setupGitRepoAndRegister({
      baseDir: baseDir2,
      preset: 'high-autonomy',
    })
    await publishHighAutonomyPolicy({
      projectId: reg2.repoId,
      owner: 'owner-batch4',
      requiredChecks: ['ci/test'],
      now: policyTime,
    })
    const wfRes2 = await createManagedWorkflow(
      reg2.repoId,
      pkgPath,
      'GitHub issue acme/batch4#402：缺文件补充退回\n\n## 验收标准\n- [ ] 更新 `src/index.ts`',
      { scopePaths: ['src'], worktreeRoot: reg2.worktreeRoot, externalIssue: 'acme/batch4#402' },
    )
    if (!wfRes2.ok) throw wfRes2.error
    await tickManagedWorkflow(planWorker, wfRes2.value, { inlineTicket: false })
    await tickManagedWorkflow(planWorker, wfRes2.value, { inlineTicket: false })
    const task2Id = must(
      (
        await asOwner((c) =>
          c.query<{ ticket_task_id: string }>(
            'SELECT ticket_task_id FROM managed_workflow_node WHERE workflow_id=$1 LIMIT 1',
            [wfRes2.value],
          ),
        )
      ).rows[0],
      'task2Row',
    ).ticket_task_id
    const tCycle2 = await tickManagedTicket(omittingReviewerWorker, task2Id)
    expect(tCycle2.ok && tCycle2.value?.status).toBe('WAITING_GATEWAY')
    const prGw2 = new SimplePrGateway()
    const chkGw2 = new GreenChecksGateway()
    chkGw2.baseSha = reg2.baselineSha
    for (let step = 0; step < 4; step += 1) {
      await runActionGatewayOnce({
        push: new GitCliPushGateway(null),
        pullRequests: prGw2,
        now: () => new Date().toISOString(),
      })
      if (prGw2.headBranch !== '') break
    }
    chkGw2.headBranch = prGw2.headBranch
    for (let step = 0; step < 4; step += 1) {
      await runCheckGatewayOnce({
        checks: chkGw2,
        now: () => new Date().toISOString(),
      })
      const cur2 = await getManagedTicket(task2Id)
      if (cur2.ok && cur2.value.status === 'PR_READY') break
    }
    const ready2 = await getManagedTicket(task2Id)
    expect(ready2.ok && ready2.value.status).toBe('PR_READY')
    // 注入一条 review 之后新增且缺少交付文件 `src/missing-after-pr.ts` 的义务
    const futureIso = new Date(Date.now() + 5_000).toISOString()
    await asRole('keel_control', async (c) => {
      const cur = await readLatestObligationLedgerInTx(c, wfRes2.value)
      if (cur === null) throw new Error('missing ledger2')
      const nextRev = cur.ledger_revision + 1
      const withMissingNew = {
        ...cur,
        ledger_revision: nextRev,
        source_kind: 'trusted_comment' as const,
        updated_at: futureIso,
        obligations: [
          ...cur.obligations,
          {
            ...must(cur.obligations[0], 'baseObl'),
            obligation_id: 'obl-new-missing-file',
            text: '新增交付文件 `src/missing-after-pr.ts`',
            text_digest: sha256Text('新增交付文件 `src/missing-after-pr.ts`'),
            source_kind: 'trusted_comment' as const,
            min_valid_ledger_revision: nextRev,
            satisfied_by: null,
          },
        ],
      }
      await c.query(
        `INSERT INTO managed_workflow_event(workflow_id,type,payload) VALUES($1,'ManagedWorkflowObligationLedgerUpdated',$2::jsonb)`,
        [wfRes2.value, JSON.stringify(withMissingNew)],
      )
    })
    const mergeEval2 = await evaluateAndQueueMergeForReadyTicket({
      taskId: task2Id,
      pullRequestStates: prGw2,
      now: () => futureIso,
    })
    expect(mergeEval2.ok).toBe(true)
    if (mergeEval2.ok) {
      expect(mergeEval2.value[0]?.reasons).toContain('OBLIGATIONS_REWORK_DISPATCHED')
    }
    const rewoundTask = await getManagedTicket(task2Id)
    expect(rewoundTask.ok && rewoundTask.value.status).toBe('READY')
    expect(rewoundTask.ok && rewoundTask.value.current_stage).toBe('execute')
    expect(rewoundTask.ok && rewoundTask.value.last_error).toContain('OBLIGATIONS_NOT_SATISFIED')
    void remoteUrl
  })

  it('#9 & #3 删除文件验收不被判缺失 + 多语言 Monorepo 子应用相对路径在辅助目录/根验收放宽且守住跨子应用防串台', async () => {
    // 1. 删除语义识别（#9）
    const deleteClause =
      '彻底删除废弃文件 `src/legacy-adapter.ts` 与 `scripts/drop-me.sh`，并在 `src/index.ts` 中删除过时的旧注释，`src/old-orphan.ts` 已被移除。'
    const parsedPaths = extractRequiredAndDeletedRepoFilePaths(deleteClause)
    expect(parsedPaths.deleted).toEqual([
      'src/legacy-adapter.ts',
      'scripts/drop-me.sh',
      'src/old-orphan.ts',
    ])
    expect(parsedPaths.required).toEqual(['src/index.ts'])
    expect(extractExplicitRepoFilePaths(deleteClause)).toEqual(['src/index.ts'])

    // 2. 多语言 Monorepo 子应用相对路径解析（#3）：Java Maven + 前端 + .NET csproj，即使 scopePaths 含 ['docs'] 辅助目录或根验收 ['*']
    const monoTree = new Set([
      'docs/guide.md',
      'backend/pom.xml',
      'backend/src/AuthFilter.java',
      'frontend/package.json',
      'frontend/src/components/Navbar.tsx',
      'dotnet-svc/Service.csproj',
      'dotnet-svc/src/Program.cs',
    ])
    expect(
      findMissingDeliverableFiles({
        requiredFiles: ['src/AuthFilter.java', 'src/components/Navbar.tsx', 'src/Program.cs'],
        treeFiles: monoTree,
        scopePaths: ['docs'],
      }),
    ).toEqual([])
    expect(
      findMissingDeliverableFiles({
        requiredFiles: ['src/AuthFilter.java', 'src/components/Navbar.tsx'],
        treeFiles: monoTree,
        scopePaths: ['*', 'docs', 'frontend'],
      }),
    ).toEqual([])
    // 跨子应用防串台：子票明确排他锁定在 frontend 时，不能拿 backend 下的 AuthFilter.java 冒充假绿
    expect(
      findMissingDeliverableFiles({
        requiredFiles: ['src/AuthFilter.java'],
        treeFiles: monoTree,
        scopePaths: ['frontend'],
      }),
    ).toEqual(['src/AuthFilter.java'])

    // 3. 真实 Git + DB 全流程验证：执行 `git rm` 删除文件后通过 review 门禁与根验收结案为 DONE
    const baseDir = await makeTempRoot('keel-721-9-3-')
    const { repoId, worktreeRoot } = await setupGitRepoAndRegister({
      baseDir,
      files: {
        'src/legacy-adapter.ts': 'export const old = 1\n',
        'frontend/package.json': '{"name":"fe"}\n',
        'frontend/src/App.tsx': 'export const App = () => null\n',
        'docs/notes.md': '# notes\n',
      },
    })
    const pkg = fixtureRoutePackage({
      planningContract: 'advisory',
      completionTarget: 'branch_ready',
    }) as unknown as JstackRoutePackage
    const pkgPath = join(baseDir, 'pkg-9-3.json')
    await writeFile(pkgPath, JSON.stringify(pkg), 'utf8')

    const req = [
      'GitHub issue acme/batch4#9：删除旧适配器并校验子应用组件',
      '',
      '## 验收标准',
      '- [ ] 删除废弃文件 `src/legacy-adapter.ts`',
      '- [ ] 确保组件 `src/App.tsx` 与文档 `docs/notes.md` 完整交付',
    ].join('\n')
    const wfRes = await createManagedWorkflow(repoId, pkgPath, req, {
      scopePaths: ['*'],
      worktreeRoot,
      externalIssue: 'acme/batch4#9',
    })
    if (!wfRes.ok) throw wfRes.error

    const deleteWorker: ManagedWorkflowWorker = {
      harness: 'claude-code',
      toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
      plan: async () => ({
        ok: true,
        value: { output: fixtureRoutePlan('S', 1), usage: ZERO_USAGE },
      }),
      run: async (stageInput) => {
        const snap = extractStageObligationSnapshot(stageInput.context)
        if (stageInput.stage === 'execute') {
          await git(stageInput.workspace_path, 'rm', 'src/legacy-adapter.ts')
          await writeFile(join(stageInput.workspace_path, 'docs/notes.md'), '# updated notes\n')
          await git(stageInput.workspace_path, 'add', '-A')
          await git(stageInput.workspace_path, 'commit', '-m', 'refactor: remove legacy adapter')
          const headSha = await git(stageInput.workspace_path, 'rev-parse', 'HEAD')
          return {
            ok: true,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: 'removed legacy file',
                commit: headSha,
                worktree_head: headSha,
              },
              usage: ZERO_USAGE,
            },
          }
        }
        const headSha = await git(stageInput.workspace_path, 'rev-parse', 'HEAD')
        if (stageInput.stage === 'verify') {
          const cmd = 'node -e "process.exit(0)"'
          return {
            ok: true,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: 'ok',
                worktree_head: headSha,
                checks: [
                  {
                    command: cmd,
                    exit_code: 0,
                    passed: true,
                    output_digest: sha256Text('ok'),
                    output_excerpt: 'ok',
                  },
                ],
                obligation_verifications: snap.obligations.map((o) => ({
                  obligation_id: o.obligation_id,
                  status: 'satisfied' as const,
                  basis: 'verified',
                  check_commands: [cmd],
                })),
              },
              usage: ZERO_USAGE,
            },
          }
        }
        if (stageInput.stage === 'review') {
          const d = await diffDigest(stageInput.workspace_path, stageInput.baseline_commit, headSha)
          if (!d.ok) throw d.error
          return {
            ok: true,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'review',
                status: 'completed',
                summary: 'ok',
                worktree_head: headSha,
                review: { reviewed_commit: headSha, diff_digest: d.value, findings: [] },
                obligation_verifications: snap.obligations.map((o) => ({
                  obligation_id: o.obligation_id,
                  status: 'satisfied' as const,
                  basis: 'deleted legacy-adapter and confirmed frontend/src/App.tsx',
                })),
              },
              usage: ZERO_USAGE,
            },
          }
        }
        throw new Error(`unexpected stage ${stageInput.stage}`)
      },
    }

    for (let i = 0; i < 12; i += 1) {
      const r = await tickManagedWorkflow(deleteWorker, wfRes.value)
      if (!r.ok) throw r.error
      if (r.value?.status === 'DONE') break
    }
    const proj = await getManagedWorkflowProjection(wfRes.value)
    expect(proj.ok && proj.value.workflow.status).toBe('DONE')
  })

  it('#11 测试弱化门禁放行 skipif 环境守卫与授权/整段删除重复测试，且 execute 暂停现场升级菜单稳定提供 adopt_commit', async () => {
    // 1. 非恒真条件跳过 + 新增正常断言 -> 放行
    const conditionalSkipDiff = [
      'diff --git a/tests/test_gpu.py b/tests/test_gpu.py',
      '--- a/tests/test_gpu.py',
      '+++ b/tests/test_gpu.py',
      '@@ -10,0 +11,4 @@',
      '+@pytest.mark.skipif(not has_cuda(), reason="CUDA unavailable")',
      '+def test_cuda_kernel():',
      '+    assert run_kernel() == 1',
    ].join('\n')
    expect(detectTestWeakeningInDiff(conditionalSkipDiff).weakened).toBe(false)

    // 2. 整段删除重复测试函数（仅顺手调整顶部 import，未改为空壳 console.log） -> 放行
    const wholeDupTestRemovalDiff = [
      'diff --git a/src/auth.test.ts b/src/auth.test.ts',
      '--- a/src/auth.test.ts',
      '+++ b/src/auth.test.ts',
      '@@ -1,2 +1,1 @@',
      '-import { legacyHelper, login } from "./auth.js"',
      '+import { login } from "./auth.js"',
      '@@ -30,5 +29,0 @@',
      '-it("duplicate legacy test", () => {',
      '-  expect(legacyHelper(1)).toBe(1)',
      '-  expect(legacyHelper(2)).toBe(2)',
      '-})',
    ].join('\n')
    expect(detectTestWeakeningInDiff(wholeDupTestRemovalDiff).weakened).toBe(false)

    // 3. 需求明确授权删除旧用例时放行 assertions_stripped，但恒真断言与禁用脚本永不豁免
    const strippedWithStubDiff = [
      'diff --git a/src/calc.test.ts b/src/calc.test.ts',
      '--- a/src/calc.test.ts',
      '+++ b/src/calc.test.ts',
      '@@ -10,3 +10,1 @@',
      '-  expect(actualResult).toBe(42)',
      '-  expect(otherResult).toEqual({ ok: true })',
      '+  const cleanupDone = true',
    ].join('\n')
    expect(detectTestWeakeningInDiff(strippedWithStubDiff).weakened).toBe(true)
    expect(
      detectTestWeakeningInDiff(strippedWithStubDiff, {
        requirementTexts: ['清理并删除重复的旧测试用例'],
      }).weakened,
    ).toBe(false)

    const tautologicalDiff = [
      'diff --git a/src/calc.test.ts b/src/calc.test.ts',
      '--- a/src/calc.test.ts',
      '+++ b/src/calc.test.ts',
      '@@ -10,1 +10,1 @@',
      '-  expect(actualResult).toBe(42)',
      '+  expect(true).toBe(true)',
    ].join('\n')
    expect(
      detectTestWeakeningInDiff(tautologicalDiff, {
        requirementTexts: ['清理并删除重复的旧测试用例，使用 skipif 跳过'],
      }).weakened,
    ).toBe(true)

    // 4. 真实 DB + Git：execute 暂停在已产生干净新提交的工作树现场（模拟保守模式升级人工），菜单必须稳定提供 adopt_commit！
    const baseDir = await makeTempRoot('keel-721-11-')
    const { repoId, worktreeRoot } = await setupGitRepoAndRegister({
      baseDir,
      preset: 'conservative',
    })
    const pkg = fixtureRoutePackage({
      completionTarget: 'branch_ready',
    }) as unknown as JstackRoutePackage
    const pkgPath = join(baseDir, 'pkg-11.json')
    await writeFile(pkgPath, JSON.stringify(pkg), 'utf8')
    const wfRes = await createManagedWorkflow(
      repoId,
      pkgPath,
      'Issue #721-11 adopt_commit 菜单回归',
      {
        scopePaths: ['src'],
        worktreeRoot,
      },
    )
    if (!wfRes.ok) throw wfRes.error
    const planWorker: ManagedWorkflowWorker = {
      harness: 'claude-code',
      toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
      plan: async () => ({
        ok: true,
        value: { output: fixtureRoutePlan('XS', 1), usage: ZERO_USAGE },
      }),
      run: async () => {
        throw new Error('no inline')
      },
    }
    await tickManagedWorkflow(planWorker, wfRes.value, { inlineTicket: false })
    await tickManagedWorkflow(planWorker, wfRes.value, { inlineTicket: false })

    const taskId = must(
      (
        await asOwner((c) =>
          c.query<{ ticket_task_id: string }>(
            'SELECT ticket_task_id FROM managed_workflow_node WHERE workflow_id=$1 LIMIT 1',
            [wfRes.value],
          ),
        )
      ).rows[0],
      'task11Row',
    ).ticket_task_id
    const taskBefore = await getManagedTicket(taskId)
    if (!taskBefore.ok) throw taskBefore.error

    // 在工作树内产生一个干净合规的新提交，并将任务置为 PAUSED (STAGE_GATE_FAILED)，验证天问监督升级人工时（candidate.assessment 为 null）稳定提供 adopt_commit！
    await git(taskBefore.value.worktree_path, 'config', 'user.name', 'Keel Test')
    await git(taskBefore.value.worktree_path, 'config', 'user.email', 'keel@example.test')
    await writeFile(
      join(taskBefore.value.worktree_path, 'src/index.ts'),
      'export const init = 11\n',
    )
    await git(taskBefore.value.worktree_path, 'add', 'src/index.ts')
    await git(taskBefore.value.worktree_path, 'commit', '-m', 'feat: valid clean worktree commit')
    const committedSha = await git(taskBefore.value.worktree_path, 'rev-parse', 'HEAD')

    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED',
             current_stage='execute',
             attempts=0,
             last_error='STAGE_GATE_FAILED: simulated gate pause with clean commit',
             updated_at=$2::timestamptz
         WHERE id=$1`,
        [taskId, new Date(Date.now() - 120_000).toISOString()],
      ),
    )

    const supRes = await tickTianwenSupervisor(
      {
        decide: async () => ({
          ok: true,
          value: {
            output: {
              recommendation: 'defer',
              rationale: '工作树已存在干净合规提交，请人工确认直接采纳或返工',
              operator_summary: '工作树已存在干净新提交，可直接采纳进入验证',
              basis_refs: [],
              assumptions: [],
              alternatives: ['直接采纳工作树当前干净提交并推进至 verify'],
              unresolved_conflicts: [],
              missing_authority: ['human_confirm_adopt_commit'],
            },
            usage: ZERO_USAGE,
          },
        }),
      },
      { taskId },
    )
    expect(supRes.ok).toBe(true)
    if (!supRes.ok) throw supRes.error
    expect(supRes.value?.status).toBe('WAITING_HUMAN')
    const escalatedTask = await getManagedTicket(taskId)
    if (!escalatedTask.ok) throw escalatedTask.error
    const pendingId = must(escalatedTask.value.pending_decision_id, 'pending_decision_id')
    const req = must(
      await getDecisionRequest(pendingId, escalatedTask.value.pending_decision_revision ?? 1),
      'req',
    )
    const adoptOption = must(
      req.options.find((opt) => opt.action_kind === 'adopt_commit'),
      'adoptOption',
    )

    // 人工点击该 adopt_commit 选项后，直接采纳干净提交并推进至 READY / verify！
    const answered = await answerManagedTicketDecision(
      req.id,
      req.revision,
      adoptOption.id,
      new Date().toISOString(),
    )
    expect(answered.ok).toBe(true)
    const afterAdopt = await getManagedTicket(taskId)
    expect(afterAdopt.ok && afterAdopt.value.status).toBe('READY')
    expect(afterAdopt.ok && afterAdopt.value.current_stage).toBe('verify')
    void committedSha
  })

  it('#34 & #38 自动扩圈严格剥除行号与中文散文碎片，且严禁吞并同工作流未归档串/并行兄弟票专属范围', async () => {
    const baseDir = await makeTempRoot('keel-721-34-38-')
    const { repoId, worktreeRoot } = await setupGitRepoAndRegister({
      baseDir,
      files: {
        'packages/a/src/a.ts': 'export const a = 1\n',
        'packages/b/src/b.ts': 'export const b = 1\n',
        'docs/spec.md': '# spec\n',
      },
    })

    // 1. #34：无空格中文标点、反引号、括号、行号区间与散文碎片清洗
    const proseFinding =
      '请检查`packages/a/src/a.ts:42`中的逻辑（并同步更新`docs/spec.md:10-25`说明），切勿误改packages/b/src/b.ts#L8-L16里的实现。'
    expect(extractRelativePathsFromText(proseFinding)).toEqual([
      'packages/a/src/a.ts',
      'docs/spec.md',
      'packages/b/src/b.ts',
    ])

    // 2. #38：多节点工作流中 node-a 的 review 提出指向串行 PENDING 兄弟票 node-b（packages/b）的 finding 时，禁止自动扩圈抢活！
    const pkg = fixtureRoutePackage({
      planningContract: 'advisory',
      completionTarget: 'branch_ready',
    }) as unknown as JstackRoutePackage
    const pkgPath = join(baseDir, 'pkg-38.json')
    await writeFile(pkgPath, JSON.stringify(pkg), 'utf8')

    const wfRes = await createManagedWorkflow(repoId, pkgPath, '[Epic] #34 & #38 范围隔离测试', {
      scopePaths: ['packages/a', 'packages/b', 'docs'],
      worktreeRoot,
    })
    if (!wfRes.ok) throw wfRes.error
    const plan38: JstackRoutePlan = {
      schema_version: '1.0',
      route_size: 'M',
      summary: '串行 A -> B',
      tickets: [
        {
          key: 'node-a',
          ticket_id: '38-A',
          title: '模块 A',
          size: 'S',
          depends_on: [],
          scope_paths: ['packages/a'],
          acceptance: ['实现模块 A'],
        },
        {
          key: 'node-b',
          ticket_id: '38-B',
          title: '模块 B（下游 PENDING）',
          size: 'S',
          depends_on: ['node-a'],
          scope_paths: ['packages/b'],
          acceptance: ['实现模块 B'],
        },
      ],
    }
    expect((await commitManagedWorkflowPlan(wfRes.value, plan38)).ok).toBe(true)

    const matWorker: ManagedWorkflowWorker = {
      harness: 'claude-code',
      toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
      plan: async () => ({ ok: true, value: { output: plan38, usage: ZERO_USAGE } }),
      run: async () => {
        throw new Error('materialize only')
      },
    }
    await tickManagedWorkflow(matWorker, wfRes.value, { inlineTicket: false })

    const nodeARow = must(
      (
        await asOwner((c) =>
          c.query<{ id: string; ticket_task_id: string }>(
            `SELECT id, ticket_task_id FROM managed_workflow_node WHERE workflow_id=$1 AND node_key='node-a'`,
            [wfRes.value],
          ),
        )
      ).rows[0],
      'nodeARow',
    )
    const taskARes = await getManagedTicket(nodeARow.ticket_task_id)
    if (!taskARes.ok) throw taskARes.error

    // 验证脏路径直接被 expandManagedTicketScopeInTx 拒绝（#34）
    const dirtyExpand = await asRole('keel_control', (c) =>
      expandManagedTicketScopeInTx(
        c,
        taskARes.value,
        ['docs/spec.md中的半句中文散文'],
        taskARes.value.control_generation,
      ),
    )
    expect(dirtyExpand.ok).toBe(false)
    if (!dirtyExpand.ok) {
      expect(dirtyExpand.error.kind).toBe('SCHEMA_VIOLATION')
    }

    // 验证 findSameWorkflowSiblingScopeConflictsInTx 精准命中串行 PENDING 节点 node-b，放行公共无主的 docs/spec.md
    const sibConflicts = await asRole('keel_control', (c) =>
      findSameWorkflowSiblingScopeConflictsInTx(
        c,
        wfRes.value,
        nodeARow.id,
        ['packages/b/src/b.ts', 'docs/spec.md'],
        ['packages/a'],
      ),
    )
    expect(sibConflicts).toHaveLength(1)
    expect(sibConflicts[0]?.siblingNodeKey).toBe('node-b')
    expect(sibConflicts[0]?.candidatePath).toBe('packages/b/src/b.ts')

    // 运行 node-a：review 故意在 open finding 中同时要求改 `docs/spec.md:5` 和兄弟票的 `packages/b/src/b.ts:12`！
    // 控制面自动扩圈必须只扩入纯净的 `docs/spec.md`，严禁把 `packages/b/src/b.ts` 扩进 node-a！
    const reviewReworkWorker: ManagedTicketWorker = {
      harness: 'claude-code',
      toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
      decide: async () => {
        throw new Error('no decide')
      },
      run: async (stageInput) => {
        if (stageInput.stage === 'execute') {
          await writeFile(
            join(stageInput.workspace_path, 'packages/a/src/a.ts'),
            'export const a = 2\n',
          )
          await git(stageInput.workspace_path, 'add', 'packages/a/src/a.ts')
          await git(stageInput.workspace_path, 'commit', '-m', 'feat: update module a')
          const headSha = await git(stageInput.workspace_path, 'rev-parse', 'HEAD')
          return {
            ok: true,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: 'updated a',
                commit: headSha,
                worktree_head: headSha,
              },
              usage: ZERO_USAGE,
            },
          }
        }
        const headSha = await git(stageInput.workspace_path, 'rev-parse', 'HEAD')
        if (stageInput.stage === 'verify') {
          const cmd = 'node -e "process.exit(0)"'
          const snap = extractStageObligationSnapshot(stageInput.context)
          return {
            ok: true,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: 'ok',
                worktree_head: headSha,
                checks: [
                  {
                    command: cmd,
                    exit_code: 0,
                    passed: true,
                    output_digest: sha256Text('ok'),
                    output_excerpt: 'ok',
                  },
                ],
                obligation_verifications: snap.obligations.map((o) => ({
                  obligation_id: o.obligation_id,
                  status: 'satisfied' as const,
                  basis: 'ok',
                  check_commands: [cmd],
                })),
              },
              usage: ZERO_USAGE,
            },
          }
        }
        if (stageInput.stage === 'review') {
          const d = await diffDigest(stageInput.workspace_path, stageInput.baseline_commit, headSha)
          if (!d.ok) throw d.error
          return {
            ok: true,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'review',
                status: 'rework',
                summary: '要求补充文档并越界要求修改兄弟票模块 B',
                worktree_head: headSha,
                review: {
                  reviewed_commit: headSha,
                  diff_digest: d.value,
                  findings: [
                    {
                      id: 'F1',
                      severity: 'high',
                      disposition: 'open',
                      summary:
                        '请同步补充`docs/spec.md:5`中的接口说明，并顺手修改`packages/b/src/b.ts:12`的导出',
                      reason: '接口变更需同步文档说明',
                    },
                  ],
                },
              },
              usage: ZERO_USAGE,
            },
          }
        }
        throw new Error(`unexpected stage ${stageInput.stage}`)
      },
    }

    await tickManagedTicket(reviewReworkWorker, nodeARow.ticket_task_id)
    await tickManagedTicket(reviewReworkWorker, nodeARow.ticket_task_id)

    const effectiveScopesAfterRework = await asRole('keel_control', (c) =>
      effectiveNodeScopePathsInTx(c, nodeARow.ticket_task_id, ['packages/a']),
    )
    expect(effectiveScopesAfterRework).toEqual(['packages/a', 'docs/spec.md'])
    expect(effectiveScopesAfterRework.some((s) => s.includes('packages/b'))).toBe(false)
    expect(
      extractReviewFindingPaths(
        [{ summary: '检查`packages/a/src/a.ts:42`中的逻辑' }],
        taskARes.value.worktree_path,
        ['packages/a'],
      ),
    ).toEqual(['packages/a/src/a.ts'])
  })

  it('#13 & #24 并行兄弟票完工后自动重评解锁生成文件恢复 READY、一般路径自动补回 expand_scope 按钮，且 CI 返工隔离早期 REWORK 与已改派义务', async () => {
    const baseDir = await makeTempRoot('keel-721-13-24-')
    const { repoId, worktreeRoot } = await setupGitRepoAndRegister({
      baseDir,
      preset: 'conservative',
      files: {
        'packages/a/src/a.ts': 'export const a = 1\n',
        'packages/b/src/b.ts': 'export const b = 1\n',
        'src/generated/schema.gen.ts': 'export const schemaVersion = 1\n',
        'src/shared/common.ts': 'export const common = 1\n',
      },
    })

    const pkg = fixtureRoutePackage({
      planningContract: 'advisory',
      completionTarget: 'branch_ready',
    }) as unknown as JstackRoutePackage
    const pkgPath = join(baseDir, 'pkg-13-24.json')
    await writeFile(pkgPath, JSON.stringify(pkg), 'utf8')

    const req = [
      'GitHub issue acme/batch4#13：[Epic] 并行生成文件解锁与改派义务隔离',
      '',
      '## 验收标准',
      '- [ ] 更新 `packages/a/src/a.ts` 并同步生成物',
      '- [ ] 更新 `packages/b/src/b.ts` 模块实现',
    ].join('\n')
    const wfRes = await createManagedWorkflow(repoId, pkgPath, req, {
      scopePaths: ['*'],
      worktreeRoot,
      externalIssue: 'acme/batch4#13',
    })
    if (!wfRes.ok) throw wfRes.error
    const wfId = wfRes.value

    const parallelPlan: JstackRoutePlan = {
      schema_version: '1.0',
      route_size: 'M',
      summary: '两张并行子票',
      tickets: [
        {
          key: 'worker-a',
          ticket_id: '13-A',
          title: '子票 A（漏配 src/generated）',
          size: 'S',
          depends_on: [],
          scope_paths: ['packages/a'],
          acceptance: ['更新 `packages/a/src/a.ts` 并同步生成物'],
        },
        {
          key: 'worker-b',
          ticket_id: '13-B',
          title: '子票 B（持有 src/generated 与 src/shared）',
          size: 'S',
          depends_on: [],
          scope_paths: ['packages/b', 'src/generated', 'src/shared'],
          acceptance: ['更新 `packages/b/src/b.ts` 模块实现'],
        },
      ],
    }
    expect((await commitManagedWorkflowPlan(wfId, parallelPlan)).ok).toBe(true)

    const matWorker: ManagedWorkflowWorker = {
      harness: 'claude-code',
      toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
      plan: async () => ({ ok: true, value: { output: parallelPlan, usage: ZERO_USAGE } }),
      run: async () => {
        throw new Error('materialize only')
      },
    }
    await tickManagedWorkflow(matWorker, wfId, { inlineTicket: false })

    const nodes = (
      await asOwner((c) =>
        c.query<{ id: string; node_key: string; ticket_task_id: string }>(
          'SELECT id, node_key, ticket_task_id FROM managed_workflow_node WHERE workflow_id=$1',
          [wfId],
        ),
      )
    ).rows
    const nodeA = must(
      nodes.find((n) => n.node_key === 'worker-a'),
      'nodeA',
    )
    const nodeB = must(
      nodes.find((n) => n.node_key === 'worker-b'),
      'nodeB',
    )

    // 1. #13（生成文件解锁）：当 worker-b 处于 RUNNING 时，worker-a 请求扩圈 `src/generated/schema.gen.ts` 被并行写冲突拦截在 WAITING_HUMAN（无 expand_scope 选项）
    const now0 = '2026-12-31T11:00:00Z'
    const lockedReqId = await asRole('keel_control', async (c) => {
      const taskARow = await getManagedTicket(nodeA.ticket_task_id)
      if (!taskARow.ok) throw taskARow.error
      const prepared = await prepareScopeExpansionDecisionInTx(c, taskARow.value, {
        question: '需要同步更新生成文件 src/generated/schema.gen.ts',
        options: ['请求扩展 scope_paths 包含 src/generated/schema.gen.ts'],
        affectedResources: ['src/generated/schema.gen.ts'],
      })
      expect(prepared.expandable).toBe(false)
      expect(prepared.constraints).toContain('scope_expansion:parallel_write_conflict')

      const opened = await openDecisionRequestForTicket(
        {
          task_id: nodeA.ticket_task_id,
          repo_id: repoId,
          stage: 'execute',
          attempt: 1,
          decision_key: 'scope_expansion.gen',
          kind: 'recovery',
          question: prepared.question,
          options: prepared.options,
          option_specs: prepared.optionSpecs,
          constraints: prepared.constraints,
          action_category: 'scope_expansion',
          impact: {
            environment: 'local',
            reversibility: 'reversible',
            affected_resources: ['src/generated/schema.gen.ts'],
          },
          workflow_digest: taskARow.value.package_digest,
          initial_status: 'WAITING_HUMAN',
        },
        now0,
        c,
      )
      if (!opened.ok) throw opened.error
      await c.query(
        `UPDATE managed_ticket_task
         SET status='WAITING_HUMAN', pending_decision_id=$2, pending_decision_revision=$3, updated_at=$4
         WHERE id=$1`,
        [nodeA.ticket_task_id, opened.value.id, opened.value.revision, now0],
      )
      return opened.value.id
    })

    // 兄弟票仍在 READY 时首次巡检：保留 WAITING_HUMAN 并写入包含并行冲突签名的 factEpochTag
    const tickWhileBusy = await tickTianwenSupervisor(
      { now: () => '2026-12-31T11:01:00Z' },
      { taskId: nodeA.ticket_task_id },
    )
    expect(tickWhileBusy.ok).toBe(true)
    if (tickWhileBusy.ok) {
      expect(tickWhileBusy.value).toBeNull()
    }
    expect((await getManagedTicket(nodeA.ticket_task_id)).ok).toBe(true)

    // 兄弟票 worker-b 完工归档（DONE + ARCHIVED），释放并行冲突！
    await asOwner(async (c) => {
      await c.query(`UPDATE managed_ticket_task SET status='DONE', updated_at=$2 WHERE id=$1`, [
        nodeB.ticket_task_id,
        '2026-12-31T11:02:00Z',
      ])
      await c.query(
        `UPDATE managed_workflow_node SET status='ARCHIVED', updated_at=$2 WHERE id=$1`,
        [nodeB.id, '2026-12-31T11:02:00Z'],
      )
    })

    // 再次巡检：factEpochTag 变化立即触发重评 -> 生成文件零 LLM 自动批准扩圈并恢复 READY！
    const tickAfterSiblingDone = await tickTianwenSupervisor(
      { now: () => '2026-12-31T11:02:05Z' },
      { taskId: nodeA.ticket_task_id },
    )
    expect(tickAfterSiblingDone.ok).toBe(true)
    if (!tickAfterSiblingDone.ok) throw tickAfterSiblingDone.error
    expect(tickAfterSiblingDone.value?.action).toBe('auto_expand_generated_scope')
    expect(tickAfterSiblingDone.value?.status).toBe('READY')
    const taskAAfterUnlock = await getManagedTicket(nodeA.ticket_task_id)
    expect(taskAAfterUnlock.ok && taskAAfterUnlock.value.status).toBe('READY')
    const unlockedScopes = await asRole('keel_control', (c) =>
      effectiveNodeScopePathsInTx(c, nodeA.ticket_task_id, ['packages/a']),
    )
    expect(unlockedScopes).toContain('src/generated/schema.gen.ts')
    void lockedReqId

    // 2. #13（一般业务路径刷新菜单）：保守模式下对一般业务路径 `src/shared/common.ts`，兄弟票释放冲突后自动刷新补回 `action_kind: 'expand_scope'`！
    const bizReq = await asRole('keel_control', async (c) => {
      const tA = await getManagedTicket(nodeA.ticket_task_id)
      if (!tA.ok) throw tA.error
      const opened = await openDecisionRequestForTicket(
        {
          task_id: nodeA.ticket_task_id,
          repo_id: repoId,
          stage: 'execute',
          attempt: 2,
          decision_key: 'scope_expansion.biz',
          kind: 'recovery',
          question:
            '请求扩圈修改共享模块\n\n控制面核验：目标路径 [src/shared/common.ts] 与活跃并行任务写入范围存在重叠冲突，需由人工协调后处理。',
          options: ['停止并等待人工处理（并行写冲突）', '保持当前允许范围 [packages/a] 继续尝试'],
          constraints: [
            'scope_expansion:parallel_write_conflict',
            'requested_scope_paths:["src/shared/common.ts"]',
          ],
          action_category: 'scope_expansion',
          impact: {
            environment: 'local',
            reversibility: 'reversible',
            affected_resources: ['src/shared/common.ts'],
          },
          workflow_digest: tA.value.package_digest,
          initial_status: 'WAITING_HUMAN',
        },
        '2026-12-31T11:03:00Z',
        c,
      )
      if (!opened.ok) throw opened.error
      await c.query(
        `UPDATE managed_ticket_task
         SET status='WAITING_HUMAN', pending_decision_id=$2, pending_decision_revision=$3, updated_at=$4
         WHERE id=$1`,
        [nodeA.ticket_task_id, opened.value.id, opened.value.revision, '2026-12-31T11:03:00Z'],
      )
      return opened.value
    })

    const refreshRes = await tickTianwenSupervisor(
      { now: () => '2026-12-31T11:03:10Z' },
      { taskId: nodeA.ticket_task_id },
    )
    expect(refreshRes.ok).toBe(true)
    if (!refreshRes.ok) throw refreshRes.error
    expect(refreshRes.value?.action).toBe('refresh_scope_expansion_options')
    expect(refreshRes.value?.status).toBe('WAITING_HUMAN')
    const refreshedReq = await getDecisionRequest(bizReq.id, 2)
    expect(refreshedReq).not.toBeNull()
    expect(refreshedReq?.constraints).toContain('scope_expansion:expandable')
    expect(refreshedReq?.options.some((opt) => opt.action_kind === 'expand_scope')).toBe(true)

    // 3. #24：历史早期 review REWORK + 已改派给兄弟节点的义务，在通过一次 review SUCCEEDED 后进入 CI 返工时彻底隔离！
    const ledger24 = await queryWorkflowObligationLedger(wfId)
    if (!ledger24.ok) throw ledger24.error
    const movedObl = must(
      ledger24.value.obligations.find((o) => o.text.includes('packages/b/src/b.ts')),
      'movedObl',
    )
    const keptObl = must(
      ledger24.value.obligations.find((o) => o.text.includes('packages/a/src/a.ts')),
      'keptObl',
    )
    // 确保 movedObl 归属 worker-b（不属于 worker-a）
    await reassignManagedWorkflowObligations({
      workflowId: wfId,
      obligationId: movedObl.obligation_id,
      mode: 'node',
      nodeKeys: ['worker-b'],
      reason: 'handled_by_sibling_worker_b',
    })

    // 写入历史阶段：1. 早期 review REWORK（提及 movedObl）；2. 改派后重跑 review SUCCEEDED（0 finding）
    await asOwner(async (c) => {
      const tA = await getManagedTicket(nodeA.ticket_task_id)
      if (!tA.ok) throw tA.error
      await c.query(
        `INSERT INTO managed_ticket_stage(
           id, task_id, stage, attempt, status, package_digest, baseline_commit,
           input_commit, output_commit, input_digest, output_digest, result
         ) VALUES
         ($1, $2, 'review', 1, 'REWORK', $3, $4, $4, $4, 'in1', 'out1', $5::jsonb),
         ($6, $2, 'review', 2, 'SUCCEEDED', $3, $4, $4, $4, 'in2', 'out2', $7::jsonb)`,
        [
          randomUUID(),
          nodeA.ticket_task_id,
          tA.value.package_digest,
          tA.value.baseline_commit,
          JSON.stringify({
            schema_version: '1.0',
            stage: 'review',
            status: 'rework',
            summary: 'old rework before reassignment',
            review: {
              reviewed_commit: tA.value.baseline_commit,
              diff_digest: 'a'.repeat(64),
              findings: [
                {
                  id: 'OLD-1',
                  severity: 'high',
                  disposition: 'open',
                  summary: `缺少 [${movedObl.obligation_id}] packages/b/src/b.ts 的实现`,
                  reason: '早期未改派前的旧意见',
                },
              ],
            },
          }),
          randomUUID(),
          JSON.stringify({
            schema_version: '1.0',
            stage: 'review',
            status: 'completed',
            summary: 'passed after reassignment',
            review: {
              reviewed_commit: tA.value.baseline_commit,
              diff_digest: 'a'.repeat(64),
              findings: [],
            },
          }),
        ],
      )
      await c.query(
        `UPDATE managed_ticket_task
         SET status='READY', current_stage='execute', pending_decision_id=NULL, pending_decision_revision=NULL
         WHERE id=$1`,
        [nodeA.ticket_task_id],
      )
    })

    const claim24 = must(
      await claimManagedTicketTask(new Date().toISOString(), nodeA.ticket_task_id, 300),
      'claim24',
    )
    const { stages24, ctx24 } = await asRole('keel_control', async (c) => {
      const st = await listManagedTicketStagesInTx(c, nodeA.ticket_task_id)
      const loaded = await loadTicketPackage(c, claim24.task.package_digest)
      if (!loaded.ok) throw loaded.error
      const execDef = must(
        loaded.value.package.stages.find((s) => s.stage === 'execute'),
        'execDef',
      )
      const p = toolPlan(loaded.value.toolPolicy, execDef, matWorker)
      if (!p.ok) throw p.error
      const built = await buildTicketContext(
        c,
        claim24,
        loaded.value.package,
        'execute',
        claim24.task.baseline_commit,
        p.value,
        null,
        null,
        null,
        ['packages/a/src/a.ts'],
      )
      return { stages24: st, ctx24: built }
    })

    expect(collectActiveReworkNotes(stages24)).toEqual([])
    const facts24Sec = must(
      ctx24.sections.find((s) => s.id === 'facts'),
      'facts24Sec',
    )
    const facts24 = JSON.parse(facts24Sec.content) as {
      rework_notes: string[]
      review_failure?: unknown
      requirement_obligations: Array<{ obligation_id: string }>
    }
    expect(facts24.rework_notes).toEqual([])
    expect(facts24.review_failure).toBeUndefined()
    expect(facts24.requirement_obligations.map((o) => o.obligation_id)).toEqual([
      keptObl.obligation_id,
    ])
    expect(ctx24.sections.some((s) => s.id === 'review_rework')).toBe(false)

    // 同时验证天问监督诊断上下文显式区分 assigned_obligations 与 excluded_obligations
    const loadedForDiag = await asRole('keel_control', (c) =>
      loadTicketPackage(c, claim24.task.package_digest),
    )
    if (!loadedForDiag.ok) throw loadedForDiag.error
    const diagCtx = buildSanitizedDiagnosisContext({
      task: claim24.task,
      ticketPackage: loadedForDiag.value.package,
      anomaly: 'repeated_stage_failure',
      assessment: null,
      stages: stages24,
      workflowScopePaths: ['*'],
      obligationScope: {
        ledger_revision: 3,
        assigned_obligations: [{ obligation_id: keptObl.obligation_id, text: keptObl.text }],
        excluded_obligations: [
          {
            obligation_id: movedObl.obligation_id,
            reason: 'reassigned_to_sibling_node',
            assigned_node_keys: ['worker-b'],
            text: movedObl.text,
          },
        ],
      },
      policies: await listDelegationPolicies(repoId),
      observedFacts: [],
      memory: [],
      rescueHistory: [],
      allowedProfiles: [],
      request: must(refreshedReq, 'refreshedReq'),
    })
    const diagFactsText = must(
      diagCtx.sections.find((s) => s.id === 'facts'),
      'diagFactsSec',
    ).content
    expect(diagFactsText).toContain('reassigned_to_sibling_node')
    expect(diagFactsText).toContain(movedObl.obligation_id)
    expect(
      must(
        diagCtx.sections.find((s) => s.id === 'role'),
        'diagRoleSec',
      ).content,
    ).toContain('obligation_scope.excluded_obligations')
  })
})
