import type { PoolClient } from 'pg'
import { afterEach, expect, it, vi } from 'vitest'
import { ok } from '../../contracts/errors.js'
import * as db from '../../fact/db.js'
import * as gitProof from '../../fact/git-merge-proof.js'
import * as adaptive from './adaptive-rescue-store.js'
import {
  DEFAULT_NON_BUSINESS_COOLDOWN_MS,
  type NonBusinessExitMetadata,
} from './escalation-policy.js'
import * as scanner from './supervisor-scanner.js'
import * as systemic from './systemic-healing-store.js'
import { tickTianwenSupervisor } from './tianwen-supervisor.js'

afterEach(() => vi.restoreAllMocks())

it('#594 复查发现新冷却时完整 tick 不登记诊断，到期按当前原因推进冷却', async () => {
  const taskId = 'synthetic-current-cooldown'
  const beforeDue = '2026-12-15T11:59:59.999Z'
  const due = '2026-12-15T12:00:00.000Z'
  const original: NonBusinessExitMetadata = {
    attribution: 'no_feasible_path',
    code: 'HEAD_DRIFT_LIMIT',
    reason: '旧扫描已记录终止依据',
    retry_condition: 'remote_branch_stabilized_after_cooldown',
    next_retry_at: null,
    cooldown_attempts: 0,
    exited_at: '2026-12-15T11:40:00.000Z',
  }
  const current: NonBusinessExitMetadata = {
    ...original,
    attribution: 'transient_resource_unavailable',
    reason: '新证据要求等待下一次对账',
    next_retry_at: due,
    exited_at: '2026-12-15T11:58:00.000Z',
  }
  const facts = (exit: NonBusinessExitMetadata) => ({ supervision: { non_business_exit: exit } })
  let locked = {
    id: taskId,
    repo_id: 'synthetic-repo',
    status: 'PAUSED' as const,
    current_stage: 'land',
    control_generation: 3,
    pending_decision_id: null,
    pending_decision_revision: null,
    lease_token: null,
    lease_until: null,
    last_error: 'HEAD_DRIFT_LIMIT: 固定错误摘要',
    handoff: facts(original),
  }
  let clock = beforeDue
  let taskLocks = 0
  const writes: string[] = []
  const c = {
    async query(sql: string, args: unknown[]) {
      if (sql.includes('SELECT w.id AS workflow_id')) return { rows: [] }
      if (sql.includes('FROM managed_ticket_task WHERE id=$1 FOR UPDATE SKIP LOCKED')) {
        expect(args).toEqual([taskId])
        taskLocks += 1
        return { rows: [structuredClone(locked)] }
      }
      if (sql.includes('SELECT type, payload FROM managed_ticket_event')) return { rows: [] }
      if (sql.startsWith('UPDATE managed_ticket_task') && sql.includes('handoff=$3::jsonb')) {
        expect(args[0]).toBe(taskId)
        expect(args[3]).toBe(due)
        writes.push(sql)
        locked = {
          ...locked,
          control_generation: Number(args[1]),
          handoff: JSON.parse(String(args[2])),
        }
        return { rowCount: 1 }
      }
      throw new Error(`隔离冷却夹具收到未预期 SQL：${sql}`)
    },
  } as unknown as PoolClient
  vi.spyOn(db, 'asRole').mockImplementation(async (role, run) => {
    expect(role).toBe('keel_control')
    return run(c)
  })
  vi.spyOn(systemic, 'reconcileSystemicIncidents').mockResolvedValue(null)
  vi.spyOn(adaptive, 'reconcileReplanAndAdaptiveWaits').mockResolvedValue(null)
  vi.spyOn(adaptive, 'reconcileProactiveHotspotCoordination').mockResolvedValue(null)
  const diagnosisPrep = vi
    .spyOn(adaptive, 'computeRichProgressSnapshotInTx')
    .mockRejectedValue(new Error('冷却未到期，不应进入普通诊断准备'))
  vi.spyOn(gitProof, 'probeGitMergeProofCapability').mockResolvedValue({
    ready: false,
    gitBin: 'synthetic',
    resolvedPath: null,
    versionText: null,
    version: null,
    mergeTreeWriteTreeSupported: false,
    isolatedOrtSupported: false,
    preferredMethod: null,
    minimumRequiredVersion: 'synthetic',
    fingerprint: 'fixture-identity',
    probedAt: beforeDue,
    detail: '隔离冷却夹具不调用 Git 或外部服务',
  })
  let scanCount = 0
  const select = vi.spyOn(scanner, 'selectAnomalyCandidates').mockImplementation(async () => {
    const snapshot = structuredClone(locked)
    if (scanCount++ === 0) locked = { ...locked, handoff: facts(current) }
    return {
      candidates: [
        {
          task: snapshot as scanner.CandidateTaskRow,
          anomaly: 'stalled_paused',
          assessment: null,
          liveness: {
            status: 'PAUSED',
            liveness_state: 'anomalous',
            owner: 'tianwen_supervisor',
            waiting_reason: '夹具扫描时可处理',
            last_meaningful_progress_at: null,
            last_heartbeat_at: null,
            deadline_at: null,
            next_eligible_action: 'reconcile_non_business_cooldown',
            next_eligible_at: clock,
            anomaly: 'stalled_paused',
          },
        },
      ],
      scanStats: {
        pageSize: 20,
        scannedRows: 1,
        eligibleCandidates: 1,
        wrappedAround: false,
        nextCursor: null,
      },
    }
  })
  const decide = vi.fn(async (): Promise<never> => {
    throw new Error('该夹具的实际对账路径不需要模型')
  })
  const tick = () =>
    tickTianwenSupervisor({ now: () => clock, decide, runtimeVersion: 'synthetic' }, { taskId })

  expect(await tick()).toEqual(ok(null))
  expect(taskLocks).toBe(2)
  expect(select).toHaveBeenCalledOnce()
  expect(diagnosisPrep).not.toHaveBeenCalled()
  expect(decide).not.toHaveBeenCalled()
  expect(writes).toEqual([])
  expect(locked).toMatchObject({
    status: 'PAUSED',
    control_generation: 3,
    pending_decision_id: null,
    lease_token: null,
    handoff: facts(current),
  })

  clock = due
  expect(await tick()).toMatchObject(
    ok({
      taskId,
      action: 'non_business_cooldown_extend',
      status: 'PAUSED',
    }),
  )
  expect(writes).toHaveLength(1)
  expect(decide).not.toHaveBeenCalled()
  expect(locked).toMatchObject({
    status: 'PAUSED',
    control_generation: 4,
    pending_decision_id: null,
    lease_token: null,
    handoff: facts({
      ...current,
      cooldown_attempts: 1,
      next_retry_at: new Date(Date.parse(due) + DEFAULT_NON_BUSINESS_COOLDOWN_MS).toISOString(),
    }),
  })
})
