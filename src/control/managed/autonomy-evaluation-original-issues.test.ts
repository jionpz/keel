import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { managedMain } from '../../cli/managed.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { sha256Text } from '../../shared/canonical-json.js'
import {
  type AutonomyEvaluationReport,
  canonicalOriginalIssueIdentity,
  evaluateAutonomyProductionReadiness,
  formatAutonomyReportText,
  formatAutonomyTrialReportMarkdown,
} from './autonomy-evaluation.js'
import { auditHumanInterventions, normalizeRequestsAsOf } from './autonomy-evaluation-audit.js'
import { publishHighAutonomyPolicy } from './autonomy-policy.js'
import { revokeDelegationPolicy } from './decision-store.js'

vi.setConfig({ testTimeout: 30_000 })

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
const cleanDirs: string[] = []

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterEach(async () => {
  while (cleanDirs.length > 0) {
    const dir = cleanDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

afterAll(closePool)

async function seedRepoAndPolicy(input: {
  readonly remoteUrl: string
  readonly preset?: 'high_autonomy' | 'conservative'
  readonly policyAt?: string
  readonly withPolicy?: boolean
}) {
  const repoId = randomUUID()
  const pkgDigest = sha256Text(`pkg-${repoId}`)
  const cfgDigest = sha256Text(`cfg-${repoId}`)
  const headSha = 'a'.repeat(40)

  await asOwner(async (c) => {
    await c.query(
      `INSERT INTO repo (id, provider, remote_url, default_branch, ingress_engine, issue_label, autonomy_preset)
       VALUES ($1, 'github', $2, 'main', 'managed', 'keel', $3)`,
      [repoId, input.remoteUrl, input.preset ?? 'high_autonomy'],
    )
    await c.query(
      `INSERT INTO managed_package (digest, body) VALUES ($1, '{}'::jsonb) ON CONFLICT DO NOTHING`,
      [pkgDigest],
    )
  })

  let policyUuid: string | null = null
  if (input.withPolicy ?? true) {
    const pub = await publishHighAutonomyPolicy({
      projectId: repoId,
      owner: 'owner-513',
      now: input.policyAt ?? '2026-10-01T00:00:00.000Z',
    })
    if (!pub.ok) throw new Error(pub.error.detail)
    policyUuid = pub.value.id
  }

  return { repoId, pkgDigest, cfgDigest, headSha, policyUuid, remoteUrl: input.remoteUrl }
}

type SeedRepoInfo = Awaited<ReturnType<typeof seedRepoAndPolicy>>

async function seedTaskMergedDeliveryArtifacts(
  c: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
  input: {
    readonly repo: SeedRepoInfo
    readonly wfId: string
    readonly graphVersion: number
    readonly nodeId: string
    readonly taskId: string
    readonly prNum: number
    readonly createdAt: string
    readonly completedAt: string
  },
) {
  const { repo, wfId, graphVersion, nodeId, taskId, prNum, createdAt, completedAt } = input
  if (repo.policyUuid === null) return
  const prUrl = `${repo.remoteUrl.replace(/\.git$/, '')}/pull/${prNum}`
  const mergeSha = `${String((prNum % 9) + 1)}${'b'.repeat(39)}`
  const diffDigest = sha256Text(`diff-${taskId}`)

  for (const action of ['push_and_pr', 'merge_pr'] as const) {
    const intentId = randomUUID()
    const permitId = randomUUID()
    await c.query(
      `INSERT INTO managed_action_intent (
         id, task_id, repo_id, project_id, action, remote_url, base_branch, head_branch,
         head_sha, diff_digest, environment, reversibility, affected_resources,
         pr_title, pr_body, pr_number, idempotency_key, created_at
       ) VALUES ($1,$2,$3,$3,$4,$5,'main','ai/demo',$6,$7,'production','partially_reversible','["base:main"]'::jsonb,'PR','PR',$8,$9,$10)`,
      [
        intentId,
        taskId,
        repo.repoId,
        action,
        repo.remoteUrl,
        repo.headSha,
        diffDigest,
        prNum,
        `intent-${action}-${taskId}`,
        createdAt,
      ],
    )
    await c.query(
      `INSERT INTO managed_execution_permit (
         id, action_intent_id, project_id, repo_id, action, authorization_kind,
         authorization_id, authorization_version, authorization_rule_id, authorization_digest,
         expected_sha, diff_digest, target_digest, environment, idempotency_key,
         issued_at, expires_at, created_at, status
       ) VALUES ($1,$2,$3,$3,$4,'delegation_policy',$5,1,$4,$6,$7,$6,$6,'production',$8,$9,$9::timestamptz + interval '1 day',$9,'CONSUMED')`,
      [
        permitId,
        intentId,
        repo.repoId,
        action,
        repo.policyUuid,
        diffDigest,
        repo.headSha,
        `permit-${action}-${taskId}`,
        createdAt,
      ],
    )
    await c.query(
      `INSERT INTO managed_action_outbox (
         id, action_intent_id, permit_id, status, attempts, result, created_at, updated_at
       ) VALUES ($1,$2,$3,'SUCCEEDED',1,$4::jsonb,$5,$6)`,
      [
        randomUUID(),
        intentId,
        permitId,
        JSON.stringify(
          action === 'merge_pr'
            ? {
                merge: {
                  url: prUrl,
                  head_sha: repo.headSha,
                  pr_number: prNum,
                  merge_sha: mergeSha,
                },
              }
            : {},
        ),
        createdAt,
        completedAt,
      ],
    )
    if (action === 'push_and_pr') {
      await c.query(
        `INSERT INTO managed_check_target (
           id, action_intent_id, permit_id, task_id, project_id, repo_id, remote_url,
           base_branch, head_branch, head_sha, diff_digest, authorization_id, authorization_version,
           pr_number, pr_url, required_checks, status, attempts, deadline_at, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$5,$6,'main','ai/demo',$7,$8,$9,1,$10,$11,'[]'::jsonb,'READY',1,$12::timestamptz + interval '1 day',$12,$13)`,
        [
          randomUUID(),
          intentId,
          permitId,
          taskId,
          repo.repoId,
          repo.remoteUrl,
          repo.headSha,
          diffDigest,
          repo.policyUuid,
          prNum,
          prUrl,
          createdAt,
          completedAt,
        ],
      )
    }
  }

  await c.query(
    `INSERT INTO managed_workflow_evidence (
       id, workflow_id, graph_version, node_id, stage, input_commit,
       diff_digest, stage_digest, target_digest, result_digest, evidence_digest,
       result, evidence, status, created_at
     ) VALUES ($1,$2,$3,$4,'archive',$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,'VALID',$13)`,
    [
      randomUUID(),
      wfId,
      graphVersion,
      nodeId,
      repo.headSha,
      diffDigest,
      sha256Text(`stage-archive-${taskId}`),
      sha256Text(`target-archive-${nodeId}`),
      sha256Text(`result-archive-${nodeId}`),
      sha256Text(`ev-archive-${taskId}`),
      JSON.stringify({ merge_sha: mergeSha }),
      JSON.stringify({
        ticket_task_id: taskId,
        remote_pr: {
          disposition: 'MERGED',
          merged: true,
          state: 'closed',
          number: prNum,
          url: prUrl,
          headSha: repo.headSha,
          mergeSha,
        },
      }),
      completedAt,
    ],
  )
}

interface SeedOriginalIssueOptions {
  readonly repo: Awaited<ReturnType<typeof seedRepoAndPolicy>>
  readonly externalIssue: string | null
  readonly createdAt: string
  readonly updatedAt?: string
  readonly completionTarget?: 'branch_ready' | 'pr_ready' | 'merged'
  readonly status?: string
  readonly initialWorkflowStatus?: string
  readonly currentGraphVersion?: number
  readonly withRootPassed?: boolean
  readonly uncoveredObligationCount?: number
  readonly humanDecision?: {
    readonly actionCategory: string
    readonly decisionKey: string
    readonly question: string
    readonly repeatCount?: number
    readonly waitMs?: number
  }
  readonly childCount?: number
  readonly childCreatedAt?: string
  readonly childUpdatedAt?: string
  readonly childStatus?: string
  readonly omitChildUsage?: boolean
  readonly omitChildStagesAndArtifacts?: boolean
  readonly runtimeVersion?: string
  readonly authorized?: boolean
  readonly duplicateBoundEvent?: boolean
  readonly duplicateTicketCompletedEvent?: boolean
  readonly prNumberStart?: number
  readonly nodeOutputCommit?: string
}

async function seedOriginalIssueWorkflow(opts: SeedOriginalIssueOptions) {
  const wfId = randomUUID()
  const target = opts.completionTarget ?? 'merged'
  const wfStatus = opts.status ?? 'DONE'
  const createdMs = Date.parse(opts.createdAt)
  const defaultFinishedIso = new Date(createdMs + 2 * HOUR_MS).toISOString()
  const updatedAt = opts.updatedAt ?? defaultFinishedIso
  const graphVersion = opts.currentGraphVersion ?? 1
  const childCount = opts.childCount ?? 1
  const childCreatedAt = opts.childCreatedAt ?? opts.createdAt
  const childUpdatedAt = opts.childUpdatedAt ?? updatedAt
  const childStatus = opts.childStatus ?? (wfStatus === 'DONE' ? 'DONE' : 'RUNNING')
  const version = opts.runtimeVersion ?? '0.9.0'
  const authorized = opts.authorized ?? true

  const cohort = {
    stamped_at: opts.createdAt,
    cohort_source: 'intake_stamp',
    task_kind: 'managed_workflow',
    completion_target: target,
    autonomy_preset: authorized ? 'high_autonomy' : 'conservative',
    auto_delivery_eligible: authorized,
    active_policy_uuid: authorized ? opts.repo.policyUuid : null,
    active_policy_id: authorized ? 'high-autonomy-default' : null,
    active_policy_version: authorized ? 1 : null,
    ineligibility_reasons: authorized ? [] : ['no_active_delegation_policy'],
    runtime_version: version,
    delivery_slo_ms: DAY_MS,
    maturity_deadline_at: new Date(createdMs + DAY_MS).toISOString(),
    observation_protocol_version: 'keel-autonomy-eval-v2',
    data_provenance: 'production',
  }

  const taskCohort = { ...cohort, task_kind: 'managed_ticket' as const }

  await asRole('keel_control', async (c) => {
    await c.query(
      `INSERT INTO managed_workflow (
         id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
         request, scope_paths, external_issue, completion_target, status,
         current_graph_version, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,'/srv/keel/wt',$6,'["src"]'::jsonb,$7,$8,$9,$10,$11,$12)`,
      [
        wfId,
        opts.repo.repoId,
        opts.repo.pkgDigest,
        opts.repo.cfgDigest,
        opts.repo.headSha,
        `交付 ${opts.externalIssue}`,
        opts.externalIssue,
        target,
        opts.initialWorkflowStatus ?? wfStatus,
        graphVersion,
        opts.createdAt,
        updatedAt,
      ],
    )

    await c.query(
      `INSERT INTO managed_workflow_event (workflow_id, type, payload, occurred_at)
       VALUES ($1, 'ManagedWorkflowBound', $2::jsonb, $3)`,
      [wfId, JSON.stringify({ intakeAutonomyCohort: cohort }), opts.createdAt],
    )
    if (opts.duplicateBoundEvent) {
      await c.query(
        `INSERT INTO managed_workflow_event (workflow_id, type, payload, occurred_at)
         VALUES ($1, 'ManagedWorkflowBound', $2::jsonb, $3)`,
        [wfId, JSON.stringify({ intakeAutonomyCohort: cohort }), opts.createdAt],
      )
    }
    if (wfStatus === 'CANCELLED') {
      await c.query(
        `INSERT INTO managed_workflow_event (workflow_id, type, payload, occurred_at)
         VALUES ($1, 'ManagedWorkflowCancelled', '{"automated":true}'::jsonb, $2)`,
        [wfId, updatedAt],
      )
    }

    if (graphVersion > 0) {
      await c.query(
        `INSERT INTO managed_workflow_graph (workflow_id, version, plan_digest, plan, status, created_at)
         VALUES ($1, $2, $3, '{}'::jsonb, 'COMMITTED', $4)`,
        [wfId, graphVersion, sha256Text(`plan-${wfId}`), opts.createdAt],
      )
      await c.query(
        `INSERT INTO managed_workflow_event (workflow_id, type, payload, occurred_at)
         VALUES ($1, 'ManagedWorkflowGraphCommitted', $2::jsonb, $3)`,
        [wfId, JSON.stringify({ version: graphVersion }), opts.createdAt],
      )
    }

    const obligations: Array<Record<string, unknown>> = []
    const rootItems: Array<Record<string, unknown>> = []
    const totalObligations = 1 + (opts.uncoveredObligationCount ?? 0)
    const coveredCount = 1

    for (let i = 0; i < childCount && graphVersion > 0; i++) {
      const nodeId = randomUUID()
      const taskId = randomUUID()
      const nodeKey = `n${i + 1}`
      const prNum = (opts.prNumberStart ?? 100) + i

      await c.query(
        `INSERT INTO managed_ticket_task (
           id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
           worktree_path, current_stage, status, completion_target, handoff, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,'land',$8,$9,$10::jsonb,$11,$12)`,
        [
          taskId,
          opts.repo.repoId,
          opts.repo.pkgDigest,
          `${wfId.slice(0, 6)}-${i + 1}`,
          `子任务 ${opts.externalIssue}#${i + 1}`,
          opts.repo.headSha,
          `/srv/keel/worktrees/${taskId}`,
          childStatus,
          target,
          JSON.stringify({
            intake_autonomy_cohort: { ...taskCohort, stamped_at: childCreatedAt },
            provenance: 'production',
          }),
          childCreatedAt,
          childUpdatedAt,
        ],
      )

      await c.query(
        `INSERT INTO managed_ticket_event (task_id, type, payload, occurred_at)
         VALUES ($1, 'ManagedTicketBound', $2::jsonb, $3)`,
        [
          taskId,
          JSON.stringify({ intakeAutonomyCohort: { ...taskCohort, stamped_at: childCreatedAt } }),
          childCreatedAt,
        ],
      )

      const nodeArchived = wfStatus === 'DONE' && childStatus === 'DONE'
      await c.query(
        `INSERT INTO managed_workflow_node (
           id, workflow_id, graph_version, node_key, ticket_id, ticket_title, ticket_size,
           depends_on, scope_paths, acceptance, status, ticket_task_id, output_commit, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,'XS','[]'::jsonb,'["src"]'::jsonb,'["ok"]'::jsonb,$7,$8,$9,$10,$11)`,
        [
          nodeId,
          wfId,
          graphVersion,
          nodeKey,
          `T-${i + 1}`,
          `子任务 ${i + 1}`,
          nodeArchived ? 'ARCHIVED' : 'RUNNING',
          taskId,
          opts.nodeOutputCommit ?? opts.repo.headSha,
          childCreatedAt,
          childUpdatedAt,
        ],
      )

      if (nodeArchived) {
        await c.query(
          `INSERT INTO managed_workflow_event (workflow_id, type, payload, occurred_at)
           VALUES ($1, 'ManagedWorkflowNodeArchived', $2::jsonb, $3)`,
          [wfId, JSON.stringify({ nodeId, nodeKey }), childUpdatedAt],
        )
      }

      if (childStatus === 'DONE' && !opts.omitChildStagesAndArtifacts) {
        const stages = ['execute', 'verify', 'review', 'land']
        for (const stName of stages) {
          const evidence =
            stName === 'verify'
              ? { verify_gate: { commit: opts.repo.headSha, exit_code: 0 } }
              : stName === 'review'
                ? { review_gate: { reviewed_commit: opts.repo.headSha, open_findings: 0 } }
                : null
          const usage = opts.omitChildUsage
            ? null
            : { tokens_in: 100, tokens_out: 50, cost_usd: 0.025, cost_basis: 'billed' }
          await c.query(
            `INSERT INTO managed_ticket_stage (
               id, task_id, stage, attempt, status, package_digest, baseline_commit, input_commit,
               output_commit, input_digest, usage, evidence, started_at, ended_at
             ) VALUES ($1,$2,$3,1,'SUCCEEDED',$4,$5,$5,$5,$6,$7::jsonb,$8::jsonb,$9,$10)`,
            [
              randomUUID(),
              taskId,
              stName,
              opts.repo.pkgDigest,
              opts.repo.headSha,
              sha256Text(`${taskId}-${stName}`),
              usage === null ? null : JSON.stringify(usage),
              evidence === null ? null : JSON.stringify(evidence),
              childCreatedAt,
              childUpdatedAt,
            ],
          )
        }
        await c.query(
          `INSERT INTO managed_ticket_event (task_id, type, payload, occurred_at)
           VALUES ($1, 'ManagedTicketCompleted', $2::jsonb, $3)`,
          [taskId, JSON.stringify({ stage: 'land', completionTarget: target }), childUpdatedAt],
        )
        if (opts.duplicateTicketCompletedEvent) {
          await c.query(
            `INSERT INTO managed_ticket_event (task_id, type, payload, occurred_at)
             VALUES ($1, 'ManagedTicketCompleted', $2::jsonb, $3)`,
            [taskId, JSON.stringify({ stage: 'land', completionTarget: target }), childUpdatedAt],
          )
        }
      }

      if (
        target === 'merged' &&
        nodeArchived &&
        opts.repo.policyUuid !== null &&
        !opts.omitChildStagesAndArtifacts
      ) {
        await seedTaskMergedDeliveryArtifacts(c, {
          repo: opts.repo,
          wfId,
          graphVersion,
          nodeId,
          taskId,
          prNum,
          createdAt: childCreatedAt,
          completedAt: childUpdatedAt,
        })
      }

      if (i === 0 && opts.humanDecision !== undefined) {
        const repeatCount = opts.humanDecision.repeatCount ?? 1
        for (let r = 0; r < repeatCount; r++) {
          const reqId = randomUUID()
          const askAt = new Date(createdMs + 30 * 60_000 + r * 60_000).toISOString()
          const resAt = new Date(
            Date.parse(askAt) + (opts.humanDecision.waitMs ?? 120_000),
          ).toISOString()
          await c.query(
            `INSERT INTO managed_decision_request (
               id, revision, idempotency_key, project_id, repo_id, managed_ticket_task_id,
               decision_key, kind, question, options, constraints, missing_information,
               impact, action_category, input_digest, status, created_at, updated_at
             ) VALUES ($1,1,$2,$3,$3,$4,$5,'preference',$6,'[{"id":"opt-a","text":"批准 A"},{"id":"opt-b","text":"取消"}]'::jsonb,'[]'::jsonb,'[]'::jsonb,'{"environment":"production","reversibility":"reversible","affected_resources":["repo"]}'::jsonb,$7,$8,'RESOLVED',$9,$10)`,
            [
              reqId,
              `req-${reqId}`,
              opts.repo.repoId,
              taskId,
              opts.humanDecision.decisionKey,
              opts.humanDecision.question,
              opts.humanDecision.actionCategory,
              sha256Text(reqId),
              askAt,
              resAt,
            ],
          )
          await c.query(
            `INSERT INTO managed_decision_resolution (
               id, request_id, request_revision, input_digest, disposition,
               answer_option_id, answer, rationale, evidence_grade,
               basis_refs, actor, authority_refs, validity_conditions, context_digest, resolved_at
             ) VALUES ($1,$2,1,$3,'human_confirmed','opt-a','批准 A','owner approved','E3','[]'::jsonb,'{"kind":"human","id":"owner"}'::jsonb,'[]'::jsonb,'[]'::jsonb,$3,$4)`,
            [randomUUID(), reqId, sha256Text(reqId), resAt],
          )
          await c.query(
            `INSERT INTO managed_ticket_event (task_id, type, payload, occurred_at)
             VALUES ($1, 'ManagedTicketDecisionAnswered', $2::jsonb, $3)`,
            [taskId, JSON.stringify({ requestId: reqId, revision: 1 }), resAt],
          )
        }
      }

      if (i === 0) {
        const evDigest = sha256Text(`obl-ev-${taskId}`)
        for (let oi = 0; oi < totalObligations; oi++) {
          const oblId = `obl-${oi + 1}`
          const isCovered = oi < coveredCount
          const binding = isCovered
            ? {
                node_id: nodeId,
                node_key: nodeKey,
                stage: 'archive',
                commit_sha: opts.repo.headSha,
                evidence_digest: evDigest,
                ledger_revision: 1,
                verified_at: updatedAt,
              }
            : null
          if (isCovered) {
            await c.query(
              `INSERT INTO managed_workflow_evidence (
                 id, workflow_id, graph_version, node_id, stage, input_commit,
                 diff_digest, stage_digest, target_digest, result_digest, evidence_digest,
                 result, evidence, status, created_at
               ) VALUES ($1,$2,$3,$4,'verify',$5,$6,$7,$8,$9,$10,'{}'::jsonb,'{}'::jsonb,'VALID',$11)`,
              [
                randomUUID(),
                wfId,
                graphVersion,
                nodeId,
                opts.repo.headSha,
                sha256Text(`obl-diff-${taskId}`),
                sha256Text(`obl-st-${taskId}`),
                sha256Text(`obl-target-${nodeId}`),
                sha256Text(`obl-result-${nodeId}`),
                evDigest,
                updatedAt,
              ],
            )
          }
          obligations.push({
            obligation_id: oblId,
            text: `需求条款 ${oi + 1}`,
            text_digest: sha256Text(oblId),
            origin: 'requirements_checklist',
            status: 'ACTIVE',
            source_kind: 'intake',
            source_revision: 1,
            source_ref: {
              source_revision: 1,
              source_kind: 'intake',
              source_digest: sha256Text('src'),
              section_heading: null,
              line_start: oi + 1,
              line_end: oi + 1,
              char_start: 0,
              char_end: 10,
            },
            min_valid_ledger_revision: 1,
            assigned_node_keys: isCovered ? [nodeKey] : [],
            assigned_node_ids: isCovered ? [nodeId] : [],
            satisfied_by: binding,
          })
          if (binding !== null) {
            rootItems.push({
              obligation_id: oblId,
              text: `需求条款 ${oi + 1}`,
              node_key: nodeKey,
              commit_sha: opts.repo.headSha,
              evidence_digest: evDigest,
              ledger_revision: 1,
            })
          }
        }
      }
    }

    if (obligations.length > 0) {
      await c.query(
        `INSERT INTO managed_workflow_event (workflow_id, type, payload, occurred_at)
         VALUES ($1, 'ManagedWorkflowObligationLedgerUpdated', $2::jsonb, $3)`,
        [
          wfId,
          JSON.stringify({
            ledger_revision: 1,
            source_revision: 1,
            source_kind: 'intake',
            completion_target: target,
            obligations,
            non_goals: [],
            reason: 'seeded',
            updated_at: updatedAt,
          }),
          updatedAt,
        ],
      )
    }
    if (
      opts.withRootPassed ??
      (wfStatus === 'DONE' && (opts.uncoveredObligationCount ?? 0) === 0)
    ) {
      await c.query(
        `INSERT INTO managed_workflow_event (workflow_id, type, payload, occurred_at)
         VALUES ($1, 'ManagedWorkflowRootVerificationPassed', $2::jsonb, $3)`,
        [
          wfId,
          JSON.stringify({
            status: 'PASSED',
            graph_version: graphVersion,
            ledger_revision: 1,
            completion_target: target,
            integrated_commit: opts.repo.headSha,
            reused_single_node: childCount === 1,
            items: rootItems,
            verified_at: updatedAt,
          }),
          updatedAt,
        ],
      )
    }
  })

  return wfId
}

describe('#513: 按到期原始 Issue 计算交付率和无人交付率', () => {
  it('#496 十单基准回归：8 无人按期 + 1 拍板按期 + 1 拆绿子票但漏义务 -> 9/10 与 8/10', async () => {
    const t0 = '2026-10-10T00:00:00.000Z'
    const repo = await seedRepoAndPolicy({
      remoteUrl: 'https://github.com/acme/bench-10.git',
      policyAt: '2026-10-01T00:00:00.000Z',
    })

    // 1-8：8 张到期原单完全无人按期完成
    for (let n = 1; n <= 8; n++) {
      await seedOriginalIssueWorkflow({
        repo,
        externalIssue: `acme/bench-10#${n}`,
        createdAt: t0,
        completionTarget: 'merged',
        prNumberStart: 100 + n,
      })
    }

    // 9：1 张到期原单经过主人业务拍板后按期完成
    await seedOriginalIssueWorkflow({
      repo,
      externalIssue: 'acme/bench-10#9',
      createdAt: t0,
      completionTarget: 'merged',
      prNumberStart: 209,
      humanDecision: {
        actionCategory: 'business_tradeoff',
        decisionKey: 'pricing.tier.limit',
        question: '商业定价方案取舍确认',
        waitMs: 180_000,
      },
    })

    // 10：1 张到期原单拆出 4 张全部 MERGED/ARCHIVED/DONE 的绿色子票，但漏掉 1 条 #510 原始义务
    await seedOriginalIssueWorkflow({
      repo,
      externalIssue: 'acme/bench-10#10',
      createdAt: t0,
      completionTarget: 'merged',
      childCount: 4,
      prNumberStart: 300,
      withRootPassed: false,
      uncoveredObligationCount: 1,
    })

    const report = await evaluateAutonomyProductionReadiness({
      repoId: repo.repoId,
      since: '2026-10-09T00:00:00.000Z',
      until: '2026-10-12T00:00:00.000Z',
      now: () => '2026-10-12T00:00:00.000Z',
    })

    // v2 子票口径会被拆出的 4 张全绿子票拉高，但原单分母 D=10 严禁被拆票美化
    expect(report.cohorts.authorized_cohort.matured_tasks).toBe(13)
    expect(report.cohorts.authorized_cohort.delivered_unattended).toBe(12)

    const orig = report.original_issue_delivery
    expect(orig.all_original_issues.due_issues).toBe(10)
    expect(orig.all_original_issues.on_time_delivered).toBe(9)
    expect(orig.all_original_issues.unattended_on_time_delivered).toBe(8)
    expect(orig.all_original_issues.human_decided_on_time_delivered).toBe(1)
    expect(orig.all_original_issues.on_time_delivery_rate.rate).toBe(0.9)
    expect(orig.all_original_issues.unattended_on_time_delivery_rate.rate).toBe(0.8)
    expect(orig.all_original_issues.gap_breakdown.incomplete_obligations).toBe(1)
    expect(orig.all_original_issues.interventions.necessary_owner_decisions).toBe(1)
    expect(orig.all_original_issues.interventions.avoidable_technical_asks).toBe(0)
    expect(orig.authorized_original_issues.due_issues).toBe(10)
    expect(orig.authorized_original_issues.on_time_delivery_rate.rate).toBe(0.9)
    expect(orig.authorized_original_issues.unattended_on_time_delivery_rate.rate).toBe(0.8)

    const missedItem = orig.items.find((i) => i.issue_ref === '#10')
    expect(missedItem?.outcome).toBe('incomplete_obligations')
    expect(missedItem?.diagnostics.owner).toBe('root_verification')
    expect(missedItem?.obligations.uncovered_ids).toEqual(['obl-2'])
    expect(report.verdict_scope).toBe('per_completion_target')
    expect(report.single_version_certification.certified).toBe(false)
    expect(formatAutonomyReportText(report)).toContain('按期交付率=9/10 (90.0%)')
    expect(formatAutonomyReportText(report)).toContain('无人按期交付率=8/10 (80.0%)')
    expect(formatAutonomyTrialReportMarkdown(report)).toContain('无人按期交付率=8/10 (80.0%)')
  })

  it('覆盖零样本、零子票规划失败、跨主机同号去重、取消与末刻子票不顺延原始期限', async () => {
    const emptyReport = await evaluateAutonomyProductionReadiness({
      since: '2026-10-01T00:00:00.000Z',
      until: '2026-10-05T00:00:00.000Z',
      now: () => '2026-10-05T00:00:00.000Z',
    })
    expect(emptyReport.original_issue_delivery.all_original_issues.due_issues).toBe(0)
    expect(
      emptyReport.original_issue_delivery.all_original_issues.on_time_delivery_rate.rate,
    ).toBeNull()
    expect(
      emptyReport.original_issue_delivery.all_original_issues.on_time_delivery_rate
        .sample_sufficient,
    ).toBe(false)
    expect(formatAutonomyReportText(emptyReport)).toContain('样本不足 (0/0)')

    // 跨主机同号 (#7 on github.com vs #7 on ghe.corp.example) + 同仓库大小写/重驱去重
    const repoGh = await seedRepoAndPolicy({
      remoteUrl: 'https://github.com/acme/multi-host.git',
      policyAt: '2026-10-01T00:00:00.000Z',
    })
    const repoGhMirror = await seedRepoAndPolicy({
      remoteUrl: 'https://github.com/Acme/Multi-Host.git',
      policyAt: '2026-10-01T00:00:00.000Z',
    })
    const repoGhe = await seedRepoAndPolicy({
      remoteUrl: 'https://ghe.corp.example/acme/multi-host.git',
      policyAt: '2026-10-01T00:00:00.000Z',
    })
    expect(
      canonicalOriginalIssueIdentity('https://github.com/acme/multi-host.git', repoGh.repoId, '#7')
        .canonical_key,
    ).toBe(
      canonicalOriginalIssueIdentity(
        'https://github.com/Acme/Multi-Host.git',
        repoGhMirror.repoId,
        'Acme/Multi-Host#7',
      ).canonical_key,
    )
    expect(
      canonicalOriginalIssueIdentity(
        'https://ghe.corp.example/acme/multi-host.git',
        repoGhe.repoId,
        '#7',
      ).canonical_key,
    ).not.toBe(
      canonicalOriginalIssueIdentity('https://github.com/acme/multi-host.git', repoGh.repoId, '#7')
        .canonical_key,
    )

    // 首次接单 PAUSED，随后在另一条同仓大小写镜像记录上 redrive 成 DONE -> 去重为 1 个原单分母
    await seedOriginalIssueWorkflow({
      repo: repoGh,
      externalIssue: 'acme/multi-host#7',
      createdAt: '2026-10-10T00:00:00.000Z',
      updatedAt: '2026-10-10T01:00:00.000Z',
      status: 'PAUSED',
      currentGraphVersion: 0,
      childCount: 0,
      withRootPassed: false,
    })
    await seedOriginalIssueWorkflow({
      repo: repoGhMirror,
      externalIssue: '#7',
      createdAt: '2026-10-10T03:00:00.000Z',
      updatedAt: '2026-10-10T05:00:00.000Z',
      status: 'DONE',
      prNumberStart: 700,
    })
    // 另一台主机上的同名同号 #7 -> 独立分母
    await seedOriginalIssueWorkflow({
      repo: repoGhe,
      externalIssue: 'acme/multi-host#7',
      createdAt: '2026-10-10T00:00:00.000Z',
      status: 'DONE',
      prNumberStart: 701,
    })

    // 接单后规划失败（零子票）：cost 必须为 null（未知不填零），进入 gap_breakdown.zero_child_tickets
    await seedOriginalIssueWorkflow({
      repo: repoGh,
      externalIssue: 'acme/multi-host#8',
      createdAt: '2026-10-10T00:00:00.000Z',
      updatedAt: '2026-10-10T01:00:00.000Z',
      status: 'FAILED',
      currentGraphVersion: 0,
      childCount: 0,
      withRootPassed: false,
    })

    // 取消工作流：保留在分母 D
    await seedOriginalIssueWorkflow({
      repo: repoGh,
      externalIssue: 'acme/multi-host#9',
      createdAt: '2026-10-10T00:00:00.000Z',
      updatedAt: '2026-10-10T02:00:00.000Z',
      status: 'CANCELLED',
      childStatus: 'CANCELLED',
      withRootPassed: false,
    })

    // 末刻新建子票（T0+23h50m）：严禁顺延原单 T0+24h 到期线
    await seedOriginalIssueWorkflow({
      repo: repoGh,
      externalIssue: 'acme/multi-host#10',
      createdAt: '2026-10-10T00:00:00.000Z',
      updatedAt: '2026-10-10T23:55:00.000Z',
      status: 'RUNNING',
      childCreatedAt: '2026-10-10T23:50:00.000Z',
      childUpdatedAt: '2026-10-10T23:55:00.000Z',
      childStatus: 'RUNNING',
      withRootPassed: false,
    })

    // 重放检查点在 T0+25h（2026-10-11T01:00:00Z）：全部 5 张原单都已过 T0+24h 到期线
    const multiReport = await evaluateAutonomyProductionReadiness({
      since: '2026-10-09T00:00:00.000Z',
      until: '2026-10-11T01:00:00.000Z',
      now: () => '2026-10-11T01:00:00.000Z',
    })
    const allOrig = multiReport.original_issue_delivery.all_original_issues
    expect(allOrig.due_issues).toBe(5)
    expect(allOrig.unmatured_issues).toBe(0)
    expect(allOrig.on_time_delivered).toBe(2)
    expect(allOrig.unattended_on_time_delivered).toBe(2)
    expect(allOrig.gap_breakdown.zero_child_tickets).toBe(1)
    expect(allOrig.gap_breakdown.cancelled).toBe(1)
    expect(allOrig.gap_breakdown.timed_out_or_overdue).toBe(1)
    expect(allOrig.cost.unknown_usage_issues).toBeGreaterThanOrEqual(2)
    expect(allOrig.cost.total_cost_usd).toBeNull()
  })

  it('覆盖重复事件/重复询问、逾期补交不改写历史快照、漏接对账与未知证据、禁止事后调组', async () => {
    const repoAuth = await seedRepoAndPolicy({
      remoteUrl: 'https://github.com/acme/snapshot-check.git',
      policyAt: '2026-10-01T00:00:00.000Z',
    })
    const repoUnauth = await seedRepoAndPolicy({
      remoteUrl: 'https://github.com/acme/unauth-repo.git',
      preset: 'conservative',
      withPolicy: false,
    })

    const t0 = '2026-10-10T00:00:00.000Z'
    const lateAt = '2026-10-11T06:00:00.000Z' // T0 + 30h

    // 1) 超期但后来（T0+30h）补交的原单：先测 T0+25h（未完），再回填 T0+30h 完成并重算 T0+25h
    const overdueWfId = await seedOriginalIssueWorkflow({
      repo: repoAuth,
      externalIssue: 'acme/snapshot-check#20',
      createdAt: t0,
      updatedAt: '2026-10-10T10:00:00.000Z',
      status: 'RUNNING',
      childStatus: 'RUNNING',
      withRootPassed: false,
      prNumberStart: 820,
    })

    const snapBefore = await evaluateAutonomyProductionReadiness({
      repoId: repoAuth.repoId,
      since: '2026-10-09T00:00:00.000Z',
      until: '2026-10-11T01:00:00.000Z', // T0 + 25h
      now: () => '2026-10-11T01:00:00.000Z',
    })
    expect(snapBefore.original_issue_delivery.all_original_issues.due_issues).toBe(1)
    expect(snapBefore.original_issue_delivery.all_original_issues.on_time_delivered).toBe(0)
    expect(snapBefore.original_issue_delivery.all_original_issues.late_delivered.total).toBe(0)

    // 补交完成发生在 T0+30h（append-only 事件 + 更新行时间到 T0+30h）
    await asRole('keel_control', async (c) => {
      const nodeRow = (
        await c.query<{ id: string; ticket_task_id: string }>(
          'SELECT id, ticket_task_id FROM managed_workflow_node WHERE workflow_id=$1',
          [overdueWfId],
        )
      ).rows[0]
      if (nodeRow === undefined) throw new Error('missing node')
      await c.query(`UPDATE managed_workflow SET status='DONE', updated_at=$2 WHERE id=$1`, [
        overdueWfId,
        lateAt,
      ])
      await c.query(
        `UPDATE managed_workflow_node SET status='ARCHIVED', updated_at=$2 WHERE id=$1`,
        [nodeRow.id, lateAt],
      )
      await c.query(`UPDATE managed_ticket_task SET status='DONE', updated_at=$2 WHERE id=$1`, [
        nodeRow.ticket_task_id,
        lateAt,
      ])
      await c.query(
        `INSERT INTO managed_workflow_event (workflow_id, type, payload, occurred_at)
         VALUES ($1, 'ManagedWorkflowNodeArchived', $2::jsonb, $3)`,
        [overdueWfId, JSON.stringify({ nodeId: nodeRow.id, nodeKey: 'n1' }), lateAt],
      )
      await c.query(
        `INSERT INTO managed_workflow_event (workflow_id, type, payload, occurred_at)
         VALUES ($1, 'ManagedWorkflowStatusChanged', '{"to":"DONE"}'::jsonb, $2)`,
        [overdueWfId, lateAt],
      )
      await c.query(
        `INSERT INTO managed_workflow_event (workflow_id, type, payload, occurred_at)
         VALUES ($1, 'ManagedWorkflowRootVerificationPassed', $2::jsonb, $3)`,
        [
          overdueWfId,
          JSON.stringify({
            status: 'PASSED',
            graph_version: 1,
            ledger_revision: 1,
            completion_target: 'merged',
            integrated_commit: repoAuth.headSha,
            reused_single_node: true,
            items: [
              {
                obligation_id: 'obl-1',
                text: '需求条款 1',
                node_key: 'n1',
                commit_sha: repoAuth.headSha,
                evidence_digest: sha256Text(`obl-ev-${nodeRow.ticket_task_id}`),
                ledger_revision: 1,
              },
            ],
            verified_at: lateAt,
          }),
          lateAt,
        ],
      )
      await c.query(
        `INSERT INTO managed_ticket_event (task_id, type, payload, occurred_at)
         VALUES ($1, 'ManagedTicketCompleted', '{"stage":"land","completionTarget":"merged"}'::jsonb, $2)`,
        [nodeRow.ticket_task_id, lateAt],
      )
      for (const stName of ['execute', 'verify', 'review', 'land'] as const) {
        const evidence =
          stName === 'verify'
            ? { verify_gate: { commit: repoAuth.headSha, exit_code: 0 } }
            : stName === 'review'
              ? { review_gate: { reviewed_commit: repoAuth.headSha, open_findings: 0 } }
              : null
        await c.query(
          `INSERT INTO managed_ticket_stage (
             id, task_id, stage, attempt, status, package_digest, baseline_commit, input_commit,
             output_commit, input_digest, usage, evidence, started_at, ended_at
           ) VALUES ($1,$2,$3,1,'SUCCEEDED',$4,$5,$5,$5,$6,$7::jsonb,$8::jsonb,$9,$9)`,
          [
            randomUUID(),
            nodeRow.ticket_task_id,
            stName,
            repoAuth.pkgDigest,
            repoAuth.headSha,
            sha256Text(`late-${nodeRow.ticket_task_id}-${stName}`),
            JSON.stringify({
              tokens_in: 100,
              tokens_out: 50,
              cost_usd: 0.025,
              cost_basis: 'billed',
            }),
            evidence === null ? null : JSON.stringify(evidence),
            lateAt,
          ],
        )
      }
      await seedTaskMergedDeliveryArtifacts(c, {
        repo: repoAuth,
        wfId: overdueWfId,
        graphVersion: 1,
        nodeId: nodeRow.id,
        taskId: nodeRow.ticket_task_id,
        prNum: 820,
        createdAt: lateAt,
        completedAt: lateAt,
      })
    })

    // 历史时点 T0+25h 重算必须与之前完全一致（不回改历史快照）
    const snapBeforeReplay = await evaluateAutonomyProductionReadiness({
      repoId: repoAuth.repoId,
      since: '2026-10-09T00:00:00.000Z',
      until: '2026-10-11T01:00:00.000Z',
      now: () => '2026-10-12T00:00:00.000Z',
    })
    expect(snapBeforeReplay.original_issue_delivery.all_original_issues).toEqual(
      snapBefore.original_issue_delivery.all_original_issues,
    )

    // 到 T0+36h（until = 2026-10-11T12:00:00Z）查询可见逾期补交计入 late_delivered，但不算 on_time_delivered
    const snapAfterLate = await evaluateAutonomyProductionReadiness({
      repoId: repoAuth.repoId,
      since: '2026-10-09T00:00:00.000Z',
      until: '2026-10-11T12:00:00.000Z',
      now: () => '2026-10-11T12:00:00.000Z',
    })
    expect(snapAfterLate.original_issue_delivery.all_original_issues.on_time_delivered).toBe(0)
    expect(snapAfterLate.original_issue_delivery.all_original_issues.late_delivered).toEqual({
      total: 1,
      unattended: 1,
      with_human: 0,
    })

    // 2) 重复事件 + 技术误举手重复询问 + 缺失 review 证据（UNKNOWN）+ 接单后撤销策略仍留预授权组
    await seedOriginalIssueWorkflow({
      repo: repoAuth,
      externalIssue: 'acme/snapshot-check#21',
      createdAt: t0,
      duplicateBoundEvent: true,
      duplicateTicketCompletedEvent: true,
      omitChildStagesAndArtifacts: true,
      omitChildUsage: true,
      humanDecision: {
        actionCategory: 'supervisor.environment_recovery',
        decisionKey: 'tech.lint.timeout',
        question: '技术工具超时请示',
        repeatCount: 2,
      },
      prNumberStart: 821,
    })
    await seedOriginalIssueWorkflow({
      repo: repoUnauth,
      externalIssue: 'acme/unauth-repo#30',
      createdAt: t0,
      completionTarget: 'branch_ready',
      authorized: false,
      prNumberStart: 830,
    })
    if (repoAuth.policyUuid !== null) {
      await revokeDelegationPolicy(
        repoAuth.policyUuid,
        'owner-513',
        'post-intake revoke test',
        '2026-10-11T08:00:00.000Z',
      )
    }

    // 3) intake_status 中的 queued_capacity 进入漏接分母；blocked_dependency/filtered_out 单列
    await asRole('keel_control', async (c) => {
      await c.query(
        `INSERT INTO repo_issue_intake_status (
           repo_id, issue_number, issue_title, status, reason, first_seen_at, updated_at
         ) VALUES
           ($1, 22, 'queued slot missed', 'queued_capacity', '并发已满', $2, $2),
           ($1, 23, 'blocked dep', 'blocked_dependency', '等前置 #1', $2, $2),
           ($1, 24, 'filtered out', 'filtered_out', '缺少标签', $2, $2)`,
        [repoAuth.repoId, t0],
      )
    })

    // 4) 通过 CLI `--source-issues` 对账来源清单漏接（#25）
    const tmpDir = await mkdtemp(join(tmpdir(), 'keel-513-cli-'))
    cleanDirs.push(tmpDir)
    const srcManifestPath = join(tmpDir, 'source-issues.json')
    await writeFile(
      srcManifestPath,
      JSON.stringify([
        {
          repo_id: repoAuth.repoId,
          remote_url: repoAuth.remoteUrl,
          external_issue: 'acme/snapshot-check#25',
          opened_at: t0,
          completion_target: 'merged',
        },
      ]),
    )

    const cliLogs: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((msg: unknown) => {
      cliLogs.push(String(msg))
    })
    try {
      await managedMain([
        'autonomy-report',
        '--since',
        '2026-10-09T00:00:00.000Z',
        '--until',
        '2026-10-11T12:00:00.000Z',
        '--source-issues',
        srcManifestPath,
        '--json',
      ])
    } finally {
      spy.mockRestore()
    }

    const cliReport = JSON.parse(cliLogs[0] ?? '{}') as AutonomyEvaluationReport
    const allM = cliReport.original_issue_delivery.all_original_issues
    const authM = cliReport.original_issue_delivery.authorized_original_issues

    // 全部：#20(late) + #21(unknown evidence) + #22(queued_capacity missed) + #25(source_manifest missed) + #30(unauth DONE) = 5
    // 预授权：#20 + #21 + #22 + #25 = 4（#30 不在预授权组；#21 即使失败且事后撤权也禁止调出预授权组）
    expect(cliReport.original_issue_delivery.intake_reconciliation).toEqual({
      blocked_dependency_observed: 1,
      filtered_out_observed: 1,
      queued_capacity_missed: 1,
      source_manifest_missed: 1,
    })
    expect(allM.due_issues).toBe(5)
    expect(authM.due_issues).toBe(4)
    expect(allM.on_time_delivered).toBe(1) // 仅 #30 按期完成
    expect(authM.on_time_delivered).toBe(0)
    expect(authM.gap_breakdown.missed_intake).toBe(2)
    expect(authM.gap_breakdown.evidence_unknown_or_violation).toBe(1)
    expect(authM.unknown_evidence_issues).toBe(1)
    expect(authM.interventions.avoidable_technical_asks).toBe(2)
    expect(authM.interventions.repeated_decision_asks).toBe(1)
    expect(authM.cost.total_cost_usd).toBeNull()
    expect(authM.cost.unknown_usage_issues).toBeGreaterThanOrEqual(3)
  })

  it('delta-repair 升版图沿用 v1 已归档节点（v2 节点 ticket_task_id=NULL）时，双口径均正确回溯实体任务与归档证据 (#515)', async () => {
    const repo = await seedRepoAndPolicy({
      remoteUrl: 'https://github.com/acme/delta-carry.git',
      preset: 'high_autonomy',
      policyAt: '2026-10-01T00:00:00.000Z',
    })
    const t0 = '2026-10-10T00:00:00.000Z'
    const doneAt = '2026-10-10T02:00:00.000Z'
    const wfId = await seedOriginalIssueWorkflow({
      repo,
      externalIssue: 'acme/delta-carry#88',
      createdAt: t0,
      updatedAt: doneAt,
      status: 'DONE',
      initialWorkflowStatus: 'RUNNING',
      withRootPassed: false,
      currentGraphVersion: 1,
      childCount: 1,
      runtimeVersion: '0.11.6',
      prNumberStart: 101,
    })

    await asRole('keel_control', async (c) => {
      const v1Node = (
        await c.query<{ ticket_task_id: string }>(
          `SELECT ticket_task_id FROM managed_workflow_node WHERE workflow_id=$1 AND graph_version=1 LIMIT 1`,
          [wfId],
        )
      ).rows[0]
      if (v1Node === undefined) throw new Error('missing v1 node')
      await c.query(
        `UPDATE managed_workflow_graph SET status='SUPERSEDED' WHERE workflow_id=$1 AND version=1`,
        [wfId],
      )
      await c.query(
        `INSERT INTO managed_workflow_graph (workflow_id, version, plan_digest, plan, status, created_at)
         VALUES ($1, 2, $2, '{}'::jsonb, 'COMMITTED', $3)`,
        [wfId, sha256Text('plan-v2'), doneAt],
      )
      await c.query(
        `INSERT INTO managed_workflow_node (
           id, workflow_id, graph_version, node_key, ticket_id, ticket_title, ticket_size,
           depends_on, scope_paths, acceptance, status, ticket_task_id, output_commit, created_at, updated_at
         ) VALUES ($1,$2,2,'n1','T-1','子任务 1','XS','[]'::jsonb,'["src"]'::jsonb,'["ok"]'::jsonb,'ARCHIVED',NULL,$3,$4,$4)`,
        [randomUUID(), wfId, repo.headSha, doneAt],
      )
      await c.query(
        `INSERT INTO managed_workflow_event (workflow_id, type, payload, occurred_at)
         VALUES
           ($1, 'ManagedWorkflowGraphCommitted', '{"version":2}'::jsonb, $2),
           ($1, 'ManagedWorkflowRootVerificationPassed', $3::jsonb, $2)`,
        [
          wfId,
          doneAt,
          JSON.stringify({
            status: 'PASSED',
            graph_version: 2,
            ledger_revision: 1,
            completion_target: 'merged',
            integrated_commit: repo.headSha,
            reused_single_node: true,
            items: [
              {
                obligation_id: 'obl-1',
                text: '需求条款 1',
                node_key: 'n1',
                commit_sha: repo.headSha,
                evidence_digest: sha256Text(`obl-ev-${v1Node.ticket_task_id}`),
                ledger_revision: 1,
              },
            ],
            verified_at: doneAt,
          }),
        ],
      )
      await c.query(
        `UPDATE managed_workflow SET status='DONE', current_graph_version=2, updated_at=$2 WHERE id=$1`,
        [wfId, doneAt],
      )
    })

    const rep = await evaluateAutonomyProductionReadiness({
      repoId: repo.repoId,
      since: '2026-10-09T00:00:00.000Z',
      until: '2026-10-11T12:00:00.000Z',
      now: () => '2026-10-11T12:00:00.000Z',
    })
    expect(rep.original_issue_delivery.all_original_issues.due_issues).toBe(1)
    expect(rep.original_issue_delivery.all_original_issues.on_time_delivered).toBe(1)
    expect(rep.original_issue_delivery.all_original_issues.unattended_on_time_delivered).toBe(1)
    expect(rep.merged_original_issues.authorized_cohort.on_time_unattended).toBe(1)
  })

  it('#555 同键不同主体（套餐 A vs 套餐 B）不计重复询问，同主体重问与菜单清洗/主动覆盖边界准确', async () => {
    const repo = await seedRepoAndPolicy({
      remoteUrl: 'https://github.com/acme/repeat-scope.git',
      preset: 'high_autonomy',
      policyAt: '2026-10-01T00:00:00.000Z',
    })
    const t0 = '2026-10-10T00:00:00.000Z'
    const doneAt = '2026-10-10T03:00:00.000Z'
    await seedOriginalIssueWorkflow({
      repo,
      externalIssue: 'acme/repeat-scope#55',
      createdAt: t0,
      updatedAt: doneAt,
      status: 'DONE',
      prNumberStart: 55,
    })

    const taskRow = await asRole('keel_control', (c) =>
      c.query<{ id: string }>(`SELECT id FROM managed_ticket_task WHERE repo_id = $1 LIMIT 1`, [
        repo.repoId,
      ]),
    )
    const taskId = taskRow.rows[0]?.id
    if (!taskId) throw new Error('missing taskId for #555 scope test')

    await asRole('keel_control', async (c) => {
      // 1) price.adjust 两次均针对 套餐 A -> 重复询问 = 1
      for (const offsetMin of [10, 20]) {
        const reqId = randomUUID()
        const cAt = new Date(Date.parse(t0) + offsetMin * 60_000).toISOString()
        const rAt = new Date(Date.parse(t0) + (offsetMin + 1) * 60_000).toISOString()
        await c.query(
          `INSERT INTO managed_decision_request (
             id, revision, idempotency_key, project_id, repo_id, managed_ticket_task_id,
             decision_key, kind, question, options, constraints, missing_information,
             impact, action_category, input_digest, status, created_at, updated_at
           ) VALUES ($1,1,$2,$3,$3,$4,'price.adjust','preference','是否上调 套餐 A 价格？',
             '[{"id":"opt-1","text":"上调"},{"id":"opt-2","text":"保持"}]'::jsonb,'[]'::jsonb,'[]'::jsonb,
             '{"environment":"production","reversibility":"reversible","affected_resources":["plan:A"]}'::jsonb,
             'ticket_stage',$5,'RESOLVED',$6,$7)`,
          [reqId, `k-${reqId}`, repo.repoId, taskId, sha256Text(reqId), cAt, rAt],
        )
        await c.query(
          `INSERT INTO managed_decision_resolution (
             id, request_id, request_revision, input_digest, disposition,
             answer_option_id, answer, rationale, evidence_grade,
             basis_refs, actor, authority_refs, validity_conditions, context_digest, resolved_at
           ) VALUES ($1,$2,1,$3,'human_confirmed','opt-1','上调','owner ok','E3','[]'::jsonb,
             '{"kind":"human","id":"owner"}'::jsonb,'[]'::jsonb,'[]'::jsonb,$3,$4)`,
          [randomUUID(), reqId, sha256Text(reqId), rAt],
        )
      }

      // 2) price.adjust 针对 套餐 B（不同主体与资源）-> 不算重复，repeated_decision_asks 仍为 1
      const reqB = randomUUID()
      const bAt = new Date(Date.parse(t0) + 30 * 60_000).toISOString()
      const bResAt = new Date(Date.parse(t0) + 31 * 60_000).toISOString()
      await c.query(
        `INSERT INTO managed_decision_request (
           id, revision, idempotency_key, project_id, repo_id, managed_ticket_task_id,
           decision_key, kind, question, options, constraints, missing_information,
           impact, action_category, input_digest, status, created_at, updated_at
         ) VALUES ($1,1,$2,$3,$3,$4,'price.adjust','preference','是否上调 套餐 B 价格？',
           '[{"id":"opt-1","text":"上调"},{"id":"opt-2","text":"保持"}]'::jsonb,'[]'::jsonb,'[]'::jsonb,
           '{"environment":"production","reversibility":"reversible","affected_resources":["plan:B"]}'::jsonb,
           'ticket_stage',$5,'RESOLVED',$6,$7)`,
        [reqB, `k-${reqB}`, repo.repoId, taskId, sha256Text(reqB), bAt, bResAt],
      )
      await c.query(
        `INSERT INTO managed_decision_resolution (
           id, request_id, request_revision, input_digest, disposition,
           answer_option_id, answer, rationale, evidence_grade,
           basis_refs, actor, authority_refs, validity_conditions, context_digest, resolved_at
         ) VALUES ($1,$2,1,$3,'human_confirmed','opt-1','上调','owner ok','E3','[]'::jsonb,
           '{"kind":"human","id":"owner"}'::jsonb,'[]'::jsonb,'[]'::jsonb,$3,$4)`,
        [randomUUID(), reqB, sha256Text(reqB), bResAt],
      )

      // 3) 同一 decision_key 下针对不同 head_sha 的两次重新批准 -> 不算重复
      for (const sha of ['1'.repeat(40), '2'.repeat(40)]) {
        const reqSha = randomUUID()
        const sAt = new Date(Date.parse(t0) + 40 * 60_000).toISOString()
        const sResAt = new Date(Date.parse(t0) + 41 * 60_000).toISOString()
        await c.query(
          `INSERT INTO managed_decision_request (
             id, revision, idempotency_key, project_id, repo_id, managed_ticket_task_id,
             decision_key, kind, question, options, constraints, missing_information,
             impact, action_category, input_digest, status, created_at, updated_at
           ) VALUES ($1,1,$2,$3,$3,$4,'merge_pr.redline','approval',$5,
             '[{"id":"opt-1","text":"批准"},{"id":"opt-2","text":"拒绝"}]'::jsonb,$6::jsonb,'[]'::jsonb,
             '{"environment":"production","reversibility":"reversible","affected_resources":[".github/workflows/ci.yml"]}'::jsonb,
             'merge_pr.redline',$7,'RESOLVED',$8,$9)`,
          [
            reqSha,
            `k-${reqSha}`,
            repo.repoId,
            taskId,
            `批准合并提交 ${sha.slice(0, 7)}`,
            JSON.stringify([`head_sha:${sha}`]),
            sha256Text(reqSha),
            sAt,
            sResAt,
          ],
        )
        await c.query(
          `INSERT INTO managed_decision_resolution (
             id, request_id, request_revision, input_digest, disposition,
             answer_option_id, answer, rationale, evidence_grade,
             basis_refs, actor, authority_refs, validity_conditions, context_digest, resolved_at
           ) VALUES ($1,$2,1,$3,'human_confirmed','opt-1','批准','owner ok','E3','[]'::jsonb,
             '{"kind":"human","id":"owner"}'::jsonb,'[]'::jsonb,'[]'::jsonb,$3,$4)`,
          [randomUUID(), reqSha, sha256Text(reqSha), sResAt],
        )
      }

      // 4) 内部监督菜单换版（rev 1 14 项菜单 SUPERSEDED -> rev 2 清洗后 WAITING_HUMAN -> human_confirmed）仅计 1 次询问
      const reqMenu = randomUUID()
      const m1At = new Date(Date.parse(t0) + 50 * 60_000).toISOString()
      const m2At = new Date(Date.parse(t0) + 51 * 60_000).toISOString()
      const m3At = new Date(Date.parse(t0) + 52 * 60_000).toISOString()
      await c.query(
        `INSERT INTO managed_decision_request (
           id, revision, idempotency_key, project_id, repo_id, managed_ticket_task_id,
           decision_key, kind, question, options, constraints, missing_information,
           impact, action_category, input_digest, status, created_at, updated_at
         ) VALUES
           ($1,1,$2,$3,$3,$4,'legacy.menu','recovery','旧版内部监督菜单',
            '[{"id":"option-1","text":"reobserve_checks"},{"id":"option-2","text":"reverify"},{"id":"option-3","text":"rework"}]'::jsonb,
            '[]'::jsonb,'[]'::jsonb,'{"environment":"local","reversibility":"reversible","affected_resources":["src"]}'::jsonb,
            'supervisor_recovery',$5,'SUPERSEDED',$6,$7),
           ($1,2,$8,$3,$3,$4,'legacy.menu','preference','清洗后业务问题',
            '[{"id":"option-1","text":"仅用方案 X"},{"id":"option-2","text":"暂停并等待"}]'::jsonb,
            '[]'::jsonb,'[]'::jsonb,'{"environment":"local","reversibility":"reversible","affected_resources":["src"]}'::jsonb,
            'business_tradeoff',$9,'RESOLVED',$7,$10)`,
        [
          reqMenu,
          `k-${reqMenu}-r1`,
          repo.repoId,
          taskId,
          sha256Text(`${reqMenu}-1`),
          m1At,
          m2At,
          `k-${reqMenu}-r2`,
          sha256Text(`${reqMenu}-2`),
          m3At,
        ],
      )
      await c.query(
        `INSERT INTO managed_ticket_event (task_id, type, payload, occurred_at)
         VALUES ($1, 'ManagedTicketDecisionEscalated', $2::jsonb, $3)`,
        [taskId, JSON.stringify({ requestId: reqMenu, revision: 1 }), m1At],
      )
      await c.query(
        `INSERT INTO managed_decision_resolution (
           id, request_id, request_revision, input_digest, disposition,
           answer_option_id, answer, rationale, evidence_grade,
           basis_refs, actor, authority_refs, validity_conditions, context_digest, resolved_at
         ) VALUES ($1,$2,2,$3,'human_confirmed','option-1','仅用方案 X','owner ok','E3','[]'::jsonb,
           '{"kind":"human","id":"owner"}'::jsonb,'[]'::jsonb,'[]'::jsonb,$3,$4)`,
        [randomUUID(), reqMenu, sha256Text(`${reqMenu}-2`), m3At],
      )

      // 5) 先自动 delegated 后由维护者主动 override：计 1 次 human_actions，不计为 repeated_decision_asks
      const reqOv = randomUUID()
      const ov1At = new Date(Date.parse(t0) + 60 * 60_000).toISOString()
      const ov2At = new Date(Date.parse(t0) + 61 * 60_000).toISOString()
      await c.query(
        `INSERT INTO managed_decision_request (
           id, revision, idempotency_key, project_id, repo_id, managed_ticket_task_id,
           decision_key, kind, question, options, constraints, missing_information,
           impact, action_category, input_digest, status, created_at, updated_at
         ) VALUES
           ($1,1,$2,$3,$3,$4,'doc.lang','preference','文档语言？',
            '[{"id":"o1","text":"中文"},{"id":"o2","text":"英文"}]'::jsonb,
            '[]'::jsonb,'[]'::jsonb,'{"environment":"local","reversibility":"reversible","affected_resources":["docs"]}'::jsonb,
            'ticket_stage',$5,'SUPERSEDED',$6,$7),
           ($1,2,$8,$3,$3,$4,'doc.lang','preference','文档语言？',
            '[{"id":"o1","text":"中文"},{"id":"o2","text":"英文"}]'::jsonb,
            '[]'::jsonb,'[]'::jsonb,'{"environment":"local","reversibility":"reversible","affected_resources":["docs"]}'::jsonb,
            'ticket_stage',$9,'RESOLVED',$7,$7)`,
        [
          reqOv,
          `k-${reqOv}-r1`,
          repo.repoId,
          taskId,
          sha256Text(`${reqOv}-1`),
          ov1At,
          ov2At,
          `k-${reqOv}-r2`,
          sha256Text(`${reqOv}-2`),
        ],
      )
      await c.query(
        `INSERT INTO managed_decision_resolution (
           id, request_id, request_revision, input_digest, disposition,
           answer_option_id, answer, rationale, evidence_grade,
           basis_refs, actor, authority_refs, validity_conditions, context_digest, resolved_at
         ) VALUES
           ($1,$2,1,$3,'delegated','o2','英文','auto delegated','E1','[]'::jsonb,
            '{"kind":"tianwen","id":"tianwen"}'::jsonb,'[]'::jsonb,'[]'::jsonb,$3,$4),
           ($5,$2,2,$6,'human_confirmed','o1','中文','owner override','E3','[]'::jsonb,
            '{"kind":"human","id":"owner"}'::jsonb,'[]'::jsonb,'[]'::jsonb,$6,$7)`,
        [
          randomUUID(),
          reqOv,
          sha256Text(`${reqOv}-1`),
          ov1At,
          randomUUID(),
          sha256Text(`${reqOv}-2`),
          ov2At,
        ],
      )
      await c.query(
        `INSERT INTO managed_ticket_event (task_id, type, payload, occurred_at)
         VALUES ($1, 'ManagedTicketDecisionOverridden', $2::jsonb, $3)`,
        [taskId, JSON.stringify({ requestId: reqOv, priorRevision: 1, newRevision: 2 }), ov2At],
      )
    })

    const rep = await evaluateAutonomyProductionReadiness({
      repoId: repo.repoId,
      since: '2026-10-09T00:00:00.000Z',
      until: '2026-10-11T12:00:00.000Z',
      now: () => '2026-10-11T12:00:00.000Z',
    })
    const m = rep.original_issue_delivery.all_original_issues
    expect(m.on_time_delivered).toBe(1)
    expect(m.human_decided_on_time_delivered).toBe(1)
    expect(m.unattended_on_time_delivered).toBe(0)
    expect(m.interventions.repeated_decision_asks).toBe(1)
    expect(m.interventions.human_actions).toBe(7)
    expect(m.interventions.total).toBe(7)
    const ovItem = rep.original_issue_delivery.items[0]?.interventions.episode_audits?.find(
      (ep) => ep.episode_kind === 'human_override',
    )
    expect(ovItem?.dedup_basis).toBe('human_override:revision=2')
    const menuEp = rep.original_issue_delivery.items[0]?.interventions.episode_audits?.find(
      (ep) => ep.decision_key === 'legacy.menu',
    )
    expect(menuEp?.revisions).toEqual([1, 2])
    expect(menuEp?.wait_ms).toBe(120_000)

    // 纯函数重放边界验证：
    // 1) PROCESSING（发 ManagedTicketDecisionRequested）后被委托（delegated）：0 介入；mid-PROCESSING 回放维持 PROCESSING
    // 2) owner_required 后在 until 之后被 cancelStaleDecisionRequestForReevalInTx 原地 CANCELLED：回放 until 必须恢复 WAITING_HUMAN
    const reqProcId = randomUUID()
    const procNormMid = normalizeRequestsAsOf(
      [
        {
          request_id: reqProcId,
          revision: 1,
          task_id: taskId,
          decision_key: 'doc.style',
          kind: 'preference',
          question: '中文还是英文？',
          action_category: 'ticket_stage',
          status: 'SUPERSEDED',
          created_at: '2026-10-10T00:00:00.000Z',
          updated_at: '2026-10-10T00:02:00.000Z',
          disposition: null,
          resolution_actor: null,
          resolved_at: null,
        },
        {
          request_id: reqProcId,
          revision: 2,
          task_id: taskId,
          decision_key: 'doc.style',
          kind: 'preference',
          question: '中文还是英文？',
          action_category: 'ticket_stage',
          status: 'RESOLVED',
          created_at: '2026-10-10T00:02:00.000Z',
          updated_at: '2026-10-10T00:02:00.000Z',
          disposition: 'delegated',
          resolution_actor: { kind: 'policy' },
          resolved_at: '2026-10-10T00:02:00.000Z',
        },
      ],
      [
        {
          type: 'ManagedTicketDecisionRequested',
          payload: { requestId: reqProcId, requestRevision: 1 },
          occurred_at: '2026-10-10T00:00:00.000Z',
        },
      ],
      Date.parse('2026-10-10T00:01:00.000Z'),
    )
    expect(procNormMid).toHaveLength(1)
    expect(procNormMid[0]?.status).toBe('PROCESSING')

    const reqCancelledId = randomUUID()
    const cancelNormMid = normalizeRequestsAsOf(
      [
        {
          request_id: reqCancelledId,
          revision: 1,
          task_id: taskId,
          decision_key: 'scope.check',
          kind: 'preference',
          question: '继续？',
          action_category: 'business_tradeoff',
          status: 'CANCELLED',
          created_at: '2026-10-10T00:00:00.000Z',
          updated_at: '2026-10-10T00:05:00.000Z',
          disposition: 'owner_required',
          resolution_actor: { kind: 'tianwen' },
          resolved_at: '2026-10-10T00:01:00.000Z',
        },
      ],
      [],
      Date.parse('2026-10-10T00:02:00.000Z'),
    )
    expect(cancelNormMid[0]?.status).toBe('WAITING_HUMAN')
    const procFinalAudit = auditHumanInterventions({
      taskId,
      ticketTitle: 'proc-to-delegated',
      lastError: null,
      requestsAsOf: [
        {
          request_id: reqProcId,
          revision: 1,
          task_id: taskId,
          decision_key: 'doc.style',
          kind: 'preference',
          question: '中文还是英文？',
          action_category: 'ticket_stage',
          options: [],
          constraints: [],
          impact: null,
          status: 'SUPERSEDED',
          created_at: '2026-10-10T00:00:00.000Z',
          updated_at: '2026-10-10T00:02:00.000Z',
          disposition: null,
          resolution_actor: null,
          resolved_at: null,
        },
        {
          request_id: reqProcId,
          revision: 2,
          task_id: taskId,
          decision_key: 'doc.style',
          kind: 'preference',
          question: '中文还是英文？',
          action_category: 'ticket_stage',
          options: [],
          constraints: [],
          impact: null,
          status: 'RESOLVED',
          created_at: '2026-10-10T00:02:00.000Z',
          updated_at: '2026-10-10T00:02:00.000Z',
          disposition: 'delegated',
          resolution_actor: { kind: 'policy' },
          resolved_at: '2026-10-10T00:02:00.000Z',
        },
      ],
      eventsAsOf: [
        {
          type: 'ManagedTicketDecisionRequested',
          payload: { requestId: reqProcId, requestRevision: 1 },
          occurred_at: '2026-10-10T00:00:00.000Z',
        },
      ],
      priorRecoveryAttempts: 0,
      endMs: Date.parse('2026-10-10T00:05:00.000Z'),
      endIso: '2026-10-10T00:05:00.000Z',
    })
    expect(procFinalAudit.uniqueCount).toBe(0)
    expect(procFinalAudit.waitDurationsMs).toEqual([])
  })

  it('#555/#556 单原单触达证据对账：4 次未答触达 + 1 次通知 4 次重投 + 1 次跨两版答复 + 1 次人工解卡，区分未交付与未知', async () => {
    const repo = await seedRepoAndPolicy({
      remoteUrl: 'https://github.com/acme/outreach-audit.git',
      preset: 'high_autonomy',
      policyAt: '2026-10-01T00:00:00.000Z',
    })
    await asOwner((c) =>
      c.query(`UPDATE repo SET issue_writeback = 'comment' WHERE id = $1`, [repo.repoId]),
    )

    const t0 = '2026-10-10T00:00:00.000Z'
    const wfId = await seedOriginalIssueWorkflow({
      repo,
      externalIssue: 'acme/outreach-audit#99',
      createdAt: t0,
      updatedAt: '2026-10-10T03:00:00.000Z',
      status: 'RUNNING',
      childCount: 5,
      childStatus: 'WAITING_HUMAN',
      withRootPassed: false,
      prNumberStart: 99,
    })

    const taskRows = await asRole('keel_control', (c) =>
      c.query<{ id: string }>(
        `SELECT id FROM managed_ticket_task WHERE repo_id = $1 ORDER BY created_at ASC, ticket_id ASC`,
        [repo.repoId],
      ),
    )
    const taskIds = taskRows.rows.map((r) => r.id)
    const [childTaskId0, childTaskId1, childTaskId2, childTaskId3, mainTaskId] = taskIds
    if (!childTaskId0 || !childTaskId1 || !childTaskId2 || !childTaskId3 || !mainTaskId) {
      throw new Error('missing 5 child taskIds for outreach test')
    }

    const reqDeliveredRetried = randomUUID()
    const reqDeliveredSingle = randomUUID()
    const reqUndelivered = randomUUID()
    const reqUnknown = randomUUID()
    const reqAnsweredTwoRevs = randomUUID()

    await asRole('keel_control', async (c) => {
      // A) 4 次独立未答 WAITING_HUMAN 询问（分属同原单下的 4 个子任务，各自主题不同 -> 0 次重复）
      const unansReqs = [
        {
          id: reqDeliveredRetried,
          childTaskId: childTaskId0,
          key: 'scope.api',
          q: '是否开放 API？',
          min: 10,
        },
        {
          id: reqDeliveredSingle,
          childTaskId: childTaskId1,
          key: 'scope.ui',
          q: '是否保留暗色主题？',
          min: 20,
        },
        {
          id: reqUndelivered,
          childTaskId: childTaskId2,
          key: 'scope.cli',
          q: '是否新增 CLI 别名？',
          min: 30,
        },
        {
          id: reqUnknown,
          childTaskId: childTaskId3,
          key: 'scope.docs',
          q: '是否更新 CHANGELOG？',
          min: 40,
        },
      ]
      for (const item of unansReqs) {
        const at = new Date(Date.parse(t0) + item.min * 60_000).toISOString()
        await c.query(
          `INSERT INTO managed_decision_request (
             id, revision, idempotency_key, project_id, repo_id, managed_ticket_task_id,
             decision_key, kind, question, options, constraints, missing_information,
             impact, action_category, input_digest, status, created_at, updated_at
           ) VALUES ($1,1,$2,$3,$3,$4,$5,'preference',$6,
             '[{"id":"o1","text":"是"},{"id":"o2","text":"否"}]'::jsonb,'[]'::jsonb,'[]'::jsonb,
             '{"environment":"production","reversibility":"reversible","affected_resources":["src"]}'::jsonb,
             'business_tradeoff',$7,'WAITING_HUMAN',$8,$8)`,
          [
            item.id,
            `k-${item.id}`,
            repo.repoId,
            item.childTaskId,
            item.key,
            item.q,
            sha256Text(item.id),
            at,
          ],
        )
        await c.query(
          `INSERT INTO managed_ticket_event (task_id, type, payload, occurred_at)
           VALUES ($1, 'ManagedTicketDecisionEscalated', $2::jsonb, $3)`,
          [item.childTaskId, JSON.stringify({ requestId: item.id, revision: 1 }), at],
        )
      }

      // 注入 issue_delivery：1) 1 次通知重投 4 次终交付，2) 1 次直接交付，3) 1 次未交付，4) reqUnknown 故意缺行
      await c.query(
        `INSERT INTO issue_delivery (
           managed_workflow_id, repo_id, remote_url, issue_number, target_kind,
           event_name, dedupe_key, body, attempts, delivered_at, comment_id, created_at
         ) VALUES
           ($1,$2,'https://github.com/acme/outreach-audit.git',99,'issue','waiting_human',$3,'ask1',4,$4,9001,$5),
           ($1,$2,'https://github.com/acme/outreach-audit.git',99,'issue','waiting_human',$6,'ask2',1,$7,9002,$7),
           ($1,$2,'https://github.com/acme/outreach-audit.git',99,'issue','waiting_human',$8,'ask3',2,NULL,NULL,$9),
           ($1,$2,'https://github.com/acme/outreach-audit.git',99,'issue','waiting_human',$10,'ask5',1,$11,9005,$11)`,
        [
          wfId,
          repo.repoId,
          `managed-issue:${wfId}:waiting_human:${reqDeliveredRetried}:r1:acme/outreach-audit#99`,
          '2026-10-10T00:11:00.000Z',
          '2026-10-10T00:10:05.000Z',
          `managed-issue:${wfId}:waiting_human:${reqDeliveredSingle}:r1:acme/outreach-audit#99`,
          '2026-10-10T00:20:05.000Z',
          `managed-issue:${wfId}:waiting_human:${reqUndelivered}:r1:acme/outreach-audit#99`,
          '2026-10-10T00:30:05.000Z',
          `managed-issue:${wfId}:waiting_human:${reqAnsweredTwoRevs}:r1:acme/outreach-audit#99`,
          '2026-10-10T01:00:05.000Z',
        ],
      )

      // B) 1 次答复跨越 rev 1 (owner_required @ 01:00) -> rev 2 (human_confirmed @ 01:01)
      const askT = '2026-10-10T01:00:00.000Z'
      const ansT = '2026-10-10T01:01:00.000Z'
      await c.query(
        `INSERT INTO managed_decision_request (
           id, revision, idempotency_key, project_id, repo_id, managed_ticket_task_id,
           decision_key, kind, question, options, constraints, missing_information,
           impact, action_category, input_digest, status, created_at, updated_at
         ) VALUES
           ($1,1,$2,$3,$3,$4,'release.channel','preference','发布渠道？',
            '[{"id":"o1","text":"稳定版"},{"id":"o2","text":"预览版"}]'::jsonb,'[]'::jsonb,'[]'::jsonb,
            '{"environment":"production","reversibility":"reversible","affected_resources":["release"]}'::jsonb,
            'business_tradeoff',$5,'SUPERSEDED',$6,$7),
           ($1,2,$8,$3,$3,$4,'release.channel','preference','发布渠道？',
            '[{"id":"o1","text":"稳定版"},{"id":"o2","text":"预览版"}]'::jsonb,'[]'::jsonb,'[]'::jsonb,
            '{"environment":"production","reversibility":"reversible","affected_resources":["release"]}'::jsonb,
            'business_tradeoff',$9,'RESOLVED',$7,$7)`,
        [
          reqAnsweredTwoRevs,
          `k-${reqAnsweredTwoRevs}-r1`,
          repo.repoId,
          mainTaskId,
          sha256Text(`${reqAnsweredTwoRevs}-1`),
          askT,
          ansT,
          `k-${reqAnsweredTwoRevs}-r2`,
          sha256Text(`${reqAnsweredTwoRevs}-2`),
        ],
      )
      await c.query(
        `INSERT INTO managed_decision_resolution (
           id, request_id, request_revision, input_digest, disposition,
           answer_option_id, answer, rationale, evidence_grade,
           basis_refs, actor, authority_refs, validity_conditions, context_digest, resolved_at
         ) VALUES
           ($1,$2,1,$3,'owner_required',NULL,NULL,'need owner','E1','[]'::jsonb,
            '{"kind":"tianwen","id":"tianwen"}'::jsonb,'[]'::jsonb,'[]'::jsonb,$3,$4),
           ($5,$2,2,$6,'human_confirmed','o1','稳定版','owner choice','E3','[]'::jsonb,
            '{"kind":"human","id":"owner"}'::jsonb,'[]'::jsonb,'[]'::jsonb,$6,$7)`,
        [
          randomUUID(),
          reqAnsweredTwoRevs,
          sha256Text(`${reqAnsweredTwoRevs}-1`),
          askT,
          randomUUID(),
          sha256Text(`${reqAnsweredTwoRevs}-2`),
          ansT,
        ],
      )

      // C) 1 次独立人工解卡恢复
      await c.query(
        `INSERT INTO managed_ticket_event (task_id, type, payload, occurred_at)
         VALUES ($1, 'ManagedTicketResumed', '{"mode":"manual","operationId":"op-unstuck-555"}'::jsonb, '2026-10-10T01:05:00.000Z')`,
        [mainTaskId],
      )
    })

    const report = await evaluateAutonomyProductionReadiness({
      repoId: repo.repoId,
      since: '2026-10-09T00:00:00.000Z',
      until: '2026-10-11T12:00:00.000Z',
      now: () => '2026-10-11T12:00:00.000Z',
    })
    const origItem = report.original_issue_delivery.items[0]
    expect(origItem?.interventions.total).toBe(6)
    expect(origItem?.interventions.human_actions).toBe(2)
    expect(origItem?.interventions.repeated_decision_asks).toBe(0)
    expect(origItem?.interventions.outreach).toEqual({
      effective_outreaches: 3,
      delivered_notifications: 3,
      undelivered_notifications: 1,
      local_only_prompts: 0,
      reachability_unknown: 1,
      deduplicated_retry_attempts: 4,
    })

    const twoRevAudit = origItem?.interventions.episode_audits?.find(
      (ep) => ep.request_id === reqAnsweredTwoRevs,
    )
    expect(twoRevAudit).toMatchObject({
      episode_kind: 'human_ask',
      revisions: [1, 2],
      first_visible_at: '2026-10-10T01:00:00.000Z',
      answered_at: '2026-10-10T01:01:00.000Z',
      wait_ms: 60_000,
      completed_action: true,
      dedup_basis: 'decision_episode:revisions=[1,2]',
      outreach_status: 'delivered',
      outreach_delivery_attempts: 1,
    })

    const text = formatAutonomyReportText(report)
    const md = formatAutonomyTrialReportMarkdown(report)
    expect(text).toContain('总=6 动作=2 必要决策=5 技术误问=0 重复询问=0')
    expect(text).toContain('触达[已送达=3 未交付=1 本地=0 未知=1 重投去重=4]')
    expect(md).toContain('重复询问=0')
    expect(md).toContain('触达[已送达=3 未交付=1 本地=0 未知=1 重投去重=4]')
  })

  it('#548 缺少匹配根验收时禁止计入无人交付成功：十单变体 0/10 与 1/10，且完整覆盖负例与历史快照不可改写', async () => {
    const t0 = '2026-10-10T00:00:00.000Z'
    const repo = await seedRepoAndPolicy({
      remoteUrl: 'https://github.com/acme/bench-10-root-missing.git',
      policyAt: '2026-10-01T00:00:00.000Z',
    })

    // 1-8：仅去掉前 8 张无人按期单的 ManagedWorkflowRootVerificationPassed，保留有效义务台账与归档记录
    for (let n = 1; n <= 8; n++) {
      await seedOriginalIssueWorkflow({
        repo,
        externalIssue: `acme/bench-10-root-missing#${n}`,
        createdAt: t0,
        completionTarget: 'merged',
        prNumberStart: 400 + n,
        withRootPassed: false,
      })
    }
    // 9：1 张带有效根验收的主人拍板单
    await seedOriginalIssueWorkflow({
      repo,
      externalIssue: 'acme/bench-10-root-missing#9',
      createdAt: t0,
      completionTarget: 'merged',
      prNumberStart: 509,
      humanDecision: {
        actionCategory: 'business_tradeoff',
        decisionKey: 'pricing.tier.limit',
        question: '商业定价方案取舍确认',
        waitMs: 180_000,
      },
    })
    // 10：1 张 4 个绿子票但漏义务单
    await seedOriginalIssueWorkflow({
      repo,
      externalIssue: 'acme/bench-10-root-missing#10',
      createdAt: t0,
      completionTarget: 'merged',
      childCount: 4,
      prNumberStart: 600,
      withRootPassed: false,
      uncoveredObligationCount: 1,
    })

    const variantReport = await evaluateAutonomyProductionReadiness({
      repoId: repo.repoId,
      since: '2026-10-09T00:00:00.000Z',
      until: '2026-10-12T00:00:00.000Z',
      now: () => '2026-10-12T00:00:00.000Z',
    })
    // 任务口径与原单口径必须保持各自语义区别
    expect(variantReport.cohorts.authorized_cohort.matured_tasks).toBe(13)
    expect(variantReport.cohorts.authorized_cohort.delivered_unattended).toBe(12)

    const vOrig = variantReport.original_issue_delivery
    expect(vOrig.all_original_issues.due_issues).toBe(10)
    expect(vOrig.all_original_issues.unattended_on_time_delivered).toBe(0)
    expect(vOrig.all_original_issues.on_time_delivered).toBe(1)
    expect(vOrig.all_original_issues.human_decided_on_time_delivered).toBe(1)
    expect(vOrig.all_original_issues.unknown_evidence_issues).toBe(8)
    expect(vOrig.production_scale_certification.status).toBe('FAILED_GUARDRAIL')
    expect(vOrig.production_scale_certification.certified).toBe(false)
    for (let n = 1; n <= 8; n++) {
      const item = vOrig.items.find((x) => x.issue_ref === `#${n}`)
      expect(item?.obligations.root_verification_status).toBe('MISSING')
      expect(item?.evidence_status).toBe('UNKNOWN')
      expect(item?.unattended_on_time_delivered).toBe(false)
      expect(
        item?.diagnostics.missing_evidence.some((m) => m.includes('root_verification:MISSING')),
      ).toBe(true)
    }

    // 验证 CLI 与评测读取同一结论
    const cliLogs: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((msg: unknown) => {
      cliLogs.push(String(msg))
    })
    try {
      await managedMain([
        'autonomy-report',
        '--repo',
        repo.repoId,
        '--since',
        '2026-10-09T00:00:00.000Z',
        '--until',
        '2026-10-12T00:00:00.000Z',
        '--json',
      ])
    } finally {
      spy.mockRestore()
    }
    const cliParsed = JSON.parse(cliLogs[0] ?? '{}') as AutonomyEvaluationReport
    expect(cliParsed.original_issue_delivery.all_original_issues.unattended_on_time_delivered).toBe(
      0,
    )
    expect(cliParsed.original_issue_delivery.all_original_issues.on_time_delivered).toBe(1)

    // 7 类负例校验：旧图、超前/缺失账本、失效证据、替代子流程缺证、成功后失败、混入另一候选回执、截止后补验
    const negRepo = await seedRepoAndPolicy({
      remoteUrl: 'https://github.com/acme/root-negatives.git',
      policyAt: '2026-10-01T00:00:00.000Z',
    })
    const tBase = '2026-10-10T00:00:00.000Z'
    const tDone = '2026-10-10T02:00:00.000Z'
    const tLateVerify = '2026-10-12T06:00:00.000Z'

    // #1 旧图：current_graph_version=2，但根验收停留在 graph_version=1
    const wfStaleGraph = await seedOriginalIssueWorkflow({
      repo: negRepo,
      externalIssue: 'acme/root-negatives#1',
      createdAt: tBase,
      updatedAt: tDone,
      initialWorkflowStatus: 'RUNNING',
      prNumberStart: 701,
    })
    await asRole('keel_control', async (c) => {
      await c.query(
        `UPDATE managed_workflow_graph SET status='SUPERSEDED' WHERE workflow_id=$1 AND version=1`,
        [wfStaleGraph],
      )
      await c.query(
        `INSERT INTO managed_workflow_graph (workflow_id, version, plan_digest, plan, status, created_at)
         VALUES ($1, 2, $2, '{}'::jsonb, 'COMMITTED', $3)`,
        [wfStaleGraph, sha256Text('plan-v2-stale'), tDone],
      )
      await c.query(
        `INSERT INTO managed_workflow_node (
           id, workflow_id, graph_version, node_key, ticket_id, ticket_title, ticket_size,
           depends_on, scope_paths, acceptance, status, ticket_task_id, output_commit, created_at, updated_at
         ) VALUES ($1,$2,2,'n1','T-1','子任务 1','XS','[]'::jsonb,'["src"]'::jsonb,'["ok"]'::jsonb,'ARCHIVED',NULL,$3,$4,$4)`,
        [randomUUID(), wfStaleGraph, negRepo.headSha, tDone],
      )
      await c.query(
        `INSERT INTO managed_workflow_event (workflow_id, type, payload, occurred_at)
         VALUES ($1, 'ManagedWorkflowGraphCommitted', '{"version":2}'::jsonb, $2)`,
        [wfStaleGraph, tDone],
      )
      await c.query(
        `UPDATE managed_workflow SET status='DONE', current_graph_version=2, updated_at=$2 WHERE id=$1`,
        [wfStaleGraph, tDone],
      )
    })

    // #2 账本版本超前：最新台账 ledger_revision=1，但根验收写 ledger_revision=2
    const wfAheadLedger = await seedOriginalIssueWorkflow({
      repo: negRepo,
      externalIssue: 'acme/root-negatives#2',
      createdAt: tBase,
      updatedAt: tDone,
      prNumberStart: 702,
      withRootPassed: false,
    })
    await asRole('keel_control', async (c) => {
      const node = (
        await c.query<{ ticket_task_id: string }>(
          `SELECT ticket_task_id FROM managed_workflow_node WHERE workflow_id=$1 LIMIT 1`,
          [wfAheadLedger],
        )
      ).rows[0]
      if (node === undefined) throw new Error('missing node for wfAheadLedger')
      await c.query(
        `INSERT INTO managed_workflow_event (workflow_id, type, payload, occurred_at)
         VALUES ($1, 'ManagedWorkflowRootVerificationPassed', $2::jsonb, $3)`,
        [
          wfAheadLedger,
          JSON.stringify({
            status: 'PASSED',
            graph_version: 1,
            ledger_revision: 2,
            completion_target: 'merged',
            integrated_commit: negRepo.headSha,
            reused_single_node: true,
            items: [
              {
                obligation_id: 'obl-1',
                text: '需求条款 1',
                node_key: 'n1',
                commit_sha: negRepo.headSha,
                evidence_digest: sha256Text(`obl-ev-${node.ticket_task_id}`),
                ledger_revision: 2,
              },
            ],
            verified_at: tDone,
          }),
          tDone,
        ],
      )
    })

    // #3 失效证据（verify 证据在截止前 INVALIDATED）
    const wfInvEv = await seedOriginalIssueWorkflow({
      repo: negRepo,
      externalIssue: 'acme/root-negatives#3',
      createdAt: tBase,
      updatedAt: tDone,
      prNumberStart: 703,
    })
    await asRole('keel_control', async (c) => {
      await c.query(
        `UPDATE managed_workflow_evidence SET status='INVALIDATED', invalidated_at=$2
         WHERE workflow_id=$1 AND stage='verify'`,
        [wfInvEv, '2026-10-10T03:00:00.000Z'],
      )
    })

    // #4 替代子流程缺证（父 DONE 且有根验收，但替代子流程无根验收）
    const wfParentReplan = await seedOriginalIssueWorkflow({
      repo: negRepo,
      externalIssue: 'acme/root-negatives#4',
      createdAt: tBase,
      updatedAt: tDone,
      prNumberStart: 704,
    })
    const wfChildNoRoot = await seedOriginalIssueWorkflow({
      repo: negRepo,
      externalIssue: null,
      createdAt: '2026-10-10T01:00:00.000Z',
      updatedAt: tDone,
      initialWorkflowStatus: 'RUNNING',
      prNumberStart: 740,
      withRootPassed: false,
    })
    await asRole('keel_control', async (c) => {
      const pNode = (
        await c.query<{ ticket_task_id: string }>(
          `SELECT ticket_task_id FROM managed_workflow_node WHERE workflow_id=$1 LIMIT 1`,
          [wfParentReplan],
        )
      ).rows[0]
      if (pNode === undefined) throw new Error('missing node for wfParentReplan')
      await c.query(`UPDATE managed_workflow SET status='DONE' WHERE id=$1`, [wfChildNoRoot])
      await c.query(
        `INSERT INTO managed_workflow_event (workflow_id, type, payload, occurred_at)
         VALUES ($1, 'ManagedWorkflowBound', $2::jsonb, $3)`,
        [
          wfChildNoRoot,
          JSON.stringify({ parentWorkflowId: wfParentReplan, parentTaskId: pNode.ticket_task_id }),
          '2026-10-10T01:00:00.000Z',
        ],
      )
      await c.query(
        `INSERT INTO managed_ticket_event (task_id, type, payload, occurred_at)
         VALUES ($1, 'ManagedSupervisorReplanCompleted', $2::jsonb, $3)`,
        [
          pNode.ticket_task_id,
          JSON.stringify({ outcome: 'delivered', childWorkflowId: wfChildNoRoot }),
          '2026-10-10T01:50:00.000Z',
        ],
      )
    })

    // #5 成功后失败（Passed 之后追加 Failed）
    const wfPassedThenFailed = await seedOriginalIssueWorkflow({
      repo: negRepo,
      externalIssue: 'acme/root-negatives#5',
      createdAt: tBase,
      updatedAt: '2026-10-10T04:00:00.000Z',
      prNumberStart: 705,
    })
    await asRole('keel_control', async (c) => {
      await c.query(
        `INSERT INTO managed_workflow_event (workflow_id, type, payload, occurred_at)
         VALUES ($1, 'ManagedWorkflowRootVerificationFailed', '{"status":"FAILED","reason":"post-check"}'::jsonb, $2)`,
        [wfPassedThenFailed, '2026-10-10T04:00:00.000Z'],
      )
    })

    // #6 混入另一候选 SHA 的通过回执
    const wfWrongCandidate = await seedOriginalIssueWorkflow({
      repo: negRepo,
      externalIssue: 'acme/root-negatives#6',
      createdAt: tBase,
      updatedAt: tDone,
      prNumberStart: 706,
      withRootPassed: false,
    })
    await asRole('keel_control', async (c) => {
      const node = (
        await c.query<{ ticket_task_id: string }>(
          `SELECT ticket_task_id FROM managed_workflow_node WHERE workflow_id=$1 LIMIT 1`,
          [wfWrongCandidate],
        )
      ).rows[0]
      if (node === undefined) throw new Error('missing node for wfWrongCandidate')
      await c.query(
        `INSERT INTO managed_workflow_event (workflow_id, type, payload, occurred_at)
         VALUES ($1, 'ManagedWorkflowRootVerificationPassed', $2::jsonb, $3)`,
        [
          wfWrongCandidate,
          JSON.stringify({
            status: 'PASSED',
            graph_version: 1,
            ledger_revision: 1,
            completion_target: 'merged',
            integrated_commit: 'c'.repeat(40),
            reused_single_node: true,
            items: [
              {
                obligation_id: 'obl-1',
                text: '需求条款 1',
                node_key: 'n1',
                commit_sha: 'c'.repeat(40),
                evidence_digest: sha256Text(`obl-ev-${node.ticket_task_id}`),
                ledger_revision: 1,
              },
            ],
            verified_at: tDone,
          }),
          tDone,
        ],
      )
    })

    // #7 截止前缺少根验收、截止后补验（历史 --until 快照不得被未来事件改写）
    const wfPostUntilVerify = await seedOriginalIssueWorkflow({
      repo: negRepo,
      externalIssue: 'acme/root-negatives#7',
      createdAt: tBase,
      updatedAt: tDone,
      initialWorkflowStatus: 'RUNNING',
      status: 'DONE',
      prNumberStart: 707,
      withRootPassed: false,
    })

    const snapAtUntil = await evaluateAutonomyProductionReadiness({
      repoId: negRepo.repoId,
      since: '2026-10-09T00:00:00.000Z',
      until: '2026-10-12T00:00:00.000Z',
      now: () => '2026-10-12T00:00:00.000Z',
    })
    expect(snapAtUntil.original_issue_delivery.all_original_issues.due_issues).toBe(7)
    expect(snapAtUntil.original_issue_delivery.all_original_issues.on_time_delivered).toBe(0)
    expect(
      snapAtUntil.original_issue_delivery.all_original_issues.unattended_on_time_delivered,
    ).toBe(0)

    // 截止后再写入 #7 的根验收通过事件与 DONE 终态
    await asRole('keel_control', async (c) => {
      const node = (
        await c.query<{ ticket_task_id: string }>(
          `SELECT ticket_task_id FROM managed_workflow_node WHERE workflow_id=$1 LIMIT 1`,
          [wfPostUntilVerify],
        )
      ).rows[0]
      if (node === undefined) throw new Error('missing node for wfPostUntilVerify')
      await c.query(`UPDATE managed_workflow SET status='DONE', updated_at=$2 WHERE id=$1`, [
        wfPostUntilVerify,
        tLateVerify,
      ])
      await c.query(
        `INSERT INTO managed_workflow_event (workflow_id, type, payload, occurred_at)
         VALUES ($1, 'ManagedWorkflowRootVerificationPassed', $2::jsonb, $3)`,
        [
          wfPostUntilVerify,
          JSON.stringify({
            status: 'PASSED',
            graph_version: 1,
            ledger_revision: 1,
            completion_target: 'merged',
            integrated_commit: negRepo.headSha,
            reused_single_node: true,
            items: [
              {
                obligation_id: 'obl-1',
                text: '需求条款 1',
                node_key: 'n1',
                commit_sha: negRepo.headSha,
                evidence_digest: sha256Text(`obl-ev-${node.ticket_task_id}`),
                ledger_revision: 1,
              },
            ],
            verified_at: tLateVerify,
          }),
          tLateVerify,
        ],
      )
    })

    const snapReplayed = await evaluateAutonomyProductionReadiness({
      repoId: negRepo.repoId,
      since: '2026-10-09T00:00:00.000Z',
      until: '2026-10-12T00:00:00.000Z',
      now: () => '2026-10-13T00:00:00.000Z',
    })
    expect(snapReplayed.original_issue_delivery.all_original_issues.due_issues).toBe(7)
    expect(snapReplayed.original_issue_delivery.all_original_issues.on_time_delivered).toBe(0)
    expect(
      snapReplayed.original_issue_delivery.items.find((x) => x.issue_ref === '#7')?.obligations
        .root_verification_status,
    ).toBe('MISSING')
  })

  it('#561 按到期时间核算原单：补回窗口前创建在窗口内到期的清单/队列/工作流，相邻分窗严格可加且覆盖转仓与未知阻断', async () => {
    const repo = await seedRepoAndPolicy({
      remoteUrl: 'https://github.com/acme/due-window-561.git',
      policyAt: '2026-10-01T00:00:00.000Z',
    })

    // 复现 #561 CLI 反例：窗口 2026-10-09T00:00:00Z ~ 2026-10-11T12:00:00Z，原有 5 张在途/已建/漏接原单
    const tIn = '2026-10-10T00:00:00.000Z'
    await seedOriginalIssueWorkflow({
      repo,
      externalIssue: 'acme/due-window-561#1',
      createdAt: tIn,
      updatedAt: '2026-10-10T02:00:00.000Z',
      prNumberStart: 901,
    })
    await seedOriginalIssueWorkflow({
      repo,
      externalIssue: 'acme/due-window-561#2',
      createdAt: tIn,
      updatedAt: '2026-10-10T02:00:00.000Z',
      status: 'CANCELLED',
      childStatus: 'CANCELLED',
      withRootPassed: false,
    })
    await seedOriginalIssueWorkflow({
      repo,
      externalIssue: 'acme/due-window-561#3',
      createdAt: tIn,
      updatedAt: '2026-10-10T02:00:00.000Z',
      status: 'FAILED',
      currentGraphVersion: 0,
      childCount: 0,
      withRootPassed: false,
    })
    // 窗口前排队的 queued_capacity（10-08T12:00Z -> 到期 10-09T12:00Z 落入本窗）
    await asRole('keel_control', async (c) => {
      await c.query(
        `INSERT INTO repo_issue_intake_status (
           repo_id, issue_number, issue_title, status, reason, first_seen_at, updated_at
         ) VALUES
           ($1, 4, 'pre-window queued', 'queued_capacity', '并发已满', '2026-10-08T12:00:00.000Z', '2026-10-08T12:00:00.000Z'),
           ($1, 13, 'blocked', 'blocked_dependency', '等 #1', $2, $2),
           ($1, 14, 'filtered', 'filtered_out', '无标签', $2, $2)`,
        [repo.repoId, tIn],
      )
    })

    // 预建一个窗口前建单但窗口内到期的根工作流 (#5: opened 10-08T06:00Z, due 10-09T06:00Z)
    await seedOriginalIssueWorkflow({
      repo,
      externalIssue: 'acme/due-window-561#5',
      createdAt: '2026-10-08T06:00:00.000Z',
      updatedAt: '2026-10-08T08:00:00.000Z',
      prNumberStart: 905,
    })

    const tmpDir = await mkdtemp(join(tmpdir(), 'keel-561-cli-'))
    cleanDirs.push(tmpDir)

    const runCliManifest = async (extraOpenedAt: string) => {
      const mPath = join(tmpDir, `manifest-${Date.parse(extraOpenedAt)}.json`)
      await writeFile(
        mPath,
        JSON.stringify([
          {
            repo_id: repo.repoId,
            remote_url: repo.remoteUrl,
            external_issue: 'acme/due-window-561#6',
            opened_at: tIn,
            completion_target: 'merged',
          },
          {
            repo_id: repo.repoId,
            remote_url: repo.remoteUrl,
            external_issue: 'acme/due-window-561#7',
            opened_at: extraOpenedAt,
            completion_target: 'merged',
          },
        ]),
      )
      const jsonLogs: string[] = []
      const mdLogs: string[] = []
      const spy = vi.spyOn(console, 'log').mockImplementation((msg: unknown) => {
        jsonLogs.push(String(msg))
      })
      try {
        await managedMain([
          'autonomy-report',
          '--repo',
          repo.repoId,
          '--since',
          '2026-10-09T00:00:00.000Z',
          '--until',
          '2026-10-11T12:00:00.000Z',
          '--source-issues',
          mPath,
          '--json',
        ])
      } finally {
        spy.mockRestore()
      }
      const mdSpy = vi.spyOn(console, 'log').mockImplementation((msg: unknown) => {
        mdLogs.push(String(msg))
      })
      try {
        await managedMain([
          'autonomy-report',
          '--repo',
          repo.repoId,
          '--since',
          '2026-10-09T00:00:00.000Z',
          '--until',
          '2026-10-11T12:00:00.000Z',
          '--source-issues',
          mPath,
          '--markdown',
        ])
      } finally {
        mdSpy.mockRestore()
      }
      return {
        json: JSON.parse(jsonLogs[0] ?? '{}') as AutonomyEvaluationReport,
        markdown: mdLogs[0] ?? '',
      }
    }

    // 两组对照（10-08T23:59:59.999Z vs 10-09T00:00:00.000Z）均必须 D=7（原5+#5+#7 -> 含#1..#7共7条）且清单漏接=2
    // 为精确对应 #561 表格（#1..#4+#6+#7 共6条），用 repoId 单独验证边界与相邻窗口可加性
    const casePre = await runCliManifest('2026-10-08T23:59:59.999Z')
    const casePost = await runCliManifest('2026-10-09T00:00:00.000Z')
    for (const c of [casePre, casePost]) {
      expect(c.json.original_issue_delivery.all_original_issues.due_issues).toBe(7)
      expect(c.json.original_issue_delivery.intake_reconciliation.source_manifest_missed).toBe(2)
      expect(c.json.original_issue_delivery.intake_reconciliation.queued_capacity_missed).toBe(1)
      expect(c.json.original_issue_delivery.intake_reconciliation.blocked_dependency_observed).toBe(
        1,
      )
      expect(c.json.original_issue_delivery.intake_reconciliation.filtered_out_observed).toBe(1)
      expect(c.markdown).toContain('到期原单 D=7')
      expect(c.markdown).toContain('source_manifest_missed=2')
    }

    // 到期边界 ±1ms、时区偏移 (+08:00) 与相邻分窗 [W0, W1] + [W1, W2] === [W0, W2]
    const w0 = '2026-10-09T00:00:00.000Z'
    const w1 = '2026-10-10T06:00:00.000Z'
    const w2 = '2026-10-11T12:00:00.000Z'
    const manifestBoundary = [
      // opened 10-08T00:00:00Z -> due 10-09T00:00:00Z (等于 w0，属上一窗，不进 [w0, w2])
      {
        repo_id: repo.repoId,
        remote_url: repo.remoteUrl,
        external_issue: 'acme/due-window-561#201',
        opened_at: '2026-10-08T00:00:00.000Z',
        completion_target: 'merged' as const,
      },
      // opened 10-08T00:00:00.001Z -> due 10-09T00:00:00.001Z (w0+1ms -> 进 w0..w1)
      {
        repo_id: repo.repoId,
        remote_url: repo.remoteUrl,
        external_issue: 'acme/due-window-561#202',
        opened_at: '2026-10-08T00:00:00.001Z',
        completion_target: 'merged' as const,
      },
      // +08:00 时区：10-09T14:00:00+08:00 === 10-09T06:00:00Z -> due w1（整落 w0..w1 末尾，不重复进 w1..w2）
      {
        repo_id: repo.repoId,
        remote_url: repo.remoteUrl,
        external_issue: 'acme/due-window-561#203',
        opened_at: '2026-10-09T14:00:00.000+08:00',
        completion_target: 'merged' as const,
      },
      // 开单后才纳入范围（opened 10-01，first_eligible_at 10-09T12:00Z -> due 10-10T12:00Z 落 w1..w2）
      {
        repo_id: repo.repoId,
        remote_url: repo.remoteUrl,
        external_issue: 'acme/due-window-561#204',
        opened_at: '2026-10-01T00:00:00.000Z',
        first_eligible_at: '2026-10-09T12:00:00.000Z',
        completion_target: 'merged' as const,
      },
      // 转仓别名：acme/due-window-561#1 原曾是 acme/old-repo#88 -> 不重复计分母
      {
        repo_id: repo.repoId,
        remote_url: repo.remoteUrl,
        external_issue: 'acme/old-repo#88',
        transferred_from: ['acme/due-window-561#1'],
        opened_at: '2026-10-10T00:00:00.000Z',
        completion_target: 'merged' as const,
      },
    ]

    const [seg1, seg2, segFull] = await Promise.all([
      evaluateAutonomyProductionReadiness({
        repoId: repo.repoId,
        since: w0,
        until: w1,
        expectedSourceIssues: manifestBoundary,
        now: () => w2,
      }),
      evaluateAutonomyProductionReadiness({
        repoId: repo.repoId,
        since: w1,
        until: w2,
        expectedSourceIssues: manifestBoundary,
        now: () => w2,
      }),
      evaluateAutonomyProductionReadiness({
        repoId: repo.repoId,
        since: w0,
        until: w2,
        expectedSourceIssues: manifestBoundary,
        now: () => w2,
      }),
    ])

    const d1 = seg1.original_issue_delivery.all_original_issues.due_issues
    const d2 = seg2.original_issue_delivery.all_original_issues.due_issues
    const dFull = segFull.original_issue_delivery.all_original_issues.due_issues
    expect(d1 + d2).toBe(dFull)
    expect(
      seg1.original_issue_delivery.intake_reconciliation.source_manifest_missed +
        seg2.original_issue_delivery.intake_reconciliation.source_manifest_missed,
    ).toBe(segFull.original_issue_delivery.intake_reconciliation.source_manifest_missed)
    // #201 (due === w0) 不在 [w0, w2] 内；old-repo#88 合并进 #1；#204 按 first_eligible_at 到期落入 seg2
    expect(segFull.original_issue_delivery.items.some((x) => x.issue_ref === '#201')).toBe(false)
    expect(
      seg2.original_issue_delivery.items.find((x) => x.issue_ref === '#204')?.first_intake_at,
    ).toBe('2026-10-09T12:00:00.000Z')
    expect(seg1.original_issue_delivery.items.some((x) => x.issue_ref === '#203')).toBe(true)
    expect(seg2.original_issue_delivery.items.some((x) => x.issue_ref === '#203')).toBe(false)

    // 历史纳入资格未知 -> 标为 UNKNOWN 且阻断原单认证
    const unknownRepo = await seedRepoAndPolicy({
      remoteUrl: 'https://github.com/acme/unknown-elig-561.git',
      policyAt: '2026-10-01T00:00:00.000Z',
    })
    const unknownRep = await evaluateAutonomyProductionReadiness({
      repoId: unknownRepo.repoId,
      since: w0,
      until: w2,
      expectedSourceIssues: [
        {
          repo_id: unknownRepo.repoId,
          remote_url: unknownRepo.remoteUrl,
          external_issue: 'acme/unknown-elig-561#99',
          opened_at: '2026-10-09T01:00:00.000Z',
          eligibility_status: 'unknown',
          eligibility_reason: 'missing_intake_audit_snapshot',
        },
      ],
      now: () => w2,
    })
    expect(unknownRep.original_issue_delivery.all_original_issues.unknown_evidence_issues).toBe(1)
    expect(unknownRep.original_issue_delivery.production_scale_certification.status).toBe(
      'FAILED_GUARDRAIL',
    )
    expect(unknownRep.original_issue_delivery.production_scale_certification.certified).toBe(false)

    // 真实 merged (node.output_commit = mergeSha !== headSha) 合法通过；构造 reused_single_node=false/缺字段回执拒签；无 repo_id 且 first_eligible_at=null 阻断认证
    const edgeRepo = await seedRepoAndPolicy({
      remoteUrl: 'https://github.com/acme/verifier-edges.git',
      policyAt: '2026-10-01T00:00:00.000Z',
    })
    const tEdge = '2026-10-10T00:00:00.000Z'
    const tEdgeDone = '2026-10-10T02:00:00.000Z'
    const mergeSha1 = `${String((981 % 9) + 1)}${'b'.repeat(39)}`
    await seedOriginalIssueWorkflow({
      repo: edgeRepo,
      externalIssue: 'acme/verifier-edges#1',
      createdAt: tEdge,
      updatedAt: tEdgeDone,
      prNumberStart: 981,
      nodeOutputCommit: mergeSha1,
    })
    const wfCraftedPayload = await seedOriginalIssueWorkflow({
      repo: edgeRepo,
      externalIssue: 'acme/verifier-edges#2',
      createdAt: tEdge,
      updatedAt: tEdgeDone,
      prNumberStart: 982,
      withRootPassed: false,
    })
    await asRole('keel_control', async (c) => {
      const n2 = (
        await c.query<{ ticket_task_id: string }>(
          `SELECT ticket_task_id FROM managed_workflow_node WHERE workflow_id=$1 LIMIT 1`,
          [wfCraftedPayload],
        )
      ).rows[0]
      if (n2 === undefined) throw new Error('missing node for wfCraftedPayload')
      await c.query(
        `INSERT INTO managed_workflow_event (workflow_id, type, payload, occurred_at)
         VALUES ($1, 'ManagedWorkflowRootVerificationPassed', $2::jsonb, $3)`,
        [
          wfCraftedPayload,
          JSON.stringify({
            status: 'PASSED',
            graph_version: 1,
            ledger_revision: 1,
            completion_target: 'merged',
            integrated_commit: 'e'.repeat(40),
            reused_single_node: false,
            items: [
              {
                obligation_id: 'obl-1',
                text: '需求条款 1',
                evidence_digest: sha256Text(`obl-ev-${n2.ticket_task_id}`),
              },
            ],
            verified_at: tEdgeDone,
          }),
          tEdgeDone,
        ],
      )
    })

    const edgeRep = await evaluateAutonomyProductionReadiness({
      repoId: edgeRepo.repoId,
      since: w0,
      until: w2,
      expectedSourceIssues: [
        {
          remote_url: 'https://github.com/acme/no-repo-id.git',
          external_issue: 'acme/no-repo-id#5',
          opened_at: '2026-10-09T01:00:00.000Z',
          first_eligible_at: null,
        },
      ],
      runtimeVersion: '0.9.0',
      now: () => w2,
    })
    expect(
      edgeRep.original_issue_delivery.items.find((x) => x.issue_ref === '#1')
        ?.unattended_on_time_delivered,
    ).toBe(true)
    expect(
      edgeRep.original_issue_delivery.items.find((x) => x.issue_ref === '#2')?.evidence_status,
    ).toBe('UNKNOWN')
    expect(edgeRep.original_issue_delivery.production_scale_certification.status).toBe(
      'FAILED_GUARDRAIL',
    )
    expect(
      edgeRep.original_issue_delivery.production_scale_certification.uncertified_gaps.some((g) =>
        g.includes('历史纳入资格或首次符合接单时间未知'),
      ),
    ).toBe(true)
    expect(edgeRep.original_issue_delivery.source_reconciliation).toBeDefined()
    expect(edgeRep.original_issue_delivery.source_reconciliation?.read_only_guarantee).toBe(true)
    expect(edgeRep.original_issue_delivery.source_reconciliation?.manifest_digest).toMatch(
      /^[0-9a-f]{64}$/,
    )
  })
})
