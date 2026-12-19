/**
 * Keel 目标数据库配置解析与只读身份预检（#421）。
 *
 * 硬约束：
 * - 只接受显式非空的 `KEEL_DATABASE_URL`，绝不回退到通用 `DATABASE_URL` 或 `localhost/keel_dev`；
 * - 任何 DDL / DML / 常驻锁之前，必须在同一实际连接上完成只读 `pg_catalog` 身份预检；
 * - 不以数据库名称或集群级角色（如 `keel_control`）存在作为 Keel 库充分证据；
 * - 所有错误信息必须经 `redactDatabaseUrl` / `redactError` 脱敏，绝不泄露凭据或查询参数。
 */

import type { PoolClient } from 'pg'
import { redactDatabaseUrl, redactError } from '../shared/redact.js'

const KEEL_MIGRATION_NAME_RE = /^1000000000\d{3}_[a-z0-9_-]+$/i

/** Keel 历史与现行迁移创建过的全部合法业务表及 node-pg-migrate 元数据表。 */
const KNOWN_KEEL_TABLES = new Set<string>([
  'pgmigrations',
  // 现行 28 张核心表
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
  'managed_spec_supplement',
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
  // 058/059 Contract 收缩退役的跨项目系统自愈、运行时自升级与重型认证台账表（兼容旧库身份校验）
  'managed_runtime_upgrade',
  'managed_runtime_upgrade_event',
  'managed_service_observation',
  'managed_source_issue_ledger',
  'managed_source_scan_record',
  'managed_systemic_incident',
  // 早期迁移 000..042 曾创建、后续可能尚未跑完 043 清理的旧版合法 Keel 表
  'artifact',
  'event',
  'feedback',
  'managed_attempt',
  'managed_automation_audit',
  'managed_automation_token',
  'managed_event',
  'managed_external_review_evidence',
  'managed_project_memory_event',
  'managed_project_memory_retrieval',
  'managed_project_memory_state',
  'managed_project_memory_summary',
  'managed_question',
  'managed_question_correction',
  'managed_task',
  'managed_trial',
  'managed_trial_project',
  'pr_review_revision',
  'run',
  'run_liveness',
  'task',
  'task_feedback',
  'timer',
])

export type KeelDatabaseIdentityKind = 'initialized_keel_db' | 'empty_db' | 'foreign_or_mixed_db'

export interface KeelDatabaseIdentityReport {
  readonly kind: KeelDatabaseIdentityKind
  readonly databaseName: string
  readonly databaseOid: number
  readonly currentSchema: string
  readonly bootTimestamp: string | null
  readonly fingerprint: string
  readonly reason: string
  readonly foreignObjects: readonly string[]
}

export interface AssertKeelDatabaseIdentityOptions {
  readonly mode: 'runtime' | 'migrate'
  readonly allowEmptyInit?: boolean
  readonly migrationCommand?: string
  readonly expectedFingerprint?: string
}

/**
 * 解析显式配置的 `KEEL_DATABASE_URL`。
 *
 * 严格忽略通用 `DATABASE_URL` 与隐式本地开发默认库，防止在宿主项目环境中误写业务数据库。
 */
export function resolveKeelDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.KEEL_DATABASE_URL?.trim() ?? ''
  if (raw === '') {
    const hasGenericDatabaseUrl = (env.DATABASE_URL?.trim() ?? '') !== ''
    throw new Error(
      `缺少显式 KEEL_DATABASE_URL 配置${
        hasGenericDatabaseUrl ? '（已忽略环境中的通用 DATABASE_URL，防止误连宿主业务库）' : ''
      }；请显式设置 KEEL_DATABASE_URL=postgres://...（首次初始化空库需同时通过 --allow-empty-init 或 KEEL_DB_INIT_ALLOW_EMPTY=1 授权）`,
    )
  }

  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    const redacted = redactDatabaseUrl(raw)
    throw new Error(
      `无效的 KEEL_DATABASE_URL 配置（${redacted || '格式无法解析'}）：必须是包含数据库名的 postgres:// 或 postgresql:// 连接串`,
    )
  }

  const scheme = parsed.protocol.replace(/:$/, '').toLowerCase()
  if (scheme !== 'postgres' && scheme !== 'postgresql') {
    throw new Error(
      `无效的 KEEL_DATABASE_URL 协议（${parsed.protocol}）：仅支持 postgres:// 或 postgresql://`,
    )
  }

  const dbName = decodeURIComponent(parsed.pathname.replace(/^\//, '')).trim()
  if (dbName === '') {
    throw new Error(
      `无效的 KEEL_DATABASE_URL（${redactDatabaseUrl(raw)}）：连接串必须明确指定目标数据库名`,
    )
  }

  return raw
}

/**
 * 在已有只读数据库连接上校验目标是否为经确认的 Keel 数据库或全新空库。
 */
export async function inspectKeelDatabaseIdentity(
  client: Pick<PoolClient, 'query'>,
): Promise<KeelDatabaseIdentityReport> {
  const metaRow = (
    await client.query<{
      db: string
      db_oid: number
      schema: string | null
    }>(
      `SELECT current_database() AS db,
              (SELECT oid::int FROM pg_catalog.pg_database WHERE datname = current_database()) AS db_oid,
              current_schema() AS schema`,
    )
  ).rows[0]

  const databaseName = metaRow?.db ?? 'unknown'
  const databaseOid = metaRow?.db_oid ?? 0
  const currentSchema = metaRow?.schema ?? 'public'
  const uninitializedFingerprint = `${databaseName}:${databaseOid}:uninitialized`

  const relations = (
    await client.query<{
      schema_name: string
      rel_name: string
      rel_kind: string
    }>(
      `SELECT n.nspname AS schema_name, c.relname AS rel_name, c.relkind::text AS rel_kind
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
         AND n.nspname NOT LIKE 'pg_toast%'
         AND n.nspname NOT LIKE 'pg_temp_%'
         AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
       ORDER BY n.nspname, c.relname`,
    )
  ).rows

  if (relations.length === 0) {
    return {
      kind: 'empty_db',
      databaseName,
      databaseOid,
      currentSchema,
      bootTimestamp: null,
      fingerprint: uninitializedFingerprint,
      reason: `目标库 ${databaseName} 为空库（不含任何用户表、视图或迁移历史）`,
      foreignObjects: [],
    }
  }

  const nonPublicObjects: string[] = []
  const unknownPublicTables: string[] = []
  let hasPgmigrations = false
  const publicTables = new Set<string>()

  for (const rel of relations) {
    const qualified = `${rel.schema_name}.${rel.rel_name}`
    if (rel.schema_name !== 'public') {
      nonPublicObjects.push(qualified)
      continue
    }
    if (rel.rel_name === 'pgmigrations') {
      hasPgmigrations = true
      continue
    }
    if (!KNOWN_KEEL_TABLES.has(rel.rel_name)) {
      unknownPublicTables.push(rel.rel_name)
      continue
    }
    publicTables.add(rel.rel_name)
  }

  if (!hasPgmigrations) {
    const preview = relations
      .slice(0, 8)
      .map((r) => `${r.schema_name}.${r.rel_name}`)
      .join(', ')
    return {
      kind: 'foreign_or_mixed_db',
      databaseName,
      databaseOid,
      currentSchema,
      bootTimestamp: null,
      fingerprint: uninitializedFingerprint,
      reason: `目标库 ${databaseName} 缺少 Keel pgmigrations 历史且已存在业务对象（${preview}），拒绝访问`,
      foreignObjects: relations.map((r) => `${r.schema_name}.${r.rel_name}`),
    }
  }

  let migrationNames: string[] = []
  let bootTimestamp: string | null = null
  try {
    const migRows = await client.query<{ name: unknown }>(
      'SELECT name FROM public.pgmigrations ORDER BY id ASC',
    )
    migrationNames = migRows.rows
      .map((row) => (typeof row.name === 'string' ? row.name.trim() : ''))
      .filter((name) => name !== '')
    const bootRes = await client.query<{ boot_ts: string | null }>(
      `SELECT to_char(min(run_on) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS boot_ts
       FROM public.pgmigrations`,
    )
    bootTimestamp = bootRes.rows[0]?.boot_ts ?? null
  } catch (error) {
    return {
      kind: 'foreign_or_mixed_db',
      databaseName,
      databaseOid,
      currentSchema,
      bootTimestamp: null,
      fingerprint: uninitializedFingerprint,
      reason: `目标库 ${databaseName} 的 pgmigrations 表结构异常，无法确认 Keel 身份：${redactError(error)}`,
      foreignObjects: [...nonPublicObjects, ...unknownPublicTables.map((t) => `public.${t}`)],
    }
  }

  const fingerprint = `${databaseName}:${databaseOid}:${bootTimestamp ?? 'uninitialized'}`
  const foreignMigrations = migrationNames.filter((name) => !KEEL_MIGRATION_NAME_RE.test(name))
  const hasBaselineMigration = migrationNames.includes('1000000000000_initial-schema')
  const hasCoreRepoTable = publicTables.has('repo')
  const hasNewerKeelMigration = migrationNames.some((name) => {
    const match = /^(1000000000\d{3})_/.exec(name)
    return match !== null && Number(match[1]) > 1000000000048
  })

  const disallowedPublicTables = unknownPublicTables.filter((tableName) => {
    if (
      hasBaselineMigration &&
      foreignMigrations.length === 0 &&
      hasNewerKeelMigration &&
      (tableName.startsWith('managed_') ||
        tableName.startsWith('keel_') ||
        tableName.startsWith('_smoke_'))
    ) {
      return false
    }
    return true
  })
  const foreignObjects = [...nonPublicObjects, ...disallowedPublicTables.map((t) => `public.${t}`)]

  if (
    foreignObjects.length > 0 ||
    foreignMigrations.length > 0 ||
    !hasBaselineMigration ||
    !hasCoreRepoTable
  ) {
    const reasons: string[] = []
    if (foreignObjects.length > 0) {
      reasons.push(`存在非 Keel 对象 [${foreignObjects.slice(0, 8).join(', ')}]`)
    }
    if (foreignMigrations.length > 0) {
      reasons.push(`存在非 Keel 迁移记录 [${foreignMigrations.slice(0, 5).join(', ')}]`)
    }
    if (!hasBaselineMigration) {
      reasons.push('缺少 Keel 基线迁移 1000000000000_initial-schema')
    }
    if (!hasCoreRepoTable) {
      reasons.push('缺少 Keel 核心表 public.repo')
    }
    return {
      kind: 'foreign_or_mixed_db',
      databaseName,
      databaseOid,
      currentSchema,
      bootTimestamp,
      fingerprint,
      reason: `目标库 ${databaseName} 身份不合法或包含混合 schema：${reasons.join('；')}`,
      foreignObjects,
    }
  }

  return {
    kind: 'initialized_keel_db',
    databaseName,
    databaseOid,
    currentSchema,
    bootTimestamp,
    fingerprint,
    reason: `已确认 Keel 数据库 ${databaseName}（migrations=${migrationNames.length}）`,
    foreignObjects: [],
  }
}

/**
 * 按运行/迁移模式强制执行目标数据库身份守卫，不合法时在任何 DDL/DML 之前失败退出。
 */
export async function assertKeelDatabaseIdentity(
  client: Pick<PoolClient, 'query'>,
  options: AssertKeelDatabaseIdentityOptions,
): Promise<KeelDatabaseIdentityReport> {
  const report = await inspectKeelDatabaseIdentity(client)

  if (
    options.expectedFingerprint !== undefined &&
    report.fingerprint !== options.expectedFingerprint
  ) {
    throw new Error(
      `目标数据库身份不匹配：预期 ${options.expectedFingerprint}，实际连接到 ${report.fingerprint}；拒绝跨库执行操作`,
    )
  }

  if (report.kind === 'foreign_or_mixed_db') {
    throw new Error(report.reason)
  }

  if (report.kind === 'empty_db') {
    if (options.mode === 'runtime') {
      throw new Error(
        `目标数据库 ${report.databaseName} 尚未初始化 Keel schema；请先使用 KEEL_DATABASE_URL=... keel db-migrate up --allow-empty-init 完成首次初始化`,
      )
    }
    const cmd = options.migrationCommand?.trim().toLowerCase() ?? 'up'
    if (cmd === 'down' || cmd === 'redo') {
      throw new Error(`目标数据库 ${report.databaseName} 为空库，禁止执行 ${cmd} 迁移`)
    }
    if (options.allowEmptyInit !== true) {
      throw new Error(
        `目标数据库 ${report.databaseName} 为空库，首次初始化必须显式授权（传入 --allow-empty-init 或设置 KEEL_DB_INIT_ALLOW_EMPTY=1）`,
      )
    }
    return report
  }

  if (options.mode === 'runtime') {
    const requiredRuntimeTables = await client.query<{
      has_task: boolean
      has_health: boolean
    }>(
      `SELECT to_regclass('public.managed_ticket_task') IS NOT NULL AS has_task,
              to_regclass('public.worker_health') IS NOT NULL AS has_health`,
    )
    const row = requiredRuntimeTables.rows[0]
    if (row?.has_task !== true || row?.has_health !== true) {
      throw new Error(
        `目标数据库 ${report.databaseName} 缺少现行运行时核心表，请先执行 KEEL_DATABASE_URL=... keel db-migrate up`,
      )
    }
  }

  return report
}
