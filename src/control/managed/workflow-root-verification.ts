import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { PoolClient } from 'pg'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type {
  ManagedTicketStageRecord,
  ManagedWorkflow,
  ManagedWorkflowEvidence,
  ManagedWorkflowNode,
} from '../../contracts/managed.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import { asRole } from '../../fact/db.js'
import { fetchMergedBaseIntoWorktree } from '../../fact/git-push.js'
import type { JstackRoutePackage, JstackRoutePlan } from '../../generated/managed.js'
import {
  applicableProjectChecks,
  parseRepoVerification,
} from '../../shared/project-verification.js'
import { REPLAN_DELIVERED_ERROR_PREFIX } from './adaptive-rescue-policy.js'
import { listCheckEvidenceInTx } from './check-store.js'
import {
  bindWorkflowPlanObligationsInTx,
  queryWorkflowObligationLedgerInTx,
  type RequirementObligationView,
} from './requirement-obligations.js'
import { routePlanDigest } from './route-protocol.js'
import {
  changedFiles,
  commitExists,
  inspectTicketWorktree,
  integrateDependencyCommits,
  isAncestor,
} from './ticket-workspace.js'
import { cloneFromManagedSource, repoLocation, workflowSource } from './workflow-archive.js'
import {
  listWorkflowNodesInTx,
  type ManagedWorkflowClaim,
  workflowEvent,
} from './workflow-store.js'

const runExecFile = promisify(execFile)

export const MAX_ROOT_DELTA_ROUNDS = 3
const DELTA_NODE_PREFIX = 'delta-repair-r'

export interface RootVerifiedObligationItem {
  readonly obligation_id: string
  readonly text: string
  readonly node_key: string
  readonly commit_sha: string
  readonly evidence_digest: string
  readonly ledger_revision: number
}

export interface WorkflowRootVerificationReport {
  readonly status: 'PASSED' | 'FAILED'
  readonly graph_version: number
  readonly ledger_revision: number
  readonly completion_target: ManagedWorkflow['completion_target']
  readonly integrated_commit: string
  readonly reused_single_node: boolean
  readonly failure_code?: string
  readonly failure_detail?: string
  readonly items: readonly RootVerifiedObligationItem[]
  readonly verified_at: string
}

export type RootIntegrationVerifyHook = (input: {
  readonly workflow: ManagedWorkflow
  readonly nodes: readonly ManagedWorkflowNode[]
  readonly workspacePath: string
  readonly integratedCommit: string
}) => Promise<Result<void>>

export interface RootVerificationPrecheckSnapshot {
  readonly graphVersion: number
  readonly ledgerRevision: number
  readonly completionTarget: ManagedWorkflow['completion_target']
  readonly nodeSnapshots: Readonly<
    Record<
      string,
      {
        readonly outputCommit: string | null
        readonly archiveDigest: string | null
        readonly verifyDigest: string | null
        readonly reviewDigest: string | null
      }
    >
  >
}

export type RootDeliveryReconcileResult =
  | {
      readonly kind: 'passed'
      readonly report: WorkflowRootVerificationReport
      readonly alreadySettled?: boolean
      readonly precheckSnapshot?: RootVerificationPrecheckSnapshot
    }
  | {
      readonly kind: 'delta_spawned'
      readonly newGraphVersion: number
      readonly deltaNodeKey: string
      readonly failureCode: string
      readonly failureDetail: string
    }
  | { readonly kind: 'blocked'; readonly code: string; readonly detail: string }

function objectRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

function resolveNodeArchiveEvidence(
  node: ManagedWorkflowNode,
  validEvidence: readonly ManagedWorkflowEvidence[],
): ManagedWorkflowEvidence | undefined {
  const byNodeId = validEvidence.filter((ev) => ev.stage === 'archive' && ev.node_id === node.id)
  if (byNodeId.length > 0) return byNodeId.at(-1)
  const byNodeKey = validEvidence.filter((ev) => {
    if (ev.stage !== 'archive') return false
    const evObj = objectRecord(ev.evidence)
    return evObj?.node_key === node.node_key
  })
  return byNodeKey.at(-1)
}

function resolveStageEvidenceForArchive(
  archiveEv: ManagedWorkflowEvidence,
  stage: 'verify' | 'review',
  expectedHead: string,
  validEvidence: readonly ManagedWorkflowEvidence[],
): ManagedWorkflowEvidence | undefined {
  return validEvidence
    .filter(
      (ev) =>
        ev.stage === stage &&
        ev.node_id === archiveEv.node_id &&
        ev.graph_version === archiveEv.graph_version &&
        ev.input_commit === expectedHead,
    )
    .at(-1)
}

async function runGitStdout(cwd: string, args: readonly string[]): Promise<string | null> {
  try {
    const res = await runExecFile('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
      },
    })
    return res.stdout
  } catch {
    return null
  }
}

async function detectTestWeakening(
  workspacePath: string,
  baselineCommit: string,
  headCommit: string,
): Promise<string | null> {
  const diffText = await runGitStdout(workspacePath, [
    'diff',
    '--unified=0',
    `${baselineCommit}..${headCommit}`,
    '--',
    '*.test.*',
    '*.spec.*',
    '**/__tests__/*',
    '**/tests/*',
  ])
  if (diffText === null || diffText.trim() === '') return null

  let addedSkips = 0
  let addedExpects = 0
  let removedExpects = 0
  for (const line of diffText.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) {
      if (
        /\b(?:it|test|describe)\.skip\s*\(|\bxit\s*\(|\bxdescribe\s*\(|\bit\.todo\s*\(/.test(line)
      ) {
        addedSkips += 1
      }
      if (/\b(?:expect|assert)\s*[.(]/.test(line)) {
        addedExpects += 1
      }
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      if (/\b(?:expect|assert)\s*[.(]/.test(line)) {
        removedExpects += 1
      }
    }
  }
  if (addedSkips > 0 && addedExpects <= removedExpects) {
    return `检测到新增禁用测试标记（skip/todo=${addedSkips}）且断言未增反减（-${removedExpects}/+${addedExpects}）`
  }
  return null
}

function isLegacySingleFixtureCompatible(
  workflow: ManagedWorkflow,
  routePackage: JstackRoutePackage,
  nodes: readonly ManagedWorkflowNode[],
  activeObligations: readonly RequirementObligationView[],
): boolean {
  if (nodes.length === 0) {
    return false
  }
  const allUnrevisedIntake = activeObligations.every(
    (o) => o.min_valid_ledger_revision === 1 && o.source_kind === 'intake',
  )
  if (!allUnrevisedIntake) {
    return false
  }
  if (
    routePackage.protocol_version === '1.0' &&
    nodes.length === 1 &&
    nodes[0]?.acceptance.length === 1 &&
    nodes[0].acceptance[0] === 'tests pass'
  ) {
    return true
  }
  if (activeObligations.length !== 1) {
    return false
  }
  const single = activeObligations[0]
  if (single === undefined) {
    return false
  }
  if (
    single.origin === 'fallback_title' ||
    (single.origin === 'prose_clause' && single.text.length <= 60 && workflow.request.length <= 240)
  ) {
    return true
  }
  return false
}

async function verifyNodeEvidenceAndTarget(
  c: PoolClient,
  workflow: ManagedWorkflow,
  node: ManagedWorkflowNode,
  validEvidence: readonly ManagedWorkflowEvidence[],
  pullRequests: PullRequestStateGateway | undefined,
): Promise<
  Result<
    | {
        readonly ok: true
        readonly archiveEv: ManagedWorkflowEvidence
        readonly verifyEv: ManagedWorkflowEvidence
        readonly reviewEv: ManagedWorkflowEvidence
        readonly stageHeadSha: string
        readonly outputCommit: string
        readonly mergeSha: string | null
        readonly supersededChildDelivered: boolean
        readonly childLeafNodes: readonly ManagedWorkflowNode[]
      }
    | {
        readonly ok: false
        readonly kind: 'recoverable' | 'blocked'
        readonly code: string
        readonly detail: string
      }
  >
> {
  if ((node.last_error ?? '').startsWith(REPLAN_DELIVERED_ERROR_PREFIX)) {
    const childWfId = (node.last_error ?? '').slice(REPLAN_DELIVERED_ERROR_PREFIX.length).trim()
    const childWf = (
      await c.query<ManagedWorkflow>('SELECT * FROM managed_workflow WHERE id=$1', [childWfId])
    ).rows[0]
    if (childWf === undefined || childWf.status !== 'DONE') {
      return ok({
        ok: false,
        kind: 'blocked',
        code: 'FAKE_OR_MISSING_EVIDENCE',
        detail: `被拆分接管节点 ${node.node_key} 指向的子工作流 ${childWfId} 未完成 DONE`,
      })
    }
    const childNodes = await listWorkflowNodesInTx(c, childWf.id, childWf.current_graph_version)
    const childValidEv = (
      await c.query<ManagedWorkflowEvidence>(
        `SELECT * FROM managed_workflow_evidence
         WHERE workflow_id=$1 AND status='VALID'
         ORDER BY created_at ASC`,
        [childWf.id],
      )
    ).rows
    const childArchive = childValidEv.filter((e) => e.stage === 'archive').at(-1)
    const childVerify = childValidEv.filter((e) => e.stage === 'verify').at(-1)
    const childReview = childValidEv.filter((e) => e.stage === 'review').at(-1)
    const childLeaf = childNodes.filter((n) => n.status === 'ARCHIVED' && n.output_commit !== null)
    const firstChildLeaf = childLeaf.at(-1)
    if (
      childArchive === undefined ||
      childVerify === undefined ||
      childReview === undefined ||
      firstChildLeaf === undefined ||
      firstChildLeaf.output_commit === null
    ) {
      return ok({
        ok: false,
        kind: 'blocked',
        code: 'FAKE_OR_MISSING_EVIDENCE',
        detail: `子工作流 ${childWfId} 缺少有效 archive/verify/review 或输出提交`,
      })
    }
    return ok({
      ok: true,
      archiveEv: childArchive,
      verifyEv: childVerify,
      reviewEv: childReview,
      stageHeadSha: firstChildLeaf.output_commit,
      outputCommit: firstChildLeaf.output_commit,
      mergeSha: null,
      supersededChildDelivered: true,
      childLeafNodes: childLeaf,
    })
  }

  const archiveEv = resolveNodeArchiveEvidence(node, validEvidence)
  if (archiveEv === undefined) {
    return ok({
      ok: false,
      kind: 'blocked',
      code: 'FAKE_OR_MISSING_EVIDENCE',
      detail: `节点 ${node.node_key} 缺少有效 archive 证据`,
    })
  }
  const archivePayload = objectRecord(archiveEv.evidence)
  const stageHeadSha =
    asNonEmptyString(archivePayload?.head_sha) ?? node.output_commit ?? archiveEv.input_commit
  const outputCommit = node.output_commit ?? stageHeadSha
  const ticketTaskId = asNonEmptyString(archivePayload?.ticket_task_id) ?? node.ticket_task_id

  const verifyEv = resolveStageEvidenceForArchive(archiveEv, 'verify', stageHeadSha, validEvidence)
  const reviewEv = resolveStageEvidenceForArchive(archiveEv, 'review', stageHeadSha, validEvidence)
  if (verifyEv === undefined || reviewEv === undefined) {
    return ok({
      ok: false,
      kind: 'blocked',
      code: 'FAKE_OR_MISSING_EVIDENCE',
      detail: `节点 ${node.node_key} 缺少与当前提交 ${stageHeadSha.slice(0, 7)} 匹配的 VALID verify/review 证据`,
    })
  }

  // 交叉核对 Execution/Control 真实阶段表与检查结论，防止伪造通过或弱化验证结果
  if (ticketTaskId !== null) {
    const stageRows = (
      await c.query<ManagedTicketStageRecord>(
        `SELECT * FROM managed_ticket_stage
         WHERE task_id=$1 AND stage IN ('verify','review') AND status IN ('SUCCEEDED','REUSED')
         ORDER BY attempt DESC`,
        [ticketTaskId],
      )
    ).rows
    const verifyStage = stageRows.find((r) => r.stage === 'verify')
    const reviewStage = stageRows.find((r) => r.stage === 'review')
    if (
      verifyStage === undefined ||
      reviewStage === undefined ||
      verifyStage.evidence_digest !== verifyEv.evidence_digest ||
      reviewStage.evidence_digest !== reviewEv.evidence_digest ||
      verifyStage.output_commit !== stageHeadSha ||
      reviewStage.output_commit !== stageHeadSha
    ) {
      return ok({
        ok: false,
        kind: 'blocked',
        code: 'FAKE_OR_MISSING_EVIDENCE',
        detail: `节点 ${node.node_key} 的 managed_workflow_evidence 与真实 stage 记录不一致`,
      })
    }
    const verifyResult = objectRecord(verifyEv.result)
    if (verifyResult !== null && Array.isArray(verifyResult.checks)) {
      const hasFailedCheck = verifyResult.checks.some((ch) => {
        const rec = objectRecord(ch)
        return rec !== null && rec.passed === false
      })
      if (hasFailedCheck) {
        return ok({
          ok: false,
          kind: 'blocked',
          code: 'FAKE_OR_MISSING_EVIDENCE',
          detail: `节点 ${node.node_key} 的 verify checks 含未通过项，拒绝假绿结案`,
        })
      }
    }
  }

  // branch_ready 时核对工作树 HEAD 未被事后篡改/陈旧漂移
  if (workflow.completion_target === 'branch_ready' && node.worktree_path !== null) {
    const wtCheck = await inspectTicketWorktree(node.worktree_path)
    if (wtCheck.ok && (!wtCheck.value.clean || wtCheck.value.head !== outputCommit)) {
      return ok({
        ok: false,
        kind: 'recoverable',
        code: 'STALE_EVIDENCE',
        detail: `节点 ${node.node_key} 工作树当前 HEAD(${wtCheck.value.head.slice(0, 7)}) 与已归档 commit(${outputCommit.slice(0, 7)}) 不一致`,
      })
    }
  }

  // 对账 completion_target 契约（pr_ready 不得冒充 merged）
  let mergeSha: string | null = null
  if (workflow.completion_target === 'pr_ready' || workflow.completion_target === 'merged') {
    const prObj = objectRecord(archivePayload?.pr)
    const remotePr = objectRecord(archivePayload?.remote_pr)
    const mergeGate = objectRecord(archivePayload?.merge_gate)
    if (prObj === null || prObj.status !== 'READY' || prObj.head_sha !== stageHeadSha) {
      return ok({
        ok: false,
        kind: 'blocked',
        code: 'TARGET_MISMATCH',
        detail: `节点 ${node.node_key} 缺少匹配提交 ${stageHeadSha.slice(0, 7)} 的 READY PR/check 证据`,
      })
    }
    if (workflow.completion_target === 'pr_ready' && ticketTaskId !== null) {
      const checkRows = await listCheckEvidenceInTx(c, { taskId: ticketTaskId })
      const readyTargets = checkRows.filter((entry) => entry.target.status === 'READY')
      if (readyTargets.length === 0) {
        return ok({
          ok: false,
          kind: 'blocked',
          code: 'TARGET_MISMATCH',
          detail: `节点 ${node.node_key} pr_ready 缺少持久化 READY check_target 记录`,
        })
      }
    }
    const prNumber = typeof remotePr?.number === 'number' ? remotePr.number : null
    if (workflow.completion_target === 'merged') {
      const recordedMergeSha = asNonEmptyString(mergeGate?.merge_sha)
      const remoteMerged = remotePr?.merged === true
      if (!remoteMerged || recordedMergeSha === null || mergeGate?.head_sha !== stageHeadSha) {
        return ok({
          ok: false,
          kind: 'blocked',
          code: 'TARGET_MISMATCH',
          detail: `节点 ${node.node_key} 在 merged 目标下缺少已合并的 remote_pr/merge_gate 证据（未合并 PR 不得结案）`,
        })
      }
      mergeSha = recordedMergeSha
    }
    if (pullRequests !== undefined && prNumber !== null) {
      const repoInfo = await repoLocation(workflow.repo_id)
      if (repoInfo.ok) {
        const livePr = await pullRequests.getPullRequest({
          repoId: workflow.repo_id,
          remoteUrl: repoInfo.value.remote_url,
          number: prNumber,
        })
        if (livePr.ok) {
          if (workflow.completion_target === 'merged' && !livePr.value.merged) {
            return ok({
              ok: false,
              kind: 'blocked',
              code: 'TARGET_MISMATCH',
              detail: `PR #${prNumber} 远端尚未合并（merged=false），不能按 merged 结案`,
            })
          }
          if (
            workflow.completion_target === 'pr_ready' &&
            livePr.value.state === 'closed' &&
            !livePr.value.merged
          ) {
            return ok({
              ok: false,
              kind: 'recoverable',
              code: 'STALE_EVIDENCE',
              detail: `PR #${prNumber} 在最终交付核对前已未合并关闭`,
            })
          }
        }
      }
    }
  }

  return ok({
    ok: true,
    archiveEv,
    verifyEv,
    reviewEv,
    stageHeadSha,
    outputCommit,
    mergeSha,
    supersededChildDelivered: false,
    childLeafNodes: [],
  })
}

async function runCombinedCandidateVerification(
  claim: ManagedWorkflowClaim,
  nodes: readonly ManagedWorkflowNode[],
  childLeafNodesMap: ReadonlyMap<string, readonly ManagedWorkflowNode[]>,
  verifyHook: RootIntegrationVerifyHook | undefined,
): Promise<
  Result<
    | { readonly ok: true; readonly integratedCommit: string; readonly reusedSingleNode: boolean }
    | {
        readonly ok: false
        readonly kind: 'recoverable' | 'blocked'
        readonly code: string
        readonly detail: string
      }
  >
> {
  const workflow = claim.workflow
  const leafNodes = nodes.filter(
    (candidate) => !nodes.some((other) => other.depends_on.includes(candidate.node_key)),
  )
  const fallbackLast = nodes.at(-1)
  const rawLeaves =
    leafNodes.length > 0 ? leafNodes : fallbackLast === undefined ? [] : [fallbackLast]
  const effectiveLeaves: ManagedWorkflowNode[] = []
  for (const leaf of rawLeaves) {
    const childExpanded = childLeafNodesMap.get(leaf.node_key)
    if (childExpanded !== undefined && childExpanded.length > 0) {
      effectiveLeaves.push(...childExpanded)
    } else {
      effectiveLeaves.push(leaf)
    }
  }

  const firstLeaf = effectiveLeaves[0]
  if (firstLeaf === undefined || firstLeaf.output_commit === null) {
    return ok({
      ok: false,
      kind: 'blocked',
      code: 'FAKE_OR_MISSING_EVIDENCE',
      detail: '缺少有效叶节点输出提交 SHA',
    })
  }

  const repoRes = await repoLocation(workflow.repo_id)
  const localRepoPath = repoRes.ok ? repoRes.value.local_path : null
  const primaryWorktree = firstLeaf.worktree_path

  // 单节点且无外部集成 hook：核查回滚与测试弱化后直接复用独立 verify/review 证据
  if (nodes.length === 1 && verifyHook === undefined) {
    if (
      primaryWorktree !== null &&
      (await commitExists(primaryWorktree, firstLeaf.output_commit)) &&
      (await commitExists(primaryWorktree, workflow.baseline_commit))
    ) {
      if (!(await isAncestor(primaryWorktree, workflow.baseline_commit, firstLeaf.output_commit))) {
        return ok({
          ok: false,
          kind: 'blocked',
          code: 'UNAUTHORIZED_ROLLBACK',
          detail: `节点 ${firstLeaf.node_key} 提交 ${firstLeaf.output_commit.slice(0, 7)} 未包含工作流基线 ${workflow.baseline_commit.slice(0, 7)}（拒绝非授权回滚）`,
        })
      }
      const weakened = await detectTestWeakening(
        primaryWorktree,
        workflow.baseline_commit,
        firstLeaf.output_commit,
      )
      if (weakened !== null) {
        return ok({
          ok: false,
          kind: 'blocked',
          code: 'TEST_WEAKENING_DETECTED',
          detail: weakened,
        })
      }
    }
    return ok({
      ok: true,
      integratedCommit: firstLeaf.output_commit,
      reusedSingleNode: true,
    })
  }

  // 多节点合流或存在验证契约/集成 hook：构建（或直接检查单叶）集成候选工作区并复核
  const sourceRes = await workflowSource(workflow)
  const fallbackSourcePath = sourceRes.ok
    ? sourceRes.value.path
    : (primaryWorktree ?? localRepoPath)
  const needsMergeTemp =
    effectiveLeaves.length >= 2 && effectiveLeaves.every((n) => n.output_commit !== null)

  let integratedCommit = firstLeaf.output_commit
  let tempWorkspace: string | null = null
  let inspectWorkspace = primaryWorktree ?? fallbackSourcePath

  try {
    if (needsMergeTemp && fallbackSourcePath !== null) {
      tempWorkspace = join(
        workflow.worktree_root,
        `.root-verify-${workflow.id.slice(0, 8)}-v${workflow.current_graph_version}-${Date.now()}`,
      )
      const firstCommit = firstLeaf.output_commit
      const baseSource = firstLeaf.worktree_path ?? fallbackSourcePath
      const cloned = await cloneFromManagedSource(
        workflow,
        baseSource,
        tempWorkspace,
        `ai/wf-${workflow.id.slice(0, 8)}-root-verify`,
        firstCommit,
        undefined,
        '无法创建根集成候选验证工作树',
      )
      if (!cloned.ok) {
        return ok({
          ok: false,
          kind: 'blocked',
          code: 'WORKSPACE_ERROR',
          detail: cloned.error.detail,
        })
      }
      inspectWorkspace = tempWorkspace
      const deps: { key: string; commit: string; sourcePath: string }[] = []
      for (const leaf of effectiveLeaves) {
        const cSha = leaf.output_commit
        if (cSha === null) continue
        const sPath = leaf.worktree_path ?? fallbackSourcePath
        deps.push({ key: leaf.node_key, commit: cSha, sourcePath: sPath })
        if (
          leaf !== firstLeaf &&
          workflow.completion_target === 'merged' &&
          repoRes.ok &&
          !(await commitExists(sPath, cSha))
        ) {
          await fetchMergedBaseIntoWorktree({
            worktreePath: tempWorkspace,
            remoteUrl: repoRes.value.remote_url,
            baseBranch: repoRes.value.default_branch,
            expectedSha: cSha,
          }).catch(() => undefined)
        }
      }
      if (deps.length >= 2) {
        const integrated = await integrateDependencyCommits(tempWorkspace, deps)
        if (!integrated.ok) {
          const isConflict =
            integrated.error.detail.includes('CONFLICT') || integrated.error.kind === 'CONFLICT'
          return ok({
            ok: false,
            kind: isConflict ? 'recoverable' : 'blocked',
            code: isConflict ? 'INTEGRATION_MERGE_CONFLICT' : integrated.error.kind,
            detail: integrated.error.detail,
          })
        }
        integratedCommit = integrated.value.commit
      }
    }

    if (
      inspectWorkspace !== null &&
      (await commitExists(inspectWorkspace, integratedCommit)) &&
      (await commitExists(inspectWorkspace, workflow.baseline_commit))
    ) {
      if (!(await isAncestor(inspectWorkspace, workflow.baseline_commit, integratedCommit))) {
        return ok({
          ok: false,
          kind: 'blocked',
          code: 'UNAUTHORIZED_ROLLBACK',
          detail: `组合候选 ${integratedCommit.slice(0, 7)} 未保留基线 ${workflow.baseline_commit.slice(0, 7)}`,
        })
      }
      const weakened = await detectTestWeakening(
        inspectWorkspace,
        workflow.baseline_commit,
        integratedCommit,
      )
      if (weakened !== null) {
        return ok({
          ok: false,
          kind: 'blocked',
          code: 'TEST_WEAKENING_DETECTED',
          detail: weakened,
        })
      }

      const parsedContract =
        workflow.verification_contract == null
          ? null
          : parseRepoVerification(workflow.verification_contract)
      if (parsedContract?.ok) {
        const localChecks = parsedContract.value.checks.filter((ch) => ch.kind === 'local')
        if (localChecks.length > 0) {
          const filesRes = await changedFiles(
            inspectWorkspace,
            workflow.baseline_commit,
            integratedCommit,
          )
          const applicable = filesRes.ok
            ? applicableProjectChecks(
                { baseline: workflow.baseline_commit, contract: parsedContract.value, rules: [] },
                filesRes.value,
              )
            : ok(localChecks)
          const checksToRun = (applicable.ok ? applicable.value : localChecks).filter(
            (ch) => ch.kind === 'local',
          )
          for (const check of checksToRun) {
            if (check.kind !== 'local') continue
            const [cmd, ...args] = check.argv
            if (cmd === undefined) continue
            try {
              await runExecFile(cmd, args, {
                cwd: inspectWorkspace,
                timeout: 60_000,
                env: {
                  ...process.env,
                  PATH: process.env.PATH ?? '/usr/bin:/bin',
                  GIT_TERMINAL_PROMPT: '0',
                },
              })
            } catch (error) {
              const errObj = error as { stderr?: string; stdout?: string; message?: string }
              const excerpt =
                `${errObj.stdout ?? ''}\n${errObj.stderr ?? ''}\n${errObj.message ?? ''}`
                  .trim()
                  .slice(0, 1200)
              return ok({
                ok: false,
                kind: 'recoverable',
                code: 'INTEGRATION_VERIFICATION_FAILED',
                detail: `组合集成候选检查 ${check.id} (${check.argv.join(' ')}) 失败：${excerpt}`,
              })
            }
          }
        }
      }
    }

    if (verifyHook !== undefined && inspectWorkspace !== null) {
      const hooked = await verifyHook({
        workflow,
        nodes,
        workspacePath: inspectWorkspace,
        integratedCommit,
      })
      if (!hooked.ok) {
        return ok({
          ok: false,
          kind: 'recoverable',
          code: 'INTEGRATION_VERIFICATION_FAILED',
          detail: hooked.error.detail,
        })
      }
    }

    return ok({
      ok: true,
      integratedCommit,
      reusedSingleNode: nodes.length === 1,
    })
  } finally {
    if (tempWorkspace !== null) {
      await rm(tempWorkspace, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

export async function verifyRootSettlementSnapshotInTx(
  c: PoolClient,
  claim: ManagedWorkflowClaim,
  snapshot: RootVerificationPrecheckSnapshot,
): Promise<Result<true>> {
  const wfRes = await c.query<{
    current_graph_version: number
    completion_target: ManagedWorkflow['completion_target']
  }>(
    `SELECT current_graph_version, completion_target
     FROM managed_workflow
     WHERE id=$1 AND status='RUNNING' AND lease_token=$2 AND lease_until>clock_timestamp()
     FOR UPDATE`,
    [claim.workflow.id, claim.token],
  )
  const lockedWf = wfRes.rows[0]
  if (lockedWf === undefined) {
    return err(makeError('CONFLICT', 'workflow lease 已失效或已被接管，拒绝写入根验收结算结果'))
  }
  if (
    lockedWf.current_graph_version !== snapshot.graphVersion ||
    lockedWf.completion_target !== snapshot.completionTarget
  ) {
    return err(
      makeError(
        'CONFLICT',
        `workflow 图版本或交付目标已漂移 (v${lockedWf.current_graph_version}/${lockedWf.completion_target} !== v${snapshot.graphVersion}/${snapshot.completionTarget})`,
      ),
    )
  }
  const ledgerQuery = await queryWorkflowObligationLedgerInTx(c, claim.workflow.id)
  if (!ledgerQuery.ok) return ledgerQuery
  if (ledgerQuery.value.ledger_revision !== snapshot.ledgerRevision) {
    return err(
      makeError(
        'CONFLICT',
        `需求修订版本已漂移 (r${ledgerQuery.value.ledger_revision} !== r${snapshot.ledgerRevision})，拒绝结算过期根验收`,
      ),
    )
  }
  const latestNodes = await listWorkflowNodesInTx(c, claim.workflow.id, snapshot.graphVersion)
  const expectedKeys = Object.keys(snapshot.nodeSnapshots).sort()
  const actualKeys = latestNodes.map((n) => n.node_key).sort()
  if (
    expectedKeys.length !== actualKeys.length ||
    expectedKeys.some((k, idx) => k !== actualKeys[idx])
  ) {
    return err(makeError('CONFLICT', '工作流图节点集合已变化，拒绝结算过期根验收'))
  }
  const validEvidence = (
    await c.query<ManagedWorkflowEvidence>(
      `SELECT * FROM managed_workflow_evidence
       WHERE workflow_id=$1 AND status='VALID'
       ORDER BY created_at ASC`,
      [claim.workflow.id],
    )
  ).rows
  for (const node of latestNodes) {
    const snap = snapshot.nodeSnapshots[node.node_key]
    if (snap === undefined || node.status !== 'ARCHIVED' || node.output_commit !== snap.outputCommit) {
      return err(
        makeError('CONFLICT', `节点 ${node.node_key} 状态或交付提交已漂移，拒绝结算过期根验收`),
      )
    }
    const archiveEv = resolveNodeArchiveEvidence(node, validEvidence)
    const stageHead =
      asNonEmptyString(objectRecord(archiveEv?.evidence)?.head_sha) ??
      node.output_commit ??
      archiveEv?.input_commit ??
      null
    const verifyEv =
      archiveEv !== undefined && stageHead !== null
        ? resolveStageEvidenceForArchive(archiveEv, 'verify', stageHead, validEvidence)
        : undefined
    const reviewEv =
      archiveEv !== undefined && stageHead !== null
        ? resolveStageEvidenceForArchive(archiveEv, 'review', stageHead, validEvidence)
        : undefined
    if (
      (archiveEv?.evidence_digest ?? null) !== snap.archiveDigest ||
      (verifyEv?.evidence_digest ?? null) !== snap.verifyDigest ||
      (reviewEv?.evidence_digest ?? null) !== snap.reviewDigest
    ) {
      return err(
        makeError('CONFLICT', `节点 ${node.node_key} 的有效阶段证据摘要已变更，拒绝结算过期根验收`),
      )
    }
  }
  return ok(true)
}

async function recordRootVerificationBlockedWithLease(
  claim: ManagedWorkflowClaim,
  snapshot: RootVerificationPrecheckSnapshot,
  failureCode: string,
  failureDetail: string,
): Promise<Result<RootDeliveryReconcileResult>> {
  const res = await asRole('keel_control', async (c) => {
    const verified = await verifyRootSettlementSnapshotInTx(c, claim, snapshot)
    if (!verified.ok) return verified
    await workflowEvent(c, claim.workflow.id, 'ManagedWorkflowRootVerificationFailed', {
      graphVersion: snapshot.graphVersion,
      ledgerRevision: snapshot.ledgerRevision,
      failureCode,
      failureDetail,
    })
    return ok<RootDeliveryReconcileResult>({
      kind: 'blocked',
      code: failureCode,
      detail: failureDetail,
    })
  })
  return res
}

async function spawnRootDeltaRepairInTx(
  c: PoolClient,
  claim: ManagedWorkflowClaim,
  snapshot: RootVerificationPrecheckSnapshot,
  nodes: readonly ManagedWorkflowNode[],
  failureCode: string,
  failureDetail: string,
  acceptanceItems: readonly string[],
  now: string,
  unlockToReady: boolean,
): Promise<Result<{ readonly newGraphVersion: number; readonly deltaNodeKey: string }>> {
  const verified = await verifyRootSettlementSnapshotInTx(c, claim, snapshot)
  if (!verified.ok) {
    return verified
  }
  const workflow = claim.workflow
  const currentVersion = snapshot.graphVersion
  const priorRoundCount = nodes.filter((n) => n.node_key.startsWith(DELTA_NODE_PREFIX)).length
  if (priorRoundCount >= MAX_ROOT_DELTA_ROUNDS) {
    return err(
      makeError(
        'BUDGET_EXCEEDED',
        `ROOT_DELTA_REPAIR_LIMIT: 已达根集成最小返工上限（${priorRoundCount}/${MAX_ROOT_DELTA_ROUNDS}），最后失败：${failureCode} - ${failureDetail}`,
      ),
    )
  }

  const graphRow = (
    await c.query<{ plan: JstackRoutePlan }>(
      'SELECT plan FROM managed_workflow_graph WHERE workflow_id=$1 AND version=$2 FOR UPDATE',
      [workflow.id, currentVersion],
    )
  ).rows[0]
  if (graphRow === undefined) {
    return err(makeError('PROTOCOL_ERROR', `找不到当前图版本 v${currentVersion}`))
  }

  const round = priorRoundCount + 1
  const deltaNodeKey = `${DELTA_NODE_PREFIX}${round}`
  const leafKeys = nodes
    .filter((candidate) => !nodes.some((other) => other.depends_on.includes(candidate.node_key)))
    .map((n) => n.node_key)
  const deltaTicketId = `${workflow.id.slice(0, 8)}-DELTA-${round}`
  const dedupedAcceptance = [...new Set(acceptanceItems.map((s) => s.trim()).filter(Boolean))]
  if (dedupedAcceptance.length === 0) {
    dedupedAcceptance.push(
      `修复并验证根工作流交付缺口（${failureCode}）：${failureDetail.slice(0, 600)}`,
    )
  }
  const deltaTicket: JstackRoutePlan['tickets'][number] = {
    key: deltaNodeKey,
    ticket_id: deltaTicketId,
    title: `最小增量修复 #${round}：${failureCode}`,
    description:
      `[Root Integration Delta Repair R${round}]\n` +
      `Failure: ${failureCode} - ${failureDetail}\n` +
      `Scope boundary preserved: [${workflow.scope_paths.join(', ')}]`,
    size: 'S',
    depends_on: leafKeys.length > 0 ? leafKeys : nodes.slice(-1).map((n) => n.node_key),
    scope_paths: [...workflow.scope_paths],
    acceptance: dedupedAcceptance.slice(0, 200),
  }

  const nextPlan: JstackRoutePlan = {
    ...graphRow.plan,
    tickets: [...graphRow.plan.tickets, deltaTicket],
  }
  const nextPlanDigest = routePlanDigest(nextPlan)
  const nextVersion = currentVersion + 1

  await c.query(
    `UPDATE managed_workflow_graph
     SET status='SUPERSEDED', invalidated_reason=$3
     WHERE workflow_id=$1 AND version=$2`,
    [workflow.id, currentVersion, `root verification delta repair (${failureCode})`],
  )
  await c.query(
    `INSERT INTO managed_workflow_graph(workflow_id,version,plan_digest,plan,status,invalidated_reason)
     VALUES($1,$2,$3,$4::jsonb,'COMMITTED',$5)`,
    [
      workflow.id,
      nextVersion,
      nextPlanDigest,
      JSON.stringify(nextPlan),
      `delta repair round ${round}`,
    ],
  )

  const nodesByKey = new Map<string, string>()
  for (const prev of nodes) {
    const carriedId = randomUUID()
    nodesByKey.set(prev.node_key, carriedId)
    await c.query(
      `INSERT INTO managed_workflow_node(
         id,workflow_id,graph_version,node_key,ticket_id,external_issue,ticket_title,
         ticket_size,depends_on,scope_paths,acceptance,status,
         ticket_task_id,base_commit,worktree_path,output_commit,last_error
       ) VALUES($1,$2,$3,$4,$5,NULL,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,'ARCHIVED',NULL,$11,$12,$13,NULL)`,
      [
        carriedId,
        workflow.id,
        nextVersion,
        prev.node_key,
        prev.ticket_id,
        prev.ticket_title,
        prev.ticket_size,
        JSON.stringify(prev.depends_on),
        JSON.stringify(prev.scope_paths),
        JSON.stringify(prev.acceptance),
        prev.base_commit,
        prev.worktree_path,
        prev.output_commit,
      ],
    )
  }

  const deltaNodeId = randomUUID()
  nodesByKey.set(deltaNodeKey, deltaNodeId)
  await c.query(
    `INSERT INTO managed_workflow_node(
       id,workflow_id,graph_version,node_key,ticket_id,external_issue,ticket_title,
       ticket_size,depends_on,scope_paths,acceptance,status
     ) VALUES($1,$2,$3,$4,$5,NULL,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,'PENDING')`,
    [
      deltaNodeId,
      workflow.id,
      nextVersion,
      deltaTicket.key,
      deltaTicket.ticket_id,
      deltaTicket.title,
      deltaTicket.size,
      JSON.stringify(deltaTicket.depends_on),
      JSON.stringify(deltaTicket.scope_paths),
      JSON.stringify(deltaTicket.acceptance),
    ],
  )

  await c.query(
    unlockToReady
      ? `UPDATE managed_workflow
         SET current_graph_version=$2,
             status='READY',
             last_error=NULL,
             lease_token=NULL,
             lease_until=NULL,
             max_attempts=GREATEST(max_attempts, attempts + 6),
             updated_at=$3
         WHERE id=$1`
      : `UPDATE managed_workflow
         SET current_graph_version=$2,
             max_attempts=GREATEST(max_attempts, attempts + 6),
             updated_at=$3
         WHERE id=$1`,
    [workflow.id, nextVersion, now],
  )

  await bindWorkflowPlanObligationsInTx(c, {
    workflowId: workflow.id,
    completionTarget: workflow.completion_target,
    fallbackTitle: deltaTicket.title,
    tickets: nextPlan.tickets,
    nodesByKey,
    reason: `root_delta_repair_r${round}`,
    now,
  })

  await workflowEvent(c, workflow.id, 'ManagedWorkflowRootVerificationFailed', {
    graphVersion: currentVersion,
    ledgerRevision: snapshot.ledgerRevision,
    failureCode,
    failureDetail,
    deltaNodeKey,
    nextGraphVersion: nextVersion,
  })
  await workflowEvent(c, workflow.id, 'ManagedWorkflowDeltaRepairSpawned', {
    round,
    fromGraphVersion: currentVersion,
    toGraphVersion: nextVersion,
    deltaNodeKey,
    deltaTicketId,
    acceptance: dedupedAcceptance,
    failureCode,
  })
  if (unlockToReady) {
    await workflowEvent(c, workflow.id, 'ManagedWorkflowStatusChanged', {
      from: workflow.status,
      to: 'READY',
      action: 'planned',
      error: null,
    })
  }

  return ok({ newGraphVersion: nextVersion, deltaNodeKey })
}

/**
 * 工作流所有节点均达到 `ARCHIVED` 后，在结算为 `DONE` 前执行最终组合与逐条需求义务核验；
 * 若发现未覆盖条款（如漏第 16 项）、陈旧/竞态证据或组合接口回归，自动追加最小增量修复节点并保持非终态。
 */
export async function reconcileWorkflowRootDelivery(
  claim: ManagedWorkflowClaim,
  routePackage: JstackRoutePackage,
  options: {
    readonly pullRequests?: PullRequestStateGateway
    readonly verifyRootIntegration?: RootIntegrationVerifyHook
    readonly deferPassedSettlement?: boolean
    readonly unlockDeltaToReady?: boolean
  } = {},
): Promise<Result<RootDeliveryReconcileResult>> {
  const workflow = claim.workflow
  const now = new Date().toISOString()

  const precheck = await asRole('keel_control', async (c) => {
    const wfRow = (
      await c.query<{
        status: ManagedWorkflow['status']
        current_graph_version: number
        completion_target: ManagedWorkflow['completion_target']
      }>(
        `SELECT status, current_graph_version, completion_target
         FROM managed_workflow WHERE id=$1`,
        [workflow.id],
      )
    ).rows[0]
    if (wfRow === undefined) {
      return { skip: false as const, error: makeError('NOT_FOUND', '找不到 managed workflow') }
    }
    const nodes = await listWorkflowNodesInTx(c, workflow.id, wfRow.current_graph_version)
    if (nodes.length === 0 || !nodes.every((n) => n.status === 'ARCHIVED')) {
      return { skip: true as const }
    }
    const ledgerQuery = await queryWorkflowObligationLedgerInTx(c, workflow.id)
    if (!ledgerQuery.ok) return { skip: false as const, error: ledgerQuery.error }

    const existingPassed = (
      await c.query<{ payload: WorkflowRootVerificationReport }>(
        `SELECT payload
         FROM managed_workflow_event
         WHERE workflow_id=$1 AND type='ManagedWorkflowRootVerificationPassed'
         ORDER BY seq DESC LIMIT 1`,
        [workflow.id],
      )
    ).rows[0]?.payload
    if (
      wfRow.status === 'DONE' &&
      existingPassed !== undefined &&
      existingPassed.status === 'PASSED' &&
      existingPassed.graph_version === wfRow.current_graph_version &&
      existingPassed.ledger_revision === ledgerQuery.value.ledger_revision &&
      existingPassed.completion_target === wfRow.completion_target
    ) {
      return { skip: false as const, idempotentReport: existingPassed }
    }

    const validEvidence = (
      await c.query<ManagedWorkflowEvidence>(
        `SELECT * FROM managed_workflow_evidence
         WHERE workflow_id=$1 AND status='VALID'
         ORDER BY created_at ASC`,
        [workflow.id],
      )
    ).rows

    const nodeSnapshots: Record<
      string,
      {
        readonly outputCommit: string | null
        readonly archiveDigest: string | null
        readonly verifyDigest: string | null
        readonly reviewDigest: string | null
      }
    > = {}
    for (const node of nodes) {
      const archiveEv = resolveNodeArchiveEvidence(node, validEvidence)
      const stageHead =
        asNonEmptyString(objectRecord(archiveEv?.evidence)?.head_sha) ??
        node.output_commit ??
        archiveEv?.input_commit ??
        null
      const verifyEv =
        archiveEv !== undefined && stageHead !== null
          ? resolveStageEvidenceForArchive(archiveEv, 'verify', stageHead, validEvidence)
          : undefined
      const reviewEv =
        archiveEv !== undefined && stageHead !== null
          ? resolveStageEvidenceForArchive(archiveEv, 'review', stageHead, validEvidence)
          : undefined
      nodeSnapshots[node.node_key] = {
        outputCommit: node.output_commit,
        archiveDigest: archiveEv?.evidence_digest ?? null,
        verifyDigest: verifyEv?.evidence_digest ?? null,
        reviewDigest: reviewEv?.evidence_digest ?? null,
      }
    }

    return {
      skip: false as const,
      nodes,
      ledger: ledgerQuery.value,
      validEvidence,
      precheckSnapshot: {
        graphVersion: wfRow.current_graph_version,
        ledgerRevision: ledgerQuery.value.ledger_revision,
        completionTarget: wfRow.completion_target,
        nodeSnapshots,
      } satisfies RootVerificationPrecheckSnapshot,
    }
  })

  if (precheck.skip) {
    return ok({
      kind: 'blocked',
      code: 'NODES_NOT_ARCHIVED',
      detail: 'workflow 仍有未归档节点',
    })
  }
  if ('error' in precheck && precheck.error !== undefined) return err(precheck.error)
  if ('idempotentReport' in precheck && precheck.idempotentReport !== undefined) {
    return ok({
      kind: 'passed',
      report: precheck.idempotentReport,
      alreadySettled: true,
    })
  }

  const { nodes, ledger, validEvidence, precheckSnapshot } = precheck
  const unlockDeltaToReady = options.unlockDeltaToReady === true

  const nodeEvidenceMap = new Map<
    string,
    {
      readonly archiveEv: ManagedWorkflowEvidence
      readonly verifyEv: ManagedWorkflowEvidence
      readonly reviewEv: ManagedWorkflowEvidence
      readonly outputCommit: string
      readonly stageHeadSha: string
      readonly supersededChildDelivered: boolean
      readonly childLeafNodes: readonly ManagedWorkflowNode[]
    }
  >()
  const childLeafNodesMap = new Map<string, readonly ManagedWorkflowNode[]>()
  for (const node of nodes) {
    const verified = await asRole('keel_control', (c) =>
      verifyNodeEvidenceAndTarget(c, workflow, node, validEvidence, options.pullRequests),
    )
    if (!verified.ok) return verified
    const verifiedVal = verified.value
    if (!verifiedVal.ok) {
      if (verifiedVal.kind === 'blocked') {
        return recordRootVerificationBlockedWithLease(
          claim,
          precheckSnapshot,
          verifiedVal.code,
          verifiedVal.detail,
        )
      }
      const spawned = await asRole('keel_control', (c) =>
        spawnRootDeltaRepairInTx(
          c,
          claim,
          precheckSnapshot,
          nodes,
          verifiedVal.code,
          verifiedVal.detail,
          node.acceptance,
          now,
          unlockDeltaToReady,
        ),
      )
      if (!spawned.ok) {
        if (spawned.error.kind === 'CONFLICT') return err(spawned.error)
        return ok({
          kind: 'blocked',
          code: spawned.error.kind,
          detail: spawned.error.detail,
        })
      }
      return ok({
        kind: 'delta_spawned',
        newGraphVersion: spawned.value.newGraphVersion,
        deltaNodeKey: spawned.value.deltaNodeKey,
        failureCode: verifiedVal.code,
        failureDetail: verifiedVal.detail,
      })
    }
    nodeEvidenceMap.set(node.node_key, verifiedVal)
    if (verifiedVal.childLeafNodes.length > 0) {
      childLeafNodesMap.set(node.node_key, verifiedVal.childLeafNodes)
    }
  }

  // 逐条核对需求义务覆盖与修订版本号（防止遗漏第 16 项或旧版本迟到回执）
  const activeObligations = ledger.obligations.filter((o) => o.status === 'ACTIVE')
  const legacyCompatible = isLegacySingleFixtureCompatible(
    workflow,
    routePackage,
    nodes,
    activeObligations,
  )
  const missingOrStale: RequirementObligationView[] = []
  if (!legacyCompatible) {
    for (const obl of activeObligations) {
      const boundToSupersededChild = obl.assigned_node_keys.some(
        (key) => nodeEvidenceMap.get(key)?.supersededChildDelivered === true,
      )
      if (boundToSupersededChild) {
        continue
      }
      if (obl.coverage_status === 'UNCOVERED' || obl.coverage_status === 'STALE_REVISION') {
        missingOrStale.push(obl)
        continue
      }
      if (obl.satisfied_by !== null) {
        const boundNodeEv = nodeEvidenceMap.get(obl.satisfied_by.node_key)
        if (
          boundNodeEv === undefined ||
          obl.satisfied_by.ledger_revision < obl.min_valid_ledger_revision ||
          (obl.satisfied_by.commit_sha !== boundNodeEv.outputCommit &&
            obl.satisfied_by.commit_sha !== boundNodeEv.stageHeadSha)
        ) {
          missingOrStale.push(obl)
        }
        continue
      }
      // 修订后新增/改写的义务（min_valid_ledger_revision > 1）必须有真实绑定后的新证据，不能仅靠未重跑前节点归档状态放行
      if (obl.min_valid_ledger_revision > 1) {
        missingOrStale.push(obl)
        continue
      }
      const matchingKey = obl.assigned_node_keys.find((key) => nodeEvidenceMap.has(key))
      if (matchingKey === undefined) {
        missingOrStale.push(obl)
      }
    }
  }

  if (missingOrStale.length > 0) {
    const failureCode = missingOrStale.some(
      (o) =>
        o.coverage_status === 'STALE_REVISION' ||
        o.min_valid_ledger_revision > 1 ||
        (o.satisfied_by !== null && o.satisfied_by.ledger_revision < o.min_valid_ledger_revision),
    )
      ? 'STALE_EVIDENCE'
      : 'UNCOVERED_OBLIGATIONS'
    const failureDetail = `需求账本仍有 ${missingOrStale.length} 条未覆盖或证据过期条款：[${missingOrStale
      .slice(0, 5)
      .map((o) => o.text)
      .join('；')}]`
    const spawned = await asRole('keel_control', (c) =>
      spawnRootDeltaRepairInTx(
        c,
        claim,
        precheckSnapshot,
        nodes,
        failureCode,
        failureDetail,
        missingOrStale.map((o) => `[${o.obligation_id}] ${o.text}`),
        now,
        unlockDeltaToReady,
      ),
    )
    if (!spawned.ok) {
      if (spawned.error.kind === 'CONFLICT') return err(spawned.error)
      return ok({
        kind: 'blocked',
        code: spawned.error.kind,
        detail: spawned.error.detail,
      })
    }
    return ok({
      kind: 'delta_spawned',
      newGraphVersion: spawned.value.newGraphVersion,
      deltaNodeKey: spawned.value.deltaNodeKey,
      failureCode,
      failureDetail,
    })
  }

  const combined = await runCombinedCandidateVerification(
    claim,
    nodes,
    childLeafNodesMap,
    options.verifyRootIntegration,
  )
  if (!combined.ok) return combined
  const combinedVal = combined.value
  if (!combinedVal.ok) {
    if (combinedVal.kind === 'blocked') {
      return recordRootVerificationBlockedWithLease(
        claim,
        precheckSnapshot,
        combinedVal.code,
        combinedVal.detail,
      )
    }
    const acceptanceForIntegration = [
      `修复并复验组合集成失败（${combinedVal.code}）：${combinedVal.detail.slice(0, 600)}`,
    ]
    const spawned = await asRole('keel_control', (c) =>
      spawnRootDeltaRepairInTx(
        c,
        claim,
        precheckSnapshot,
        nodes,
        combinedVal.code,
        combinedVal.detail,
        acceptanceForIntegration,
        now,
        unlockDeltaToReady,
      ),
    )
    if (!spawned.ok) {
      if (spawned.error.kind === 'CONFLICT') return err(spawned.error)
      return ok({
        kind: 'blocked',
        code: spawned.error.kind,
        detail: spawned.error.detail,
      })
    }
    return ok({
      kind: 'delta_spawned',
      newGraphVersion: spawned.value.newGraphVersion,
      deltaNodeKey: spawned.value.deltaNodeKey,
      failureCode: combinedVal.code,
      failureDetail: combinedVal.detail,
    })
  }

  const firstNodeFallback = nodes[0]
  const firstEvidenceFallback = [...nodeEvidenceMap.values()][0]
  const verifiedItems: RootVerifiedObligationItem[] = activeObligations.map((obl) => {
    const key =
      obl.satisfied_by?.node_key ??
      obl.assigned_node_keys[0] ??
      firstNodeFallback?.node_key ??
      'main'
    const bound = nodeEvidenceMap.get(key) ?? firstEvidenceFallback
    return {
      obligation_id: obl.obligation_id,
      text: obl.text.length <= 2000 ? obl.text : `${obl.text.slice(0, 1980)}...`,
      node_key: key,
      commit_sha:
        obl.satisfied_by?.commit_sha ?? bound?.outputCommit ?? combinedVal.integratedCommit,
      evidence_digest:
        obl.satisfied_by?.evidence_digest ?? bound?.verifyEv.evidence_digest ?? '0'.repeat(64),
      ledger_revision: obl.satisfied_by?.ledger_revision ?? ledger.ledger_revision,
    }
  })
  const report: WorkflowRootVerificationReport = {
    status: 'PASSED',
    graph_version: precheckSnapshot.graphVersion,
    ledger_revision: ledger.ledger_revision,
    completion_target: precheckSnapshot.completionTarget,
    integrated_commit: combinedVal.integratedCommit,
    reused_single_node: combinedVal.reusedSingleNode,
    items: verifiedItems,
    verified_at: now,
  }
  if (options.deferPassedSettlement === true) {
    return ok({ kind: 'passed', report, precheckSnapshot })
  }
  const settled = await asRole('keel_control', async (c) => {
    const check = await verifyRootSettlementSnapshotInTx(c, claim, precheckSnapshot)
    if (!check.ok) return check
    await workflowEvent(c, workflow.id, 'ManagedWorkflowRootVerificationPassed', report)
    return ok(true)
  })
  if (!settled.ok) return settled
  return ok({ kind: 'passed', report, precheckSnapshot })
}
