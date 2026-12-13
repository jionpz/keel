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
  readonly externalIssue: string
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
          opts.repo.headSha,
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
         VALUES ($1, 'ManagedWorkflowRootVerificationPassed', '{"status":"PASSED","graph_version":1,"ledger_revision":1}'::jsonb, $2)`,
        [overdueWfId, lateAt],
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
            items: [],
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
})
