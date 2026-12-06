import {
  BranchesOutlined,
  CheckCircleOutlined,
  CheckOutlined,
  ClockCircleOutlined,
  CloseCircleOutlined,
  CopyOutlined,
  DollarOutlined,
  FileTextOutlined,
  InfoCircleOutlined,
  LoadingOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  RobotOutlined,
  SendOutlined,
  StopOutlined,
  UserOutlined,
} from '@ant-design/icons'
import { Alert, Button, Collapse, Input, Popconfirm, Segmented, Space, Tag, Tooltip } from 'antd'
import type { TextAreaRef } from 'antd/es/input/TextArea'
import { useEffect, useRef, useState } from 'react'
import { postAction } from '../api.js'
import type { NextStepInlineAction, WorkspaceDetailModel } from '../utils/detailViewModel.js'
import { fmtClock, parseUnifiedDiff } from '../utils/format.js'
import { isMacPlatform, useCopyFeedback } from '../utils/uiHelpers.js'
import { Disclosure } from './Disclosure.js'
import { SmoothCollapse } from './SmoothCollapse.js'

interface RightInspectorProps {
  readonly itemId: string
  readonly model: WorkspaceDetailModel
  readonly onActionSuccess: () => void
  readonly onFocusTimelineEvent?: (eventId: string) => void
}

type PendingAction = 'pause' | 'resume' | 'cancel' | 'submit' | 'inline' | null

function getGateReasonError(
  gate: NonNullable<WorkspaceDetailModel['inspector']['gate']> | null,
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

function tailSegment(pathText: string): string {
  const parts = pathText.split('/').filter(Boolean)
  if (parts.length <= 2) return pathText
  return `…/${parts.slice(-2).join('/')}`
}

function resolveDefaultGateOption(currentGate: WorkspaceDetailModel['inspector']['gate']): string {
  if (!currentGate || currentGate.options.length === 0) return ''
  if (currentGate.kind === 'managed_pr_decision' && !currentGate.suggestedOptionId) {
    return ''
  }
  return currentGate.suggestedOptionId ?? currentGate.options[0]?.id ?? ''
}

export function RightInspector({
  itemId,
  model,
  onActionSuccess,
  onFocusTimelineEvent,
}: RightInspectorProps) {
  const { inspector } = model
  const [tab, setTab] = useState<'summary' | 'dialogue' | 'diff'>('summary')
  const [selectedOption, setSelectedOption] = useState<string>(() =>
    resolveDefaultGateOption(inspector.gate),
  )
  const [note, setNote] = useState('')
  const [pendingAction, setPendingAction] = useState<PendingAction>(null)
  const [actionMsg, setActionMsg] = useState<{
    kind: 'success' | 'error'
    text: string
    area?: 'top' | 'gate'
  } | null>(null)
  const [showOverride, setShowOverride] = useState(false)
  const [showTianwenDetail, setShowTianwenDetail] = useState(false)
  const [pauseConfirmOpen, setPauseConfirmOpen] = useState(false)
  const [cancelConfirmOpen, setCancelConfirmOpen] = useState(false)
  const noteInputRef = useRef<TextAreaRef | null>(null)
  const { copiedKey, failedKey, copy } = useCopyFeedback()
  const isMac = isMacPlatform()
  const submitShortcut = isMac ? '⌘↵' : 'Ctrl+Enter'

  const busy = pendingAction !== null
  const gate = inspector.gate

  const gateKey = `${gate?.requestId ?? ''}:${gate?.revision ?? ''}`
  // 切换待决请求或版本时收起详细审计依据，保持默认展示简明摘要
  useEffect(() => {
    void gateKey
    setShowTianwenDetail(false)
  }, [gateKey])

  // 当同一工作项下 gate 选项变化时，同步有效选中项但不清空用户正在输入的备注
  useEffect(() => {
    if (!gate || gate.options.length === 0) return
    if (gate.kind === 'managed_pr_decision' && !gate.suggestedOptionId) {
      if (selectedOption && !gate.options.some((opt) => opt.id === selectedOption)) {
        setSelectedOption('')
      }
      return
    }
    if (!gate.options.some((opt) => opt.id === selectedOption)) {
      setSelectedOption(resolveDefaultGateOption(gate))
    }
  }, [gate, selectedOption])

  const focusNoteInput = () => {
    window.requestAnimationFrame(() => {
      noteInputRef.current?.focus?.()
    })
  }

  // 成功提示 3.2 秒后温和自动收回，失败提示保持供排查
  useEffect(() => {
    if (actionMsg?.kind !== 'success') return undefined
    const timer = window.setTimeout(() => {
      setActionMsg((curr) => (curr?.kind === 'success' ? null : curr))
    }, 3200)
    return () => window.clearTimeout(timer)
  }, [actionMsg])

  const handleInlineAction = async (action: NextStepInlineAction) => {
    setPendingAction('inline')
    setActionMsg(null)
    try {
      if (action.kind === 'reconcile_pr') {
        const res = await postAction<{
          ok?: boolean
          error?: string
          reason?: string | null
          pullRequest?: {
            number?: number
            state?: string
            disposition?: 'OPEN' | 'MERGED' | 'CLOSED_UNMERGED'
          }
          missingCheckEvidence?: boolean
        }>(`/api/tickets/${encodeURIComponent(action.targetId)}/reconcile-pr`, {})
        const prNum = res.pullRequest?.number ? `PR #${res.pullRequest.number}` : '关联 PR'
        const disp = res.pullRequest?.disposition
        const summary =
          disp === 'CLOSED_UNMERGED' || res.reason === 'PR_CLOSED_UNMERGED'
            ? `${prNum} 已关闭且未合并，可取消工作项或触发返工重推。`
            : disp === 'MERGED' &&
                (res.missingCheckEvidence || res.reason === 'PR_MERGED_EVIDENCE_MISSING')
              ? `${prNum} 在远端已合并，但缺少完整的 CI 检查记录，请人工核查。`
              : disp === 'MERGED'
                ? `${prNum} 在远端已合并，状态已同步更新。`
                : `${prNum} 在远端仍为开启状态，已同步最新信息。`
        setActionMsg({ kind: 'success', text: summary })
      } else if (action.kind === 'reobserve_checks') {
        await postAction(`/api/tickets/${encodeURIComponent(action.targetId)}/reobserve-checks`, {
          ...(action.checkTargetId ? { target_id: action.checkTargetId } : {}),
          ...(action.headSha ? { head_sha: action.headSha } : {}),
        })
        setActionMsg({ kind: 'success', text: '已开始重新读取当前提交的检查结果，正在同步…' })
      } else if (action.kind === 'retry_workflow') {
        await postAction(`/api/workflows/${encodeURIComponent(action.targetId)}/retry`, {})
        setActionMsg({ kind: 'success', text: '已重新调度工作流，正在同步最新状态…' })
      }
      onActionSuccess()
    } catch (err) {
      setActionMsg({
        kind: 'error',
        text: err instanceof Error ? err.message : '操作失败',
      })
    } finally {
      setPendingAction(null)
    }
  }

  const handleControl = async (action: 'pause' | 'resume' | 'cancel' | 'takeover') => {
    setPendingAction(action === 'takeover' ? 'resume' : action)
    setActionMsg(null)
    try {
      if (model.kind === 'ticket') {
        const reason =
          action === 'pause' ? '控制台人工暂停' : action === 'cancel' ? '控制台人工取消' : undefined
        await postAction(`/api/tickets/${encodeURIComponent(itemId)}/control`, {
          action,
          ...(reason ? { reason } : {}),
        })
      }
      setActionMsg({ kind: 'success', text: '控制命令已提交，正在刷新…' })
      onActionSuccess()
    } catch (err) {
      setActionMsg({
        kind: 'error',
        text: err instanceof Error ? err.message : '操作失败',
      })
    } finally {
      setPendingAction(null)
    }
  }

  const handleSubmitGate = async () => {
    const gate = inspector.gate
    if (!gate) return
    setPendingAction('submit')
    setActionMsg(null)
    try {
      const reasonCheck = getGateReasonError(gate, selectedOption, note)
      if (reasonCheck.error) throw new Error(reasonCheck.error)
      if (gate.kind === 'managed_pr_decision') {
        if (!selectedOption || !gate.headSha) {
          throw new Error('缺少 PR 决策选项或当前 head_sha')
        }
        await postAction(`/api/tickets/${encodeURIComponent(itemId)}/pr-decision`, {
          decision: selectedOption,
          head_sha: gate.headSha,
          ...(selectedOption === 'rework'
            ? { feedback: note.trim() }
            : note.trim()
              ? { reason: note.trim() }
              : {}),
        })
      } else if (gate.kind === 'managed_decision' || gate.kind === 'managed_override') {
        if (!gate.requestId || !gate.revision || !selectedOption) {
          throw new Error('请选择一个决策选项')
        }
        const isOverride = gate.kind === 'managed_override'
        await postAction(`/api/tickets/${encodeURIComponent(itemId)}/decision`, {
          request_id: gate.requestId,
          revision: gate.revision,
          option_id: selectedOption,
          mode: isOverride ? 'override' : 'answer',
          ...(note.trim() ? { reason: note.trim() } : {}),
        })
      }
      setNote('')
      setShowOverride(false)
      setActionMsg({ kind: 'success', text: '已提交，正在同步最新状态…', area: 'gate' })
      onActionSuccess()
    } catch (err) {
      setActionMsg({
        kind: 'error',
        text: err instanceof Error ? err.message : '提交失败',
        area: 'gate',
      })
    } finally {
      setPendingAction(null)
    }
  }

  const isActionableGate = gate !== null && (gate.kind !== 'managed_override' || showOverride)

  // 统一衍生 reasonCheck，使输入框占位文案、禁用状态和提交校验 100% 一致
  const reasonCheck = isActionableGate
    ? getGateReasonError(gate, selectedOption, note)
    : { required: false, error: null }
  const reasonRequired = reasonCheck.required
  const missingRequiredReason = reasonCheck.error !== null

  const submitDisabled =
    busy ||
    !isActionableGate ||
    missingRequiredReason ||
    (gate.kind === 'managed_override' && !selectedOption) ||
    (gate.kind === 'managed_decision' && !selectedOption) ||
    (gate.kind === 'managed_pr_decision' && (!selectedOption || !gate.headSha))

  const isDestructiveGate = gate?.kind === 'managed_pr_decision' && selectedOption === 'reject'

  const hasOverviewFacts =
    Boolean(inspector.workBranch) ||
    Boolean(inspector.costSummary) ||
    (inspector.candidateCommit !== null && inspector.candidateCommit !== '—')

  const hasDialogue = gate !== null || inspector.dialogueMessages.length > 0
  const hasDiffOrArtifacts = model.diffPatches.length > 0

  const segOptions = [
    { label: '概览', value: 'summary' },
    ...(hasDialogue ? [{ label: '完整对话', value: 'dialogue' }] : []),
    ...(hasDiffOrArtifacts ? [{ label: '变更 Diff', value: 'diff' }] : []),
  ]

  const effectiveTab =
    tab === 'dialogue' && !hasDialogue
      ? 'summary'
      : tab === 'diff' && !hasDiffOrArtifacts
        ? 'summary'
        : tab

  const hasNextStepActions =
    Boolean(inspector.nextStep.inlineAction) ||
    Boolean(inspector.nextStep.href) ||
    Boolean(inspector.latestEventId)

  const gateSubmitLabel =
    gate?.kind === 'managed_override'
      ? '确认覆盖'
      : gate?.kind === 'managed_pr_decision'
        ? selectedOption === 'approve'
          ? '批准合并'
          : selectedOption === 'rework'
            ? '退回返工'
            : selectedOption === 'reject'
              ? '否决并关闭 PR'
              : '提交决定'
        : '提交决定'

  const sendButton = (
    <Button
      type="primary"
      danger={isDestructiveGate}
      icon={<SendOutlined />}
      disabled={submitDisabled}
      loading={pendingAction === 'submit'}
      onClick={isDestructiveGate ? undefined : () => void handleSubmitGate()}
    >
      {gateSubmitLabel}
    </Button>
  )

  return (
    <aside className="keel-col-right" aria-label="当前步骤与对话">
      <div
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}
      >
        <h2 className="keel-right-title">{inspector.headerTitle}</h2>
        <Space size={6}>
          {inspector.canPause &&
            (model.prs.length > 0 ? (
              <Popconfirm
                open={pauseConfirmOpen}
                onOpenChange={setPauseConfirmOpen}
                title="确认暂停已绑定 PR 的任务？"
                description="该任务已关联 PR，暂停后无法直接点击「恢复」，需先同步远端 PR 状态后再继续。"
                okText="确认暂停"
                cancelText="先不暂停"
                placement="bottomRight"
                onConfirm={() => {
                  setPauseConfirmOpen(false)
                  void handleControl('pause')
                }}
              >
                <Tooltip
                  title="暂停执行（已绑定 PR 需二次确认）"
                  {...(pauseConfirmOpen ? { open: false } : {})}
                >
                  <Button
                    size="small"
                    icon={<PauseCircleOutlined />}
                    loading={pendingAction === 'pause'}
                    disabled={busy}
                  >
                    暂停
                  </Button>
                </Tooltip>
              </Popconfirm>
            ) : (
              <Tooltip title="暂停执行">
                <Button
                  size="small"
                  icon={<PauseCircleOutlined />}
                  loading={pendingAction === 'pause'}
                  onClick={() => void handleControl('pause')}
                  disabled={busy}
                >
                  暂停
                </Button>
              </Tooltip>
            ))}
          {inspector.canResume && (
            <Tooltip title="恢复执行">
              <Button
                size="small"
                type="primary"
                icon={<PlayCircleOutlined />}
                loading={pendingAction === 'resume'}
                onClick={() => void handleControl('resume')}
                disabled={busy}
              >
                恢复
              </Button>
            </Tooltip>
          )}
          {inspector.canCancel && (
            <>
              {(inspector.canPause || inspector.canResume) && (
                <span className="keel-control-sep" aria-hidden="true" />
              )}
              <Popconfirm
                open={cancelConfirmOpen}
                onOpenChange={setCancelConfirmOpen}
                title={`确认取消「${model.title}」？`}
                description="取消后任务将彻底终止，无法恢复执行。"
                okText="确认取消"
                cancelText="先不取消"
                okButtonProps={{ danger: true, loading: pendingAction === 'cancel' }}
                placement="bottomRight"
                onConfirm={() => {
                  setCancelConfirmOpen(false)
                  void handleControl('cancel')
                }}
              >
                <Tooltip title="取消该 Ticket" {...(cancelConfirmOpen ? { open: false } : {})}>
                  <Button
                    size="small"
                    danger
                    icon={<StopOutlined />}
                    loading={pendingAction === 'cancel'}
                    disabled={busy}
                    aria-label="取消该 Ticket"
                  />
                </Tooltip>
              </Popconfirm>
            </>
          )}
        </Space>
      </div>

      {/* 唯一的状态块：后续动作不再重复状态词 */}
      <div className={`keel-live-banner ${inspector.bannerTone}`}>
        {inspector.bannerTone === 'running' ? (
          <LoadingOutlined spin />
        ) : inspector.bannerTone === 'done' ? (
          <CheckCircleOutlined />
        ) : inspector.bannerTone === 'failed' ? (
          <CloseCircleOutlined />
        ) : (
          <ClockCircleOutlined />
        )}
        <span>{inspector.bannerTitle}</span>
      </div>

      {/* 控制与下一步反馈展示在顶部按钮附近；决策提交反馈原地展示在交互区 */}
      <SmoothCollapse open={actionMsg !== null && actionMsg.area !== 'gate'}>
        {actionMsg && actionMsg.area !== 'gate' ? (
          <Alert
            type={actionMsg.kind}
            title={actionMsg.text}
            showIcon
            closable={actionMsg.kind === 'error'}
            onClose={() => setActionMsg(null)}
            style={{ fontSize: 12 }}
          />
        ) : null}
      </SmoothCollapse>

      <div className={`keel-next-step ${inspector.nextStep.kind}`}>
        <div className="keel-next-step-title">{inspector.nextStep.title}</div>
        {inspector.nextStep.detail && (
          <div className="keel-next-step-detail">{inspector.nextStep.detail}</div>
        )}
        {hasNextStepActions && (
          <div className="keel-next-step-actions">
            {inspector.nextStep.inlineAction && (
              <Button
                size="small"
                type="primary"
                loading={pendingAction === 'inline'}
                disabled={busy}
                onClick={() => {
                  if (inspector.nextStep.inlineAction) {
                    void handleInlineAction(inspector.nextStep.inlineAction)
                  }
                }}
              >
                {inspector.nextStep.inlineAction.label}
              </Button>
            )}
            {inspector.nextStep.href && (
              <Button
                size="small"
                type={inspector.nextStep.inlineAction ? 'default' : 'primary'}
                href={inspector.nextStep.href}
                target="_blank"
                rel="noreferrer"
              >
                {inspector.nextStep.linkLabel ?? '打开链接'}
              </Button>
            )}
            {inspector.latestEventId && (
              <Button
                size="small"
                type="link"
                onClick={() => {
                  if (onFocusTimelineEvent && inspector.latestEventId) {
                    onFocusTimelineEvent(inspector.latestEventId)
                  } else if (inspector.latestEventId) {
                    document
                      .getElementById(`timeline-${inspector.latestEventId}`)
                      ?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
                  }
                }}
              >
                在中栏查看最近事件
              </Button>
            )}
          </div>
        )}
      </div>

      {segOptions.length > 1 && (
        <Segmented
          block
          value={effectiveTab}
          onChange={(v) => setTab(v as 'summary' | 'dialogue' | 'diff')}
          options={segOptions}
        />
      )}

      {effectiveTab === 'summary' && (
        <div key="tab-summary" className="keel-panel-enter keel-inspector-panel">
          {hasOverviewFacts && (
            <div className="keel-kv-list">
              {inspector.candidateCommit && inspector.candidateCommit !== '—' && (
                <div className="keel-kv-row">
                  <span className="keel-kv-key">
                    <FileTextOutlined /> 候选提交
                  </span>
                  <button
                    type="button"
                    className={`keel-sha-pill keel-pressable-compact${
                      copiedKey === 'sha' ? ' copied' : failedKey === 'sha' ? ' copy-err' : ''
                    }`}
                    onClick={() => void copy('sha', inspector.candidateCommit ?? '')}
                    title="点击复制提交 SHA"
                  >
                    <span>{failedKey === 'sha' ? '复制失败' : inspector.candidateCommit}</span>
                    {copiedKey === 'sha' ? (
                      <CheckOutlined className="keel-check-pop" />
                    ) : (
                      <CopyOutlined style={{ fontSize: 10.5, opacity: 0.7 }} />
                    )}
                  </button>
                </div>
              )}
              {inspector.workBranch && (
                <div className="keel-kv-row">
                  <span className="keel-kv-key">
                    <BranchesOutlined /> 工作路径/分支
                  </span>
                  <button
                    type="button"
                    className="keel-kv-copy-btn keel-pressable-compact"
                    onClick={() => void copy('branch', inspector.workBranch ?? '')}
                    title={`${inspector.workBranch}（点击复制）`}
                  >
                    <span className="mono">
                      {failedKey === 'branch' ? '复制失败' : tailSegment(inspector.workBranch)}
                    </span>
                    {copiedKey === 'branch' ? (
                      <CheckOutlined
                        className="keel-check-pop"
                        style={{ color: 'var(--keel-emerald)' }}
                      />
                    ) : null}
                  </button>
                </div>
              )}
              {inspector.costSummary && (
                <div className="keel-kv-row">
                  <span className="keel-kv-key">
                    <DollarOutlined /> 成本与用量
                  </span>
                  <span className="keel-kv-val tabular">{inspector.costSummary}</span>
                </div>
              )}
            </div>
          )}

          {inspector.summaryText?.trim() ? (
            hasOverviewFacts ? (
              <Disclosure className="keel-summary-collapse" summary="执行摘要（原文）">
                <div className="keel-summary-box">{inspector.summaryText}</div>
              </Disclosure>
            ) : (
              <div className="keel-summary-box">{inspector.summaryText}</div>
            )
          ) : null}
        </div>
      )}

      {effectiveTab === 'diff' && (
        <div
          key="tab-diff"
          className="keel-panel-enter"
          style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
        >
          {model.diffPatches.map((d) => {
            const parsed = parseUnifiedDiff(d.patch)
            return (
              <div key={d.label} className="keel-summary-box">
                <div style={{ fontWeight: 600, marginBottom: 6 }}>
                  {d.label}（{parsed.length} 个文件）
                </div>
                {parsed.map((file) => (
                  <div key={file.file} style={{ marginBottom: 8 }}>
                    <div
                      className="mono"
                      style={{ fontSize: 11.5, marginBottom: 4, display: 'flex', gap: 8 }}
                    >
                      <span>{file.file}</span>
                      <span style={{ color: 'var(--keel-emerald)' }}>+{file.added}</span>
                      <span style={{ color: 'var(--keel-red)' }}>-{file.removed}</span>
                    </div>
                    <pre className="keel-diff-pre">
                      {file.lines.slice(0, 80).map((line) => {
                        const cls =
                          line.text.startsWith('+') && !line.text.startsWith('+++')
                            ? 'keel-diff-add'
                            : line.text.startsWith('-') && !line.text.startsWith('---')
                              ? 'keel-diff-del'
                              : line.text.startsWith('@@')
                                ? 'keel-diff-hunk'
                                : ''
                        return (
                          <span key={line.id} className={cls}>
                            {line.text}
                          </span>
                        )
                      })}
                    </pre>
                  </div>
                ))}
              </div>
            )
          })}
        </div>
      )}

      {/* 对话与人工决策区（summary 和 dialogue Tab 下均可见，dialogue Tab 展开更多历史） */}
      {effectiveTab !== 'diff' && hasDialogue && (
        <div className="keel-dialogue-box">
          <div className="keel-dialogue-head">
            <span>{inspector.dialogueTitle}</span>
            <Tooltip title={inspector.dialogueHint}>
              <InfoCircleOutlined style={{ color: 'var(--keel-ink-3)', fontSize: 13 }} />
            </Tooltip>
            {gate?.kind === 'managed_override' && (
              <Button
                size="small"
                type="link"
                style={{ marginLeft: 'auto', padding: 0 }}
                onClick={() => {
                  setShowOverride((v) => {
                    const next = !v
                    if (next) focusNoteInput()
                    return next
                  })
                }}
              >
                {showOverride ? '收起覆盖' : '人工覆盖'}
              </Button>
            )}
          </div>

          {inspector.dialogueMessages.length > 0 && (
            <div
              className="keel-chat-thread"
              style={effectiveTab === 'dialogue' ? { maxHeight: 440 } : undefined}
            >
              {inspector.dialogueMessages.map((msg) => (
                <div
                  key={msg.id}
                  className={`keel-chat-msg ${msg.sender === 'human' ? 'human' : ''}`}
                >
                  <div className="keel-chat-meta">
                    {msg.sender === 'human' ? (
                      <UserOutlined />
                    ) : (
                      <RobotOutlined style={{ color: 'var(--keel-emerald)' }} />
                    )}
                    <strong>{msg.senderLabel}</strong>
                    <span className="tabular">{fmtClock(msg.timeIso)}</span>
                    {msg.badge && <Tag style={{ margin: 0, fontSize: 10.5 }}>{msg.badge}</Tag>}
                  </div>
                  <div className="keel-chat-bubble">{msg.text}</div>
                </div>
              ))}
            </div>
          )}

          {isActionableGate &&
            (gate.options.length > 0 ||
              Boolean(gate.tianwenNote) ||
              Boolean(gate.scopeGuidance)) && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {gate.tianwenNote && (
                  <Alert
                    type="info"
                    showIcon
                    title="天问建议"
                    description={
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <div style={{ whiteSpace: 'pre-wrap' }}>{gate.tianwenNote}</div>
                        {gate.tianwenDetail && (
                          <div>
                            <Button
                              size="small"
                              type="link"
                              style={{ padding: 0, height: 'auto', fontSize: 12 }}
                              onClick={() => setShowTianwenDetail((prev) => !prev)}
                            >
                              {showTianwenDetail ? '收起详细审计依据' : '查看详细审计依据'}
                            </Button>
                            {showTianwenDetail && (
                              <div
                                style={{
                                  marginTop: 4,
                                  paddingTop: 6,
                                  borderTop: '1px dashed var(--keel-border)',
                                  fontSize: 11.5,
                                  color: 'var(--keel-ink-2)',
                                  whiteSpace: 'pre-wrap',
                                }}
                              >
                                {gate.tianwenDetail}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    }
                    style={{ fontSize: 12 }}
                  />
                )}
                {gate.scopeGuidance && (
                  <Alert
                    type={gate.scopeGuidance.tone}
                    showIcon
                    title={gate.scopeGuidance.title}
                    description={
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <div>{gate.scopeGuidance.detail}</div>
                        {gate.scopeGuidance.commands.length > 0 && (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                            {gate.scopeGuidance.commands.map((cmd) => (
                              <code
                                key={cmd}
                                className="mono"
                                style={{ fontSize: 11, wordBreak: 'break-all' }}
                              >
                                {cmd}
                              </code>
                            ))}
                          </div>
                        )}
                      </div>
                    }
                    style={{ fontSize: 12 }}
                  />
                )}
                {gate.options.map((opt) => {
                  const isSel = selectedOption === opt.id
                  const isSuggested = gate.suggestedOptionId === opt.id
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      className={`keel-decision-option keel-pressable${isSel ? ' selected' : ''}`}
                      style={{ textAlign: 'left' }}
                      aria-pressed={isSel}
                      onClick={() => {
                        setSelectedOption(opt.id)
                        if (
                          gate.kind === 'managed_override' ||
                          (gate.kind === 'managed_pr_decision' && opt.id !== 'approve')
                        ) {
                          focusNoteInput()
                        }
                      }}
                    >
                      <div className="keel-decision-option-head">
                        <span className={`keel-option-radio${isSel ? ' selected' : ''}`} />
                        <span style={{ fontWeight: 600, fontSize: 13 }}>
                          {opt.label ?? opt.text ?? opt.id}
                        </span>
                        {isSuggested && <span className="keel-option-recommend">推荐</span>}
                      </div>
                      {opt.consequence && (
                        <div style={{ fontSize: 11.5, color: 'var(--keel-ink-3)', marginTop: 3 }}>
                          {opt.consequence}
                        </div>
                      )}
                    </button>
                  )
                })}
              </div>
            )}

          {isActionableGate && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end' }}>
                <Input.TextArea
                  ref={noteInputRef}
                  autoSize={{ minRows: 1, maxRows: 3 }}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return
                    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !submitDisabled) {
                      e.preventDefault()
                      if (!isDestructiveGate) void handleSubmitGate()
                    }
                  }}
                  disabled={busy}
                  placeholder={
                    gate.kind === 'managed_pr_decision' && selectedOption === 'rework'
                      ? `输入修改意见（必填，${submitShortcut} 发送）…`
                      : reasonRequired
                        ? `填写理由（必填，${submitShortcut} 发送）…`
                        : `填写补充说明（可选，${submitShortcut} 发送）…`
                  }
                />
                {isDestructiveGate ? (
                  <Popconfirm
                    title={`确认否决并关闭 PR「${model.title}」？`}
                    description="否决后将关闭对应 PR 并彻底取消任务，无法恢复。"
                    okText="确认否决"
                    cancelText="取消"
                    okButtonProps={{ danger: true, loading: pendingAction === 'submit' }}
                    placement="topRight"
                    onConfirm={() => handleSubmitGate()}
                  >
                    {sendButton}
                  </Popconfirm>
                ) : (
                  sendButton
                )}
              </div>
              {missingRequiredReason && (
                <div style={{ fontSize: 11.5, color: 'var(--keel-ink-3)' }}>
                  当前操作必须填写理由后才可发送。
                </div>
              )}
            </div>
          )}

          <SmoothCollapse open={actionMsg?.area === 'gate'}>
            {actionMsg?.area === 'gate' ? (
              <Alert
                type={actionMsg.kind}
                title={actionMsg.text}
                showIcon
                closable={actionMsg.kind === 'error'}
                onClose={() => setActionMsg(null)}
                style={{ fontSize: 12 }}
              />
            ) : null}
          </SmoothCollapse>
        </div>
      )}

      <Collapse
        ghost
        size="small"
        items={[
          {
            key: 'logs',
            label: <span style={{ fontWeight: 600, fontSize: 13 }}>完整日志与 CLI 命令</span>,
            children: (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <Button
                    size="small"
                    icon={
                      copiedKey === 'cli-status' ? (
                        <CheckOutlined className="keel-check-pop" />
                      ) : (
                        <CopyOutlined />
                      )
                    }
                    onClick={() => void copy('cli-status', inspector.cliStatusCmd)}
                  >
                    {copiedKey === 'cli-status'
                      ? '已复制 status'
                      : failedKey === 'cli-status'
                        ? '复制失败'
                        : '复制 status 命令'}
                  </Button>
                  {inspector.cliTimelineCmd && (
                    <Button
                      size="small"
                      icon={
                        copiedKey === 'cli-timeline' ? (
                          <CheckOutlined className="keel-check-pop" />
                        ) : (
                          <CopyOutlined />
                        )
                      }
                      onClick={() => void copy('cli-timeline', inspector.cliTimelineCmd ?? '')}
                    >
                      {copiedKey === 'cli-timeline'
                        ? '已复制 timeline'
                        : failedKey === 'cli-timeline'
                          ? '复制失败'
                          : '复制 timeline 命令'}
                    </Button>
                  )}
                </div>
                <div
                  className="mono"
                  style={{
                    fontSize: 11,
                    color: 'var(--keel-ink-2)',
                    background: 'var(--keel-surface-subtle)',
                    padding: '6px 8px',
                    borderRadius: 6,
                    wordBreak: 'break-all',
                  }}
                >
                  <div>{inspector.cliStatusCmd}</div>
                  {inspector.cliTimelineCmd && <div>{inspector.cliTimelineCmd}</div>}
                </div>
                <pre
                  className="mono"
                  style={{
                    margin: 0,
                    padding: 10,
                    borderRadius: 8,
                    background: 'var(--keel-surface-subtle)',
                    fontSize: 11,
                    maxHeight: 280,
                    overflow: 'auto',
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-all',
                  }}
                >
                  {JSON.stringify(inspector.logsPayload, null, 2)}
                </pre>
              </div>
            ),
          },
        ]}
      />
    </aside>
  )
}
