import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runManagedIssue } from '../cli/managed-ingress.js'
import { err, makeError, ok } from '../contracts/errors.js'
import { asOwner, asRole, closePool } from '../fact/db.js'
import type { ListedIssue } from '../fact/github-provider.js'
import { sha256Text } from '../shared/canonical-json.js'
import { fixtureRoutePackage } from '../test-support/route-test-utils.js'
import {
  evaluateAutonomyProductionReadiness,
  formatAutonomyReportText,
  formatAutonomyTrialReportMarkdown,
} from './managed/autonomy-evaluation.js'
import {
  type OriginalIssueLedgerItem,
  type OriginalIssueSourceReconciliationReport,
  summarizeOriginalIssueDelivery,
} from './managed/autonomy-evaluation-original-issues.js'
import { publishHighAutonomyPolicy } from './managed/autonomy-policy.js'
import { revokeDelegationPolicy } from './managed/decision-store.js'
import {
  buildSourceIssueCanonicalKey,
  reconcileRepoSourceIssues,
  reconstructSourceIssueEligibility,
  recordSourceLedgerFromVisibility,
  type SourceIssueLedgerRow,
} from './source-intake-reconciliation.js'

const execAsync = promisify(execFile)

async function initBareAndWorktree(base: string, name: string) {
  const bare = join(base, `${name}-remote.git`)
  const work = join(base, `${name}-work`)
  await execAsync('git', ['init', '--bare', bare])
  await execAsync('git', ['init', '-b', 'main', work])
  await execAsync('git', ['-C', work, 'config', 'user.email', 'test@keel.local'])
  await execAsync('git', ['-C', work, 'config', 'user.name', 'Keel Test'])
  await execAsync('git', ['-C', work, 'commit', '--allow-empty', '-m', 'init'])
  await execAsync('git', ['-C', work, 'remote', 'add', 'origin', bare])
  await execAsync('git', ['-C', work, 'push', '-u', 'origin', 'main'])
  const head = (await execAsync('git', ['-C', work, 'rev-parse', 'HEAD'])).stdout.trim()
  return { bare, work, head }
}

describe('#565 来源独立对账、持久台账、扫描边界与有界补接', () => {
  const tempDirs: string[] = []

  beforeEach(async () => {
    await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
  })

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const d = tempDirs.pop()
      if (d !== undefined) await rm(d, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  afterAll(closePool)

  describe('reconstructSourceIssueEligibility 纯时间线还原', () => {
    const baseIssue = (overrides: Partial<ListedIssue> = {}): ListedIssue => ({
      number: 10,
      title: 'Test issue',
      state: 'open',
      isPullRequest: false,
      labels: ['keel'],
      openBlockers: 0,
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z',
      closedAt: null,
      ...overrides,
    })

    it('支持创建后加标签、窗内删标签、关单与重开并始终保留首次合资格时刻', () => {
      const res = reconstructSourceIssueEligibility({
        issue: baseIssue({
          state: 'open',
          labels: ['keel'],
          createdAt: '2026-10-01T00:00:00.000Z',
          updatedAt: '2026-10-05T00:00:00.000Z',
        }),
        targetLabel: 'keel',
        dependencyCheck: 'on',
        now: '2026-10-05T01:00:00.000Z',
        existingLedger: null,
        lifecycleEvents: {
          ok: true,
          value: {
            events: [
              { id: 1, event: 'labeled', labelName: 'keel', createdAt: '2026-10-02T03:00:00.000Z' },
              {
                id: 2,
                event: 'unlabeled',
                labelName: 'keel',
                createdAt: '2026-10-03T00:00:00.000Z',
              },
              { id: 3, event: 'closed', createdAt: '2026-10-03T12:00:00.000Z' },
              { id: 4, event: 'reopened', createdAt: '2026-10-04T00:00:00.000Z' },
              { id: 5, event: 'labeled', labelName: 'keel', createdAt: '2026-10-04T06:00:00.000Z' },
            ],
            truncated: false,
            pagesScanned: 1,
          },
        },
      })
      expect(res.historyReconstructible).toBe(true)
      expect(res.everEligible).toBe(true)
      expect(res.firstEligibleAt).toBe('2026-10-02T03:00:00.000Z')
      expect(res.eligibleIntervals).toEqual([
        { start: '2026-10-02T03:00:00.000Z', end: '2026-10-03T00:00:00.000Z' },
        { start: '2026-10-04T06:00:00.000Z', end: null },
      ])

      // 跨轮跳过事件拉取时，沿用已锁定 first_eligible_at 绝不倒退为 openedAt (Verifier A P1-1)
      const round2Reused = reconstructSourceIssueEligibility({
        issue: baseIssue({
          state: 'open',
          labels: ['keel'],
          createdAt: '2026-10-01T00:00:00.000Z',
          updatedAt: '2026-10-05T00:00:00.000Z',
        }),
        targetLabel: 'keel',
        dependencyCheck: 'on',
        now: '2026-10-05T02:00:00.000Z',
        existingLedger: {
          repo_id: randomUUID(),
          issue_number: 10,
          canonical_key: 'github.com/acme/a#10',
          transferred_from: null,
          issue_title: 'Test issue',
          remote_state: 'open',
          has_target_label: true,
          open_blockers: 0,
          opened_at: '2026-10-01T00:00:00.000Z',
          closed_at: null,
          first_seen_at: '2026-10-01T00:05:00.000Z',
          first_eligible_at: res.firstEligibleAt,
          original_due_deadline_at: '2026-10-03T03:00:00.000Z',
          original_completion_target: 'pr_ready',
          authorized_at_first_eligible: true,
          frozen_cohort: null,
          runtime_version: null,
          runtime_digest: null,
          disposition: 'queued_capacity',
          disposition_reason: 'queued',
          was_missed: false,
          missed_detected_at: null,
          backfilled_at: null,
          disposed_workflow_id: null,
          history_reconstructible: true,
          evidence: { intervals: res.eligibleIntervals },
          updated_at: '2026-10-05T01:00:00.000Z',
        },
        lifecycleEvents: undefined,
      })
      expect(round2Reused.firstEligibleAt).toBe('2026-10-02T03:00:00.000Z')
    })

    it('多前置依赖阻塞按计数还原：仅解除 1/2 时保持阻塞，全部解除后才产生首次合资格时刻 (Verifier A P1-2)', () => {
      const stillBlocked = reconstructSourceIssueEligibility({
        issue: baseIssue({
          number: 15,
          openBlockers: 1,
          createdAt: '2026-10-01T00:00:00.000Z',
        }),
        targetLabel: 'keel',
        dependencyCheck: 'on',
        now: '2026-10-03T00:00:00.000Z',
        existingLedger: null,
        lifecycleEvents: {
          ok: true,
          value: {
            events: [{ id: 1, event: 'unblocked', createdAt: '2026-10-02T00:00:00.000Z' }],
            truncated: false,
            pagesScanned: 1,
          },
        },
      })
      expect(stillBlocked.everEligible).toBe(false)
      expect(stillBlocked.firstEligibleAt).toBeNull()

      const fullyUnblocked = reconstructSourceIssueEligibility({
        issue: baseIssue({
          number: 15,
          openBlockers: 0,
          createdAt: '2026-10-01T00:00:00.000Z',
        }),
        targetLabel: 'keel',
        dependencyCheck: 'on',
        now: '2026-10-04T00:00:00.000Z',
        existingLedger: null,
        lifecycleEvents: {
          ok: true,
          value: {
            events: [
              { id: 1, event: 'unblocked', createdAt: '2026-10-02T00:00:00.000Z' },
              { id: 2, event: 'unblocked', createdAt: '2026-10-03T12:00:00.000Z' },
            ],
            truncated: false,
            pagesScanned: 1,
          },
        },
      })
      expect(fullyUnblocked.everEligible).toBe(true)
      expect(fullyUnblocked.firstEligibleAt).toBe('2026-10-03T12:00:00.000Z')
    })

    it('前置依赖阻塞解除跨多轮扫描不回退到 openedAt，未合资格即关闭生成合规排除依据', () => {
      const round1Ledger: SourceIssueLedgerRow = {
        repo_id: randomUUID(),
        issue_number: 11,
        canonical_key: 'github.com/acme/a#11',
        transferred_from: null,
        issue_title: 'Blocked',
        remote_state: 'open',
        has_target_label: true,
        open_blockers: 1,
        opened_at: '2026-10-01T00:00:00.000Z',
        closed_at: null,
        first_seen_at: '2026-10-01T00:05:00.000Z',
        first_eligible_at: null,
        original_due_deadline_at: null,
        original_completion_target: null,
        authorized_at_first_eligible: null,
        frozen_cohort: null,
        runtime_version: null,
        runtime_digest: null,
        disposition: 'blocked_dependency',
        disposition_reason: '存在 1 个未关闭前置依赖',
        was_missed: false,
        missed_detected_at: null,
        backfilled_at: null,
        disposed_workflow_id: null,
        history_reconstructible: true,
        evidence: { ever_blocked: true },
        updated_at: '2026-10-01T00:05:00.000Z',
      }
      const round2 = reconstructSourceIssueEligibility({
        issue: baseIssue({ number: 11, openBlockers: 0 }),
        targetLabel: 'keel',
        dependencyCheck: 'on',
        now: '2026-10-02T04:00:00.000Z',
        existingLedger: round1Ledger,
        lifecycleEvents: { ok: true, value: { events: [], truncated: false, pagesScanned: 1 } },
      })
      expect(round2.firstEligibleAt).toBe('2026-10-02T04:00:00.000Z')

      const round2Ledger: SourceIssueLedgerRow = {
        ...round1Ledger,
        open_blockers: 0,
        first_eligible_at: round2.firstEligibleAt,
        evidence: { ever_blocked: true, first_unblocked_at: '2026-10-02T04:00:00.000Z' },
      }
      const round3 = reconstructSourceIssueEligibility({
        issue: baseIssue({ number: 11, openBlockers: 0 }),
        targetLabel: 'keel',
        dependencyCheck: 'on',
        now: '2026-10-02T05:00:00.000Z',
        existingLedger: round2Ledger,
        lifecycleEvents: { ok: true, value: { events: [], truncated: false, pagesScanned: 1 } },
      })
      expect(round3.firstEligibleAt).toBe('2026-10-02T04:00:00.000Z')

      const closedNoLabel = reconstructSourceIssueEligibility({
        issue: baseIssue({
          number: 12,
          state: 'closed',
          labels: [],
          closedAt: '2026-10-01T10:00:00.000Z',
        }),
        targetLabel: 'keel',
        dependencyCheck: 'on',
        now: '2026-10-01T11:00:00.000Z',
        existingLedger: null,
        lifecycleEvents: { ok: true, value: { events: [], truncated: false, pagesScanned: 1 } },
      })
      expect(closedNoLabel.everEligible).toBe(false)
      expect(closedNoLabel.closedBeforeEligible).toBe(true)
      expect(closedNoLabel.excludedBeforeEligibleReason).toContain('在合资格接单前已关闭')
    })

    it('事件读取失败或分页截断标记 historyReconstructible=false 并脱敏错误信息', () => {
      const failed = reconstructSourceIssueEligibility({
        issue: baseIssue({ number: 13 }),
        targetLabel: 'keel',
        dependencyCheck: 'on',
        now: '2026-10-01T12:00:00.000Z',
        existingLedger: null,
        lifecycleEvents: {
          ok: false,
          errorDetail: 'HTTP 502 with bearer ghp_abcdefghijklmnopqrstuvwxyz123456',
        },
      })
      expect(failed.historyReconstructible).toBe(false)
      expect(failed.unknownReason).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz123456')

      const trunc = reconstructSourceIssueEligibility({
        issue: baseIssue({ number: 14 }),
        targetLabel: 'keel',
        dependencyCheck: 'on',
        now: '2026-10-01T12:00:00.000Z',
        existingLedger: null,
        lifecycleEvents: { ok: true, value: { events: [], truncated: true, pagesScanned: 1 } },
      })
      expect(trunc.historyReconstructible).toBe(false)
      expect(trunc.unknownReason).toContain('truncated')
    })
  })

  it('C2 权限与触发器保护：keel_execution 零权限，不可回退首次合资格/原 deadline/was_missed，scan 只增不可改删', async () => {
    const repoId = randomUUID()
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO repo (id, provider, remote_url, default_branch, ingress_engine, issue_label, autonomy_preset)
         VALUES ($1, 'github', 'https://github.com/acme/guard.git', 'main', 'managed', 'keel', 'high_autonomy')`,
        [repoId],
      )
      await c.query(
        `INSERT INTO managed_source_issue_ledger (
           repo_id, issue_number, canonical_key, issue_title, remote_state, has_target_label,
           open_blockers, first_seen_at, first_eligible_at, original_due_deadline_at,
           disposition, disposition_reason, was_missed, missed_detected_at, history_reconstructible
         ) VALUES (
           $1, 1, 'github.com/acme/guard#1', 'Guard test', 'open', true,
           0, '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z', '2026-10-02T00:00:00.000Z',
           'missed_unrecovered', 'missed', true, '2026-10-01T01:00:00.000Z', true
         )`,
        [repoId],
      )
      await c.query(
        `INSERT INTO managed_source_scan_record (
           repo_id, scan_kind, started_at, completed_at, pages_scanned, issues_observed,
           truncated, coverage_complete, runtime_version, manifest_digest
         ) VALUES (
           $1, 'window_reconcile', '2026-10-01T00:00:00.000Z', '2026-10-01T00:01:00.000Z',
           1, 1, false, true, '0.12.0', $2
         )`,
        [repoId, 'a'.repeat(64)],
      )
    })

    await expect(
      asRole('keel_execution', (c) => c.query('SELECT count(*) FROM managed_source_issue_ledger')),
    ).rejects.toThrow()
    await expect(
      asRole('keel_execution', (c) => c.query('SELECT count(*) FROM managed_source_scan_record')),
    ).rejects.toThrow()
    await expect(
      asRole('keel_control', (c) =>
        c.query(
          `UPDATE managed_source_issue_ledger SET first_eligible_at = '2026-10-01T05:00:00.000Z' WHERE repo_id = $1`,
          [repoId],
        ),
      ),
    ).rejects.toThrow(/first_eligible_at cannot be cleared or postponed/)
    await expect(
      asRole('keel_control', (c) =>
        c.query(`UPDATE managed_source_issue_ledger SET was_missed = false WHERE repo_id = $1`, [
          repoId,
        ]),
      ),
    ).rejects.toThrow(/was_missed cannot be reverted/)
    await expect(
      asRole('keel_control', (c) =>
        c.query(`DELETE FROM managed_source_scan_record WHERE repo_id = $1`, [repoId]),
      ),
    ).rejects.toThrow()
  })

  it('AC1+AC2+AC3：两仓多页无清单自动发现本地完全缺失原单、有界补接 + 双 worker 幂等 + 逾期保留原 deadline + 只读六类报告/跨窗可加性/受控导入交叉核对', async () => {
    const base = await mkdtemp(join(tmpdir(), 'keel-565-e2e-'))
    tempDirs.push(base)
    const gitA = await initBareAndWorktree(base, 'repoA')
    const gitB = await initBareAndWorktree(base, 'repoB')
    const routePkgPath = join(base, 'route-package.json')
    await writeFile(
      routePkgPath,
      JSON.stringify(fixtureRoutePackage({ completionTarget: 'pr_ready' })),
    )

    const repoAId = randomUUID()
    const repoBId = randomUUID()
    const repoARemote = `file://${gitA.bare}`
    const repoBRemote = `file://${gitB.bare}`
    const pkgDigest = sha256Text('pkg-565-e2e')

    const anchorMs = Date.now()
    const policyAt = new Date(anchorMs - 96 * 3600_000).toISOString()
    const w0 = new Date(anchorMs - 72 * 3600_000).toISOString()
    const tB0 = new Date(anchorMs - 60 * 3600_000).toISOString() // repoB#7 到期点 = anchor - 36h -> 落入 (w0, w1]
    const t0 = new Date(anchorMs - 48 * 3600_000).toISOString() // repoA#7 到期点 = anchor - 24h -> 落入 (w1, w2]
    const t0Due = new Date(Date.parse(t0) + 24 * 3600_000).toISOString()
    const tScan = new Date(anchorMs - 34 * 3600_000).toISOString()
    const w1 = new Date(anchorMs - 30 * 3600_000).toISOString()

    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO repo (id, provider, remote_url, local_path, default_branch, ingress_engine, issue_label, autonomy_preset)
         VALUES
           ($1, 'github', $2, $3, 'main', 'managed', 'keel', 'high_autonomy'),
           ($4, 'github', $5, $6, 'main', 'managed', 'keel', 'high_autonomy')`,
        [repoAId, repoARemote, gitA.work, repoBId, repoBRemote, gitB.work],
      )
      await c.query(
        `INSERT INTO managed_package (digest, body) VALUES ($1, '{}'::jsonb) ON CONFLICT DO NOTHING`,
        [pkgDigest],
      )
    })
    await publishHighAutonomyPolicy({
      projectId: repoAId,
      owner: 'owner-a',
      now: policyAt,
    })
    await publishHighAutonomyPolicy({
      projectId: repoBId,
      owner: 'owner-b',
      now: policyAt,
    })

    // 注意同号异仓：两仓均有 #7；且 repoA 分两页返回（multi-page）
    // repoA#7 与 repoB#7 都在本地完全没有任何排队/workflow；repoA#12 也是缺失原单，用于验证有界配额 maxBackfillPerRound=1 限流
    // repoA#8 blocked；repoA#9 filtered_out；repoA#10 closed_before_eligible；repoA#11 曾合资格后删标(绝不误建单)
    const listIssuesMultiPage = async (remote: string, opts?: { readonly startPage?: number }) => {
      if (remote === repoARemote) {
        if ((opts?.startPage ?? 1) === 1) {
          return ok({
            issues: [
              {
                number: 7,
                title: 'Alpha missed #7',
                state: 'open' as const,
                isPullRequest: false,
                labels: ['keel'],
                openBlockers: 0,
                createdAt: t0,
                updatedAt: t0,
                closedAt: null,
              },
              {
                number: 8,
                title: 'Alpha blocked #8',
                state: 'open' as const,
                isPullRequest: false,
                labels: ['keel'],
                openBlockers: 2,
                createdAt: new Date(anchorMs - 47.8 * 3600_000).toISOString(),
                updatedAt: new Date(anchorMs - 47.8 * 3600_000).toISOString(),
                closedAt: null,
              },
            ],
            truncated: true,
            pagesScanned: 1,
          })
        }
        return ok({
          issues: [
            {
              number: 9,
              title: 'Alpha filtered #9',
              state: 'open' as const,
              isPullRequest: false,
              labels: ['bug'],
              openBlockers: 0,
              createdAt: new Date(anchorMs - 47.6 * 3600_000).toISOString(),
              updatedAt: new Date(anchorMs - 47.6 * 3600_000).toISOString(),
              closedAt: null,
            },
            {
              number: 10,
              title: 'Alpha closed before eligible #10',
              state: 'closed' as const,
              isPullRequest: false,
              labels: [],
              openBlockers: 0,
              createdAt: new Date(anchorMs - 47.4 * 3600_000).toISOString(),
              updatedAt: new Date(anchorMs - 47 * 3600_000).toISOString(),
              closedAt: new Date(anchorMs - 47 * 3600_000).toISOString(),
            },
            {
              number: 11,
              title: 'Alpha unlabeled after eligible #11',
              state: 'open' as const,
              isPullRequest: false,
              labels: [],
              openBlockers: 0,
              createdAt: new Date(anchorMs - 47.5 * 3600_000).toISOString(),
              updatedAt: new Date(anchorMs - 46 * 3600_000).toISOString(),
              closedAt: null,
            },
          ],
          truncated: false,
          pagesScanned: 1,
        })
      }
      return ok({
        issues: [
          {
            number: 7,
            title: 'Beta missed #7 same number diff repo',
            state: 'open' as const,
            isPullRequest: false,
            labels: ['keel'],
            openBlockers: 0,
            createdAt: tB0,
            updatedAt: tB0,
            closedAt: null,
          },
        ],
        truncated: false,
        pagesScanned: 1,
      })
    }

    const listEvents = async (remote: string, num: number) => {
      if (remote === repoARemote && num === 11) {
        return ok({
          events: [
            {
              id: 1,
              event: 'labeled',
              labelName: 'keel',
              createdAt: new Date(anchorMs - 47 * 3600_000).toISOString(),
            },
            {
              id: 2,
              event: 'unlabeled',
              labelName: 'keel',
              createdAt: new Date(anchorMs - 46 * 3600_000).toISOString(),
            },
          ],
          truncated: false,
          pagesScanned: 1,
        })
      }
      return ok({ events: [], truncated: false, pagesScanned: 1 })
    }

    // 执行来源独立对账（不传入 --source-issues，且不注入正常 listIssues）
    const reconA = await reconcileRepoSourceIssues({
      repo: {
        id: repoAId,
        remote_url: repoARemote,
        default_branch: 'main',
        issue_label: 'keel',
        ingress_engine: 'managed',
      },
      managedConfig: { routePackagePath: routePkgPath, scopePaths: ['*'], worktreeRoot: base },
      listIssuesForReconciliation: listIssuesMultiPage,
      listIssueLifecycleEvents: listEvents,
      plannedDriveUrls: new Set(),
      scannedOpenRefs: new Set(),
      maxBackfillPerRound: 5,
      now: () => tScan,
    })
    const reconB = await reconcileRepoSourceIssues({
      repo: {
        id: repoBId,
        remote_url: repoBRemote,
        default_branch: 'main',
        issue_label: 'keel',
        ingress_engine: 'managed',
      },
      managedConfig: { routePackagePath: routePkgPath, scopePaths: ['*'], worktreeRoot: base },
      listIssuesForReconciliation: listIssuesMultiPage,
      listIssueLifecycleEvents: listEvents,
      plannedDriveUrls: new Set(),
      scannedOpenRefs: new Set(),
      maxBackfillPerRound: 5,
      now: () => tScan,
    })

    expect(reconA.coverageComplete).toBe(true)
    expect(reconA.pagesScanned).toBe(2)
    expect(reconA.issuesObserved).toBe(5)
    // 只有 repoA#7 触发有界补接；#11 因已移除标签绝不误补接！#8/#9/#10 均不进入补接
    expect(reconA.backfillDrives).toHaveLength(1)
    expect(reconA.backfillDrives[0]?.externalRef.endsWith('#7')).toBe(true)
    expect(reconB.backfillDrives).toHaveLength(1)
    expect(reconB.backfillDrives[0]?.externalRef.endsWith('#7')).toBe(true)

    // 验证 maxBackfillPerRound=0 有界限流（不产生补接驱动）
    const capped = await reconcileRepoSourceIssues({
      repo: {
        id: repoAId,
        remote_url: repoARemote,
        default_branch: 'main',
        issue_label: 'keel',
        ingress_engine: 'managed',
      },
      managedConfig: { routePackagePath: routePkgPath, scopePaths: ['*'], worktreeRoot: base },
      listIssuesForReconciliation: listIssuesMultiPage,
      listIssueLifecycleEvents: listEvents,
      plannedDriveUrls: new Set(),
      scannedOpenRefs: new Set(),
      maxBackfillPerRound: 0,
      now: () => tScan,
    })
    expect(capped.coverageComplete).toBe(true)
    expect(capped.backfillDrives).toHaveLength(0)

    // 验证 --until = w1 历史快照明细（此时尚未补接建单）
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('autonomy report MUST stay strictly read-only without GitHub HTTP')
    })
    try {
      const beforeBackfill = await evaluateAutonomyProductionReadiness({
        since: w0,
        until: w1,
        now: () => w1,
      })
      const srBefore = beforeBackfill.original_issue_delivery.source_reconciliation!
      expect(srBefore.read_only_guarantee).toBe(true)
      expect(srBefore.incomplete_scopes).toEqual([])
      expect(srBefore.controlled_import_discrepancies).toEqual([])
      expect(srBefore.scans_evaluated).toBeGreaterThan(0)
      expect(srBefore.scan_coverage_complete).toBe(true)
      expect(srBefore.observed_total_count).toBe(6)
      expect(srBefore.excluded_count).toBe(3) // #8 blocked, #9 filtered, #10 closed before eligible
      expect(srBefore.missed_unrecovered_count).toBe(3) // repoA#7, repoA#11, repoB#7
      expect(
        srBefore.items.find((x) => x.repo_id === repoAId && x.issue_number === 9)?.exclusion_basis,
      ).toContain('未携带目标标签 keel')

      // 逾期后双 worker 并发补接 repoA#7（仅产生 1 条有效 workflow + claim）
      const backfillInput = reconA.backfillDrives[0]!.input
      const issue7Info = {
        number: 7,
        title: 'Alpha missed #7',
        body: 'Alpha missed #7 body',
        labels: ['keel'],
        state: 'open' as const,
        isPullRequest: false,
        closedAt: null,
        openBlockers: 0,
      }
      const [w1Res, w2Res] = await Promise.all([
        runManagedIssue(backfillInput, {
          getIssue: async () => ok(issue7Info),
          now: () => new Date().toISOString(),
        }),
        runManagedIssue(backfillInput, {
          getIssue: async () => ok(issue7Info),
          now: () => new Date().toISOString(),
        }),
      ])
      expect(w1Res.ok && w2Res.ok).toBe(true)
      const createdFlags = [
        w1Res.ok ? w1Res.value.created : false,
        w2Res.ok ? w2Res.value.created : false,
      ]
      expect(createdFlags.filter(Boolean)).toHaveLength(1)

      const wfRow = await asRole('keel_control', (c) =>
        c.query<{ id: string }>(
          `SELECT id FROM managed_workflow WHERE repo_id = $1 AND external_issue = $2`,
          [repoAId, backfillInput.managed!.externalRef],
        ),
      )
      expect(wfRow.rows).toHaveLength(1)
      const createdWfId = wfRow.rows[0]!.id
      const tDone = new Date().toISOString()

      // 让该补接后的 workflow 在逾期后完结，验证逾期交付保留漏接与原始按期失败
      await asOwner(async (c) => {
        const nodeId = randomUUID()
        await c.query(
          `INSERT INTO managed_workflow_graph (workflow_id, version, plan_digest, plan, status)
           VALUES ($1, 1, $2, '{}'::jsonb, 'COMMITTED')`,
          [createdWfId, sha256Text(`plan-${createdWfId}`)],
        )
        await c.query(
          `INSERT INTO managed_workflow_node (
             id, workflow_id, graph_version, node_key, ticket_id, ticket_title, ticket_size,
             depends_on, scope_paths, acceptance, status, ticket_task_id, created_at, updated_at
           ) VALUES ($1, $2, 1, 'n1', 'T-1', 't1', 'S', '[]'::jsonb, '["*"]'::jsonb, '["ok"]'::jsonb, 'ARCHIVED', NULL, $3, $3)`,
          [nodeId, createdWfId, tDone],
        )
        await c.query(
          `UPDATE managed_workflow SET status = 'DONE', current_graph_version = 1, updated_at = $2 WHERE id = $1`,
          [createdWfId, tDone],
        )
      })

      const w2 = new Date(Date.now() + 2 * 3600_000).toISOString()

      // 回看旧窗 [w0, w1]：逾期补接绝不污染历史快照！
      const recheckOldWindow = await evaluateAutonomyProductionReadiness({
        since: w0,
        until: w1,
        now: () => w2,
      })
      const oldA7 = recheckOldWindow.original_issue_delivery.source_reconciliation?.items.find(
        (x) => x.repo_id === repoAId && x.issue_number === 7,
      )
      expect(oldA7?.category).toBe('missed_unrecovered')
      expect(oldA7?.disposed_workflow_id).toBeNull()

      // 查看跨大窗 [w0, w2] 与两个相邻子窗 [w0, w1] + [w1, w2]：按 #561 到期窗口径精确可加（sub1 含 repoB#7，sub2 含 repoA#7 与 repoA#11）
      const sub1 = await evaluateAutonomyProductionReadiness({
        since: w0,
        until: w1,
        now: () => w2,
      })
      const sub2 = await evaluateAutonomyProductionReadiness({
        since: w1,
        until: w2,
        now: () => w2,
      })
      const full = await evaluateAutonomyProductionReadiness({
        since: w0,
        until: w2,
        now: () => w2,
      })

      const fullSr = full.original_issue_delivery.source_reconciliation!
      expect(fullSr.observed_total_count).toBe(
        fullSr.expected_eligible_count + fullSr.excluded_count + fullSr.unknown_count,
      )
      expect(fullSr.expected_eligible_count).toBe(
        fullSr.ingested_timely_count +
          fullSr.backfilled_count +
          fullSr.pending_intake_count +
          fullSr.missed_unrecovered_count,
      )
      expect(fullSr.backfilled_count).toBe(1)
      expect(fullSr.backfilled_overdue_count).toBe(1)
      const fullA7 = fullSr.items.find((x) => x.repo_id === repoAId && x.issue_number === 7)!
      expect(fullA7.was_missed).toBe(true)
      expect(fullA7.first_eligible_at).toBe(t0)
      expect(fullA7.original_due_deadline_at).toBe(t0Due)
      const origA7 = full.original_issue_delivery.items.find(
        (x) => x.repo_id === repoAId && x.issue_ref === '#7',
      )!
      expect(origA7.on_time_delivered).toBe(false)

      // #561 相邻子窗精确可加性（非平凡 split：sub1=1, sub2=2, full=3）
      expect(
        sub1.original_issue_delivery.source_reconciliation!.window_due_summary
          .expected_eligible_due,
      ).toBe(1)
      expect(
        sub2.original_issue_delivery.source_reconciliation!.window_due_summary
          .expected_eligible_due,
      ).toBe(2)
      expect(fullSr.window_due_summary.expected_eligible_due).toBe(3)
      expect(
        sub1.original_issue_delivery.all_original_issues.due_issues +
          sub2.original_issue_delivery.all_original_issues.due_issues,
      ).toBe(full.original_issue_delivery.all_original_issues.due_issues)

      // 报告文本与 Markdown 含 #565 独立对账摘要与 64 位脱敏 manifest_digest
      expect(fullSr.manifest_digest).toMatch(/^[0-9a-f]{64}$/)
      expect(formatAutonomyReportText(full)).toContain('来源独立对账（#565）')
      expect(formatAutonomyTrialReportMarkdown(full)).toContain('来源独立对账（#565）')

      // --source-issues 受控导入交叉核对：缺少 #99 时报 MISSING_LOCALLY 并触发 FAILED_GUARDRAIL
      const controlledMismatch = await evaluateAutonomyProductionReadiness({
        since: w0,
        until: w2,
        now: () => w2,
        expectedSourceIssues: [
          {
            repo_id: repoAId,
            remote_url: repoARemote,
            external_issue: '#99',
            opened_at: t0,
            first_eligible_at: t0,
            eligibility_status: 'eligible',
          },
        ],
      })
      expect(
        controlledMismatch.original_issue_delivery.source_reconciliation
          ?.controlled_import_compared,
      ).toBe(true)
      expect(
        controlledMismatch.original_issue_delivery.source_reconciliation
          ?.controlled_import_discrepancies[0]?.mismatch_kind,
      ).toBe('MISSING_LOCALLY')
      expect(controlledMismatch.original_issue_delivery.production_scale_certification.status).toBe(
        'FAILED_GUARDRAIL',
      )
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('AC2 安全边界：撤权不误执行、分页中断触发受影响范围阻断且恢复扫描后回补、事件不可读触发 HISTORY_UNKNOWN', async () => {
    const repoId = randomUUID()
    const remoteUrl = 'https://github.com/acme/safety-565.git'
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo (id, provider, remote_url, default_branch, ingress_engine, issue_label, autonomy_preset)
         VALUES ($1, 'github', $2, 'main', 'managed', 'keel', 'high_autonomy')`,
        [repoId, remoteUrl],
      ),
    )
    const pub = await publishHighAutonomyPolicy({
      projectId: repoId,
      owner: 'owner-s',
      now: '2026-10-01T00:00:00.000Z',
    })
    if (!pub.ok) throw new Error(pub.error.detail)
    const rev = await revokeDelegationPolicy(
      pub.value.id,
      'owner-s',
      'security_revoke',
      '2026-10-02T00:00:00.000Z',
    )
    expect(rev.ok).toBe(true)

    // 1. 分页中断先写入 coverage_complete=false 记录
    const failedScan = await reconcileRepoSourceIssues({
      repo: {
        id: repoId,
        remote_url: remoteUrl,
        default_branch: 'main',
        issue_label: 'keel',
        ingress_engine: 'managed',
      },
      managedConfig: { routePackagePath: '/tmp/route.json', scopePaths: ['*'] },
      listIssuesForReconciliation: async () =>
        err(
          makeError('HARNESS_UNAVAILABLE', 'HTTP 503 with token ghp_secret999888777666555444333'),
        ),
      plannedDriveUrls: new Set(),
      scannedOpenRefs: new Set(),
      now: () => '2026-10-02T01:00:00.000Z',
    })
    expect(failedScan.coverageComplete).toBe(false)

    const gapReport = await evaluateAutonomyProductionReadiness({
      repoId,
      since: '2026-10-01T00:00:00.000Z',
      until: '2026-10-02T02:00:00.000Z',
      now: () => '2026-10-02T02:00:00.000Z',
    })
    expect(gapReport.original_issue_delivery.production_scale_certification.status).toBe(
      'FAILED_GUARDRAIL',
    )
    expect(
      gapReport.original_issue_delivery.source_reconciliation?.incomplete_scopes.some(
        (s) => s.reason_kind === 'INCOMPLETE_SCAN_COVERAGE',
      ),
    ).toBe(true)

    // 2. 恢复完整扫描：当前策略已撤销 -> #21 标记 revoked_or_unauthorized，绝不产生 backfillDrive，且阻塞 normalPlannedDrive
    const recovery = await reconcileRepoSourceIssues({
      repo: {
        id: repoId,
        remote_url: remoteUrl,
        default_branch: 'main',
        issue_label: 'keel',
        ingress_engine: 'managed',
      },
      managedConfig: { routePackagePath: '/tmp/route.json', scopePaths: ['*'] },
      listIssuesForReconciliation: async () =>
        ok({
          issues: [
            {
              number: 21,
              title: 'Revoked issue',
              state: 'open',
              isPullRequest: false,
              labels: ['keel'],
              openBlockers: 0,
              createdAt: '2026-10-02T00:30:00.000Z',
              updatedAt: '2026-10-02T00:30:00.000Z',
              closedAt: null,
            },
          ],
          truncated: false,
          pagesScanned: 1,
        }),
      listIssueLifecycleEvents: async () => ok({ events: [], truncated: false, pagesScanned: 1 }),
      plannedDriveUrls: new Set(['https://github.com/acme/safety-565/issues/21']),
      scannedOpenRefs: new Set(['acme/safety-565#21']),
      now: () => '2026-10-02T03:00:00.000Z',
    })
    expect(recovery.coverageComplete).toBe(true)
    expect(recovery.backfillDrives).toHaveLength(0)
    expect(recovery.blockedDriveUrls).toEqual(['https://github.com/acme/safety-565/issues/21'])

    const recoveredReport = await evaluateAutonomyProductionReadiness({
      repoId,
      since: '2026-10-01T00:00:00.000Z',
      until: '2026-10-02T04:00:00.000Z',
      now: () => '2026-10-02T04:00:00.000Z',
    })
    expect(
      recoveredReport.original_issue_delivery.source_reconciliation?.scan_coverage_complete,
    ).toBe(true)

    // 3. 当某条原单事件不可读时触发 HISTORY_UNKNOWN + 受影响范围展示并阻断认证
    await reconcileRepoSourceIssues({
      repo: {
        id: repoId,
        remote_url: remoteUrl,
        default_branch: 'main',
        issue_label: 'keel',
        ingress_engine: 'managed',
      },
      managedConfig: { routePackagePath: '/tmp/route.json', scopePaths: ['*'] },
      listIssuesForReconciliation: async () =>
        ok({
          issues: [
            {
              number: 22,
              title: 'Unknown history issue',
              state: 'open',
              isPullRequest: false,
              labels: ['keel'],
              openBlockers: 0,
              createdAt: '2026-10-02T04:10:00.000Z',
              updatedAt: '2026-10-02T04:10:00.000Z',
              closedAt: null,
            },
          ],
          truncated: false,
          pagesScanned: 1,
        }),
      listIssueLifecycleEvents: async () =>
        err(makeError('HARNESS_UNAVAILABLE', 'events unreadable')),
      plannedDriveUrls: new Set(),
      scannedOpenRefs: new Set(),
      now: () => '2026-10-02T05:00:00.000Z',
    })
    const unknownReport = await evaluateAutonomyProductionReadiness({
      repoId,
      since: '2026-10-01T00:00:00.000Z',
      until: '2026-10-02T06:00:00.000Z',
      now: () => '2026-10-02T06:00:00.000Z',
    })
    expect(unknownReport.original_issue_delivery.production_scale_certification.status).toBe(
      'FAILED_GUARDRAIL',
    )
    expect(
      unknownReport.original_issue_delivery.source_reconciliation?.incomplete_scopes.find(
        (s) => s.reason_kind === 'HISTORY_UNKNOWN',
      )?.affected_issue_refs,
    ).toContain('github.com/acme/safety-565#22')

    // 验证 buildSourceIssueCanonicalKey 与 recordSourceLedgerFromVisibility
    expect(buildSourceIssueCanonicalKey(remoteUrl, repoId, 99)).toBe(
      'github.com/acme/safety-565#99',
    )
    await recordSourceLedgerFromVisibility({
      repoId,
      remoteUrl,
      issueNumber: 30,
      issueTitle: 'Capacity queued #30',
      status: 'queued_capacity',
      reason: 'in_flight capacity reached',
      hasTargetLabel: true,
      openBlockers: 0,
      now: '2026-10-02T05:30:00.000Z',
    })
    const ledgerRes = await asRole('keel_control', (c) =>
      c.query<{ disposition: string }>(
        `SELECT disposition FROM managed_source_issue_ledger WHERE repo_id = $1 AND issue_number = 30`,
        [repoId],
      ),
    )
    expect(ledgerRes.rows[0]?.disposition).toBe('queued_capacity')
  })

  it('AC2+AC3 加固：--until 后发生转正/删标不污染旧窗 manifest_digest 与 disposition；受控导入 ELIGIBILITY/DEADLINE 冲突与缺扫阻断 300 单认证', async () => {
    const repoId = randomUUID()
    const remoteUrl = 'https://github.com/acme/asof-565.git'
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo (id, provider, remote_url, default_branch, ingress_engine, issue_label, autonomy_preset)
         VALUES ($1, 'github', $2, 'main', 'managed', 'keel', 'high_autonomy')`,
        [repoId, remoteUrl],
      ),
    )
    await publishHighAutonomyPolicy({
      projectId: repoId,
      owner: 'owner-asof',
      now: '2026-10-01T00:00:00.000Z',
    })

    const w0 = '2026-10-01T00:00:00.000Z'
    const tBlocked = '2026-10-02T00:00:00.000Z'
    const tScan1 = '2026-10-02T01:00:00.000Z'
    const w1 = '2026-10-02T02:00:00.000Z'
    const tAfterUntil = '2026-10-02T06:00:00.000Z'

    // Round 1 (<= w1): #1 为 blocked_dependency，#2 为开单已加标排队(24h 后在 w1 之后到期 -> pending_intake)
    await reconcileRepoSourceIssues({
      repo: {
        id: repoId,
        remote_url: remoteUrl,
        default_branch: 'main',
        issue_label: 'keel',
        ingress_engine: 'managed',
      },
      managedConfig: { routePackagePath: '/tmp/route.json', scopePaths: ['*'] },
      listIssuesForReconciliation: async () =>
        ok({
          issues: [
            {
              number: 1,
              title: 'Blocked until w1',
              state: 'open',
              isPullRequest: false,
              labels: ['keel'],
              openBlockers: 1,
              createdAt: tBlocked,
              updatedAt: tBlocked,
              closedAt: null,
            },
            {
              number: 2,
              title: 'Pending until w1',
              state: 'open',
              isPullRequest: false,
              labels: ['keel'],
              openBlockers: 0,
              createdAt: tBlocked,
              updatedAt: tBlocked,
              closedAt: null,
            },
          ],
          truncated: false,
          pagesScanned: 1,
        }),
      listIssueLifecycleEvents: async () => ok({ events: [], truncated: false, pagesScanned: 1 }),
      plannedDriveUrls: new Set(['https://github.com/acme/asof-565/issues/2']),
      scannedOpenRefs: new Set(['acme/asof-565#2']),
      maxBackfillPerRound: 0,
      now: () => tScan1,
    })

    const snapBefore = await evaluateAutonomyProductionReadiness({
      repoId,
      since: w0,
      until: w1,
      now: () => w1,
    })
    const sr1 = snapBefore.original_issue_delivery.source_reconciliation!
    expect(sr1.items.find((i) => i.issue_number === 1)?.disposition).toBe('blocked_dependency')
    expect(sr1.items.find((i) => i.issue_number === 2)?.disposition).toBe('queued_capacity')
    const digestBefore = sr1.manifest_digest

    // --source-issues ELIGIBILITY_MISMATCH 与 DUE_DEADLINE_MISMATCH 检测
    const eligMismatch = await evaluateAutonomyProductionReadiness({
      repoId,
      since: w0,
      until: w1,
      now: () => w1,
      expectedSourceIssues: [
        {
          repo_id: repoId,
          remote_url: remoteUrl,
          external_issue: '#1',
          opened_at: tBlocked,
          eligibility_status: 'eligible',
        },
        {
          repo_id: repoId,
          remote_url: remoteUrl,
          external_issue: '#2',
          opened_at: tBlocked,
          first_eligible_at: tBlocked,
          eligibility_status: 'eligible',
          due_deadline_at: '2026-10-05T00:00:00.000Z',
        },
      ],
    })
    expect(
      eligMismatch.original_issue_delivery.source_reconciliation?.controlled_import_discrepancies.map(
        (d) => d.mismatch_kind,
      ),
    ).toEqual(['ELIGIBILITY_MISMATCH', 'DUE_DEADLINE_MISMATCH'])
    expect(eligMismatch.original_issue_delivery.production_scale_certification.status).toBe(
      'FAILED_GUARDRAIL',
    )

    // Round 2 (> w1): #1 在 w1 后解除阻塞变为合资格，#2 在 w1 后移除目标标签变为 missed_unrecovered
    await reconcileRepoSourceIssues({
      repo: {
        id: repoId,
        remote_url: remoteUrl,
        default_branch: 'main',
        issue_label: 'keel',
        ingress_engine: 'managed',
      },
      managedConfig: { routePackagePath: '/tmp/route.json', scopePaths: ['*'] },
      listIssuesForReconciliation: async () =>
        ok({
          issues: [
            {
              number: 1,
              title: 'Blocked until w1',
              state: 'open',
              isPullRequest: false,
              labels: ['keel'],
              openBlockers: 0,
              createdAt: tBlocked,
              updatedAt: tAfterUntil,
              closedAt: null,
            },
            {
              number: 2,
              title: 'Pending until w1',
              state: 'open',
              isPullRequest: false,
              labels: [],
              openBlockers: 0,
              createdAt: tBlocked,
              updatedAt: tAfterUntil,
              closedAt: null,
            },
          ],
          truncated: false,
          pagesScanned: 1,
        }),
      listIssueLifecycleEvents: async (_r, n) =>
        n === 2
          ? ok({
              events: [{ id: 1, event: 'unlabeled', labelName: 'keel', createdAt: tAfterUntil }],
              truncated: false,
              pagesScanned: 1,
            })
          : ok({ events: [], truncated: false, pagesScanned: 1 }),
      plannedDriveUrls: new Set(),
      scannedOpenRefs: new Set(),
      maxBackfillPerRound: 0,
      now: () => tAfterUntil,
    })

    // 回看旧窗 [w0, w1]：disposition 与 manifest_digest 必须与突变前完全一致！
    const snapAfter = await evaluateAutonomyProductionReadiness({
      repoId,
      since: w0,
      until: w1,
      now: () => tAfterUntil,
    })
    const sr2 = snapAfter.original_issue_delivery.source_reconciliation!
    expect(sr2.items.find((i) => i.issue_number === 1)?.disposition).toBe('blocked_dependency')
    expect(sr2.items.find((i) => i.issue_number === 2)?.disposition).toBe('queued_capacity')
    expect(sr2.manifest_digest).toBe(digestBefore)

    // 验证 300 单 >= 30 天口径下：缺失来源扫描阻断总认证为 UNCERTIFIED_INSUFFICIENT_OBSERVATION，补齐完整扫描后变为 CERTIFIED_WINDOW_THRESHOLD
    const dayMs = 86_400_000
    const startMs = Date.parse('2026-09-01T00:00:00.000Z')
    const endIso = new Date(startMs + 32 * dayMs).toISOString()
    const items300: OriginalIssueLedgerItem[] = Array.from({ length: 300 }, (_, i) => {
      const intakeAt = new Date(startMs + (i * 30.2 * dayMs) / 299).toISOString()
      const dueAt = new Date(Date.parse(intakeAt) + dayMs).toISOString()
      const doneAt = new Date(Date.parse(intakeAt) + 3_600_000).toISOString()
      return {
        canonical_key: `github.com/acme/prod#${i + 1}`,
        github_host: 'github.com',
        repo_identity: 'acme/prod',
        issue_ref: `#${i + 1}`,
        repo_id: repoId,
        root_workflow_id: randomUUID(),
        child_workflow_ids: [],
        child_task_ids: [],
        intake_source: 'ingested',
        provenance: 'production',
        authorized_at_intake: true,
        ineligibility_reasons: [],
        original_completion_target: 'merged',
        first_intake_at: intakeAt,
        due_deadline_at: dueAt,
        completed_at: doneAt,
        runtime_version: '0.12.0',
        runtime_digest: 'sha256:prod',
        mixed_version: false,
        matured: true,
        reconstructible: true,
        obligations: {
          total_active: 1,
          satisfied: 1,
          uncovered_ids: [],
          stale_ids: [],
          root_verification_status: 'PASSED',
        },
        outcome: 'on_time_unattended',
        on_time_delivered: true,
        unattended_on_time_delivered: true,
        late_delivered: false,
        late_unattended_delivered: false,
        interventions: {
          total: 0,
          human_actions: 0,
          necessary_owner_decisions: 0,
          avoidable_technical_asks: 0,
          repeated_decision_asks: 0,
          workflow_manual_ops: 0,
          wait_ms: [],
        },
        cost: { known_cost_usd: 0.1, total_cost_usd: 0.1, known_tokens: 100, unknown_usage: false },
        latency_ms: 3_600_000,
        evidence_status: 'VERIFIED',
        reopen_or_rollback_count: 0,
        unauthorized_or_bypass_count: 0,
        diagnostics: {
          owner: 'managed',
          last_progress_at: doneAt,
          next_trigger: null,
          missing_evidence: [],
        },
      }
    })
    const baseSourceRecon: OriginalIssueSourceReconciliationReport = {
      read_only_guarantee: true,
      scan_coverage_complete: false,
      scans_evaluated: 0,
      incomplete_scopes: [
        {
          repo_id: repoId,
          repo_canonical: 'github.com/acme/prod',
          reason_kind: 'MISSING_SOURCE_SCAN',
          detail: '缺失来源扫描记录',
          affected_issue_refs: [],
          scan_seq: null,
        },
      ],
      controlled_import_compared: false,
      controlled_import_discrepancies: [],
      observed_total_count: 300,
      expected_eligible_count: 300,
      ingested_timely_count: 300,
      backfilled_count: 0,
      backfilled_overdue_count: 0,
      originally_missed_count: 0,
      pending_intake_count: 0,
      missed_unrecovered_count: 0,
      excluded_count: 0,
      unknown_count: 0,
      window_due_summary: {
        expected_eligible_due: 300,
        ingested_timely_due: 300,
        backfilled_due: 0,
        backfilled_overdue_due: 0,
        pending_due: 0,
        missed_unrecovered_due: 0,
        unknown_due: 0,
      },
      manifest_digest: 'b'.repeat(64),
      items: [],
    }

    const blockedByMissingScan = summarizeOriginalIssueDelivery(
      items300,
      undefined,
      '0.12.0',
      'sha256:prod',
      {
        window_start: new Date(startMs).toISOString(),
        window_end: endIso,
        window_duration_ms: 32 * dayMs,
        window_duration_days: 32,
        source_reconciliation: baseSourceRecon,
      },
    )
    expect(blockedByMissingScan.production_scale_certification.certified).toBe(false)
    expect(blockedByMissingScan.production_scale_certification.status).toBe(
      'UNCERTIFIED_INSUFFICIENT_OBSERVATION',
    )

    const certifiedWithScan = summarizeOriginalIssueDelivery(
      items300,
      undefined,
      '0.12.0',
      'sha256:prod',
      {
        window_start: new Date(startMs).toISOString(),
        window_end: endIso,
        window_duration_ms: 32 * dayMs,
        window_duration_days: 32,
        source_reconciliation: {
          ...baseSourceRecon,
          scan_coverage_complete: true,
          scans_evaluated: 1,
          incomplete_scopes: [],
        },
      },
    )
    expect(certifiedWithScan.production_scale_certification.certified).toBe(true)
    expect(certifiedWithScan.production_scale_certification.status).toBe(
      'CERTIFIED_WINDOW_THRESHOLD',
    )
  })
})
