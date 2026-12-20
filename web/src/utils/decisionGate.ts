import { useSyncExternalStore } from 'react'
import { postAction } from '../api.js'
import type { ActiveDecisionGate } from './detailViewModel.js'

// 右栏与群聊共用的提交登记：同一决定（工作项+类型+请求号+修订号）只允许一次在途/成功提交
export type DecisionSubmissionState = 'pending' | 'done'
const submissions = new Map<string, DecisionSubmissionState>()
// 每个选项提交动作保留一次 clientRequestId，支持断线或部分成功安全重试而防并发重复消费
const pendingClientRequestIds = new Map<string, string>()
// gate 已关闭或被替换时仍在途的登记：POST 结束后直接删除，不写 done
const staleSubmissions = new Set<string>()
const listeners = new Set<() => void>()
const notify = () => {
  for (const l of listeners) l()
}

export interface DecisionScopeSubmitOptions {
  readonly answerScope?: 'this_time_only' | 'promote_same_scope'
  readonly rulePolarity?: 'select' | 'exclude'
  readonly excludedOptionId?: string
  readonly statement?: string
  readonly validUntil?: string
  readonly supersedesId?: string
  readonly retryScopePromotion?: boolean
}

export interface DecisionSubmitResponse {
  readonly ok?: boolean
  readonly error?: string
  readonly kind?: string
  readonly taskStatus?: 'READY' | 'CANCELLED' | string
  readonly resolution?: { readonly request_revision?: number }
  readonly resolvedRevision?: number
  readonly appliedScope?: 'this_time_only' | 'promote_same_scope'
  readonly idempotentReplay?: boolean
  readonly promotionStatus?: 'not_requested' | 'promoted' | 'partial_failed'
  readonly promotionError?: string
  readonly recoveryCommand?: string
  readonly autoResumedSiblingTaskIds?: readonly string[]
}

function nextClientRequestId(scopeKey: string): string {
  const existing = pendingClientRequestIds.get(scopeKey)
  if (existing !== undefined) return existing
  const generated =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `req-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`
  pendingClientRequestIds.set(scopeKey, generated)
  return generated
}

export function decisionSubmissionKey(itemId: string, gate: ActiveDecisionGate | null): string {
  return `${itemId}:${gate?.kind ?? ''}:${gate?.requestId ?? ''}:${gate?.revision ?? ''}:${
    gate?.kind === 'managed_pr_decision'
      ? `${gate.headSha ?? ''}${gate.observedHeadSha ? `:${gate.observedHeadSha}` : ''}`
      : ''
  }`
}

export function useDecisionSubmission(key: string): DecisionSubmissionState | undefined {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    () => submissions.get(key),
    () => undefined,
  )
}

// 服务端已确认该项 gate 关闭或换成新决定后，回收它的旧 done 登记；在途和仍是当前 gate 的成功登记保留
export function reconcileDecisionSubmissions(itemId: string, currentKey: string | null): void {
  const prefix = `${itemId}:`
  let changed = false
  // 当前 gate 重新生效（如 head 变走又变回）：撤销过期标记，成功登记须继续阻止重复提交
  if (currentKey) staleSubmissions.delete(currentKey)
  for (const [key, state] of submissions) {
    if (!key.startsWith(prefix) || key === currentKey) continue
    if (state === 'done') {
      submissions.delete(key)
      changed = true
    } else {
      staleSubmissions.add(key)
    }
  }
  if (changed) notify()
}

// 仅供测试：清空模块级提交登记，避免用例间串状态
export function resetDecisionSubmissions(): void {
  submissions.clear()
  pendingClientRequestIds.clear()
  staleSubmissions.clear()
  notify()
}

/** 仅供测试：当前登记条目数 */
export function decisionSubmissionCount(): number {
  return submissions.size
}

export class DuplicateDecisionSubmissionError extends Error {
  constructor() {
    super('该决定已提交，正在同步最新状态')
    this.name = 'DuplicateDecisionSubmissionError'
  }
}

export async function submitDecisionGateOnce(
  itemId: string,
  gate: ActiveDecisionGate,
  selectedOption: string,
  note: string,
  scopeOptions?: DecisionScopeSubmitOptions,
): Promise<DecisionSubmitResponse | undefined> {
  const key = decisionSubmissionKey(itemId, gate)
  const retryPromote = scopeOptions?.retryScopePromotion === true
  if (submissions.has(key) && !retryPromote) throw new DuplicateDecisionSubmissionError()
  submissions.set(key, 'pending')
  notify()
  const attemptKey = `${key}:${selectedOption}`
  const clientRequestId =
    gate.kind === 'managed_pr_decision' ? undefined : nextClientRequestId(attemptKey)
  try {
    const res = await submitDecisionGate(itemId, gate, selectedOption, note, {
      ...scopeOptions,
      ...(clientRequestId === undefined ? {} : { clientRequestId }),
    })
    if (res?.promotionStatus === 'partial_failed') {
      submissions.delete(key)
    } else {
      pendingClientRequestIds.delete(attemptKey)
      if (staleSubmissions.has(key)) submissions.delete(key)
      else submissions.set(key, 'done')
    }
    return res
  } catch (err) {
    submissions.delete(key)
    const status = (err as { readonly status?: number } | null)?.status
    const msg = err instanceof Error ? err.message : ''
    if (
      status === 409 ||
      msg.includes('HTTP 409') ||
      msg.includes('不可人工答复') ||
      msg.includes('已被替代')
    ) {
      pendingClientRequestIds.delete(attemptKey)
    }
    throw err
  } finally {
    staleSubmissions.delete(key)
    notify()
  }
}

export function getGateReasonError(
  gate: ActiveDecisionGate | null,
  selectedOption: string,
  note: string,
): { readonly required: boolean; readonly error: string | null } {
  if (!gate) return { required: false, error: null }
  const trimmed = note.trim()
  if (gate.kind === 'managed_override') {
    return { required: true, error: trimmed ? null : '人工覆盖必须填写理由' }
  }
  if (
    gate.kind === 'managed_pr_decision' &&
    selectedOption !== 'approve' &&
    selectedOption !== 'adopt_head'
  ) {
    return {
      required: true,
      error: trimmed
        ? null
        : selectedOption === 'rework'
          ? '退回返工必须填写修改意见'
          : selectedOption === 'reject'
            ? '否决并关闭 PR 必须填写理由'
            : '当前操作必须填写理由',
    }
  }
  return { required: false, error: null }
}

export function resolveDefaultGateOption(currentGate: ActiveDecisionGate | null): string {
  if (!currentGate || currentGate.options.length === 0) return ''
  if (!currentGate.suggestedOptionId) return ''
  const suggested = currentGate.options.find((opt) => opt.id === currentGate.suggestedOptionId)
  if (!suggested || (suggested.controlEffect ?? suggested.control_effect) === 'stop_and_wait')
    return ''
  return suggested.id
}

export async function submitDecisionGate(
  itemId: string,
  gate: ActiveDecisionGate,
  selectedOption: string,
  note: string,
  scopeOptions?: DecisionScopeSubmitOptions & { readonly clientRequestId?: string },
): Promise<DecisionSubmitResponse | undefined> {
  const reasonCheck = getGateReasonError(gate, selectedOption, note)
  if (reasonCheck.error) throw new Error(reasonCheck.error)
  const trimmed = note.trim()

  if (gate.kind === 'managed_pr_decision') {
    const effectiveHeadSha = selectedOption === 'adopt_head' ? gate.observedHeadSha : gate.headSha
    if (!selectedOption || !effectiveHeadSha) {
      throw new Error('缺少 PR 处理选项或最新提交信息，请刷新后重试')
    }
    return postAction<DecisionSubmitResponse>(
      `/api/tickets/${encodeURIComponent(itemId)}/pr-decision`,
      {
        decision: selectedOption,
        head_sha: effectiveHeadSha,
        ...(selectedOption === 'rework'
          ? { feedback: trimmed }
          : trimmed
            ? { reason: trimmed }
            : {}),
      },
    )
  }

  if (!gate.requestId || !gate.revision || !selectedOption) {
    throw new Error('请选择一个决策选项')
  }
  const isOverride = gate.kind === 'managed_override'
  const raw = (await postAction<Record<string, unknown>>(
    `/api/tickets/${encodeURIComponent(itemId)}/decision`,
    {
      request_id: gate.requestId,
      revision: gate.revision,
      option_id: selectedOption,
      mode: isOverride ? 'override' : 'answer',
      ...(trimmed ? { reason: trimmed } : {}),
      ...(scopeOptions?.answerScope === undefined
        ? {}
        : { answer_scope: scopeOptions.answerScope }),
      ...(scopeOptions?.rulePolarity === undefined
        ? {}
        : { rule_polarity: scopeOptions.rulePolarity }),
      ...(scopeOptions?.excludedOptionId === undefined
        ? {}
        : { excluded_option_id: scopeOptions.excludedOptionId }),
      ...(scopeOptions?.statement === undefined ? {} : { statement: scopeOptions.statement }),
      ...(scopeOptions?.validUntil === undefined ? {} : { valid_until: scopeOptions.validUntil }),
      ...(scopeOptions?.supersedesId === undefined
        ? {}
        : { supersedes_id: scopeOptions.supersedesId }),
      ...(scopeOptions?.clientRequestId === undefined
        ? {}
        : { client_request_id: scopeOptions.clientRequestId }),
      ...(scopeOptions?.retryScopePromotion === true ? { retry_scope_promotion: true } : {}),
    },
  )) as Record<string, unknown> | undefined
  if (!raw) return undefined
  const normalizedPromotionStatus =
    (raw.promotionStatus as DecisionSubmitResponse['promotionStatus']) ??
    (raw.promotion_status as DecisionSubmitResponse['promotionStatus'])
  const normalizedAppliedScope =
    (raw.appliedScope as DecisionSubmitResponse['appliedScope']) ??
    (raw.applied_scope as DecisionSubmitResponse['appliedScope'])
  const normalizedTaskStatus =
    (raw.taskStatus as DecisionSubmitResponse['taskStatus']) ??
    (raw.task_status as DecisionSubmitResponse['taskStatus'])
  const normalizedError =
    (raw.promotionError as string | undefined) ?? (raw.promotion_error as string | undefined)
  const normalizedRecovery =
    (raw.recoveryCommand as string | undefined) ?? (raw.recovery_command as string | undefined)
  const normalizedSiblings =
    (raw.autoResumedSiblingTaskIds as readonly string[] | undefined) ??
    (raw.auto_resumed_sibling_task_ids as readonly string[] | undefined)
  const normalizedReplay =
    (raw.idempotentReplay as boolean | undefined) ?? (raw.idempotent_replay as boolean | undefined)
  const resolutionObj =
    typeof raw.resolution === 'object' && raw.resolution !== null
      ? (raw.resolution as { readonly request_revision?: unknown })
      : undefined
  const resolvedRevision =
    typeof resolutionObj?.request_revision === 'number' ? resolutionObj.request_revision : undefined
  return {
    ...(raw as DecisionSubmitResponse),
    ...(normalizedTaskStatus === undefined ? {} : { taskStatus: normalizedTaskStatus }),
    ...(resolvedRevision === undefined ? {} : { resolvedRevision }),
    ...(normalizedAppliedScope === undefined ? {} : { appliedScope: normalizedAppliedScope }),
    ...(normalizedReplay === undefined ? {} : { idempotentReplay: normalizedReplay }),
    ...(normalizedPromotionStatus === undefined
      ? {}
      : { promotionStatus: normalizedPromotionStatus }),
    ...(normalizedError === undefined ? {} : { promotionError: normalizedError }),
    ...(normalizedRecovery === undefined ? {} : { recoveryCommand: normalizedRecovery }),
    ...(normalizedSiblings === undefined ? {} : { autoResumedSiblingTaskIds: normalizedSiblings }),
  }
}
