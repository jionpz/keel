import type { ManagedActionOutboxClaim } from '../../contracts/managed.js'
import type { ManagedExecutionPermit } from '../../generated/managed.js'

export type ActionDispatchMode = 'push_and_pr' | 'legacy_direct' | 'native_merge_queue'

export type DirectMergeDispatchPhase = 'not_dispatched' | 'dispatch_started' | 'unknown'

export function legacyDirectAttempt(
  permit: Pick<ManagedExecutionPermit, 'action_intent_id' | 'id' | 'fencing_token'>,
  options?: { readonly preflight_failures?: number },
) {
  const preflightFailures = options?.preflight_failures
  return {
    merge_attempt: {
      version: 1,
      mode: 'legacy_direct' as const,
      intent_id: permit.action_intent_id,
      permit_id: permit.id,
      fence: permit.fencing_token,
      ...(typeof preflightFailures === 'number' &&
      Number.isSafeInteger(preflightFailures) &&
      preflightFailures > 0
        ? { preflight_failures: preflightFailures }
        : {}),
    },
  }
}

export function legacyDirectPreflightNotDispatchedAttempt(
  permit: Pick<ManagedExecutionPermit, 'action_intent_id' | 'id' | 'fencing_token'>,
  meta: { readonly failed_at: string; readonly preflight_failures: number },
) {
  return {
    merge_attempt: {
      version: 1,
      mode: 'legacy_direct' as const,
      intent_id: permit.action_intent_id,
      permit_id: permit.id,
      fence: permit.fencing_token,
      dispatch_phase: 'not_dispatched' as const,
      preflight_failed_at: meta.failed_at,
      preflight_failures: meta.preflight_failures,
    },
  }
}

export function legacyDirectDispatchStartedAttempt(
  permit: Pick<ManagedExecutionPermit, 'action_intent_id' | 'id' | 'fencing_token'>,
  startedAt: string,
) {
  return {
    merge_attempt: {
      version: 1,
      mode: 'legacy_direct' as const,
      intent_id: permit.action_intent_id,
      permit_id: permit.id,
      fence: permit.fencing_token,
      dispatch_phase: 'dispatch_started' as const,
      dispatch_started_at: startedAt,
    },
  }
}

export function readDirectMergeDispatchPhase(
  claim: ManagedActionOutboxClaim,
): DirectMergeDispatchPhase {
  if (readMergeAttemptMode(claim) !== 'legacy_direct') return 'unknown'
  const envelope = claim.outbox.result
  if (typeof envelope !== 'object' || envelope === null || !('merge_attempt' in envelope)) {
    return 'unknown'
  }
  const attempt = envelope.merge_attempt
  if (typeof attempt !== 'object' || attempt === null || !('dispatch_phase' in attempt)) {
    return 'unknown'
  }
  if (attempt.dispatch_phase === 'not_dispatched') return 'not_dispatched'
  if (attempt.dispatch_phase === 'dispatch_started') return 'dispatch_started'
  return 'unknown'
}

export function readPriorDirectMergePreflightFailures(result: unknown): number {
  if (typeof result !== 'object' || result === null || !('merge_attempt' in result)) return 0
  const attempt = result.merge_attempt
  if (typeof attempt !== 'object' || attempt === null || !('preflight_failures' in attempt)) {
    return 0
  }
  const count = attempt.preflight_failures
  return typeof count === 'number' && Number.isSafeInteger(count) && count > 0 ? count : 0
}

export function nativeMergeQueueAttempt(
  permit: Pick<ManagedExecutionPermit, 'action_intent_id' | 'id' | 'fencing_token'>,
) {
  return {
    merge_attempt: {
      version: 1,
      mode: 'native_merge_queue' as const,
      intent_id: permit.action_intent_id,
      permit_id: permit.id,
      fence: permit.fencing_token,
    },
  }
}

function hasMergeIntentBinding({ intent, outbox }: ManagedActionOutboxClaim): boolean {
  return (
    intent.action === 'merge_pr' &&
    outbox.action_intent_id === intent.id &&
    Number.isSafeInteger(outbox.fence)
  )
}

function recordedPermitIdForMode(
  { intent, outbox }: ManagedActionOutboxClaim,
  mode: 'legacy_direct' | 'native_merge_queue',
): string | undefined {
  const envelope = outbox.result
  if (typeof envelope !== 'object' || envelope === null || !('merge_attempt' in envelope))
    return undefined
  const attempt = envelope.merge_attempt
  if (
    typeof attempt !== 'object' ||
    attempt === null ||
    !('version' in attempt) ||
    attempt.version !== 1 ||
    !('mode' in attempt) ||
    attempt.mode !== mode ||
    !('intent_id' in attempt) ||
    attempt.intent_id !== intent.id ||
    !('permit_id' in attempt) ||
    typeof attempt.permit_id !== 'string' ||
    attempt.permit_id.length === 0 ||
    !('fence' in attempt) ||
    attempt.fence !== outbox.fence ||
    outbox.fence <= 0
  )
    return undefined
  return attempt.permit_id
}

function hasMergeAttemptEnvelope(result: ManagedActionOutboxClaim['outbox']['result']): boolean {
  return (
    typeof result === 'object' &&
    result !== null &&
    'merge_attempt' in result &&
    result.merge_attempt !== undefined
  )
}

export function readMergeAttemptMode(
  claim: ManagedActionOutboxClaim,
): 'legacy_direct' | 'native_merge_queue' | 'legacy_unrecorded' | 'invalid' {
  if (!hasMergeIntentBinding(claim) || !claim.outbox.permit_id || claim.outbox.fence <= 0) {
    return 'invalid'
  }
  if (!hasMergeAttemptEnvelope(claim.outbox.result)) return 'legacy_unrecorded'
  if (recordedPermitIdForMode(claim, 'legacy_direct') === claim.outbox.permit_id) {
    return 'legacy_direct'
  }
  if (recordedPermitIdForMode(claim, 'native_merge_queue') === claim.outbox.permit_id) {
    return 'native_merge_queue'
  }
  return 'invalid'
}

/** 当前观察必须绑定被观察的许可。不能拿重排后保留的旧回执来决定回队。 */
export function isKnownDirectMergeAttempt(claim: ManagedActionOutboxClaim): boolean {
  const mode = readMergeAttemptMode(claim)
  return mode === 'legacy_direct' || mode === 'legacy_unrecorded'
}

/** 原生合并队列回查必须明确绑定当前的 native_merge_queue 尝试封套。 */
export function isKnownNativeMergeQueueAttempt(claim: ManagedActionOutboxClaim): boolean {
  return readMergeAttemptMode(claim) === 'native_merge_queue'
}

/** 正常重排会清除当前许可但保留旧模式。旧模式不授权新发送。 */
export function canStartLegacyDirectMerge(
  claim: ManagedActionOutboxClaim,
  permit: ManagedExecutionPermit,
): boolean {
  const { intent, outbox } = claim
  if (
    !hasMergeIntentBinding(claim) ||
    outbox.status !== 'LEASED' ||
    permit.action !== 'merge_pr' ||
    permit.action_intent_id !== intent.id ||
    permit.id === outbox.permit_id ||
    !Number.isSafeInteger(permit.fencing_token) ||
    permit.fencing_token <= outbox.fence
  )
    return false
  if (!hasMergeAttemptEnvelope(outbox.result)) return true
  const priorPermitId = recordedPermitIdForMode(claim, 'legacy_direct')
  return (
    priorPermitId !== undefined &&
    priorPermitId !== permit.id &&
    (outbox.permit_id === null || outbox.permit_id === priorPermitId)
  )
}

export function canStartNativeMergeQueueAttempt(
  claim: ManagedActionOutboxClaim,
  permit: ManagedExecutionPermit,
): boolean {
  const { intent, outbox } = claim
  if (
    !hasMergeIntentBinding(claim) ||
    outbox.status !== 'LEASED' ||
    permit.action !== 'merge_pr' ||
    permit.action_intent_id !== intent.id ||
    permit.id === outbox.permit_id ||
    !Number.isSafeInteger(permit.fencing_token) ||
    permit.fencing_token <= outbox.fence
  )
    return false
  if (!hasMergeAttemptEnvelope(outbox.result)) return true
  const priorPermitId =
    recordedPermitIdForMode(claim, 'native_merge_queue') ??
    recordedPermitIdForMode(claim, 'legacy_direct')
  return (
    priorPermitId !== undefined &&
    priorPermitId !== permit.id &&
    (outbox.permit_id === null || outbox.permit_id === priorPermitId)
  )
}
