import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type {
  ExecutionFailoverHop,
  ManagedExecutionBinding,
  ManagedExecutionProvenance,
  ManagedTicketStageName,
  ManagedTicketStageRecord,
  ManagedTicketTask,
} from '../../contracts/managed.js'
import type { JstackTicketPackage } from '../../generated/managed.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'

const SHA256_RE = /^[a-f0-9]{64}$/

function objectRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/**
 * 由 Keel 控制面签发的规范执行身份（Canonical Execution Identity）。
 *
 * 与上游 CLI 的原生 Session ID（`native_session_ref`）解耦：
 * 原生会话句柄仅作可选遥测与 resume 提示；缺失或中途轮换时，
 * 阶段门禁、租约互斥与产物绑定仍完全由本结构的运行时不可伪造字段强制执行。
 */
export interface CanonicalExecutionIdentity {
  readonly authoritative_identity_source: 'keel_runtime'
  readonly native_session_optional: true
  readonly execution_id: string
  readonly workflow_id: string | null
  readonly ticket_id: string
  readonly task_id: string
  readonly stage: ManagedTicketStageName
  readonly stage_id: string
  readonly attempt: number
  readonly control_generation: number
  readonly lease_token: string
  readonly package_digest: string
  readonly policy_digest: string
  readonly baseline_commit: string
  readonly input_commit: string
  readonly harness_id: string
  readonly model: string | null
  readonly native_session_ref: string | null
  readonly session_refs_observed: readonly string[]
  readonly session_ref_changed: boolean
  readonly failover_trace: readonly ExecutionFailoverHop[]
  readonly elevated_pass?: number
  readonly issued_at: string
}

export interface StagePolicyDigestInput {
  readonly stageDefinition: JstackTicketPackage['stages'][number]
  readonly toolPolicyDigest?: string | null
  readonly verificationDigest?: string | null
  readonly repoCommitPolicy?: unknown
  readonly protectedPaths?: readonly string[] | null
  readonly autonomyPreset?: string | null
  readonly elevatedReview?: unknown
}

/** 计算阶段有效策略与约束的规范 SHA256 摘要，用于在复用与合并前拦截策略漂移。 */
export function computeStagePolicyDigest(input: StagePolicyDigestInput): string {
  return sha256CanonicalJson({
    stage: input.stageDefinition.stage,
    stage_content_digest: input.stageDefinition.content_digest,
    tool_policy_digest: input.toolPolicyDigest ?? null,
    verification_digest: input.verificationDigest ?? null,
    repo_commit_policy: input.repoCommitPolicy ?? null,
    protected_paths: input.protectedPaths ?? null,
    autonomy_preset: input.autonomyPreset ?? null,
    elevated_review: input.elevatedReview ?? null,
  })
}

export interface CanonicalExecutionIdInput {
  readonly workflowId: string | null
  readonly ticketId: string
  readonly taskId: string
  readonly stage: ManagedTicketStageName
  readonly stageId: string
  readonly attempt: number
  readonly controlGeneration: number
  readonly leaseToken: string
  readonly packageDigest: string
  readonly policyDigest: string
  readonly inputCommit: string
  readonly harnessId: string
  readonly elevatedPass?: number
}

/**
 * 基于运行时权威字段确定性派生 `execution_id`。
 * 包含每次认领独有的 `leaseToken` 与单调递增 `controlGeneration`，LLM 无法预测或伪造。
 */
export function computeCanonicalExecutionId(input: CanonicalExecutionIdInput): string {
  return sha256CanonicalJson({
    kind: 'keel_canonical_execution_v1',
    workflow_id: input.workflowId,
    ticket_id: input.ticketId,
    task_id: input.taskId,
    stage: input.stage,
    stage_id: input.stageId,
    attempt: input.attempt,
    control_generation: input.controlGeneration,
    lease_token: input.leaseToken,
    package_digest: input.packageDigest,
    policy_digest: input.policyDigest,
    input_commit: input.inputCommit,
    harness_id: input.harnessId,
    ...(input.elevatedPass === undefined ? {} : { elevated_pass: input.elevatedPass }),
  })
}

export function buildManagedExecutionBinding(input: {
  readonly executionId: string
  readonly workflowId: string | null
  readonly ticketId: string
  readonly taskId: string
  readonly stageId: string
  readonly attempt: number
  readonly controlGeneration: number
  readonly leaseToken: string
  readonly packageDigest: string
  readonly policyDigest: string
  readonly jstackStateDir?: string
}): ManagedExecutionBinding {
  return {
    execution_id: input.executionId,
    workflow_id: input.workflowId,
    ticket_id: input.ticketId,
    task_id: input.taskId,
    stage_id: input.stageId,
    attempt: input.attempt,
    control_generation: input.controlGeneration,
    lease_token: input.leaseToken,
    package_digest: input.packageDigest,
    policy_digest: input.policyDigest,
    ...(input.jstackStateDir === undefined ? {} : { jstack_state_dir: input.jstackStateDir }),
  }
}

/** 构造落库写入阶段 `evidence.execution_identity` 与控制面事件的完整身份记录。 */
export function buildCanonicalExecutionIdentity(input: {
  readonly binding: ManagedExecutionBinding
  readonly stage: ManagedTicketStageName
  readonly baselineCommit: string
  readonly inputCommit: string
  readonly fallbackHarnessId: string
  readonly provenance?: ManagedExecutionProvenance
  readonly elevatedPass?: number
  readonly issuedAt?: string
}): CanonicalExecutionIdentity {
  const harnessId = input.provenance?.harness_id ?? input.fallbackHarnessId
  return {
    authoritative_identity_source: 'keel_runtime',
    native_session_optional: true,
    execution_id: input.binding.execution_id,
    workflow_id: input.binding.workflow_id,
    ticket_id: input.binding.ticket_id,
    task_id: input.binding.task_id,
    stage: input.stage,
    stage_id: input.binding.stage_id,
    attempt: input.binding.attempt,
    control_generation: input.binding.control_generation,
    lease_token: input.binding.lease_token,
    package_digest: input.binding.package_digest,
    policy_digest: input.binding.policy_digest,
    baseline_commit: input.baselineCommit,
    input_commit: input.inputCommit,
    harness_id: harnessId,
    model: input.provenance?.model ?? null,
    native_session_ref: input.provenance?.native_session_ref ?? null,
    session_refs_observed: [...(input.provenance?.session_refs_observed ?? [])],
    session_ref_changed: input.provenance?.session_ref_changed ?? false,
    failover_trace: [...(input.provenance?.failover_trace ?? [])],
    ...(input.elevatedPass === undefined ? {} : { elevated_pass: input.elevatedPass }),
    issued_at: input.issuedAt ?? new Date().toISOString(),
  }
}

/** 从阶段 `evidence` JSON 中安全提取 `CanonicalExecutionIdentity`；字段非法返回 null。 */
export function extractExecutionIdentity(evidence: unknown): CanonicalExecutionIdentity | null {
  const root = objectRecord(evidence)
  const raw = objectRecord(root?.execution_identity)
  if (raw === null) return null
  if (
    raw.authoritative_identity_source !== 'keel_runtime' ||
    typeof raw.execution_id !== 'string' ||
    !SHA256_RE.test(raw.execution_id) ||
    typeof raw.task_id !== 'string' ||
    typeof raw.stage !== 'string' ||
    typeof raw.stage_id !== 'string' ||
    typeof raw.package_digest !== 'string' ||
    typeof raw.policy_digest !== 'string' ||
    typeof raw.harness_id !== 'string' ||
    raw.harness_id.trim() === '' ||
    typeof raw.control_generation !== 'number' ||
    !Number.isInteger(raw.control_generation) ||
    raw.control_generation < 0
  ) {
    return null
  }
  return raw as unknown as CanonicalExecutionIdentity
}

export interface VerifyStageEvidenceInput {
  readonly record: Pick<
    ManagedTicketStageRecord,
    | 'id'
    | 'task_id'
    | 'stage'
    | 'attempt'
    | 'status'
    | 'package_digest'
    | 'baseline_commit'
    | 'input_commit'
    | 'output_commit'
    | 'output_digest'
    | 'evidence_digest'
    | 'result'
    | 'evidence'
  >
  readonly task: Pick<
    ManagedTicketTask,
    'id' | 'package_digest' | 'baseline_commit' | 'control_generation'
  >
  readonly expectedStage?: ManagedTicketStageName
  readonly expectedOutputCommit?: string
  readonly expectedPackageDigest?: string
  readonly expectedBaselineCommit?: string
  readonly expectedDiffDigest?: string
  readonly expectedPolicyDigest?: string
  readonly expectedControlGeneration?: number
  readonly requireExecutionIdentity?: boolean
}

/**
 * 在阶段复用、可用证据判定及 `merge_pr` 门禁校验前，统一验证阶段记录的真实性、
 * 摘要防篡改性与规范执行身份绑定。任何过期、跨包、错误 SHA 或载荷被篡改的记录一律拒绝。
 */
export function verifyStageEvidenceRecord(
  input: VerifyStageEvidenceInput,
): Result<CanonicalExecutionIdentity | null> {
  const { record, task } = input
  if (record.status !== 'SUCCEEDED' && record.status !== 'REUSED') {
    return err(
      makeError('STAGE_GATE_FAILED', `阶段 ${record.stage} 状态为 ${record.status}，未通过门禁`),
    )
  }
  if (record.task_id !== task.id) {
    return err(
      makeError(
        'STALE_EVIDENCE',
        `阶段 ${record.stage} 归属任务 ${record.task_id} 与当前任务不一致`,
      ),
    )
  }
  if (input.expectedStage !== undefined && record.stage !== input.expectedStage) {
    return err(
      makeError('STAGE_GATE_FAILED', `阶段记录类型为 ${record.stage}，期望 ${input.expectedStage}`),
    )
  }
  const expectedPkg = input.expectedPackageDigest ?? task.package_digest
  if (record.package_digest !== expectedPkg) {
    return err(
      makeError('STALE_EVIDENCE', `阶段 ${record.stage} package_digest 与当前固定包不一致`),
    )
  }
  const expectedBase = input.expectedBaselineCommit ?? task.baseline_commit
  if (record.baseline_commit !== expectedBase) {
    return err(
      makeError('STALE_EVIDENCE', `阶段 ${record.stage} baseline_commit 与当前任务基线不一致`),
    )
  }
  if (
    input.expectedOutputCommit !== undefined &&
    record.output_commit !== input.expectedOutputCommit
  ) {
    return err(
      makeError(
        'STALE_EVIDENCE',
        `阶段 ${record.stage} 提交与当前 HEAD ${input.expectedOutputCommit} 不一致`,
      ),
    )
  }
  if (record.evidence_digest === null || !SHA256_RE.test(record.evidence_digest)) {
    return err(makeError('STALE_EVIDENCE', `阶段 ${record.stage} 缺少有效 SHA256 evidence_digest`))
  }
  if (record.evidence !== null && record.evidence !== undefined) {
    if (sha256CanonicalJson(record.evidence) !== record.evidence_digest) {
      return err(
        makeError('STALE_EVIDENCE', `阶段 ${record.stage} evidence 载荷与 evidence_digest 不一致`),
      )
    }
  }
  if (record.output_digest !== null) {
    if (!SHA256_RE.test(record.output_digest)) {
      return err(makeError('STALE_EVIDENCE', `阶段 ${record.stage} output_digest 非有效 SHA256`))
    }
    if (
      record.result !== null &&
      record.result !== undefined &&
      sha256CanonicalJson(record.result) !== record.output_digest
    ) {
      return err(
        makeError('STALE_EVIDENCE', `阶段 ${record.stage} result 载荷与 output_digest 不一致`),
      )
    }
  }
  if (input.expectedDiffDigest !== undefined) {
    const git = objectRecord(objectRecord(record.evidence)?.git)
    if (git?.diff_digest !== input.expectedDiffDigest) {
      return err(makeError('STALE_EVIDENCE', `阶段 ${record.stage} diff_digest 与当前工作树不一致`))
    }
  }

  const evidenceObj = objectRecord(record.evidence)
  const hasRawIdentity = evidenceObj !== null && 'execution_identity' in evidenceObj
  const identity = extractExecutionIdentity(record.evidence)
  if ((input.requireExecutionIdentity === true || hasRawIdentity) && identity === null) {
    return err(
      makeError('STALE_EVIDENCE', `阶段 ${record.stage} 缺少合法的 canonical execution_identity`),
    )
  }
  if (identity !== null) {
    if (
      identity.task_id !== task.id ||
      identity.stage !== record.stage ||
      identity.package_digest !== record.package_digest ||
      identity.baseline_commit !== record.baseline_commit
    ) {
      return err(
        makeError('STALE_EVIDENCE', `阶段 ${record.stage} execution_identity 绑定关系不一致`),
      )
    }
    if (
      record.status === 'SUCCEEDED' &&
      identity.stage_id !== record.id &&
      !identity.stage_id.startsWith(`${record.id}:`)
    ) {
      return err(
        makeError(
          'STALE_EVIDENCE',
          `阶段 ${record.stage} execution_identity stage_id 与记录主键不匹配`,
        ),
      )
    }
    if (identity.control_generation > Number(task.control_generation)) {
      return err(
        makeError(
          'STALE_EVIDENCE',
          `阶段 ${record.stage} execution_identity control_generation 超前于任务代次`,
        ),
      )
    }
    if (
      input.expectedControlGeneration !== undefined &&
      identity.control_generation !== input.expectedControlGeneration
    ) {
      return err(
        makeError(
          'CONFLICT',
          `阶段 ${record.stage} control_generation=${identity.control_generation} 已过期`,
        ),
      )
    }
    if (
      input.expectedPolicyDigest !== undefined &&
      identity.policy_digest !== input.expectedPolicyDigest
    ) {
      return err(makeError('STALE_EVIDENCE', `阶段 ${record.stage} policy_digest 与当前策略不一致`))
    }
  }
  return ok(identity)
}
