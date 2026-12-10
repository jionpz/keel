import { useSyncExternalStore } from 'react'
import { postAction } from '../api.js'
import type { ActiveDecisionGate } from './detailViewModel.js'

// 右栏与群聊共用的提交登记：同一决定（工作项+类型+请求号+修订号）只允许一次在途/成功提交
export type DecisionSubmissionState = 'pending' | 'done'
const submissions = new Map<string, DecisionSubmissionState>()
// gate 已关闭或被替换时仍在途的登记：POST 结束后直接删除，不写 done
const staleSubmissions = new Set<string>()
const listeners = new Set<() => void>()
const notify = () => {
  for (const l of listeners) l()
}

export function decisionSubmissionKey(itemId: string, gate: ActiveDecisionGate | null): string {
  return `${itemId}:${gate?.kind ?? ''}:${gate?.requestId ?? ''}:${gate?.revision ?? ''}:${
    gate?.kind === 'managed_pr_decision' ? (gate.headSha ?? '') : ''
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
): Promise<void> {
  const key = decisionSubmissionKey(itemId, gate)
  if (submissions.has(key)) throw new DuplicateDecisionSubmissionError()
  submissions.set(key, 'pending')
  notify()
  try {
    await submitDecisionGate(itemId, gate, selectedOption, note)
    if (staleSubmissions.has(key)) submissions.delete(key)
    else submissions.set(key, 'done')
  } catch (err) {
    submissions.delete(key)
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
  if (gate.kind === 'managed_pr_decision' && selectedOption !== 'approve') {
    return {
      required: true,
      error: trimmed
        ? null
        : selectedOption === 'rework'
          ? '退回返工必须填写修改意见'
          : '否决并关闭 PR 必须填写理由',
    }
  }
  return { required: false, error: null }
}

export function resolveDefaultGateOption(currentGate: ActiveDecisionGate | null): string {
  if (!currentGate || currentGate.options.length === 0) return ''
  if (currentGate.kind === 'managed_pr_decision' && !currentGate.suggestedOptionId) {
    return ''
  }
  return currentGate.suggestedOptionId ?? currentGate.options[0]?.id ?? ''
}

export async function submitDecisionGate(
  itemId: string,
  gate: ActiveDecisionGate,
  selectedOption: string,
  note: string,
): Promise<void> {
  const reasonCheck = getGateReasonError(gate, selectedOption, note)
  if (reasonCheck.error) throw new Error(reasonCheck.error)
  const trimmed = note.trim()

  if (gate.kind === 'managed_pr_decision') {
    if (!selectedOption || !gate.headSha) {
      throw new Error('缺少 PR 决策选项或当前 head_sha')
    }
    await postAction(`/api/tickets/${encodeURIComponent(itemId)}/pr-decision`, {
      decision: selectedOption,
      head_sha: gate.headSha,
      ...(selectedOption === 'rework' ? { feedback: trimmed } : trimmed ? { reason: trimmed } : {}),
    })
    return
  }

  if (!gate.requestId || !gate.revision || !selectedOption) {
    throw new Error('请选择一个决策选项')
  }
  const isOverride = gate.kind === 'managed_override'
  await postAction(`/api/tickets/${encodeURIComponent(itemId)}/decision`, {
    request_id: gate.requestId,
    revision: gate.revision,
    option_id: selectedOption,
    mode: isOverride ? 'override' : 'answer',
    ...(trimmed ? { reason: trimmed } : {}),
  })
}
