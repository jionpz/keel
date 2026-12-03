import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { err, makeError, ok, type Result } from '../contracts/errors.js'
import type {
  DisposeReport,
  HarnessAdapter,
  HarnessDescriptor,
  RunHandle,
  RunResult,
  RunSpec,
  WorkspaceDiff,
} from '../contracts/harness-adapter.js'
import type { IssueComment, IssueCommentPage, IssueGateway } from '../contracts/issue-gateway.js'
import type {
  PullRequestState,
  PullRequestStateGateway,
  PullRequestStateInput,
} from '../contracts/pull-request-state.js'
import type { Proposal } from '../contracts/types.js'
import { HarnessSessionManager } from '../execution/session/manager.js'
import { PgArtifactStore } from '../fact/artifact-store.js'
import { asOwner, closePool } from '../fact/db.js'
import { branchFor, GitWorkspace, type PreparedProject } from '../fact/git-workspace.js'
import type { ReviewReworkConfig } from '../shared/review-config.js'
import { DEFAULT_MAX_RUNNING_RUNS } from './concurrency/limits.js'
import { WorkflowDriver } from './driver/driver.js'
import { runTaskToCompletion } from './orchestrator/loop.js'
import { RuleBasedPolicyEngine } from './policy/engine.js'
import { DEFAULT_RULESET } from './policy/ruleset.js'
import { signReviewMarker } from './review-marker.js'

const store = new PgArtifactStore()

class FakeIssueGateway implements IssueGateway {
  comments: IssueComment[] = []
  nextCommentId = 200
  createdComments: { id: number; body: string }[] = []

  constructor(private readonly actor = 'trusted-reviewer') {}

  async createIssueComment(
    _remoteUrl: string,
    _number: number,
    body: string,
  ): Promise<Result<IssueComment>> {
    const id = this.nextCommentId++
    const created: IssueComment = {
      id,
      body,
      author: this.actor,
      createdAt: '2026-12-03T12:00:00Z',
    }
    this.comments.push(created)
    this.createdComments.push({ id, body })
    return ok(created)
  }

  async closeIssue(): Promise<Result<void>> {
    return ok(undefined)
  }

  async listIssueComments(): Promise<Result<IssueCommentPage>> {
    return ok({ comments: [...this.comments], truncated: false })
  }

  async issueActor(): Promise<Result<string>> {
    return ok(this.actor)
  }
}

class RemoteGitPullRequests implements PullRequestStateGateway {
  constructor(
    private readonly bareOrigin: string,
    private readonly prNumber: number,
    private readonly headBranch: string,
    private readonly baseBranch = 'main',
  ) {}

  currentRemoteHeadSha(): string {
    return execFileSync('git', ['rev-parse', `refs/heads/${this.headBranch}`], {
      cwd: this.bareOrigin,
      encoding: 'utf8',
    }).trim()
  }

  async getPullRequest(input: PullRequestStateInput): Promise<Result<PullRequestState>> {
    return ok({
      number: input.number,
      url: `https://example.com/example-org/example-repo/pull/${this.prNumber}`,
      state: 'open',
      merged: false,
      mergedAt: null,
      mergeSha: null,
      closedAt: null,
      headSha: this.currentRemoteHeadSha(),
      headBranch: this.headBranch,
      baseBranch: this.baseBranch,
    })
  }
}

class StubReviseAdapter implements HarnessAdapter {
  readonly seenSpecs: RunSpec[] = []
  private readonly startShas = new Map<string, { workspacePath: string; startSha: string }>()

  constructor(
    private readonly onTurn: (spec: RunSpec) => {
      verdict?: 'revised' | 'blocked'
      reason?: string
      writeFile?: { path: string; content: string }
    },
  ) {}

  describe(): HarnessDescriptor {
    return {
      harness_id: 'stub-revise',
      version: '1.0.0',
      tier: 'L0',
      capabilities: ['CAP-HEADLESS', 'CAP-UNTRUSTED_WORKSPACE'],
      cost_basis: 'billed',
      limits: { max_input_bytes: null, max_wall_clock_s: null },
    }
  }

  async startRun(spec: RunSpec): Promise<Result<RunHandle>> {
    this.seenSpecs.push(spec)
    const startSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: spec.workspace.path,
      encoding: 'utf8',
    }).trim()
    this.startShas.set(spec.run.run_id, { workspacePath: spec.workspace.path, startSha })
    return ok({
      run_id: spec.run.run_id,
      harness_id: 'stub-revise',
    })
  }

  async awaitResult(handle: RunHandle): Promise<Result<RunResult>> {
    const spec = this.seenSpecs.find((item) => item.run.run_id === handle.run_id)
    if (spec === undefined) {
      return { ok: false, error: makeError('NOT_FOUND', '缺少 run spec') }
    }
    const action = this.onTurn(spec)
    if (action.writeFile !== undefined) {
      writeFileSync(join(spec.workspace.path, action.writeFile.path), action.writeFile.content)
    }
    const payload = JSON.stringify({
      schema_version: '1.0',
      run_id: spec.run.run_id,
      stage: spec.run.stage,
      verdict: action.verdict ?? 'revised',
      reason: action.reason ?? '已修复审核提出的问题',
    })
    return ok({
      status: 'SUCCEEDED',
      text: `\`\`\`json\n${payload}\n\`\`\``,
      proposals: [],
      usage: { tokens_in: 10, tokens_out: 10, cost_usd: 0.001, cost_basis: 'billed' },
      session_ref: null,
    })
  }

  async collectChanges(handle: RunHandle): Promise<Result<WorkspaceDiff>> {
    const info = this.startShas.get(handle.run_id)
    if (info === undefined) return { ok: false, error: makeError('NOT_FOUND', '缺少 run 基线') }
    const dirty = execFileSync('git', ['status', '--porcelain'], {
      cwd: info.workspacePath,
      encoding: 'utf8',
    })
    const files = dirty
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => ({ path: line.slice(2).trim(), change: 'modified' as const }))
    const commits = execFileSync('git', ['log', '--format=%H', `${info.startSha}..HEAD`], {
      cwd: info.workspacePath,
      encoding: 'utf8',
    })
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    return ok({ files_changed: files, patch: null, commits, is_dirty: files.length > 0 })
  }

  async interrupt(): Promise<Result<void>> {
    return ok(undefined)
  }

  async dispose(): Promise<Result<DisposeReport>> {
    return ok({ session_ref_retained: false, workspace_cleaned: false })
  }
}

let bareOrigin: string
let workClone: string
let keelRoot: string

function gitIn(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

beforeEach(async () => {
  await asOwner((c) =>
    c.query(
      'TRUNCATE pr_review_revision, issue_delivery, artifact, event, task_feedback, run, task, feedback, repo RESTART IDENTITY CASCADE',
    ),
  )
  bareOrigin = mkdtempSync(join(tmpdir(), 'keel-revise-bare-'))
  workClone = mkdtempSync(join(tmpdir(), 'keel-revise-work-'))
  keelRoot = mkdtempSync(join(tmpdir(), 'keel-revise-root-'))

  gitIn(bareOrigin, ['init', '--bare', '-b', 'main', '.'])
  gitIn(workClone, ['init', '-b', 'main', '.'])
  gitIn(workClone, ['config', 'user.email', 'dev@example.com'])
  gitIn(workClone, ['config', 'user.name', 'Example Dev'])
  gitIn(workClone, ['config', 'commit.gpgsign', 'false'])
  writeFileSync(join(workClone, 'app.txt'), 'initial\n')
  gitIn(workClone, ['add', '.'])
  gitIn(workClone, ['commit', '-m', 'init main'])
  gitIn(workClone, ['remote', 'add', 'origin', `file://${bareOrigin}`])
  gitIn(workClone, ['push', '-u', 'origin', 'main'])
})

afterAll(async () => {
  await asOwner((c) =>
    c.query(
      'TRUNCATE pr_review_revision, issue_delivery, artifact, event, task_feedback, run, task, feedback, repo RESTART IDENTITY CASCADE',
    ),
  )
  rmSync(bareOrigin, { recursive: true, force: true })
  rmSync(workClone, { recursive: true, force: true })
  rmSync(keelRoot, { recursive: true, force: true })
  await closePool()
})

const commitCtx = {
  run_id: null,
  verdict: { accepted: true, artifact_ref: null, violations: [] },
  emit_event: true,
} as const

async function seedPrOpenTask(opts: { issueBody?: string; prNumber?: number } = {}): Promise<{
  taskId: string
  repoId: string
  branch: string
  initialPrHeadSha: string
  project: PreparedProject
  git: GitWorkspace
}> {
  const repoId = randomUUID()
  const taskId = randomUUID()
  const feedbackId = randomUUID()
  const branch = branchFor(taskId)
  const prNumber = opts.prNumber ?? 42
  const remoteUrl = `file://${bareOrigin}`

  gitIn(workClone, ['checkout', '-b', branch])
  writeFileSync(join(workClone, 'feature.txt'), 'v1\n')
  gitIn(workClone, ['add', '.'])
  gitIn(workClone, ['commit', '-m', 'feat: initial pr commit'])
  gitIn(workClone, ['push', '-u', 'origin', branch])
  const initialPrHeadSha = gitIn(workClone, ['rev-parse', 'HEAD'])
  gitIn(workClone, ['checkout', 'main'])

  await asOwner(async (c) => {
    await c.query(
      `INSERT INTO repo (id, provider, remote_url, default_branch) VALUES ($1,'github',$2,'main')`,
      [repoId, remoteUrl],
    )
    await c.query(
      `INSERT INTO feedback (id, source, external_ref, body) VALUES ($1,'github',$2,$3)`,
      [
        feedbackId,
        `example-org/example-repo#${prNumber}`,
        opts.issueBody ?? '原 Issue 正文：实现参数校验',
      ],
    )
    await c.query(
      `INSERT INTO task (id, status, title, repo_id, base_branch, work_branch)
       VALUES ($1,'S-PR_OPEN','PR 审核返工测试',$2,'main',$3)`,
      [taskId, repoId, branch],
    )
    await c.query(`INSERT INTO task_feedback (task_id, feedback_id) VALUES ($1,$2)`, [
      taskId,
      feedbackId,
    ])
    await c.query(
      `INSERT INTO run (id, task_id, stage, role, attempt, status, idempotency_key)
       VALUES ($1,$2,'develop','Developer',1,'SUCCEEDED',$3)`,
      [randomUUID(), taskId, `${taskId}/develop/1`],
    )
    await c.query(
      `INSERT INTO event (task_id, type, payload, trace_id, occurred_at)
       VALUES ($1,'SideEffectApplied',$2::jsonb,$3,'2026-12-03T10:00:00Z')`,
      [
        taskId,
        JSON.stringify({
          kind: 'CreatePullRequest',
          pr_number: prNumber,
          pr_url: `https://example.com/example-org/example-repo/pull/${prNumber}`,
          head_branch: branch,
        }),
        `trace-${taskId}`,
      ],
    )
  })

  const reviewOutcome: Proposal = {
    proposal_id: randomUUID(),
    task_id: taskId,
    kind: 'stage_outcome',
    key: 'review',
    body: {
      schema_version: '1.0',
      run_id: 'run-review',
      stage: 'review',
      verdict: 'pass',
      reason: 'review pass',
    },
    supersedes: null,
    produced_by_run: 'run-review',
  }
  expect((await store.commit(reviewOutcome, commitCtx)).ok).toBe(true)

  const git = new GitWorkspace({ root: keelRoot })
  const prepared = await git.prepareProject({ mode: 'managed', repoId }, remoteUrl, 'main')
  if (!prepared.ok) throw new Error(prepared.error.detail)

  return { taskId, repoId, branch, initialPrHeadSha, project: prepared.value, git }
}

async function taskStatus(taskId: string): Promise<string> {
  const r = await asOwner((c) =>
    c.query<{ status: string }>('SELECT status FROM task WHERE id=$1', [taskId]),
  )
  return r.rows[0]?.status ?? ''
}

describe('外部 PR 审核返工完整闭环（真实 DB + 真实 bare git 仓库）', () => {
  it('changes → S-REVISING → 保留他人提交并合并目标分支 → 验证并普通 push → 回写 revision_pushed → S-PR_OPEN，且同评论/同 SHA 重启幂等', async () => {
    const { taskId, repoId, branch, project, git } = await seedPrOpenTask({
      issueBody: '原 Issue 正文：支持边界校验',
    })

    // 模拟他人在 PR 分支追加提交（返工必须保留它）
    gitIn(workClone, ['checkout', branch])
    writeFileSync(join(workClone, 'teammate.txt'), 'from-collaborator\n')
    gitIn(workClone, ['add', '.'])
    gitIn(workClone, ['commit', '-m', 'chore: collaborator fix'])
    gitIn(workClone, ['push', 'origin', branch])
    const prHeadSha = gitIn(workClone, ['rev-parse', 'HEAD'])

    // 模拟目标分支 main 前进（返工必须把它 merge 进来，不变基）
    gitIn(workClone, ['checkout', 'main'])
    writeFileSync(join(workClone, 'main-update.txt'), 'from-main\n')
    gitIn(workClone, ['add', '.'])
    gitIn(workClone, ['commit', '-m', 'chore: advance main'])
    gitIn(workClone, ['push', 'origin', 'main'])
    const latestMainSha = gitIn(workClone, ['rev-parse', 'HEAD'])

    const issues = new FakeIssueGateway('trusted-reviewer')
    // Keel 自己发过一条同账号评论，也必须被排除（提前记入 issue_delivery）
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO issue_delivery
         (task_id, repo_id, remote_url, issue_number, target_kind, event_name, dedupe_key, body, delivered_at, comment_id)
         VALUES ($1,$2,$3,42,'pr','pr_opened','keel-own-1','self',now(),999)`,
        [taskId, repoId, `file://${bareOrigin}`],
      )
    })
    issues.comments.push({
      id: 999,
      author: 'trusted-reviewer',
      createdAt: '2026-12-03T10:30:00Z',
      body: `Keel 同账号干扰评论\n<!-- review:v1 verdict=changes sha=${prHeadSha} -->`,
    })

    const secret = 'test-hmac-secret'
    const sig = signReviewMarker(secret, {
      owner: 'example-org',
      repo: 'example-repo',
      prNumber: 42,
      verdict: 'changes',
      sha: prHeadSha,
    })
    issues.comments.push({
      id: 1001,
      author: 'trusted-reviewer',
      createdAt: '2026-12-03T11:00:00Z',
      body: [
        '请修补空输入处理',
        '<!-- hidden html comment should not reach agent -->',
        `<!-- review:v1 verdict=changes sha=${prHeadSha} sig=${sig} -->`,
      ].join('\n'),
    })

    const pullRequests = new RemoteGitPullRequests(bareOrigin, 42, branch, 'main')
    const adapter = new StubReviseAdapter(() => ({
      verdict: 'revised',
      writeFile: { path: 'feature.txt', content: 'v2-revised\n' },
    }))
    let verifyCalledWithCommit: string | null = null
    const reviewRework: ReviewReworkConfig = {
      trustedReviewers: ['trusted-reviewer'],
      hmacSecret: secret,
      maxRounds: 2,
    }

    const now = () => '2026-12-03T12:00:00Z'
    const result = await runTaskToCompletion(
      taskId,
      {
        driver: new WorkflowDriver(
          new RuleBasedPolicyEngine(DEFAULT_RULESET),
          { git, repoId, project },
          undefined,
          null,
          reviewRework.maxRounds,
        ),
        sessions: new HarnessSessionManager(),
        adapter,
        workspace: { mode: 'worktree', git, repoId, project },
        now,
        verifyRevision: async (input) => {
          verifyCalledWithCommit = input.commit
          // 此时 worktree 必须已经包含 main 的提交与合作者提交，且尚未 push
          expect(readFileSync(join(input.workspace, 'main-update.txt'), 'utf8')).toBe('from-main\n')
          expect(readFileSync(join(input.workspace, 'teammate.txt'), 'utf8')).toBe(
            'from-collaborator\n',
          )
          expect(pullRequests.currentRemoteHeadSha()).toBe(prHeadSha)
          return ok(undefined)
        },
      },
      {
        pullRequests,
        issues,
        reviewRework,
        externalCi: async () => 'passed',
      },
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.finalStatus).toBe('S-PR_OPEN')
    expect(result.value.steps.map((s) => s.transition)).toEqual(['T-046', 'T-048', 'T-042'])
    expect(await taskStatus(taskId)).toBe('S-PR_OPEN')

    // 验证返工上下文：包含原 Issue 正文与审核正文，不含 review:v1 标记与 HTML 注释
    expect(adapter.seenSpecs).toHaveLength(1)
    const contextText =
      adapter.seenSpecs[0]?.context.sections.map((s) => s.content).join('\n\n') ?? ''
    expect(contextText).toContain('原 Issue 正文：支持边界校验')
    expect(contextText).toContain('请修补空输入处理')
    expect(contextText).not.toContain('review:v1')
    expect(contextText).not.toContain('hidden html comment')
    expect(contextText).not.toContain('<!--')

    // 验证 git 历史：保留原 PR 提交、合作者提交、合并进 main（双亲提交），且普通 push 到远端
    const newRemoteHead = pullRequests.currentRemoteHeadSha()
    expect(newRemoteHead).toBe(verifyCalledWithCommit)
    expect(newRemoteHead).not.toBe(prHeadSha)
    const ancestors = gitIn(bareOrigin, ['rev-list', newRemoteHead]).split('\n')
    expect(ancestors).toContain(prHeadSha)
    expect(ancestors).toContain(latestMainSha)

    // 验证 PR 回写评论带 keel:v1 event=revision_pushed 与轮次
    expect(issues.createdComments).toHaveLength(1)
    expect(issues.createdComments[0]?.body).toContain(
      `<!-- keel:v1 event=revision_pushed task=${taskId} state=S-PR_OPEN round=1 -->`,
    )

    // 模拟进程重启后用全新 Driver 再跑一轮：同评论 ID / 同 PR+SHA 不得重复触发返工；
    // 旧 SHA 的 changes 评论也不得再触发返工
    const restarted = await runTaskToCompletion(
      taskId,
      {
        driver: new WorkflowDriver(
          new RuleBasedPolicyEngine(DEFAULT_RULESET),
          { git, repoId, project },
          undefined,
          null,
          reviewRework.maxRounds,
        ),
        sessions: new HarnessSessionManager(),
        adapter,
        workspace: { mode: 'worktree', git, repoId, project },
        now,
      },
      {
        pullRequests,
        issues,
        reviewRework,
        externalCi: async () => 'passed',
      },
    )
    expect(restarted.ok).toBe(true)
    expect(adapter.seenSpecs).toHaveLength(1)
    expect(restarted.ok && restarted.value.steps).toEqual([])

    // PR head 已变更为 newRemoteHead，此时追加一条旧 SHA(prHeadSha) 的 changes 评论，也不得触发返工
    const staleSig = signReviewMarker(secret, {
      owner: 'example-org',
      repo: 'example-repo',
      prNumber: 42,
      verdict: 'changes',
      sha: prHeadSha,
    })
    issues.comments.push({
      id: 1099,
      author: 'trusted-reviewer',
      createdAt: '2026-12-03T12:10:00Z',
      body: `针对旧提交的审核\n<!-- review:v1 verdict=changes sha=${prHeadSha} sig=${staleSig} -->`,
    })
    const afterStale = await runTaskToCompletion(
      taskId,
      {
        driver: new WorkflowDriver(
          new RuleBasedPolicyEngine(DEFAULT_RULESET),
          { git, repoId, project },
          undefined,
          null,
          reviewRework.maxRounds,
        ),
        sessions: new HarnessSessionManager(),
        adapter,
        workspace: { mode: 'worktree', git, repoId, project },
        now,
      },
      {
        pullRequests,
        issues,
        reviewRework,
        externalCi: async () => 'passed',
      },
    )
    expect(afterStale.ok).toBe(true)
    expect(adapter.seenSpecs).toHaveLength(1)
    expect(afterStale.ok && afterStale.value.steps).toEqual([])
  })

  it('verdict=pass 保持 S-PR_OPEN 且不做任何事', async () => {
    const { taskId, repoId, branch, initialPrHeadSha, project, git } = await seedPrOpenTask()
    const issues = new FakeIssueGateway('trusted-reviewer')
    issues.comments.push({
      id: 1002,
      author: 'trusted-reviewer',
      createdAt: '2026-12-03T11:00:00Z',
      body: `审查通过\n<!-- review:v1 verdict=pass sha=${initialPrHeadSha} -->`,
    })
    const pullRequests = new RemoteGitPullRequests(bareOrigin, 42, branch)
    const adapter = new StubReviseAdapter(() => ({ verdict: 'revised' }))

    const result = await runTaskToCompletion(
      taskId,
      {
        driver: new WorkflowDriver(
          new RuleBasedPolicyEngine(DEFAULT_RULESET),
          { git, repoId, project },
          undefined,
          null,
          2,
        ),
        sessions: new HarnessSessionManager(),
        adapter,
        workspace: { mode: 'worktree', git, repoId, project },
        now: () => '2026-12-03T12:00:00Z',
      },
      {
        pullRequests,
        issues,
        reviewRework: { trustedReviewers: ['trusted-reviewer'], hmacSecret: '', maxRounds: 2 },
        externalCi: async () => 'passed',
      },
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.finalStatus).toBe('S-PR_OPEN')
    expect(result.value.stopReason).toBe('awaiting-pr-merge')
    expect(adapter.seenSpecs).toHaveLength(0)
    expect(issues.createdComments).toHaveLength(0)
  })

  it('达到返工轮数上限后走 T-047 转 S-HUMAN_REVIEW 并回写 event=revision_limit', async () => {
    const { taskId, repoId, branch, initialPrHeadSha, project, git } = await seedPrOpenTask()
    const issues = new FakeIssueGateway('trusted-reviewer')
    const pullRequests = new RemoteGitPullRequests(bareOrigin, 42, branch)
    const reviewRework: ReviewReworkConfig = {
      trustedReviewers: ['trusted-reviewer'],
      hmacSecret: '',
      maxRounds: 2,
    }
    const adapter = new StubReviseAdapter((spec) => ({
      verdict: 'revised',
      writeFile: { path: 'feature.txt', content: `round-${spec.run.attempt}\n` },
    }))
    const driver = new WorkflowDriver(
      new RuleBasedPolicyEngine(DEFAULT_RULESET),
      { git, repoId, project },
      undefined,
      null,
      reviewRework.maxRounds,
    )

    // 第 1 轮 & 第 2 轮返工
    for (let round = 1; round <= 2; round++) {
      const head = pullRequests.currentRemoteHeadSha()
      issues.comments.push({
        id: 2000 + round,
        author: 'trusted-reviewer',
        createdAt: `2026-12-03T11:0${round}:00Z`,
        body: `第 ${round} 轮修改意见\n<!-- review:v1 verdict=changes sha=${head} -->`,
      })
      const r = await runTaskToCompletion(
        taskId,
        {
          driver,
          sessions: new HarnessSessionManager(),
          adapter,
          workspace: { mode: 'worktree', git, repoId, project },
          now: () => '2026-12-03T12:00:00Z',
        },
        { pullRequests, issues, reviewRework, externalCi: async () => 'passed' },
      )
      expect(r.ok).toBe(true)
      expect(await taskStatus(taskId)).toBe('S-PR_OPEN')
    }
    expect(adapter.seenSpecs).toHaveLength(2)

    // 第 3 次 changes 触发上限 → S-HUMAN_REVIEW，回写 event=revision_limit，不再跑第 3 轮 revise
    const headBeforeLimit = pullRequests.currentRemoteHeadSha()
    expect(headBeforeLimit).not.toBe(initialPrHeadSha)
    issues.comments.push({
      id: 2003,
      author: 'trusted-reviewer',
      createdAt: '2026-12-03T11:03:00Z',
      body: `第 3 轮仍要求修改\n<!-- review:v1 verdict=changes sha=${headBeforeLimit} -->`,
    })
    const limited = await runTaskToCompletion(
      taskId,
      {
        driver,
        sessions: new HarnessSessionManager(),
        adapter,
        workspace: { mode: 'worktree', git, repoId, project },
        now: () => '2026-12-03T12:00:00Z',
      },
      { pullRequests, issues, reviewRework, externalCi: async () => 'passed' },
    )
    expect(limited.ok).toBe(true)
    if (!limited.ok) return
    expect(limited.value.finalStatus).toBe('S-HUMAN_REVIEW')
    expect(limited.value.steps.map((s) => s.transition)).toEqual(['T-047'])
    expect(adapter.seenSpecs).toHaveLength(2)
    expect(issues.createdComments.at(-1)?.body).toContain(
      `<!-- keel:v1 event=revision_limit task=${taskId} state=S-HUMAN_REVIEW round=2 -->`,
    )
  })

  it('返工中验证失败不 push，按现有规则重试后走 T-031 转 S-HUMAN_REVIEW 并回写原因', async () => {
    const { taskId, repoId, branch, initialPrHeadSha, project, git } = await seedPrOpenTask()
    const issues = new FakeIssueGateway('trusted-reviewer')
    issues.comments.push({
      id: 3001,
      author: 'trusted-reviewer',
      createdAt: '2026-12-03T11:00:00Z',
      body: `请修复单元测试\n<!-- review:v1 verdict=changes sha=${initialPrHeadSha} -->`,
    })
    const pullRequests = new RemoteGitPullRequests(bareOrigin, 42, branch)
    const adapter = new StubReviseAdapter((spec) => ({
      verdict: 'revised',
      writeFile: { path: 'feature.txt', content: `broken-attempt-${spec.run.attempt}\n` },
    }))

    const result = await runTaskToCompletion(
      taskId,
      {
        driver: new WorkflowDriver(
          new RuleBasedPolicyEngine(DEFAULT_RULESET),
          { git, repoId, project },
          undefined,
          null,
          2,
        ),
        sessions: new HarnessSessionManager(),
        adapter,
        workspace: { mode: 'worktree', git, repoId, project },
        now: () => '2026-12-03T12:00:00Z',
        verifyRevision: async () => err(makeError('STAGE_GATE_FAILED', 'pnpm test 失败')),
      },
      {
        pullRequests,
        issues,
        reviewRework: { trustedReviewers: ['trusted-reviewer'], hmacSecret: '', maxRounds: 2 },
        externalCi: async () => 'passed',
      },
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.finalStatus).toBe('S-HUMAN_REVIEW')
    expect(result.value.steps.map((s) => s.transition)).toEqual([
      'T-046',
      'T-030',
      'T-030',
      'T-031',
    ])
    // 远端 PR head 完全未被推送改动
    expect(pullRequests.currentRemoteHeadSha()).toBe(initialPrHeadSha)
    expect(issues.createdComments.at(-1)?.body).toContain('pnpm test 失败')
    expect(issues.createdComments.at(-1)?.body).toContain(
      `<!-- keel:v1 event=human_review task=${taskId} state=S-HUMAN_REVIEW round=1 -->`,
    )
  })

  it('返工共用全局并发名额（N4）：全局 RUNNING 满额时拒绝认领 revise run', async () => {
    const { taskId, repoId, branch, initialPrHeadSha, project, git } = await seedPrOpenTask()
    const driver = new WorkflowDriver(
      new RuleBasedPolicyEngine(DEFAULT_RULESET),
      { git, repoId, project },
      undefined,
      null,
      2,
    )
    const adv = await driver.advance(
      taskId,
      {
        type: 'ReviewChangesRequested',
        prNumber: 42,
        commentId: 4001,
        headSha: initialPrHeadSha,
        reviewer: 'trusted-reviewer',
        sanitizedBody: '需要修复',
        repoId,
      },
      '2026-12-03T12:00:00Z',
    )
    expect(adv.ok && adv.value.advanced && adv.value.to === 'S-REVISING').toBe(true)

    // 占满全局并发名额
    await asOwner(async (c) => {
      for (let i = 0; i < DEFAULT_MAX_RUNNING_RUNS; i++) {
        const otherTask = randomUUID()
        await c.query(
          `INSERT INTO task (id, status, title, repo_id, base_branch, work_branch)
           VALUES ($1,'S-DEVELOPING','occupy',$2,'main',$3)`,
          [otherTask, repoId, branchFor(otherTask)],
        )
        await c.query(
          `INSERT INTO run (id, task_id, stage, role, attempt, status, idempotency_key)
           VALUES ($1,$2,'develop','Developer',1,'RUNNING',$3)`,
          [randomUUID(), otherTask, `${otherTask}/develop/1`],
        )
      }
    })

    const adapter = new StubReviseAdapter(() => ({ verdict: 'revised' }))
    const blocked = await runTaskToCompletion(
      taskId,
      {
        driver,
        sessions: new HarnessSessionManager(),
        adapter,
        workspace: { mode: 'worktree', git, repoId, project },
        now: () => '2026-12-03T12:00:00Z',
      },
      {
        pullRequests: new RemoteGitPullRequests(bareOrigin, 42, branch),
        issues: new FakeIssueGateway('trusted-reviewer'),
        reviewRework: { trustedReviewers: ['trusted-reviewer'], hmacSecret: '', maxRounds: 2 },
      },
    )

    expect(blocked.ok).toBe(false)
    if (!blocked.ok) {
      expect(blocked.error.kind).toBe('CONFLICT')
    }
    expect(adapter.seenSpecs).toHaveLength(0)
  })
})
