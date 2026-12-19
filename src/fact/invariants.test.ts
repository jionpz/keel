/**
 * 数据库契约与角色隔离不变量验证（34 张现行 managed 核心表）。
 *
 * Contract 迁移 `043` 收敛 23 张退役表与孤立 PL/pgSQL 函数后，
 * 迁移 `047`/`048`/`052`/`053` 新增 `managed_merge_queue_slot`、升级账本、连续服务观测表与来源对账台账；
 * 本套件以主动违规尝试与 Schema 盘点确证数据库第一/二道防线完好：
 *   1. public schema 仅存预期 34 张核心业务表，退役表与孤立函数全部清零；
 *   2. `keel_execution` 对全部 34 张表零写入权限，且不可读敏感控制/决策表；
 *   3. `keel_control` 不可改写 `repo` 或删除只增审计/事件日志，并可通过受控函数锁定与递增授权 epoch；
 *   4. `repo.local_path` 唯一性与绝对路径检查保持有效。
 */

import { randomUUID } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { asOwner, asRole, closePool } from './db.js'

const ACTIVE_TABLES = [
  'issue_delivery',
  'managed_action_intent',
  'managed_action_outbox',
  'managed_check_observation',
  'managed_check_target',
  'managed_decision_change',
  'managed_decision_request',
  'managed_decision_resolution',
  'managed_delegation_policy',
  'managed_execution_permit',
  'managed_issue_claim',
  'managed_merge_queue_slot',
  'managed_package',
  'managed_pr_review_revision',
  'managed_project_decision',
  'managed_runtime_upgrade',
  'managed_runtime_upgrade_event',
  'managed_service_observation',
  'managed_source_issue_ledger',
  'managed_source_scan_record',
  'managed_spec_supplement',
  'managed_systemic_incident',
  'managed_tianwen_proposal',
  'managed_ticket_event',
  'managed_ticket_stage',
  'managed_ticket_task',
  'managed_workflow',
  'managed_workflow_event',
  'managed_workflow_evidence',
  'managed_workflow_graph',
  'managed_workflow_node',
  'repo',
  'repo_issue_intake_status',
  'worker_health',
] as const

const RETIRED_FUNCTIONS = [
  'managed_publish_memory_summary',
  'managed_rollback_memory_summary',
  'managed_reject_memory_summary',
  'managed_project_memory_lock',
  'managed_project_memory_bump',
  'managed_project_memory_ensure_state',
  'managed_memory_bump_decision_change',
  'managed_memory_bump_decision_insert',
  'managed_memory_bump_policy_insert',
  'managed_automation_append_only_guard',
  'keel_guard_managed_terminal',
  'keel_reject_terminal_update',
  'keel_commit_artifact',
] as const

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

async function expectRejected(fn: () => Promise<unknown>): Promise<string> {
  let message: string | undefined
  try {
    await fn()
  } catch (e) {
    message = e instanceof Error ? e.message : String(e)
  }
  expect(message, '期望被数据库拒绝，但操作成功了').toBeDefined()
  return message ?? ''
}

describe('Contract 收缩后 Schema 与函数清单', () => {
  it('public schema 仅保留预期 34 张核心表，退役表与孤立 PL/pgSQL 函数清零', async () => {
    const tables = await asOwner((c) =>
      c.query<{ table_name: string }>(
        `SELECT table_name
         FROM information_schema.tables
         WHERE table_schema = 'public'
           AND table_type = 'BASE TABLE'
           AND table_name <> 'pgmigrations'
         ORDER BY table_name`,
      ),
    )
    expect(tables.rows.map((row) => row.table_name)).toEqual([...ACTIVE_TABLES])

    const procs = await asOwner((c) =>
      c.query<{ proname: string }>(
        `SELECT p.proname
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public'
           AND p.proname = ANY($1::text[])`,
        [[...RETIRED_FUNCTIONS]],
      ),
    )
    expect(procs.rows).toEqual([])

    const retiredIngressCol = await asOwner((c) =>
      c.query<{ column_name: string }>(
        `SELECT column_name
         FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'repo'
           AND column_name = 'ingress_engine'`,
      ),
    )
    expect(retiredIngressCol.rows).toEqual([])

    const retiredIngressPrivs = await asOwner((c) =>
      c.query<{ has_usage: boolean }>(
        `SELECT CASE
           WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'keel_ingress')
             THEN has_schema_privilege('keel_ingress', 'public', 'USAGE')
           ELSE false
         END AS has_usage`,
      ),
    )
    expect(retiredIngressPrivs.rows).toEqual([{ has_usage: false }])
  })
})

it('#589 隔离现行库包含匿名 CHECK、外键和绑定触发器，退役规则不生效', async () => {
  const actual = await asOwner(async (c) => ({
    checks: (
      await c.query<{ conname: string; valid: boolean }>(
        `SELECT p.conname, p.convalidated AS valid FROM pg_constraint p
       WHERE p.conrelid='public.managed_check_target'::regclass AND p.contype='c'
       AND p.conname = ANY($1::text[]) ORDER BY p.conname`,
        [['managed_check_target_head_sha_check', 'managed_check_target_check']],
      )
    ).rows,
    foreignKeys: (
      await c.query<{ related: string }>(
        `SELECT DISTINCT p.confrelid::regclass::text AS related FROM pg_constraint p
       WHERE p.conrelid='public.managed_check_target'::regclass AND p.contype='f'`,
      )
    ).rows.map(({ related }) => related),
    triggers: (
      await c.query<{ tgname: string; present: boolean }>(
        `SELECT t.tgname,t.tgenabled IN ('O','A') AS present FROM pg_trigger t
       WHERE t.tgrelid='public.managed_check_target'::regclass AND NOT t.tgisinternal
       ORDER BY t.tgname`,
      )
    ).rows,
    legacy: (
      await c.query<{ gone: boolean }>(
        "SELECT to_regclass('public.feedback') IS NULL AND to_regclass('public.run') IS NULL AS gone",
      )
    ).rows[0],
  }))
  expect(actual.checks).toEqual([
    { conname: 'managed_check_target_check', valid: true },
    { conname: 'managed_check_target_head_sha_check', valid: true },
  ])
  expect(actual.foreignKeys).toEqual(
    expect.arrayContaining(['managed_action_intent', 'managed_execution_permit']),
  )
  expect(actual.triggers).toEqual(
    expect.arrayContaining([
      { tgname: 'managed_check_target_bind_guard', present: true },
      { tgname: 'managed_check_target_guard', present: true },
    ]),
  )
  expect(actual.legacy).toEqual({ gone: true })
})

describe('角色隔离与审计不变量（keel_execution / keel_control）', () => {
  it('keel_execution 对全部 34 张核心表零 INSERT/UPDATE/DELETE 权限，且不可读敏感控制表', async () => {
    const privs = await asOwner((c) =>
      c.query<{ tbl: string; priv: string }>(
        `SELECT t.table_name AS tbl, p.priv
         FROM information_schema.tables t
         CROSS JOIN (VALUES ('INSERT'), ('UPDATE'), ('DELETE')) AS p(priv)
         WHERE t.table_schema = 'public'
           AND t.table_type = 'BASE TABLE'
           AND t.table_name <> 'pgmigrations'
           AND has_table_privilege('keel_execution', format('public.%I', t.table_name), p.priv)`,
      ),
    )
    expect(privs.rows).toEqual([])

    for (const table of [
      'managed_project_decision',
      'managed_delegation_policy',
      'managed_decision_request',
      'managed_tianwen_proposal',
      'managed_decision_resolution',
      'managed_action_outbox',
      'managed_execution_permit',
      'managed_runtime_upgrade',
      'managed_runtime_upgrade_event',
      'managed_service_observation',
      'managed_source_issue_ledger',
      'managed_source_scan_record',
      'managed_systemic_incident',
      'issue_delivery',
    ]) {
      const msg = await expectRejected(() =>
        asRole('keel_execution', (c) => c.query(`SELECT * FROM ${table} LIMIT 1`)),
      )
      expect(msg).toMatch(/permission denied/i)
    }
  })

  it('keel_control 不能删除只增事件/变更/回写表，且新增项目决定自动递增 repo.authorization_epoch', async () => {
    const repoId = randomUUID()
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo (id, provider, remote_url, default_branch)
         VALUES ($1, 'local', $2, 'main')`,
        [repoId, `file:///tmp/${repoId}`],
      ),
    )

    for (const appendOnlyTable of [
      'managed_ticket_event',
      'managed_workflow_event',
      'managed_decision_change',
      'managed_runtime_upgrade_event',
      'managed_service_observation',
      'managed_source_issue_ledger',
      'managed_source_scan_record',
      'managed_spec_supplement',
      'issue_delivery',
    ]) {
      const msg = await expectRejected(() =>
        asRole('keel_control', (c) => c.query(`DELETE FROM ${appendOnlyTable}`)),
      )
      expect(msg).toMatch(/permission denied|append-only/i)
    }

    const lockedBefore = await asRole('keel_control', (c) =>
      c.query<{ epoch: string | number }>(
        'SELECT managed_project_authorization_epoch_lock($1) AS epoch',
        [repoId],
      ),
    )
    expect(Number(lockedBefore.rows[0]?.epoch)).toBe(0)

    const now = '2026-12-07T00:00:00Z'
    await asRole('keel_control', (c) =>
      c.query(
        `INSERT INTO managed_project_decision(
           id, project_id, decision_key, version, statement, selected_option_id,
           options, scope, source_type, source_ref, created_by, valid_from, created_at
         ) VALUES(
           $1, $2, 'report.language', 1, '使用中文', 'opt-1',
           '[{"id":"opt-1","text":"中文"},{"id":"opt-2","text":"英文"}]'::jsonb,
           '{}'::jsonb, 'owner_confirmed', 'cli:test', 'owner', $3, $3
         )`,
        [randomUUID(), repoId, now],
      ),
    )

    const lockedAfter = await asRole('keel_control', (c) =>
      c.query<{ epoch: string | number }>(
        'SELECT managed_project_authorization_epoch_lock($1) AS epoch',
        [repoId],
      ),
    )
    expect(Number(lockedAfter.rows[0]?.epoch)).toBe(1)
  })
})

// ───────────────────── 本地项目绑定 · repo.local_path ─────────────────────

describe('repo.local_path · 绑定不变量', () => {
  async function insertRepo(localPath: string | null): Promise<void> {
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo (id, provider, remote_url, default_branch, local_path)
         VALUES ($1, 'local', $2, 'main', $3)`,
        [randomUUID(), `file:///tmp/${randomUUID()}`, localPath],
      ),
    )
  }

  it('同一 local_path 不能绑定第二个 repo', async () => {
    await insertRepo('/tmp/project')
    const msg = await expectRejected(() => insertRepo('/tmp/project'))
    expect(msg).toMatch(/repo_local_path_unique|duplicate key/i)
  })

  it('managed 模式（local_path NULL）可以有任意多个', async () => {
    await insertRepo(null)
    await insertRepo(null)
    const rows = await asOwner((c) => c.query('SELECT id FROM repo WHERE local_path IS NULL'))
    expect(rows.rows).toHaveLength(2)
  })

  it('相对路径写入被 CHECK 拒绝 —— 数据库是第二道防线', async () => {
    const msg = await expectRejected(() => insertRepo('relative/path'))
    expect(msg).toMatch(/repo_local_path_absolute|check constraint/i)
  })

  it('新增列不改变授权：keel_control 仍不能 UPDATE repo', async () => {
    await insertRepo('/tmp/project')
    const msg = await expectRejected(() =>
      asRole('keel_control', (c) => c.query(`UPDATE repo SET local_path = '/tmp/other'`)),
    )
    expect(msg).toMatch(/permission denied/i)
  })
})
