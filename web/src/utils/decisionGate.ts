import { postAction } from '../api.js'
import type { ActiveDecisionGate } from './detailViewModel.js'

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
