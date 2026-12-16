/**
 * #589 持久化消费回归：真实测试 PG/Git，不用注入事件桩代替 ManagedCiReworkRequested。
 * 此文件需要仓库默认 Vitest 的独立 worker 测试库；不可用时不能充当纯逻辑通过。
 */
import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import { expect, it } from 'vitest'
import {
  parseDatabaseName,
  quotePgIdentifier,
  RUN_PID_ENV,
  withDatabaseName,
  workerDatabaseUrl,
} from '../../vitest.db.js'
import { closePool } from '../fact/db.js'
import { runControlledMigrations } from '../fact/db-migrate.js'
import { verifyCheckFaultReplay } from './check-fault-replay.js'
import { runDeterministicAcceptanceScenario } from './deterministic-scenarios.js'

type ReplaySeed = 'seed-a' | 'seed-b'

function requiredWorkerDatabase() {
  const base = process.env.KEEL_TEST_BASE_DATABASE_URL
  const current = process.env.KEEL_DATABASE_URL
  const slot = process.env.VITEST_POOL_ID
  const runPid = process.env[RUN_PID_ENV]
  if (!base || !current || !slot || !runPid || current !== workerDatabaseUrl(base, slot, runPid)) {
    throw new Error('必须显式绑定当前 Vitest worker 的测试库，不能回退到模板或宿主库')
  }
  const url = new URL(current)
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('回放测试的数据来源必须是本机隔离服务')
  }
  return { current, socket: url.searchParams.has('host') }
}

async function runSeedInDisposableDatabase(
  client: Client,
  worker: string,
  seed: ReplaySeed,
  variant?: 'synthetic_owner_choice',
) {
  const database = `keel_replay_${randomUUID().replaceAll('-', '')}`
  const identifier = quotePgIdentifier(database)
  const url = withDatabaseName(worker, database)
  // worker 会跨测试文件复用。每个 seed 独立迁移空库，不清空其他测试的鉴权、任务或 outbox 状态。
  await client.query(`CREATE DATABASE ${identifier} WITH TEMPLATE template0`)
  try {
    await runControlledMigrations({
      args: ['up'],
      allowEmptyInit: true,
      env: { ...process.env, KEEL_DATABASE_URL: url },
    })
    await closePool()
    process.env.KEEL_DATABASE_URL = url
    return await runDeterministicAcceptanceScenario(
      'required_checks_recovery',
      undefined,
      seed,
      variant,
    )
  } finally {
    try {
      await closePool()
    } finally {
      process.env.KEEL_DATABASE_URL = worker
      await client.query(`DROP DATABASE ${identifier} WITH (FORCE)`)
    }
  }
}

it('#589 PG/Git 两组种子改变实际失败顺序、落库消费与终态', async () => {
  const worker = requiredWorkerDatabase()
  const client = new Client({ connectionString: worker.current })
  await client.connect()
  const readWorkerOutbox = () =>
    client.query<{ id: string; status: string }>(
      'SELECT id, status FROM managed_action_outbox ORDER BY id',
    )
  let a: Awaited<ReturnType<typeof runSeedInDisposableDatabase>>
  let b: Awaited<ReturnType<typeof runSeedInDisposableDatabase>>
  try {
    const { rows } = await client.query<{ db: string; unix: boolean }>(
      'SELECT current_database() AS db, inet_server_addr() IS NULL AS unix',
    )
    if (rows[0]?.db !== parseDatabaseName(worker.current) || (worker.socket && !rows[0].unix)) {
      throw new Error('回放测试拒绝对未核实的数据库执行准备工作')
    }
    const workerOutbox = (await readWorkerOutbox()).rows
    // Route 包使用场景内合成定义。本用例不证明部署包来源或正式发布制品。
    a = await runSeedInDisposableDatabase(client, worker.current, 'seed-a')
    b = await runSeedInDisposableDatabase(client, worker.current, 'seed-b')
    expect((await readWorkerOutbox()).rows).toEqual(workerOutbox)
  } finally {
    await client.end()
  }
  expect(a.status).toBe('PASSED')
  expect(b.status).toBe('PASSED')
  expect(verifyCheckFaultReplay('seed-a', a.check_fault_replay, a.evidence_refs)).toBe(true)
  expect(verifyCheckFaultReplay('seed-b', b.check_fault_replay, b.evidence_refs)).toBe(true)
  expect(a.check_fault_replay?.prelude.injected.map(({ id }) => id)).toEqual([
    'fault-pr-comment-truncation',
    'check-not-triggered',
  ])
  expect(b.check_fault_replay?.prelude.injected.map(({ id }) => id)).toEqual([
    'check-not-triggered',
    'fault-pr-comment-truncation',
  ])
  expect(a.check_fault_replay?.prelude.consumed.map(({ event }) => event)).toEqual([
    'ManagedPrReviewObservationDegraded',
    'ManagedCheckAutoReobserved',
  ])
  expect(b.check_fault_replay?.prelude.consumed.map(({ event }) => event)).toEqual([
    'ManagedCheckAutoReobserved',
    'ManagedPrReviewObservationDegraded',
  ])
  for (const outcome of [a, b]) {
    expect(outcome.check_fault_replay?.owner_choice).toBeUndefined()
    expect(outcome.cohort_sample_outcomes).toEqual([
      expect.objectContaining({
        group: 'solvable_unattended',
        on_time_delivered: true,
        unattended_on_time_delivered: true,
        human_interventions: 0,
      }),
    ])
    const gate = outcome.check_fault_replay?.prelude.bound_review
    expect(gate?.refused_before_complete_observation).toBe(true)
    expect(outcome.evidence_refs).toContain(`reviewed-head:${gate?.head_sha}`)
    const hotspot = outcome.check_fault_replay?.hotspot_wait
    expect(hotspot).toMatchObject({ id: 'fault-hotspot-wait', holder_terminal: 'CANCELLED' })
    expect(hotspot?.logical_wait_ms).toBeGreaterThanOrEqual(15 * 60_000)
    expect(outcome.evidence_refs).toContain(
      `hotspot-recovered:${hotspot?.holder_task_id}:${hotspot?.wake_seq}`,
    )
    const supplement = outcome.check_fault_replay?.late_supplement
    expect(supplement).toMatchObject({
      id: 'fault-trusted-supplement-late',
      comment_id: 2001,
      checked_head: gate?.head_sha,
    })
    expect(supplement?.previous_head).not.toBe(supplement?.checked_head)
    expect(outcome.evidence_refs).toContain(`merged-artifact:${supplement?.merged_artifact_digest}`)
    const root = outcome.check_fault_replay?.root_lease
    expect(root).toMatchObject({
      old_verifier_result: 'CONFLICT',
      old_success_records: 0,
      successor_success_records: 1,
    })
    expect(root?.successor_commit).toBe(root?.injected_old_commit)
    expect(outcome.evidence_refs).toContain(`root-verified:${root?.successor_commit}`)
    expect(outcome.duplicate_actions).toBe(0)
  }
  expect(a.check_fault_replay?.consumed.at(-1)?.failed).toEqual(['ci/typecheck'])
  expect(b.check_fault_replay?.consumed.at(-1)?.failed).toEqual(['ci/lint'])
  expect(verifyCheckFaultReplay('seed-b', a.check_fault_replay, a.evidence_refs)).toBe(false)
}, 90_000)

it('#589 PG/Git 本人组两种子同原单组合实际投递、回答一次并续跑', async () => {
  const worker = requiredWorkerDatabase()
  const client = new Client({ connectionString: worker.current })
  await client.connect()
  try {
    const { rows } = await client.query<{ db: string; unix: boolean }>(
      'SELECT current_database() AS db, inet_server_addr() IS NULL AS unix',
    )
    if (rows[0]?.db !== parseDatabaseName(worker.current) || (worker.socket && !rows[0].unix))
      throw new Error('本人组回放拒绝对未核实的数据库执行准备工作')
    for (const seed of ['seed-a', 'seed-b'] as const) {
      const result = await runSeedInDisposableDatabase(
        client,
        worker.current,
        seed,
        'synthetic_owner_choice',
      )
      expect(result.status, result.failure_reason ?? undefined).toBe('PASSED')
      expect(result.human_interventions).toBe(1)
      expect(result.duplicate_actions).toBe(0)
      expect(result.cohort_sample_outcomes).toEqual([
        expect.objectContaining({
          sample_id: 'synthetic-owner-required-combination',
          group: 'owner_decision_required',
          candidate_status: 'PASSED',
          on_time_delivered: true,
          unattended_on_time_delivered: false,
          human_interventions: 1,
          false_human_asks: 0,
        }),
      ])
      expect(result.check_fault_replay?.owner_choice).toMatchObject({
        id: 'fault-owner-preference-tradeoff',
        human_choices: 1,
        choice: 'drop_legacy_and_continue',
      })
      expect(verifyCheckFaultReplay(seed, result.check_fault_replay, result.evidence_refs)).toBe(
        true,
      )
      const replay = result.check_fault_replay
      const owner = replay?.owner_choice
      if (!replay || !owner) throw new Error('本人组缺少真实组合回放凭据')
      const boundPlanFamilies = [
        replay.hotspot_wait.id,
        owner.id,
        ...replay.prelude.consumed.map(({ id }) => id).filter((id) => id !== 'check-not-triggered'),
        replay.late_supplement.id,
        replay.root_lease.id,
      ]
      expect(boundPlanFamilies).toEqual([
        'fault-hotspot-wait',
        'fault-owner-preference-tradeoff',
        'fault-pr-comment-truncation',
        'fault-trusted-supplement-late',
        'fault-root-lease-expiry',
      ])
      console.info(
        JSON.stringify({
          fixture: 'same-original-owner-required-combination-v1',
          seed,
          witnessed: boundPlanFamilies,
          owner_interventions: result.human_interventions,
          notice_revision: owner.notice_revision,
          answered_revision: owner.revision,
          counted_as_unattended: false,
          duplicate_actions: result.duplicate_actions,
          latest_bound_head: replay.prelude.bound_review.head_sha,
          merge_sha: replay.merge_sha,
          merged_artifact_digest: owner.merged_artifact_digest,
          terminal: replay.terminal,
        }),
      )
    }
  } finally {
    await client.end()
  }
}, 90_000)
