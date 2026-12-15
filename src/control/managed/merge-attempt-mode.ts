import type { ManagedActionOutboxClaim } from '../../contracts/managed.js'
import type { ManagedExecutionPermit } from '../../generated/managed.js'

export type ActionDispatchMode = 'push_and_pr' | 'legacy_direct'

export function legacyDirectAttempt(
  permit: Pick<ManagedExecutionPermit, 'action_intent_id' | 'id' | 'fencing_token'>,
) {
  return {
    merge_attempt: {
      version: 1,
      mode: 'legacy_direct',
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

function recordedDirectPermitId({ intent, outbox }: ManagedActionOutboxClaim): string | undefined {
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
    attempt.mode !== 'legacy_direct' ||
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

/** 当前观察必须绑定被观察的许可。不能拿重排后保留的旧回执来决定回队。 */
export function isKnownDirectMergeAttempt(claim: ManagedActionOutboxClaim): boolean {
  const { outbox } = claim
  if (!hasMergeIntentBinding(claim) || !outbox.permit_id || outbox.fence <= 0) return false
  // 旧版只有同步 PUT；后续异步写者必须先提交绑定的非空封套。
  return outbox.result === null || recordedDirectPermitId(claim) === outbox.permit_id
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
  if (outbox.result === null) return true
  const priorPermitId = recordedDirectPermitId(claim)
  return (
    priorPermitId !== undefined &&
    priorPermitId !== permit.id &&
    (outbox.permit_id === null || outbox.permit_id === priorPermitId)
  )
}
