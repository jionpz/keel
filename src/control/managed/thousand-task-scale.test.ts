/**
 * 千单交付优化端到端验证套件（隔离 PostgreSQL 16 + 真实本地 Git 夹具）：
 *
 * 覆盖 GPT 6.3 Astra 审查方案第一批全部 5 项放行条件：
 *   1. P1.1：逐单与批量查重/清理影子等价（999/1,000/1,001、重复页、截断不删整仓、取消接续、并发写入）与事务降至 2 次；
 *   2. P0.2 + P1.2：1,000 个在途工作流 3 类读取故障精确上报、未读全阻断自动合并（merge-controller + action-gateway）
 *      与最终结案（workflow-root-verification）、首次接单评论未读全一致阻断、恢复后严格单次应用，以及按变化跳过评论、
 *      到期调度与主机限流退避；
 *   3. P0.3：验收项命令精确匹配（拒绝子串假绿）与合并前需求义务/提交/diff 强绑定门禁；
 *   4. P2：同仓窄 scope 热点错峰调度（优先独立 scope 并行，绝不饿死冲突单）；
 *   5. P0.1：1,000 张原始 Issue 固定清单全量对账（重试/拆单去重、未接入与证据缺口零隐藏）。
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createIntakeDeps,
  findManagedIssueWorkflowStatus,
  findManagedIssueWorkflowStatuses,
  runManagedIssue,
} from '../../cli/managed-ingress.js'
import { err, makeError, ok, type Result, withOperationalFact } from '../../contracts/errors.js'
import type { IssueCommentPage, IssueGateway } from '../../contracts/issue-gateway.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { GitHubProvider, type IssueInfo, type ListedIssue } from '../../fact/github-provider.js'
import { type PollerDeps, type RepoRow, scanOnce } from '../../ingress/poller.js'
import { sha256CanonicalJson, sha256Text } from '../../shared/canonical-json.js'
import { fixtureRoutePackage } from '../../test-support/route-test-utils.js'
import { fixtureTicketPackage } from '../../test-support/ticket-test-utils.js'
import {
  clearIssueIntakeStatus,
  clearIssueIntakeStatusesBatch,
  pruneClosedOrUnlabeledIntakeStatuses,
} from '../intake-visibility.js'
import { runActionGatewayOnce } from './action-gateway.js'
import { enqueueMergeActionIntent } from './action-store.js'
import { evaluateAndQueueMergeForReadyTicket } from './merge-controller.js'
import { reconcileOriginalIssueManifest } from './original-issue-metrics.js'
import {
  initializeWorkflowObligationLedgerInTx,
  recordObligationEvidenceInTx,
  validateStageObligationVerifications,
  verifyTaskObligationsForDeliveryInTx,
} from './requirement-obligations.js'
import { readWorkflowSpecSyncGateInTx, syncManagedSpecSupplements } from './spec-supplement-sync.js'
import { claimManagedTicketTask } from './ticket-store.js'
import { diffDigest } from './ticket-workspace.js'
import { reconcileWorkflowRootDelivery } from './workflow-root-verification.js'

vi.setConfig({ testTimeout: 120_000 })

const run = promisify(execFile)
const NOW = '2026-12-20T00:00:00.000Z'
const BASE_COMMIT = 'a'.repeat(40)
const CONFIG_DIGEST = 'b'.repeat(64)
const PKG_DIGEST = sha256CanonicalJson({ kind: 'thousand-task-scale' })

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

describe('千单交付优化端到端验证（P0–P2）', () => {
  const tempRoots: string[] = []

  beforeEach(async () => {
    await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    for (const root of tempRoots.splice(0)) {
      await rm(root, { recursive: true, force: true })
    }
  })

  afterAll(closePool)

  it('P1.1：逐单与批量查重/清理影子等价（999/1000/1001、重复页、截断不删整仓、取消接续、并发写入）', async () => {
    const repoId = randomUUID()
    const remoteUrl = 'https://github.com/scale/shadow.git'
    const repo: RepoRow = {
      id: repoId,
      remote_url: remoteUrl,
      default_branch: 'main',
      issue_label: 'keel',
    }
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO repo (id, provider, remote_url, default_branch)
         VALUES ($1, 'github', $2, 'main')`,
        [repoId, remoteUrl],
      )
      await c.query(`INSERT INTO managed_package (digest, body) VALUES ($1, $2::jsonb)`, [
        PKG_DIGEST,
        JSON.stringify({ kind: 'thousand-task-scale' }),
      ])
      // 预置 1..900 为 READY，901..950 为 ACTIVE claim，951 为 CANCELLED（可接续）
      await c.query(
        `INSERT INTO managed_workflow (
           id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
           request, scope_paths, completion_target, status, external_issue, intake_issue_body_digest
         )
         SELECT gen_random_uuid(), $1, $2, $3, $4, '/tmp/mock-' || n, 'fixture', '["*"]'::jsonb,
                'merged', 'READY', 'scale/shadow#' || n, $5
         FROM generate_series(1, 900) AS n`,
        [repoId, PKG_DIGEST, CONFIG_DIGEST, BASE_COMMIT, sha256Text('fixture')],
      )
      await c.query(
        `INSERT INTO managed_issue_claim (id, repo_id, issue_ref, owner_kind, owner_id, status)
         SELECT gen_random_uuid(), $1, 'scale/shadow#' || n, 'managed_workflow', gen_random_uuid(), 'ACTIVE'
         FROM generate_series(901, 950) AS n`,
        [repoId],
      )
      await c.query(
        `INSERT INTO managed_workflow (
           id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
           request, scope_paths, completion_target, status, external_issue
         )
         VALUES (gen_random_uuid(), $1, $2, $3, $4, '/tmp/mock-951', 'cancelled', '["*"]'::jsonb, 'merged', 'CANCELLED', 'scale/shadow#951')`,
        [repoId, PKG_DIGEST, CONFIG_DIGEST, BASE_COMMIT],
      )
    })

    const runShadowCase = async (
      totalIssues: number,
      opts: { readonly duplicatePages?: boolean; readonly truncated?: boolean } = {},
    ) => {
      const issues: ListedIssue[] = Array.from({ length: totalIssues }, (_, idx) => ({
        number: idx + 1,
        title: `issue ${idx + 1}`,
        state: 'open',
        isPullRequest: false,
        labels: ['keel'],
      }))
      const seedIntakeProjections = async () => {
        await asRole('keel_control', async (c) => {
          await c.query('DELETE FROM repo_issue_intake_status WHERE repo_id = $1', [repoId])
          // 在已存在（1..950）、待接单（952..totalIssues）以及列表之外（5000）各埋入投影，验证截断时绝不误删 5000
          await c.query(
            `INSERT INTO repo_issue_intake_status (
               repo_id, issue_number, issue_title, status, reason, blocker_numbers, first_seen_at, updated_at
             )
             SELECT $1, n, 'queued ' || n, 'queued_capacity', 'full', '[]'::jsonb, $2::timestamptz, $2::timestamptz
             FROM generate_series(1, $3::int, 5) AS n`,
            [repoId, NOW, totalIssues],
          )
          await c.query(
            `INSERT INTO repo_issue_intake_status (
               repo_id, issue_number, issue_title, status, reason, blocker_numbers, first_seen_at, updated_at
             ) VALUES ($1, 5000, 'outside page', 'queued_capacity', 'outside', '[]'::jsonb, $2::timestamptz, $2::timestamptz)`,
            [repoId, NOW],
          )
        })
      }

      const executeMode = async (batch: boolean) => {
        await seedIntakeProjections()
        let singleStatusCalls = 0
        let batchStatusCalls = 0
        let singleClearCalls = 0
        let batchClearCalls = 0
        let pageCalls = 0
        const deps: PollerDeps = {
          listRepos: async () => [repo],
          listIssues: async (_repo, scanOpts) => {
            pageCalls += 1
            if (opts.duplicatePages === true && (scanOpts?.startPage ?? 1) === 1) {
              return ok({ issues: issues.slice(0, 500), truncated: true })
            }
            if (opts.duplicatePages === true) {
              // 第二窗口故意重叠前 50 条（重复页），验证跨页去重
              return ok({
                issues: issues.slice(450),
                truncated: opts.truncated === true,
              })
            }
            return ok({ issues, truncated: opts.truncated === true })
          },
          runIssue: async () => ok({ created: false }),
          managed: {
            preflight: async () => ok({ routePackagePath: '/tmp/mock.json', scopePaths: ['*'] }),
            workflowStatus: async (rId, ref) => {
              singleStatusCalls += 1
              return findManagedIssueWorkflowStatus(rId, ref)
            },
            ...(batch
              ? {
                  workflowStatuses: async (rId, refs) => {
                    batchStatusCalls += 1
                    return findManagedIssueWorkflowStatuses(rId, refs)
                  },
                }
              : {}),
            interruptedContinuation: async (_rId, ref) =>
              ref === 'scale/shadow#951'
                ? {
                    previousWorkflowId: randomUUID(),
                    prNumber: 951,
                    prUrl: 'https://github.com/scale/shadow/pull/951',
                  }
                : undefined,
          },
          reconcile: {
            listIngestedTasks: async () => [],
            issueState: async () => err(makeError('NOT_FOUND', 'unused')),
            cancelTask: async () => ok({ advanced: false, transitionId: null, reason: null }),
            redactDetail: (d) => d,
            now: () => NOW,
            log: () => undefined,
          },
          intakeVisibility: {
            onAcceptedOrExisting: async (ctx) => {
              singleClearCalls += 1
              await clearIssueIntakeStatus(ctx.repoId, ctx.issueNumber)
            },
            ...(batch
              ? {
                  onAcceptedOrExistingBatch: async (rId, nums) => {
                    batchClearCalls += 1
                    await clearIssueIntakeStatusesBatch(rId, nums)
                  },
                }
              : {}),
            onRepoOpenIssuesScanned: async (rId, openNums) => {
              await pruneClosedOrUnlabeledIntakeStatuses(rId, openNums)
            },
          },
          now: () => NOW,
          log: () => undefined,
        }
        const res = await scanOnce(deps)
        const remainingProjections = (
          await asRole('keel_control', (c) =>
            c.query<{ issue_number: number; status: string }>(
              'SELECT issue_number, status FROM repo_issue_intake_status WHERE repo_id = $1 ORDER BY issue_number ASC',
              [repoId],
            ),
          )
        ).rows
        return {
          res,
          remainingProjections,
          singleStatusCalls,
          batchStatusCalls,
          singleClearCalls,
          batchClearCalls,
          pageCalls,
        }
      }

      const single = await executeMode(false)
      const batched = await executeMode(true)

      expect(batched.res.stats).toEqual(single.res.stats)
      expect(
        batched.res.drives.map((d) => ({
          ref: d.externalRef,
          hasCont: d.input.managed.continuation !== undefined,
        })),
      ).toEqual(
        single.res.drives.map((d) => ({
          ref: d.externalRef,
          hasCont: d.input.managed.continuation !== undefined,
        })),
      )
      expect([...batched.res.openRefs].sort()).toEqual([...single.res.openRefs].sort())
      expect(batched.remainingProjections).toEqual(single.remainingProjections)
      expect(batched.singleStatusCalls).toBe(0)
      expect(batched.batchStatusCalls).toBe(1)
      expect(batched.singleClearCalls).toBe(0)
      expect(batched.batchClearCalls).toBe(1)
      expect(single.singleStatusCalls).toBe(totalIssues)
      expect(single.singleClearCalls).toBe(950)
      // 951 为 CANCELLED + 可接续，必须出现在派发列表
      expect(batched.res.drives.some((d) => d.externalRef === 'scale/shadow#951')).toBe(true)
      // 截断时绝不能做整仓清理（5000 必须保留）；非截断时 5000 被正常清理
      const has5000 = batched.remainingProjections.some((row) => row.issue_number === 5000)
      expect(has5000).toBe(opts.truncated === true)
    }

    await runShadowCase(999)
    await runShadowCase(1000, { duplicatePages: true })
    await runShadowCase(1001, { truncated: true })

    // 验证 createIntakeDeps 默认已接入批量查重与清理，且并发新写入仍由 createManagedWorkflow 事务幂等拦截
    const defaultDeps = createIntakeDeps({
      now: () => NOW,
      log: () => undefined,
      deps: {
        listRepos: async () => [repo],
        listIssues: async () =>
          ok({
            issues: [
              {
                number: 1,
                title: 'existing',
                state: 'open',
                isPullRequest: false,
                labels: ['keel'],
              },
            ],
            truncated: false,
          }),
        managedPreflight: async () => ok({ routePackagePath: '/tmp/mock.json', scopePaths: ['*'] }),
      },
    })
    expect(defaultDeps.managed.workflowStatuses).toBeTypeOf('function')
    expect(defaultDeps.intakeVisibility?.onAcceptedOrExistingBatch).toBeTypeOf('function')
    const defaultScan = await scanOnce(defaultDeps)
    expect(defaultScan.stats.skipped).toBe(1)
    expect(defaultScan.drives).toEqual([])
  })

  it('P0.2 + P1.2：1,000 单 3 类读取故障精确归因、增量跳过与主机限流退避，且未读全阻断合并/结案直至恢复', async () => {
    // 1) 在 5 个仓库中共创建 1,000 个活跃 GitHub 工作流（每仓 200 个）
    const repoIds: string[] = []
    await asOwner(async (c) => {
      await c.query(`INSERT INTO managed_package (digest, body) VALUES ($1, $2::jsonb)`, [
        PKG_DIGEST,
        JSON.stringify({ kind: 'thousand-task-scale' }),
      ])
      for (let r = 0; r < 5; r += 1) {
        const rid = randomUUID()
        repoIds.push(rid)
        await c.query(
          `INSERT INTO repo (id, provider, remote_url, default_branch)
           VALUES ($1, 'github', $2, 'main')`,
          [rid, `https://github.com/org${r}/repo${r}.git`],
        )
        await c.query(
          `INSERT INTO managed_workflow (
             id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
             request, scope_paths, completion_target, status, external_issue, intake_issue_body_digest
           )
           SELECT gen_random_uuid(), $1, $2, $3, $4, '/tmp/mock-' || $5::int || '-' || n,
                  'fixture', '["*"]'::jsonb, 'merged', 'READY',
                  'org' || $5::int || '/repo' || $5::int || '#' || (($5::int * 200) + n), $6
           FROM generate_series(1, 200) AS n`,
          [rid, PKG_DIGEST, CONFIG_DIGEST, BASE_COMMIT, r, sha256Text('fixture')],
        )
      }
    })

    // 2) 第一轮注入精确 3 类故障：#1 getIssue 失败，#2 listIssueComments 失败，#3 评论分页截断
    let getCalls = 0
    let listCalls = 0
    const failedRead = err<never>(makeError('WORKSPACE_ERROR', '模拟远端读取失败'))
    const r1 = await syncManagedSpecSupplements(
      {
        getIssue: async (_url, issueNumber) => {
          getCalls += 1
          if (issueNumber === 1) return failedRead
          return ok({
            number: issueNumber,
            title: `Issue #${issueNumber}`,
            body: 'fixture',
            state: 'open',
            author: 'owner1',
            authorAssociation: 'OWNER',
            updatedAt: '2026-12-20T00:00:00.000Z',
            commentsCount: 0,
          })
        },
        listIssueComments: async (_url, issueNumber) => {
          listCalls += 1
          if (issueNumber === 2) return failedRead
          return ok({ comments: [], truncated: issueNumber === 3 })
        },
      },
      '2026-12-20T00:01:00.000Z',
    )

    expect(getCalls).toBe(1000)
    expect(listCalls).toBe(999)
    expect(r1.checkedWorkflows).toBe(1000)
    expect(r1.applied).toEqual([])
    expect(r1.failures).toHaveLength(3)
    expect(
      (r1.failures ?? [])
        .map((f) => ({
          issue: f.issueNumber,
          stage: f.stage,
          status: f.status,
          truncated: f.truncated ?? false,
        }))
        .sort((a, b) => a.issue - b.issue),
    ).toEqual([
      { issue: 1, stage: 'get_issue', status: 'failed', truncated: false },
      { issue: 2, stage: 'list_comments', status: 'failed', truncated: false },
      { issue: 3, stage: 'list_comments', status: 'incomplete', truncated: true },
    ])

    const dbStatuses = await asOwner((c) =>
      c.query<{ spec_sync_status: string; n: number }>(
        `SELECT spec_sync_status, count(*)::int AS n
         FROM managed_workflow
         GROUP BY spec_sync_status
         ORDER BY spec_sync_status`,
      ),
    )
    expect(dbStatuses.rows).toEqual([
      { spec_sync_status: 'complete', n: 997 },
      { spec_sync_status: 'failed', n: 2 },
      { spec_sync_status: 'incomplete', n: 1 },
    ])

    // 3) 增量与到期调度：997 个已完成单在未到期前零远端读取；到期且 updatedAt/commentsCount 未变化时跳过 listIssueComments
    let r2GetCalls = 0
    let r2ListCalls = 0
    const r2 = await syncManagedSpecSupplements(
      {
        getIssue: async (_url, issueNumber) => {
          r2GetCalls += 1
          return ok({
            number: issueNumber,
            title: `Issue #${issueNumber}`,
            body: 'fixture',
            state: 'open',
            author: 'owner1',
            authorAssociation: 'OWNER',
            updatedAt: '2026-12-20T00:00:00.000Z',
            commentsCount: 0,
          })
        },
        listIssueComments: async () => {
          r2ListCalls += 1
          return ok({ comments: [], truncated: false })
        },
      },
      '2026-12-20T00:01:30.000Z',
      { respectSchedule: true, baseIntervalMs: 60_000, batchSize: 128 },
    )
    // 全部 1,000 单均未到期（next_at = 00:02:00），本轮零 API 消耗
    expect(r2.checkedWorkflows).toBe(0)
    expect(r2GetCalls).toBe(0)
    expect(r2ListCalls).toBe(0)

    // 到达 00:02:01：只有 3 个故障退避单到期（60s），997 个无变化健康单仍在 120s 静默退避窗口内，本轮精准恢复 3 单且 0 浪费！
    const r3CheckedIssues: number[] = []
    let r3ListCalls = 0
    const r3 = await syncManagedSpecSupplements(
      {
        getIssue: async (_url, issueNumber) => {
          r3CheckedIssues.push(issueNumber)
          return ok({
            number: issueNumber,
            title: `Issue #${issueNumber}`,
            body: 'fixture',
            state: 'open',
            author: 'owner1',
            authorAssociation: 'OWNER',
            updatedAt: '2026-12-20T00:00:00.000Z',
            commentsCount: 0,
          })
        },
        listIssueComments: async () => {
          r3ListCalls += 1
          return ok({ comments: [], truncated: false })
        },
      },
      '2026-12-20T00:02:01.000Z',
      { respectSchedule: true, baseIntervalMs: 60_000, batchSize: 50 },
    )
    expect(r3.checkedWorkflows).toBe(3)
    expect(r3.failures).toBeUndefined()
    expect(r3CheckedIssues.sort((a, b) => a - b)).toEqual([1, 2, 3])
    expect(r3ListCalls).toBe(3)

    // 到达 00:03:01：997 个健康单到期，按批检查 50 单；跨 5 仓公平轮转且全部因 updatedAt+commentsCount 未变跳过 listIssueComments！
    const r3bCheckedIssues: number[] = []
    let r3bListCalls = 0
    const r3b = await syncManagedSpecSupplements(
      {
        getIssue: async (_url, issueNumber) => {
          r3bCheckedIssues.push(issueNumber)
          return ok({
            number: issueNumber,
            title: `Issue #${issueNumber}`,
            body: 'fixture',
            state: 'open',
            author: 'owner1',
            authorAssociation: 'OWNER',
            updatedAt: '2026-12-20T00:00:00.000Z',
            commentsCount: 0,
          })
        },
        listIssueComments: async () => {
          r3bListCalls += 1
          return ok({ comments: [], truncated: false })
        },
      },
      '2026-12-20T00:03:01.000Z',
      { respectSchedule: true, baseIntervalMs: 60_000, batchSize: 50 },
    )
    expect(r3b.checkedWorkflows).toBe(50)
    expect(r3b.failures).toBeUndefined()
    expect(r3bListCalls).toBe(0)
    expect(r3b.skippedUnchangedComments).toBe(50)
    const coveredRepos = new Set(r3bCheckedIssues.map((n) => Math.floor((n - 1) / 200)))
    expect(coveredRepos.size).toBe(5)

    // 4) 跨仓全局优先级：将 repo 0 中的 #10 手动置为 incomplete 且到期，即使小批次 batchSize=5 也必须优先于所有 complete 单
    await asOwner((c) =>
      c.query(
        `UPDATE managed_workflow
         SET spec_sync_status = 'incomplete', spec_sync_next_at = '2026-12-20T00:03:00.000Z'::timestamptz
         WHERE external_issue = 'org0/repo0#10'`,
      ),
    )
    const prioIssues: number[] = []
    await syncManagedSpecSupplements(
      {
        getIssue: async (_url, issueNumber) => {
          prioIssues.push(issueNumber)
          return ok({
            number: issueNumber,
            title: `Issue #${issueNumber}`,
            body: 'fixture',
            state: 'open',
            author: 'owner1',
            authorAssociation: 'OWNER',
            updatedAt: '2026-12-20T00:00:00.000Z',
            commentsCount: 0,
          })
        },
        listIssueComments: async () => ok({ comments: [], truncated: false }),
      },
      '2026-12-20T00:03:10.000Z',
      { respectSchedule: true, baseIntervalMs: 60_000, batchSize: 5 },
    )
    expect(prioIssues[0]).toBe(10)

    // 5) 时钟偏差回退全量读取：#10 已有 last_comment_synced_at，当远端 commentsCount 从 0 涨到 1 且增量 since 页返回空时，必须自动回退全量读取并应用评论
    const wf10Id = (
      await asOwner((c) =>
        c.query<{ id: string }>(
          `SELECT id FROM managed_workflow WHERE external_issue = 'org0/repo0#10'`,
        ),
      )
    ).rows[0]?.id
    if (wf10Id === undefined) throw new Error('expected wf10Id')
    const fallbackCalls: (string | undefined)[] = []
    const skewRes = await syncManagedSpecSupplements(
      {
        getIssue: async (_url, issueNumber) =>
          ok({
            number: issueNumber,
            title: `Issue #${issueNumber}`,
            body: 'fixture',
            state: 'open',
            author: 'owner1',
            authorAssociation: 'OWNER',
            updatedAt: '2026-12-20T00:03:30.000Z',
            commentsCount: 1,
          }),
        listIssueComments: async (_url, _issueNumber, since) => {
          fallbackCalls.push(since)
          if (since !== undefined) {
            return ok({ comments: [], truncated: false })
          }
          return ok({
            comments: [
              {
                id: 9010,
                author: 'owner1',
                authorAssociation: 'OWNER',
                body: '- [ ] 时钟偏差回退全量补齐的新需求',
                createdAt: '2026-12-20T00:03:20.000Z',
              },
            ],
            truncated: false,
          })
        },
      },
      '2026-12-20T00:03:40.000Z',
      { workflowId: wf10Id },
    )
    expect(fallbackCalls).toHaveLength(2)
    expect(fallbackCalls[0]).toBeDefined()
    expect(fallbackCalls[1]).toBeUndefined()
    expect(skewRes.applied).toHaveLength(1)
    expect(skewRes.applied[0]?.commentId).toBe(9010)
    expect(skewRes.applyLatencyP99Ms).toBe(20_000)

    // 6) 主机限流退避（含跨批延期）：首个请求返回 GitHub rateLimit 后，同主机剩余单与批外到期单均推迟至 00:10:00Z，窗口内下一轮零 API 消耗
    let rlCalls = 0
    const rateLimited = err<never>(
      withOperationalFact(
        {
          ...makeError('HARNESS_UNAVAILABLE', 'GitHub API rate limit exceeded'),
          rateLimit: {
            provider: 'github',
            status: 403,
            notBeforeMs: Date.parse('2026-12-20T00:10:00.000Z'),
            basis: 'retry_after',
          },
        },
        {
          provider: 'github',
          category: 'rate_limited',
          httpStatus: 403,
          retryNotBeforeMs: Date.parse('2026-12-20T00:10:00.000Z'),
        },
      ),
    )
    const r4 = await syncManagedSpecSupplements(
      {
        getIssue: async () => {
          rlCalls += 1
          return rateLimited
        },
        listIssueComments: async () => ok({ comments: [], truncated: false }),
      },
      '2026-12-20T00:05:00.000Z',
      { respectSchedule: true, batchSize: 20 },
    )
    expect(rlCalls).toBe(1)
    expect(r4.skippedByDomainBackoff).toBe(19)
    expect(r4.hostRateLimited).toBe(true)
    expect(r4.failures).toHaveLength(1)

    // 冷却窗口内（00:06:00Z < 00:10:00Z）再次触发按计划扫描：连同批外其余 980 个工作流也已被统一推迟，必须 0 次 API 调用
    let r4NextCalls = 0
    const r4Next = await syncManagedSpecSupplements(
      {
        getIssue: async () => {
          r4NextCalls += 1
          return rateLimited
        },
        listIssueComments: async () => ok({ comments: [], truncated: false }),
      },
      '2026-12-20T00:06:00.000Z',
      { respectSchedule: true, batchSize: 20 },
    )
    expect(r4Next.checkedWorkflows).toBe(0)
    expect(r4NextCalls).toBe(0)
  })

  it('P0.2 + P0.3：未读全与首次接单截断严格阻断自动合并（merge-controller / action-gateway）与根验收结案，恢复后单次应用', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'keel-p02-gate-')))
    tempRoots.push(base)
    const keelHome = join(base, 'home')
    await mkdir(keelHome, { recursive: true })
    vi.stubEnv('KEEL_HOME', keelHome)

    const originBare = join(base, 'origin.git')
    const seedClone = join(base, 'seed')
    const localRepo = join(base, 'repo')
    const worktreePath = join(base, 'wt-pr')
    await run('git', ['init', '--bare', '-b', 'main', originBare])
    await run('git', ['clone', originBare, seedClone])
    await git(seedClone, 'config', 'user.name', 'Keel Test')
    await git(seedClone, 'config', 'user.email', 'keel@example.test')
    await git(seedClone, 'config', 'commit.gpgsign', 'false')
    await writeFile(join(seedClone, 'README.md'), '# demo\n')
    await git(seedClone, 'add', '-A')
    await git(seedClone, 'commit', '-m', 'init')
    await git(seedClone, 'push', 'origin', 'main')
    const baseHead = await git(seedClone, 'rev-parse', 'HEAD')
    await run('git', ['clone', originBare, localRepo])

    await run('git', ['clone', '--no-hardlinks', '--branch', 'main', originBare, worktreePath])
    await git(worktreePath, 'config', 'user.name', 'Keel Test')
    await git(worktreePath, 'config', 'user.email', 'keel@example.test')
    await git(worktreePath, 'config', 'commit.gpgsign', 'false')
    await git(worktreePath, 'checkout', '-b', 'ai/p02-gate')
    await writeFile(join(worktreePath, 'feature.txt'), 'implemented\n')
    await git(worktreePath, 'add', '-A')
    await git(worktreePath, 'commit', '-m', 'feat: add feature')
    const prHead = await git(worktreePath, 'rev-parse', 'HEAD')
    const diffRes = await diffDigest(worktreePath, baseHead, prHead)
    if (!diffRes.ok) throw new Error(diffRes.error.detail)

    const routePkg = fixtureRoutePackage({ completionTarget: 'merged' })
    const routePkgPath = join(base, 'route-package.json')
    await writeFile(routePkgPath, JSON.stringify(routePkg))

    const repoId = randomUUID()
    const remoteUrl = `file://${originBare}`
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo (id, provider, remote_url, default_branch, local_path, route_package_path)
         VALUES ($1, 'github', $2, 'main', $3, $4)`,
        [repoId, remoteUrl, localRepo, routePkgPath],
      ),
    )

    // 1) 首次接单遇到评论分页截断 → 工作流落库即标记 spec_sync_status = 'incomplete'
    const intake = await runManagedIssue(
      {
        issueUrl: 'https://github.com/acme/gate/issues/42',
        repoId,
        label: 'keel',
        managed: {
          externalRef: 'acme/gate#42',
          issueNumber: 42,
          remoteUrl,
          routePackagePath: routePkgPath,
          scopePaths: ['*'],
        },
      },
      {
        getIssue: async (): Promise<Result<IssueInfo>> =>
          ok({
            number: 42,
            title: '实现核心功能',
            body: '## 验收标准\n- [ ] 输出 feature.txt',
            labels: ['keel'],
            state: 'open',
            closedAt: null,
            isPullRequest: false,
            openBlockers: 0,
            author: 'maintainer1',
            authorAssociation: 'OWNER',
            updatedAt: NOW,
            commentsCount: 1001,
          }),
        listIssueComments: async (): Promise<Result<IssueCommentPage>> =>
          ok({ comments: [], truncated: true }),
        now: () => NOW,
      },
    )
    expect(intake).toEqual(ok({ created: true }))

    const wfRow = (
      await asOwner((c) =>
        c.query<{ id: string; spec_sync_status: string; package_digest: string }>(
          'SELECT id, spec_sync_status, package_digest FROM managed_workflow WHERE repo_id = $1 LIMIT 1',
          [repoId],
        ),
      )
    ).rows[0]
    if (wfRow === undefined) throw new Error('expected workflow row')
    expect(wfRow.spec_sync_status).toBe('incomplete')

    // 构造 PR_READY 任务、有效 verify/review 证据、READY check_target 与授权策略
    const ticketPkg = fixtureTicketPackage({ completionTarget: 'merged' })
    const ticketPkgDigest = sha256CanonicalJson(ticketPkg)
    const taskId = randomUUID()
    const nodeId = randomUUID()
    const policyId = randomUUID()
    const pushIntentId = randomUUID()
    const pushPermitId = randomUUID()
    const reviewDigest = sha256Text('review-ev')
    const verifyDigest = sha256Text('verify-ev')
    const checkDigest = sha256Text('check-ev')

    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO managed_package (digest, body) VALUES ($1, $2::jsonb) ON CONFLICT DO NOTHING`,
        [ticketPkgDigest, JSON.stringify(ticketPkg)],
      )
      await c.query(
        `INSERT INTO managed_delegation_policy (
           id, policy_id, version, project_id, approved_by_owner, approved_at, valid_from, rules, created_at
         )
         VALUES ($1, 'pol-1', 1, $2, 'owner', $3, $3, $4::jsonb, $3)`,
        [
          policyId,
          repoId,
          NOW,
          JSON.stringify([
            {
              id: 'allow-merge',
              action: 'merge_pr',
              environments: ['production'],
              reversibility: ['partially_reversible', 'reversible'],
              resource_patterns: ['*'],
              required_evidence: ['verify_passed', 'review_passed', 'required_checks_passed'],
            },
          ]),
        ],
      )
      await c.query(
        `INSERT INTO managed_ticket_task (
           id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
           worktree_path, current_stage, status, completion_target, handoff, created_at, updated_at
         )
         VALUES ($1, $2, $3, 'T-42', 'gate test', $4, $5, 'land', 'PR_READY', 'merged', $6::jsonb, $7, $7)`,
        [
          taskId,
          repoId,
          ticketPkgDigest,
          baseHead,
          worktreePath,
          JSON.stringify({
            pull_request: { number: 42, url: `${remoteUrl}/pull/42`, head_sha: prHead },
          }),
          NOW,
        ],
      )
      const plan = { schema_version: '1.0', size: 'S', rationale: 'single', tickets: [] }
      await c.query(
        `INSERT INTO managed_workflow_graph (workflow_id, version, plan_digest, plan, status)
         VALUES ($1, 1, $2, $3::jsonb, 'COMMITTED')`,
        [wfRow.id, sha256CanonicalJson(plan), JSON.stringify(plan)],
      )
      await c.query(
        `UPDATE managed_workflow SET current_graph_version = 1, status = 'PR_READY' WHERE id = $1`,
        [wfRow.id],
      )
      await c.query(
        `INSERT INTO managed_workflow_node (
           id, workflow_id, graph_version, node_key, ticket_id, ticket_title, ticket_size,
           depends_on, scope_paths, acceptance, status, ticket_task_id, output_commit
         )
         VALUES ($1, $2, 1, 'n1', 'T-42', 'gate test', 'S', '[]'::jsonb, '["*"]'::jsonb, '["输出 feature.txt"]'::jsonb, 'PR_READY', $3, $4)`,
        [nodeId, wfRow.id, taskId, prHead],
      )
      await c.query(
        `INSERT INTO managed_ticket_stage (
           id, task_id, stage, attempt, status, package_digest, baseline_commit, input_commit,
           output_commit, input_digest, output_digest, evidence_digest, result, evidence
         )
         VALUES
           ($1, $2, 'verify', 1, 'SUCCEEDED', $3, $4, $5, $5, $6, $7, $8, $9::jsonb, $10::jsonb),
           ($11, $2, 'review', 1, 'SUCCEEDED', $3, $4, $5, $5, $6, $7, $12, $13::jsonb, $14::jsonb)`,
        [
          randomUUID(),
          taskId,
          ticketPkgDigest,
          baseHead,
          prHead,
          sha256Text('in'),
          diffRes.value,
          verifyDigest,
          JSON.stringify({
            schema_version: '1.0',
            stage: 'verify',
            status: 'completed',
            summary: 'ok',
            checks: [{ command: 'pnpm test', exit_code: 0, passed: true }],
          }),
          JSON.stringify({ head_sha: prHead, diff_digest: diffRes.value }),
          randomUUID(),
          reviewDigest,
          JSON.stringify({
            schema_version: '1.0',
            stage: 'review',
            status: 'completed',
            summary: 'ok',
            review: { reviewed_commit: prHead, diff_digest: diffRes.value, findings: [] },
          }),
          JSON.stringify({
            head_sha: prHead,
            diff_digest: diffRes.value,
            review_gate: {
              independent_context_id: 'rev-1',
              reviewer_harness: 'codex',
              author_harness: 'claude',
              heterogeneous: true,
              reviewed_commit: prHead,
              diff_digest: diffRes.value,
              open_findings: 0,
              total_findings: 0,
            },
          }),
        ],
      )
      await c.query(
        `INSERT INTO managed_action_intent (
           id, task_id, project_id, repo_id, action, remote_url, base_branch, head_branch,
           head_sha, diff_digest, environment, reversibility, affected_resources, pr_title, pr_body, idempotency_key
         )
         VALUES ($1, $2, $3, $3, 'push_and_pr', $4, 'main', 'ai/p02-gate', $5, $6, 'production', 'reversible', '["*"]'::jsonb, 'feat: gate', 'body', $7)`,
        [pushIntentId, taskId, repoId, remoteUrl, prHead, diffRes.value, `push:${pushIntentId}`],
      )
      await c.query(
        `INSERT INTO managed_execution_permit (
           id, action_intent_id, project_id, repo_id, action, authorization_kind, authorization_id,
           authorization_version, authorization_rule_id, authorization_digest, authorization_epoch,
           task_control_generation, budget, expected_sha, diff_digest, target_digest,
           required_checks, environment, idempotency_key, issued_at, expires_at
         )
         VALUES ($1, $2, $3, $3, 'push_and_pr', 'delegation_policy', $4, 1, 'allow-merge', $5, 0, 0, '{}'::jsonb, $6, $7, $8, '["CI"]'::jsonb, 'production', $9, $10, '2026-12-25T00:00:00.000Z')`,
        [
          pushPermitId,
          pushIntentId,
          repoId,
          policyId,
          '1'.repeat(64),
          prHead,
          diffRes.value,
          '2'.repeat(64),
          `perm:${pushPermitId}`,
          NOW,
        ],
      )
      await c.query(
        `INSERT INTO managed_check_target (
           id, action_intent_id, permit_id, task_id, project_id, repo_id, remote_url,
           base_branch, head_branch, head_sha, diff_digest, authorization_id, authorization_version,
           pr_number, pr_url, required_checks, status, evidence_digest, deadline_at, created_at
         )
         VALUES ($1, $2, $3, $4, $5, $5, $6, 'main', 'ai/p02-gate', $7, $8, $9, 1, 42, $10, '["CI"]'::jsonb, 'READY', $11, '2026-12-25T00:00:00.000Z', $12)`,
        [
          randomUUID(),
          pushIntentId,
          pushPermitId,
          taskId,
          repoId,
          remoteUrl,
          prHead,
          diffRes.value,
          policyId,
          `${remoteUrl}/pull/42`,
          checkDigest,
          NOW,
        ],
      )
    })

    // 2) merge-controller 必须拦截 spec_sync_status = 'incomplete'
    const mergeAttempt = await evaluateAndQueueMergeForReadyTicket({
      taskId,
      now: () => NOW,
    })
    expect(mergeAttempt.ok).toBe(true)
    if (mergeAttempt.ok) {
      expect(mergeAttempt.value[0]?.outcome).toBe('SKIPPED')
      expect(mergeAttempt.value[0]?.reasons).toContain('SPEC_SYNC_INCOMPLETE')
    }

    // 3) 即使绕过 merge-controller 直接入队 merge_pr outbox，action-gateway 也必须拒绝签发 permit
    await asRole('keel_control', (c) =>
      enqueueMergeActionIntent(c, {
        task_id: taskId,
        project_id: repoId,
        repo_id: repoId,
        remote_url: remoteUrl,
        base_branch: 'main',
        head_branch: 'ai/p02-gate',
        head_sha: prHead,
        diff_digest: diffRes.value,
        pr_number: 42,
        pr_title: 'feat: gate',
        pr_body: 'body',
        merge_method: 'squash',
        delete_branch: true,
        review_evidence_digest: reviewDigest,
        check_evidence_digest: checkDigest,
        environment: 'production',
        reversibility: 'partially_reversible',
        affected_resources: ['*'],
        created_at: NOW,
      }),
    )
    const gwBlocked = await runActionGatewayOnce({
      push: {
        inspect: async () => err(makeError('NOT_FOUND', 'unused')),
        push: async () => err(makeError('NOT_FOUND', 'unused')),
      },
      pullRequests: {
        createPullRequest: async () => err(makeError('NOT_FOUND', 'unused')),
        findExistingPullRequest: async () => err(makeError('NOT_FOUND', 'unused')),
      },
      pullRequestMerge: {
        mergePullRequest: async () => {
          throw new Error('spec_sync incomplete 时绝不允许调用远端 mergePullRequest')
        },
      },
      now: () => NOW,
    })
    expect(gwBlocked.ok).toBe(true)
    if (gwBlocked.ok) {
      expect(gwBlocked.value?.status).toBe('BLOCKED')
      expect(gwBlocked.value?.error).toContain('需求同步未读全')
    }

    // 4) 即使所有节点已 ARCHIVED，workflow-root-verification 也必须拦截 spec_sync_status = 'incomplete'，禁止结案 DONE
    const wfClaimToken = randomUUID()
    await asOwner(async (c) => {
      await c.query(`UPDATE managed_workflow_node SET status = 'ARCHIVED' WHERE id = $1`, [nodeId])
      await c.query(
        `UPDATE managed_workflow
         SET status = 'RUNNING', lease_token = $2, lease_until = now() + interval '10 minutes'
         WHERE id = $1`,
        [wfRow.id, wfClaimToken],
      )
    })
    const wfLocked = (
      await asOwner((c) => c.query('SELECT * FROM managed_workflow WHERE id = $1', [wfRow.id]))
    ).rows[0]
    const rootBlocked = await reconcileWorkflowRootDelivery(
      { workflow: wfLocked, token: wfClaimToken, attempt: 1 },
      routePkg,
      { now: NOW },
    )
    expect(rootBlocked.ok).toBe(true)
    if (rootBlocked.ok) {
      expect(rootBlocked.value).toMatchObject({
        kind: 'blocked',
        code: 'SPEC_SYNC_INCOMPLETE',
      })
    }

    // 4b) 回归验证：即使原单被关闭（state='closed'），只要此前处于 incomplete 阻断态，严禁清除阻断态或伪造 last_complete_synced_at
    const closedWhileIncomplete = await syncManagedSpecSupplements(
      {
        getIssue: async () =>
          ok({
            number: 42,
            title: '实现核心功能',
            body: '## 验收标准\n- [ ] 输出 feature.txt',
            state: 'closed',
            author: 'maintainer1',
            authorAssociation: 'OWNER',
            updatedAt: '2026-12-20T00:02:00.000Z',
            commentsCount: 1001,
          }),
        listIssueComments: async () => ok({ comments: [], truncated: false }),
      },
      '2026-12-20T00:02:10.000Z',
      { workflowId: wfRow.id },
    )
    expect(closedWhileIncomplete.failures).toHaveLength(1)
    const afterCloseIncomplete = (
      await asOwner((c) =>
        c.query<{ spec_sync_status: string; spec_sync_state: Record<string, unknown> }>(
          'SELECT spec_sync_status, spec_sync_state FROM managed_workflow WHERE id = $1',
          [wfRow.id],
        ),
      )
    ).rows[0]
    expect(afterCloseIncomplete?.spec_sync_status).toBe('incomplete')
    expect(afterCloseIncomplete?.spec_sync_state.last_complete_synced_at).toBeNull()

    // 4c) 回归验证：重规划子工作流（自身 spec_sync_status='complete' 但 parentWorkflowId 指向 incomplete 根工作流）同样必须被阻断
    const childWfId = randomUUID()
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO managed_workflow (
           id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
           request, scope_paths, completion_target, status, spec_sync_status
         ) VALUES ($1, $2, $3, $4, $5, '/tmp/keel-child-gate', 'replan child', '["*"]'::jsonb, 'merged', 'RUNNING', 'complete')`,
        [childWfId, repoId, wfRow.package_digest, CONFIG_DIGEST, baseHead],
      )
      await c.query(
        `INSERT INTO managed_workflow_event (workflow_id, type, payload)
         VALUES ($1, 'ManagedWorkflowBound', $2::jsonb)`,
        [childWfId, JSON.stringify({ parentWorkflowId: wfRow.id })],
      )
    })
    const childGate = await asRole('keel_control', (c) =>
      readWorkflowSpecSyncGateInTx(c, childWfId),
    )
    expect(childGate).toMatchObject({
      workflowId: wfRow.id,
      status: 'incomplete',
      blocking: true,
    })

    // 5) 远端恢复完整读取后：补齐遗漏评论仅应用一次，工作流恢复 complete
    await asOwner((c) =>
      c.query(
        `UPDATE managed_workflow SET status = 'READY', lease_token = NULL, lease_until = NULL WHERE id = $1`,
        [wfRow.id],
      ),
    )
    await asOwner((c) =>
      c.query(`UPDATE managed_ticket_task SET status = 'PR_READY' WHERE id = $1`, [taskId]),
    )
    const recoveredGateway: Pick<IssueGateway, 'getIssue' | 'listIssueComments'> = {
      getIssue: async () =>
        ok({
          number: 42,
          title: '实现核心功能',
          body: '## 验收标准\n- [ ] 输出 feature.txt',
          state: 'open',
          author: 'maintainer1',
          authorAssociation: 'OWNER',
          updatedAt: '2026-12-20T00:05:00.000Z',
          commentsCount: 1,
        }),
      listIssueComments: async () =>
        ok({
          comments: [
            {
              id: 777,
              author: 'maintainer1',
              authorAssociation: 'OWNER',
              body: '- [ ] 补充：输出内容需包含版本号',
              createdAt: '2026-12-20T00:04:00.000Z',
            },
          ],
          truncated: false,
        }),
    }
    const rec1 = await syncManagedSpecSupplements(recoveredGateway, '2026-12-20T00:05:10.000Z', {
      workflowId: wfRow.id,
    })
    expect(rec1.failures).toBeUndefined()
    expect(rec1.applied).toHaveLength(1)
    expect(rec1.applied[0]?.commentId).toBe(777)

    const rec2 = await syncManagedSpecSupplements(recoveredGateway, '2026-12-20T00:06:10.000Z', {
      workflowId: wfRow.id,
    })
    expect(rec2.applied).toEqual([])
    const afterRec = (
      await asOwner((c) =>
        c.query<{ spec_sync_status: string }>(
          'SELECT spec_sync_status FROM managed_workflow WHERE id = $1',
          [wfRow.id],
        ),
      )
    ).rows[0]
    expect(afterRec?.spec_sync_status).toBe('complete')

    // 6) P0.3 反例：需求验证命令子串假绿、shell 控制符（||/; /|）及引号内伪 && 均被拒绝，且未满足/旧提交/多节点未分派新需求义务在合并前被拦截
    for (const bypassCommand of [
      'echo ok || pnpm test',
      'pnpm test || true',
      'pnpm test; echo done',
      'pnpm test | tail -n 5',
      'echo "done && pnpm test"',
    ]) {
      const bypassRes = await validateStageObligationVerifications({
        stage: 'verify',
        result: {
          schema_version: '1.0',
          stage: 'verify',
          status: 'completed',
          summary: 'ok',
          checks: [
            {
              command: bypassCommand,
              exit_code: 0,
              passed: true,
              output_digest: sha256Text('ok'),
              output_excerpt: 'ok',
            },
          ],
          obligation_verifications: [
            {
              obligation_id: 'OBL-1',
              status: 'satisfied',
              basis: 'attempt bypass',
              check_commands: ['pnpm test'],
            },
          ],
        },
        afterHead: prHead,
        worktreePath,
        projectResults: null,
        snapshot: {
          ledgerRevision: 1,
          obligations: [
            { obligation_id: 'OBL-1', text: '输出 feature.txt', min_valid_ledger_revision: 1 },
          ],
        },
      })
      expect(bypassRes.ok, `应拒绝绕过命令: ${bypassCommand}`).toBe(false)
    }

    const weakSubstr = await validateStageObligationVerifications({
      stage: 'verify',
      result: {
        schema_version: '1.0',
        stage: 'verify',
        status: 'completed',
        summary: 'ok',
        checks: [
          {
            command: 'pnpm test && pnpm lint',
            exit_code: 0,
            passed: true,
            output_digest: sha256Text('ok'),
            output_excerpt: 'ok',
          },
        ],
        obligation_verifications: [
          {
            obligation_id: 'OBL-1',
            status: 'satisfied',
            basis: 'ran test',
            check_commands: ['test'],
          },
        ],
      },
      afterHead: prHead,
      worktreePath,
      projectResults: null,
      snapshot: {
        ledgerRevision: 1,
        obligations: [
          { obligation_id: 'OBL-1', text: '输出 feature.txt', min_valid_ledger_revision: 1 },
        ],
      },
    })
    expect(weakSubstr.ok).toBe(false)

    const exactSegment = await validateStageObligationVerifications({
      stage: 'verify',
      result: {
        schema_version: '1.0',
        stage: 'verify',
        status: 'completed',
        summary: 'ok',
        checks: [
          {
            command: 'pnpm test && pnpm lint',
            exit_code: 0,
            passed: true,
            output_digest: sha256Text('ok'),
            output_excerpt: 'ok',
          },
        ],
        obligation_verifications: [
          {
            obligation_id: 'OBL-1',
            status: 'satisfied',
            basis: 'verified by pnpm lint',
            check_commands: ['pnpm lint'],
          },
        ],
      },
      afterHead: prHead,
      worktreePath,
      projectResults: null,
      snapshot: {
        ledgerRevision: 1,
        obligations: [
          { obligation_id: 'OBL-1', text: '输出 feature.txt', min_valid_ledger_revision: 1 },
        ],
      },
    })
    expect(exactSegment.ok).toBe(true)

    // 绑定了一个旧提交的需求义务，交付前核验必须拒绝！
    const oblGate = await asRole('keel_control', async (c) => {
      await initializeWorkflowObligationLedgerInTx(c, {
        workflowId: wfRow.id,
        fullRequest: '## 验收标准\n- [ ] 输出 feature.txt',
        fallbackTitle: '实现核心功能',
        completionTarget: 'merged',
        now: NOW,
      })
      const led = await verifyTaskObligationsForDeliveryInTx(c, {
        taskId,
        headSha: prHead,
        diffDigest: diffRes.value,
      })
      // 尚未绑定到 node 且 min_valid=1 → 现为本 node 绑定一条义务并写入旧 commit_sha 证据，验证被精确拒绝
      await recordObligationEvidenceInTx(c, {
        workflowId: wfRow.id,
        nodeId,
        nodeKey: 'n1',
        obligationIds: ['OBL-1'],
        stage: 'verify',
        commitSha: baseHead, // 旧 SHA！
        diffDigest: sha256Text('old-diff'),
        evidenceDigest: verifyDigest,
        evidenceLedgerRevision: 1,
        verifiedAt: NOW,
      })
      // 手动将 OBL-1 绑定到 n1 后复查
      const latestEv = (
        await c.query<{ payload: Record<string, unknown> }>(
          `SELECT payload FROM managed_workflow_event
           WHERE workflow_id = $1 AND type = 'ManagedWorkflowObligationLedgerUpdated'
           ORDER BY seq DESC LIMIT 1`,
          [wfRow.id],
        )
      ).rows[0]?.payload
      if (latestEv !== undefined && Array.isArray(latestEv.obligations)) {
        const patched = {
          ...latestEv,
          obligations: (latestEv.obligations as Record<string, unknown>[]).map((o) => ({
            ...o,
            assigned_node_ids: [nodeId],
            assigned_node_keys: ['n1'],
          })),
        }
        await c.query(
          `INSERT INTO managed_workflow_event (workflow_id, type, payload)
           VALUES ($1, 'ManagedWorkflowObligationLedgerUpdated', $2::jsonb)`,
          [wfRow.id, JSON.stringify(patched)],
        )
      }
      const rejectedStaleCommit = await verifyTaskObligationsForDeliveryInTx(c, {
        taskId,
        headSha: prHead,
        diffDigest: diffRes.value,
      })

      // 将 OBL-1 补齐至当前 SHA 与 diff 后，再新增第二节点和一条未分派的修订需求（min_valid_ledger_revision=2），
      // 必须拒绝放行交付（防止多节点图下未分派的新增需求漏网）
      await recordObligationEvidenceInTx(c, {
        workflowId: wfRow.id,
        nodeId,
        nodeKey: 'n1',
        obligationIds: ['OBL-1'],
        stage: 'verify',
        commitSha: prHead,
        diffDigest: diffRes.value,
        evidenceDigest: verifyDigest,
        evidenceLedgerRevision: 1,
        verifiedAt: NOW,
      })
      await c.query(
        `INSERT INTO managed_workflow_node (
           id, workflow_id, graph_version, node_key, ticket_id, ticket_title, ticket_size,
           depends_on, scope_paths, acceptance, status
         ) VALUES ($1, $2, 1, 'n2', 'T-42-2', 'second node', 'S', '[]'::jsonb, '["*"]'::jsonb, '["ok"]'::jsonb, 'READY')`,
        [randomUUID(), wfRow.id],
      )
      const curEv = (
        await c.query<{ payload: Record<string, unknown> }>(
          `SELECT payload FROM managed_workflow_event
           WHERE workflow_id = $1 AND type = 'ManagedWorkflowObligationLedgerUpdated'
           ORDER BY seq DESC LIMIT 1`,
          [wfRow.id],
        )
      ).rows[0]?.payload
      if (curEv !== undefined && Array.isArray(curEv.obligations)) {
        const rev2Payload = {
          ...curEv,
          ledger_revision: 2,
          obligations: [
            ...(curEv.obligations as Record<string, unknown>[]),
            {
              obligation_id: 'OBL-2',
              text: '新增评论补充要求：输出包含版本号',
              text_digest: sha256Text('新增评论补充要求：输出包含版本号'),
              source_kind: 'trusted_comment',
              source_revision: 2,
              source_ref: {
                source_revision: 2,
                source_kind: 'trusted_comment',
                source_digest: sha256Text('新增评论补充要求：输出包含版本号'),
                section_heading: null,
                line_start: 1,
                line_end: 1,
                char_start: 0,
                char_end: 16,
              },
              origin: 'trusted_supplement',
              min_valid_ledger_revision: 2,
              status: 'ACTIVE',
              assigned_node_ids: [],
              assigned_node_keys: [],
              satisfied_by: null,
            },
          ],
        }
        await c.query(
          `INSERT INTO managed_workflow_event (workflow_id, type, payload)
           VALUES ($1, 'ManagedWorkflowObligationLedgerUpdated', $2::jsonb)`,
          [wfRow.id, JSON.stringify(rev2Payload)],
        )
      }
      const rejectedUnassignedRev2 = await verifyTaskObligationsForDeliveryInTx(c, {
        taskId,
        headSha: prHead,
        diffDigest: diffRes.value,
      })

      return { initial: led, rejectedStaleCommit, rejectedUnassignedRev2 }
    })
    // 结构化验收项（origin='checkbox'）即使尚未分派，在单节点图上未满足也必须拦截
    expect(oblGate.initial.ok).toBe(false)
    expect(oblGate.rejectedStaleCommit.ok).toBe(false)
    if (!oblGate.rejectedStaleCommit.ok) {
      expect(oblGate.rejectedStaleCommit.error.kind).toBe('STALE_EVIDENCE')
    }
    expect(oblGate.rejectedUnassignedRev2.ok).toBe(false)
    if (!oblGate.rejectedUnassignedRev2.ok) {
      expect(oblGate.rejectedUnassignedRev2.error.kind).toBe('STALE_EVIDENCE')
    }
  })

  it('P2：同仓窄 scope 热点错峰（含目录前缀重叠、下划线不误撞、通配符豁免）且绝不饿死热点冲突单', async () => {
    const repoId = randomUUID()
    const wfId = randomUUID()
    const runningTaskId = randomUUID()
    const hotPrefixTaskId = randomUUID()
    const underscoreNonConflictTaskId = randomUUID()
    const wildcardTaskId = randomUUID()

    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO repo (id, provider, remote_url, default_branch)
         VALUES ($1, 'local', $2, 'main')`,
        [repoId, `file:///tmp/keel-hotspot-${repoId}`],
      )
      await c.query(`INSERT INTO managed_package (digest, body) VALUES ($1, $2::jsonb)`, [
        PKG_DIGEST,
        JSON.stringify({ kind: 'thousand-task-scale' }),
      ])
      await c.query(
        `INSERT INTO managed_workflow (
           id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
           request, scope_paths, completion_target, status, current_graph_version
         ) VALUES ($1, $2, $3, $4, $5, '/tmp/keel-wf', 'hotspot', '["*"]'::jsonb, 'branch_ready', 'RUNNING', 1)`,
        [wfId, repoId, PKG_DIGEST, CONFIG_DIGEST, BASE_COMMIT],
      )
      const plan = { schema_version: '1.0', size: 'M', rationale: 'test', tickets: [] }
      await c.query(
        `INSERT INTO managed_workflow_graph (workflow_id, version, plan_digest, plan, status)
         VALUES ($1, 1, $2, $3::jsonb, 'COMMITTED')`,
        [wfId, sha256CanonicalJson(plan), JSON.stringify(plan)],
      )

      // 正在运行的任务占用目录 src/api_v1（含下划线，验证 starts_with 不会像 SQL LIKE 一样将 _ 误匹配成 -）
      await c.query(
        `INSERT INTO managed_ticket_task (
           id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit, worktree_path,
           current_stage, status, completion_target, lease_token, lease_until, updated_at
         ) VALUES ($1, $2, $3, 'T-RUN', 'running hotspot', $4, '/tmp/wt-run', 'execute', 'RUNNING', 'branch_ready', $5, clock_timestamp() + interval '10 minutes', '2026-12-20T00:00:00Z')`,
        [runningTaskId, repoId, PKG_DIGEST, BASE_COMMIT, randomUUID()],
      )
      // 更早入队且落入同一目录前缀 src/api_v1/handler.ts 的热点冲突单
      await c.query(
        `INSERT INTO managed_ticket_task (
           id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit, worktree_path,
           current_stage, status, completion_target, updated_at
         ) VALUES ($1, $2, $3, 'T-HOT', 'overlapping dir prefix', $4, '/tmp/wt-hot', 'execute', 'READY', 'branch_ready', '2026-12-20T00:01:00Z')`,
        [hotPrefixTaskId, repoId, PKG_DIGEST, BASE_COMMIT],
      )
      // 稍晚入队、路径为 src/api-v1/handler.ts（连字符与运行中的下划线目录不同，绝不应被误判冲突）
      await c.query(
        `INSERT INTO managed_ticket_task (
           id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit, worktree_path,
           current_stage, status, completion_target, updated_at
         ) VALUES ($1, $2, $3, 'T-DASH', 'non-colliding hyphen dir', $4, '/tmp/wt-dash', 'execute', 'READY', 'branch_ready', '2026-12-20T00:02:00Z')`,
        [underscoreNonConflictTaskId, repoId, PKG_DIGEST, BASE_COMMIT],
      )
      // 更晚入队、scope 为通配符 ["*"]（宽 scope 不施加热点惩罚，优先于真实冲突单 T-HOT）
      await c.query(
        `INSERT INTO managed_ticket_task (
           id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit, worktree_path,
           current_stage, status, completion_target, updated_at
         ) VALUES ($1, $2, $3, 'T-WILD', 'wildcard scope', $4, '/tmp/wt-wild', 'execute', 'READY', 'branch_ready', '2026-12-20T00:02:30Z')`,
        [wildcardTaskId, repoId, PKG_DIGEST, BASE_COMMIT],
      )
      await c.query(
        `INSERT INTO managed_workflow_node (
           id, workflow_id, graph_version, node_key, ticket_id, ticket_title, ticket_size,
           depends_on, scope_paths, acceptance, status, ticket_task_id
         ) VALUES
           ($1, $2, 1, 'n-run', 'T-RUN', 'run', 'S', '[]'::jsonb, '["src/api_v1"]'::jsonb, '["ok"]'::jsonb, 'RUNNING', $3),
           ($4, $2, 1, 'n-hot', 'T-HOT', 'hot', 'S', '[]'::jsonb, '["src/api_v1/handler.ts"]'::jsonb, '["ok"]'::jsonb, 'READY', $5),
           ($6, $2, 1, 'n-dash', 'T-DASH', 'dash', 'S', '[]'::jsonb, '["src/api-v1/handler.ts"]'::jsonb, '["ok"]'::jsonb, 'READY', $7),
           ($8, $2, 1, 'n-wild', 'T-WILD', 'wild', 'S', '[]'::jsonb, '["*"]'::jsonb, '["ok"]'::jsonb, 'READY', $9)`,
        [
          randomUUID(),
          wfId,
          runningTaskId,
          randomUUID(),
          hotPrefixTaskId,
          randomUUID(),
          underscoreNonConflictTaskId,
          randomUUID(),
          wildcardTaskId,
        ],
      )
    })

    // 第 1 次认领：选择无冲突的 src/api-v1/handler.ts（验证目录前缀重叠与下划线不误撞）
    const firstClaim = await claimManagedTicketTask('2026-12-20T00:03:00.000Z')
    expect(firstClaim?.task.id).toBe(underscoreNonConflictTaskId)

    // 第 2 次认领：宽 scope ["*"] 不受热点惩罚，优先于真实目录冲突单 T-HOT
    const secondClaim = await claimManagedTicketTask('2026-12-20T00:03:01.000Z')
    expect(secondClaim?.task.id).toBe(wildcardTaskId)

    // 第 3 次认领：当仅剩热点冲突单 T-HOT 时正常放行，绝不死锁或饿死
    const thirdClaim = await claimManagedTicketTask('2026-12-20T00:03:02.000Z')
    expect(thirdClaim?.task.id).toBe(hotPrefixTaskId)

    // 验证下游背压查询口径：永久停留在 PR_READY 的 pr_ready 任务不计入下游积压，仅 merged 的 PR_READY 计入
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO managed_ticket_task (
           id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit, worktree_path,
           current_stage, status, completion_target
         ) VALUES
           (gen_random_uuid(), $1, $2, 'T-PR-DONE-1', 'done pr_ready', $3, '/tmp/wt-pr1', 'land', 'PR_READY', 'pr_ready'),
           (gen_random_uuid(), $1, $2, 'T-PR-DONE-2', 'done pr_ready', $3, '/tmp/wt-pr2', 'land', 'PR_READY', 'pr_ready'),
           (gen_random_uuid(), $1, $2, 'T-MERGE-WAIT', 'waiting merge', $3, '/tmp/wt-mw1', 'land', 'PR_READY', 'merged')`,
        [repoId, PKG_DIGEST, BASE_COMMIT],
      )
    })
    const backlogCount = await asRole('keel_control', async (c) => {
      const row = (
        await c.query<{ n: number }>(
          `SELECT count(*)::int AS n
           FROM managed_ticket_task
           WHERE status IN ('CHECKING', 'PR_OPENED', 'MERGING', 'WAITING_GATEWAY')
              OR (status = 'PR_READY' AND completion_target = 'merged')`,
        )
      ).rows[0]
      return row?.n ?? 0
    })
    expect(backlogCount).toBe(1)

    // 验证按仓库范围同类故障熔断：excludeRepoIds 排除异常仓库后，健康仓库的较晚任务立即被认领，绝不连坐阻塞
    const healthyRepoId = randomUUID()
    const badRepoTaskId = randomUUID()
    const healthyRepoTaskId = randomUUID()
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO repo (id, provider, remote_url, default_branch)
         VALUES ($1, 'local', $2, 'main')`,
        [healthyRepoId, `file:///tmp/keel-healthy-${healthyRepoId}`],
      )
      await c.query(
        `INSERT INTO managed_ticket_task (
           id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit, worktree_path,
           current_stage, status, completion_target, updated_at
         ) VALUES
           ($1, $2, $3, 'T-BAD-REPO', 'older task on paused repo', $4, '/tmp/wt-bad-repo', 'execute', 'READY', 'branch_ready', '2026-12-20T00:00:01Z'),
           ($5, $6, $3, 'T-HEALTHY-REPO', 'newer task on healthy repo', $4, '/tmp/wt-healthy-repo', 'execute', 'READY', 'branch_ready', '2026-12-20T00:05:00Z')`,
        [badRepoTaskId, repoId, PKG_DIGEST, BASE_COMMIT, healthyRepoTaskId, healthyRepoId],
      )
    })
    const scopedClaim = await claimManagedTicketTask('2026-12-20T00:06:00.000Z', undefined, 300, {
      excludeRepoIds: [repoId],
    })
    expect(scopedClaim?.task.id).toBe(healthyRepoTaskId)
  })

  it('P1.2：按主机共享 GitHub 配额预留水位，剩余配额触底时暂缓低优先级 Issue 读并保留对账与合并配额', async () => {
    const resetUnixSec = Math.floor(Date.now() / 1000) + 1_800
    const fetchedPaths: string[] = []
    const stubFetch: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input.toString())
      fetchedPaths.push(url.pathname)
      const commonHeaders = {
        'content-type': 'application/json',
        'x-ratelimit-limit': '5000',
        'x-ratelimit-remaining': '150',
        'x-ratelimit-reset': String(resetUnixSec),
      }
      if (url.pathname.endsWith('/pulls/7/merge')) {
        return new Response(
          JSON.stringify({ merged: true, sha: '9'.repeat(40), message: 'Merged' }),
          { status: 200, headers: commonHeaders },
        )
      }
      if (url.pathname.endsWith('/pulls/7')) {
        return new Response(
          JSON.stringify({
            number: 7,
            html_url: 'https://github.com/acme/quota/pull/7',
            state: 'open',
            merged: false,
            head: { ref: 'ai/t7', sha: '1'.repeat(40) },
            base: { ref: 'main', sha: '2'.repeat(40) },
            mergeable: true,
            mergeable_state: 'clean',
          }),
          { status: 200, headers: commonHeaders },
        )
      }
      return new Response(
        JSON.stringify({
          number: 7,
          title: 'Quota issue',
          body: 'hello',
          state: 'open',
          labels: [],
          user: { login: 'owner1' },
          author_association: 'OWNER',
          updated_at: '2026-12-20T00:00:00.000Z',
          comments: 0,
        }),
        { status: 200, headers: commonHeaders },
      )
    }

    const provider = new GitHubProvider({
      token: 'ghp_test_quota_secret_never_exposed',
      fetchFn: stubFetch,
      reconcileQuotaReserve: 200,
    })
    const remoteUrl = 'https://github.com/acme/quota.git'

    // 1) 首笔请求观测到 x-ratelimit-remaining=150（<= 200 保留水位）
    const firstIssue = await provider.getIssue(remoteUrl, 7)
    expect(firstIssue.ok).toBe(true)
    expect(fetchedPaths).toEqual(['/repos/acme/quota/issues/7'])

    // 2) 后续低优先级 Issue 读扫描（getIssue / listIssueComments）在发 HTTP 前即被短路暂缓
    const deferredIssue = await provider.getIssue(remoteUrl, 8)
    expect(deferredIssue.ok).toBe(false)
    if (!deferredIssue.ok) {
      expect(deferredIssue.error.rateLimit?.basis).toBe('quota_reset')
      expect(deferredIssue.error.operationalFact?.category).toBe('rate_limited')
    }
    const deferredComments = await provider.listIssueComments(remoteUrl, 7)
    expect(deferredComments.ok).toBe(false)
    // 确认这两次低优先级调用均未真正发出 HTTP 请求
    expect(fetchedPaths).toEqual(['/repos/acme/quota/issues/7'])

    // 3) 关键回执对账（reconciliationObservation=true）与外写合并（mergePullRequest）继续放行，使用预留配额
    const reconciledPr = await provider.getPullRequest({
      repoId: randomUUID(),
      remoteUrl,
      number: 7,
      reconciliationObservation: true,
    })
    expect(reconciledPr.ok).toBe(true)
    const merged = await provider.mergePullRequest({
      repoId: randomUUID(),
      remoteUrl,
      prNumber: 7,
      expectedHeadSha: '1'.repeat(40),
      mergeMethod: 'squash',
    })
    expect(merged.ok).toBe(true)
    expect(fetchedPaths).toEqual([
      '/repos/acme/quota/issues/7',
      '/repos/acme/quota/pulls/7',
      '/repos/acme/quota/pulls/7/merge',
    ])

    // 4) 脱敏主机配额快照不泄露任何 token
    const snapshots = provider.getHostQuotaSnapshot()
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0]).toMatchObject({
      host: 'github.com',
      limit: 5000,
      remaining: 150,
      reservedForReconciliation: 200,
      issueReadsDeferred: true,
    })
    expect(JSON.stringify(snapshots)).not.toContain('ghp_test_quota_secret')
  })

  it('P0.1：1,000 张原始 Issue 固定清单全量对账（5 仓混合、零丢单、重试去重与证据缺口精确盘点）', async () => {
    const repoIds: string[] = []
    await asOwner(async (c) => {
      await c.query(`INSERT INTO managed_package (digest, body) VALUES ($1, $2::jsonb)`, [
        PKG_DIGEST,
        JSON.stringify({ kind: 'thousand-task-scale' }),
      ])
      for (let r = 0; r < 5; r += 1) {
        const rid = randomUUID()
        repoIds.push(rid)
        await c.query(
          `INSERT INTO repo (id, provider, remote_url, default_branch)
           VALUES ($1, 'github', $2, 'main')`,
          [rid, `https://github.com/batch/repo-${r}.git`],
        )
      }

      // 分布：
      //   1..600   -> DONE (merged, complete) + 为前 50 单追加历史 CANCELLED 重试工作流，验证只计 1 单
      //   601..700 -> DONE (pr_ready, complete)
      //   701..780 -> RUNNING (in_progress)
      //   781..830 -> WAITING_HUMAN
      //   831..870 -> queued_capacity (无 workflow)
      //   871..910 -> blocked_dependency (无 workflow)
      //   911..940 -> FAILED
      //   941..960 -> CANCELLED
      //   961..980 -> DONE 但 spec_sync_status='incomplete'（必须计入 evidence_gaps，不得计入 delivered！）
      //   981..1000 -> 完全未接入（必须计入 not_ingested！）
      for (let n = 1; n <= 1000; n += 1) {
        const r = (n - 1) % 5
        const rid = repoIds[r]
        const ext = `batch/repo-${r}#${n}`
        if (n >= 831 && n <= 910) {
          const intakeStatus = n <= 870 ? 'queued_capacity' : 'blocked_dependency'
          await c.query(
            `INSERT INTO repo_issue_intake_status (
               repo_id, issue_number, issue_title, status, reason, blocker_numbers, first_seen_at, updated_at
             ) VALUES ($1, $2, $3, $4, 'fixture', '[]'::jsonb, '2026-12-20T00:00:00Z', '2026-12-20T00:00:00Z')`,
            [rid, n, `Issue #${n}`, intakeStatus],
          )
          continue
        }
        if (n >= 981) continue

        if (n <= 50) {
          // 历史失败/取消重试记录
          await c.query(
            `INSERT INTO managed_workflow (
               id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
               request, scope_paths, external_issue, completion_target, status, spec_sync_status,
               created_at, updated_at
             ) VALUES (
               gen_random_uuid(), $1, $2, $3, $4, '/tmp/old-' || $5, 'retry', '["*"]'::jsonb,
               $6, 'merged', 'CANCELLED', 'complete', '2026-12-20T00:00:00Z', '2026-12-20T00:05:00Z'
             )`,
            [rid, PKG_DIGEST, CONFIG_DIGEST, BASE_COMMIT, n, ext],
          )
        }

        const status =
          n <= 700 || (n >= 961 && n <= 980)
            ? 'DONE'
            : n <= 780
              ? 'RUNNING'
              : n <= 830
                ? 'WAITING_HUMAN'
                : n <= 940
                  ? 'FAILED'
                  : 'CANCELLED'
        const target = n >= 601 && n <= 700 ? 'pr_ready' : 'merged'
        const specSync = n >= 961 && n <= 980 ? 'incomplete' : 'complete'
        const graphVer = status === 'DONE' ? 1 : 0
        const doneAt = new Date(Date.parse('2026-12-20T00:10:00.000Z') + n * 1000).toISOString()
        await c.query(
          `INSERT INTO managed_workflow (
             id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
             request, scope_paths, external_issue, completion_target, status, current_graph_version,
             spec_sync_status, created_at, updated_at
           ) VALUES (
             gen_random_uuid(), $1, $2, $3, $4, '/tmp/wf-' || $5, 'work', '["*"]'::jsonb,
             $6, $7, $8, $9, $10, '2026-12-20T00:10:00Z', $11::timestamptz
           )`,
          [
            rid,
            PKG_DIGEST,
            CONFIG_DIGEST,
            BASE_COMMIT,
            n,
            ext,
            target,
            status,
            graphVer,
            specSync,
            doneAt,
          ],
        )
      }

      // 为全部 DONE 工作流批量补齐真实已提交图、ARCHIVED 节点与根验收通过事件（满足 MW-009 严格交付证据核验）
      const planJson = JSON.stringify({
        schema_version: '1.0',
        size: 'S',
        rationale: 'thousand-task-scale',
        tickets: [],
      })
      const planDigest = sha256CanonicalJson({
        schema_version: '1.0',
        size: 'S',
        rationale: 'thousand-task-scale',
        tickets: [],
      })
      await c.query(
        `INSERT INTO managed_workflow_graph (workflow_id, version, plan_digest, plan, status, created_at, committed_at)
         SELECT id, 1, $1, $2::jsonb, 'COMMITTED', created_at, created_at
         FROM managed_workflow
         WHERE status = 'DONE' AND current_graph_version = 1`,
        [planDigest, planJson],
      )
      await c.query(
        `INSERT INTO managed_workflow_node (
           id, workflow_id, graph_version, node_key, ticket_id, ticket_title, ticket_size,
           depends_on, scope_paths, acceptance, status, created_at, updated_at
         )
         SELECT gen_random_uuid(), id, 1, 'n1', 'T-' || left(id::text, 8), 'node 1', 'S',
                '[]'::jsonb, '["*"]'::jsonb, '["ok"]'::jsonb, 'ARCHIVED', created_at, updated_at
         FROM managed_workflow
         WHERE status = 'DONE' AND current_graph_version = 1`,
      )
      await c.query(
        `INSERT INTO managed_workflow_event (workflow_id, type, payload, occurred_at)
         SELECT id, 'ManagedWorkflowRootVerificationPassed',
                jsonb_build_object('status', 'PASSED', 'graph_version', 1, 'ledger_revision', 1, 'completion_target', completion_target),
                updated_at
         FROM managed_workflow
         WHERE status = 'DONE' AND current_graph_version = 1`,
      )
    })

    const manifestEntries = Array.from({ length: 1000 }, (_, idx) => {
      const n = idx + 1
      const r = idx % 5
      return {
        repo_id: repoIds[r] as string,
        issue_number: n,
      }
    })

    const report = await reconcileOriginalIssueManifest(
      {
        batch_started_at: '2026-12-20T00:00:00.000Z',
        entries: manifestEntries,
      },
      { now: () => '2026-12-20T02:00:00.000Z' },
    )

    expect(report.manifest_total).toBe(1000)
    expect(report.items).toHaveLength(1000)
    expect(report.summary).toEqual({
      delivered: 700,
      delivered_by_target: { merged: 600, pr_ready: 100, branch_ready: 0 },
      unattended_delivered: 700,
      delivery_rate: 0.7,
      unattended_delivery_rate: 0.7,
      not_ingested: 20,
      queued_capacity: 40,
      blocked_dependency: 40,
      filtered_out: 0,
      in_progress: 100, // 80 RUNNING + 20 spec_sync_incomplete(DONE)
      waiting_human: 50,
      paused: 0,
      failed: 30,
      cancelled: 20,
      evidence_gaps: 20,
      spec_sync_incomplete: 20,
    })
    // 验证全量守恒：所有漏斗与交付分桶之和严格等于 1,000，且 evidence_gaps 统计与明细完全一致
    const bucketSum =
      report.summary.delivered +
      report.summary.not_ingested +
      report.summary.queued_capacity +
      report.summary.blocked_dependency +
      report.summary.filtered_out +
      report.summary.in_progress +
      report.summary.waiting_human +
      report.summary.paused +
      report.summary.failed +
      report.summary.cancelled
    expect(bucketSum).toBe(1000)
    expect(report.summary.evidence_gaps).toBe(
      report.items.filter((item) => item.evidence_gaps.length > 0).length,
    )
    expect(report.items.find((item) => item.issue_number === 999)?.evidence_gaps).toEqual([])
    // 验证前 50 单虽然有重试历史，仍精确计为 workflow_count=2 且只算 1 单
    expect(report.items[0]?.workflow_count).toBe(2)
    expect(report.throughput.delivered_per_hour).toBe(350)
    expect(report.throughput.merged_per_hour).toBe(300)
    expect(report.cost_and_latency.p95_duration_ms).not.toBeNull()
    expect(report.cost_and_latency.p99_duration_ms).not.toBeNull()
  })
})
