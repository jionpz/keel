/**
 * 工具无关的 Execution Receipt v1 独立校验（三仓正交契约，#394 切片 E）：
 * - Worker 自报的 `worker_claimed_gate_summary` 永不作为可信门禁证据；
 * - Control 必须独立核对 task/attempt/stage、包 digest、完整 40 位小写 commit_sha/tree_sha、
 *   合法 scope 内的产物路径与真实 verify_results；
 * - 通用 Shell 运行（`generic_shell`）不得冒充满足 jstack 托管工程交付（`jstack_managed`）。
 */

import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type { FaultCapsule } from '../../shared/fault-capsule.js'
import { scopeAllows } from './ticket-scope.js'

export type ExecutionDeliveryKind = 'jstack_managed' | 'generic_shell'

export interface ExecutionReceiptVerifyCommand {
  readonly command: string
  readonly exit_code: number
  readonly output_digest?: string
}

export interface ExecutionReceiptV1 {
  readonly schema: 'keel-execution-receipt/v1'
  readonly delivery_kind: ExecutionDeliveryKind
  readonly task_id: string
  readonly attempt: number
  readonly stage: string
  readonly package_digest: string
  readonly commit_sha: string
  readonly tree_sha: string
  readonly verify_results: readonly ExecutionReceiptVerifyCommand[]
  readonly artifact_paths: readonly string[]
  readonly raw_log_ref: string | null
  readonly fault_capsule?: FaultCapsule | null
  /** Worker 自报摘要：仅作展示参考，Control 门禁校验完全忽略它。 */
  readonly worker_claimed_gate_summary?: {
    readonly passed: boolean
    readonly note?: string
  }
}

export interface ControlReceiptVerificationFacts {
  readonly expectedTaskId: string
  readonly expectedAttempt: number
  readonly expectedStage: string
  readonly expectedPackageDigest: string
  readonly observedCommitSha: string
  readonly observedTreeSha: string
  readonly allowedScopePaths: readonly string[]
  readonly requireJstackDelivery: boolean
  readonly requireVerifiedChecks: boolean
}

const FULL_GIT_SHA = /^[a-f0-9]{40}$/
const SHA256_HEX = /^[a-f0-9]{64}$/

function isSafeRelativeArtifactPath(relPath: string): boolean {
  if (relPath.trim() === '' || relPath.startsWith('/') || relPath.startsWith('\\')) {
    return false
  }
  const normalized = relPath.replaceAll('\\', '/')
  const parts = normalized.split('/')
  return !parts.some((seg) => seg === '' || seg === '.' || seg === '..')
}

export function verifyExecutionReceiptV1(
  receipt: ExecutionReceiptV1,
  facts: ControlReceiptVerificationFacts,
): Result<{ readonly verified: true; readonly commit_sha: string; readonly tree_sha: string }> {
  if (receipt.schema !== 'keel-execution-receipt/v1') {
    return err(
      makeError('PROTOCOL_ERROR', `不支持的 Execution Receipt schema：${String(receipt.schema)}`),
    )
  }

  if (facts.requireJstackDelivery && receipt.delivery_kind !== 'jstack_managed') {
    return err(makeError('STAGE_GATE_FAILED', '通用 Shell 运行产物不得冒充 jstack 工程交付'))
  }

  if (receipt.task_id !== facts.expectedTaskId) {
    return err(
      makeError(
        'PROTOCOL_ERROR',
        `Execution Receipt task_id=${receipt.task_id} 与预期 ${facts.expectedTaskId} 不一致`,
      ),
    )
  }

  if (receipt.attempt !== facts.expectedAttempt || receipt.stage !== facts.expectedStage) {
    return err(
      makeError(
        'PROTOCOL_ERROR',
        `Execution Receipt stage/attempt (${receipt.stage}#${receipt.attempt}) 与预期 (${facts.expectedStage}#${facts.expectedAttempt}) 不一致`,
      ),
    )
  }

  if (
    !SHA256_HEX.test(receipt.package_digest) ||
    receipt.package_digest !== facts.expectedPackageDigest
  ) {
    return err(
      makeError(
        'PROTOCOL_ERROR',
        `Execution Receipt package_digest=${receipt.package_digest} 与授权包摘要不一致`,
      ),
    )
  }

  if (!FULL_GIT_SHA.test(receipt.commit_sha) || !FULL_GIT_SHA.test(receipt.tree_sha)) {
    return err(
      makeError(
        'PROTOCOL_ERROR',
        'Execution Receipt 必须携带完整 40 位小写 commit_sha 与 tree_sha',
      ),
    )
  }

  if (
    receipt.commit_sha !== facts.observedCommitSha ||
    receipt.tree_sha !== facts.observedTreeSha
  ) {
    return err(
      makeError(
        'STAGE_GATE_FAILED',
        `Execution Receipt SHA 与工作区实测不一致（receipt=${receipt.commit_sha.slice(0, 12)}/${receipt.tree_sha.slice(0, 12)} vs observed=${facts.observedCommitSha.slice(0, 12)}/${facts.observedTreeSha.slice(0, 12)}）`,
      ),
    )
  }

  for (const artifactPath of receipt.artifact_paths) {
    if (!isSafeRelativeArtifactPath(artifactPath)) {
      return err(makeError('STAGE_GATE_FAILED', `SCOPE_VIOLATION: 非法产物路径 ${artifactPath}`))
    }
    if (!facts.allowedScopePaths.some((scope) => scopeAllows(scope, artifactPath))) {
      return err(
        makeError('STAGE_GATE_FAILED', `SCOPE_VIOLATION: 产物路径 ${artifactPath} 超出允许范围`),
      )
    }
  }

  // Control 严格核验真实 verify_results，绝不采信 worker_claimed_gate_summary
  if (facts.requireVerifiedChecks) {
    if (receipt.verify_results.length === 0) {
      return err(
        makeError(
          'STAGE_GATE_FAILED',
          'VERIFICATION_FAILED: 缺少 Control 核验的 verify_results 证据',
        ),
      )
    }
    const failing = receipt.verify_results.find((c) => c.exit_code !== 0)
    if (failing !== undefined) {
      return err(
        makeError(
          'STAGE_GATE_FAILED',
          `VERIFICATION_FAILED: 独立验证命令 ${failing.command} 失败（exit_code=${failing.exit_code}）`,
        ),
      )
    }
  }

  return ok({
    verified: true,
    commit_sha: receipt.commit_sha,
    tree_sha: receipt.tree_sha,
  })
}
