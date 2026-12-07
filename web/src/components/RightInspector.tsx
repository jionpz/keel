import {
  BranchesOutlined,
  CheckCircleFilled,
  CheckCircleOutlined,
  CheckOutlined,
  ClockCircleOutlined,
  CloseCircleFilled,
  CloseCircleOutlined,
  CopyOutlined,
  DollarOutlined,
  ExportOutlined,
  FileProtectOutlined,
  FileTextOutlined,
  FireOutlined,
  InfoCircleOutlined,
  LoadingOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
  SendOutlined,
  StopOutlined,
  UserOutlined,
} from '@ant-design/icons'
import {
  Alert,
  Button,
  Checkbox,
  Collapse,
  Input,
  Popconfirm,
  Segmented,
  Space,
  Tag,
  Tooltip,
} from 'antd'
import type { TextAreaRef } from 'antd/es/input/TextArea'
import { useEffect, useMemo, useRef, useState } from 'react'
import { postAction } from '../api.js'
import {
  getGateReasonError,
  resolveDefaultGateOption,
  submitDecisionGate,
} from '../utils/decisionGate.js'
import type {
  NextStepInlineAction,
  PrGovernanceModel,
  RedlineEvidenceModel,
  WorkspaceDetailModel,
} from '../utils/detailViewModel.js'
import { fmtClock, parseUnifiedDiff } from '../utils/format.js'
import { isMacPlatform, useCopyFeedback } from '../utils/uiHelpers.js'
import { Disclosure } from './Disclosure.js'
import { SmoothCollapse } from './SmoothCollapse.js'

interface RightInspectorProps {
  readonly itemId: string
  readonly model: WorkspaceDetailModel
  readonly remainingNeedsCount?: number
  readonly onActionSuccess: (opts?: { readonly advanceNext?: boolean }) => void
  readonly onFocusTimelineEvent?: (eventId: string) => void
}

type PendingAction = 'pause' | 'resume' | 'cancel' | 'submit' | 'inline' | null

const DIFF_PREVIEW_LINES = 160

function tailSegment(pathText: string): string {
  if (pathText.includes('→')) return pathText
  const parts = pathText.split('/').filter(Boolean)
  if (parts.length <= 2) return pathText
  return `…/${parts.slice(-2).join('/')}`
}

function RedlineSpotlightCard({
  evidence,
  hasDiff,
  onOpenDiff,
}: {
  readonly evidence: RedlineEvidenceModel
  readonly hasDiff: boolean
  readonly onOpenDiff: () => void
}) {
  return (
    <div className="keel-redline-card" data-testid="redline-evidence-card">
      <div className="keel-redline-head">
        <span className="keel-redline-title">
          <FireOutlined /> {evidence.label}
        </span>
        {evidence.fileCount !== null && (
          <span className="keel-redline-count tabular">涉及 {evidence.fileCount} 个文件</span>
        )}
      </div>

      {evidence.reasons.length > 0 && (
        <ul className="keel-redline-reasons">
          {evidence.reasons.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      )}

      {evidence.matchedFiles.length > 0 && (
        <div className="keel-redline-files">
          <div className="keel-redline-files-label">
            <FileProtectOutlined /> 命中受保护 / 高危路径（{evidence.matchedFiles.length}）
          </div>
          <div className="keel-redline-file-list">
            {evidence.matchedFiles.map((fp) => (
              <code key={fp} className="keel-redline-file-pill mono">
                {fp}
              </code>
            ))}
          </div>
        </div>
      )}

      {hasDiff && (
        <div style={{ marginTop: 6 }}>
          <Button
            size="small"
            type="link"
            style={{ padding: 0, height: 'auto' }}
            onClick={onOpenDiff}
          >
            审阅完整代码 Diff 变更 →
          </Button>
        </div>
      )}
    </div>
  )
}

function PrGovernanceCard({ gov }: { readonly gov: PrGovernanceModel }) {
  return (
    <div className="keel-pr-gov-card" data-testid="pr-governance-card">
      <div className="keel-pr-gov-head">
        <div className="keel-pr-gov-title">
          <BranchesOutlined />
          <span>
            {gov.prNumber !== null ? `PR #${gov.prNumber} 交付与合并门禁` : '远端交付与合并门禁'}
          </span>
        </div>
        {gov.prUrl ? (
          <a href={gov.prUrl} target="_blank" rel="noreferrer" className="keel-pr-gov-link">
            打开 PR <ExportOutlined style={{ fontSize: 10 }} />
          </a>
        ) : null}
      </div>

      {gov.deliverySteps.length > 0 && (
        <section className="keel-delivery-steps" aria-label="交付与合并进度">
          {gov.deliverySteps.map((st, idx) => (
            <div key={st.key} className={`keel-delivery-step ${st.status}`}>
              <span className={`keel-delivery-dot ${st.status}`} />
              <span>{st.label}</span>
              {idx < gov.deliverySteps.length - 1 && (
                <span className="keel-delivery-arrow" aria-hidden="true">
                  →
                </span>
              )}
            </div>
          ))}
        </section>
      )}

      {gov.outboxAlert && (
        <Alert
          type="error"
          showIcon
          title={gov.outboxAlert}
          style={{ fontSize: 11.5, marginTop: 6 }}
        />
      )}

      <div className="keel-pr-gov-meta">
        {gov.headBranch && gov.baseBranch && (
          <span className="keel-pr-gov-chip mono" title={`${gov.headBranch} → ${gov.baseBranch}`}>
            {gov.headBranch} → {gov.baseBranch}
          </span>
        )}
        {gov.mergeMethodLabel && (
          <span className="keel-pr-gov-chip">
            {gov.mergeMethodLabel}
            {gov.deleteBranchOnMerge ? ' · 合并删分支' : ''}
          </span>
        )}
        {gov.elevatedReview && (
          <span className="keel-pr-gov-chip">
            <SafetyCertificateOutlined /> 高危复核 {gov.elevatedReview.completedPasses}/
            {gov.elevatedReview.requiredPasses} 轮
          </span>
        )}
        {gov.outboxActionLabel && gov.outboxStatusLabel && (
          <span
            className={`keel-pr-gov-chip${gov.outboxStatus === 'UNCERTAIN' || gov.outboxStatus === 'FAILED' ? ' danger' : ''}`}
          >
            {gov.outboxActionLabel} · {gov.outboxStatusLabel}
          </span>
        )}
      </div>

      {gov.mergeSyncLabel && <div className="keel-pr-gov-sync">{gov.mergeSyncLabel}</div>}

      <div className="keel-ci-matrix">
        <div className="keel-ci-matrix-head">
          <span>CI 必检矩阵</span>
          <span
            className={`keel-ci-summary ${
              gov.checkStatus === 'READY'
                ? 'ready'
                : gov.checkStatus === 'FAILED'
                  ? 'failed'
                  : 'checking'
            }`}
          >
            {gov.checkSummaryLabel}
          </span>
        </div>
        {gov.failureKindLabel && (
          <div className="keel-ci-failure-reason">异常原因：{gov.failureKindLabel}</div>
        )}
        {gov.checks.length > 0 ? (
          <div className="keel-ci-list">
            {gov.checks.map((chk) => (
              <div key={chk.name} className={`keel-ci-row ${chk.status}`}>
                <span className="keel-ci-row-left">
                  {chk.status === 'passed' ? (
                    <CheckCircleFilled style={{ color: 'var(--keel-emerald)' }} />
                  ) : chk.status === 'failed' ? (
                    <CloseCircleFilled style={{ color: 'var(--keel-red)' }} />
                  ) : (
                    <ClockCircleOutlined style={{ color: 'var(--keel-amber)' }} />
                  )}
                  <span className="keel-ci-name mono">{chk.name}</span>
                  {chk.required && <span className="keel-ci-req-tag">必检</span>}
                </span>
                <span className="keel-ci-row-right">
                  <span className={`keel-ci-conclusion ${chk.status}`}>{chk.conclusionLabel}</span>
                  {chk.detailsUrl ? (
                    <a
                      href={chk.detailsUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="keel-ci-log-link"
                    >
                      日志 <ExportOutlined style={{ fontSize: 9 }} />
                    </a>
                  ) : null}
                </span>
              </div>
            ))}
          </div>
        ) : null}
      </div>

      {gov.externalRevisions.length > 0 && (
        <Disclosure
          className="keel-pr-revisions"
          summary={`外部 PR 评审返工记录（${gov.externalRevisions.length} 轮）`}
        >
          <div className="keel-pr-revision-list">
            {gov.externalRevisions.map((rev) => (
              <div key={`${rev.round}:${rev.reviewer}`} className="keel-pr-revision-item">
                <div className="keel-pr-revision-meta">
                  <strong>第 {rev.round} 轮</strong>
                  <span>@{rev.reviewer}</span>
                  <Tag style={{ margin: 0, fontSize: 10.5 }}>{rev.outcomeLabel}</Tag>
                </div>
                {rev.summary && <div className="keel-pr-revision-body">{rev.summary}</div>}
              </div>
            ))}
          </div>
        </Disclosure>
      )}
    </div>
  )
}

export function RightInspector({
  itemId,
  model,
  remainingNeedsCount = 0,
  onActionSuccess,
  onFocusTimelineEvent,
}: RightInspectorProps) {
  const { inspector } = model
  const [tab, setTab] = useState<'summary' | 'dialogue' | 'diff'>('summary')
  const [selectedOption, setSelectedOption] = useState<string>(() =>
    resolveDefaultGateOption(inspector.gate),
  )
  const [note, setNote] = useState('')
  const [autoAdvance, setAutoAdvance] = useState(true)
  const [expandedDiffFiles, setExpandedDiffFiles] = useState<ReadonlySet<string>>(new Set())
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
  const redlineEvidence = gate?.redlineEvidence ?? inspector.redlineEvidence ?? null
  const redlineFileSet = useMemo(
    () => new Set(redlineEvidence?.matchedFiles ?? []),
    [redlineEvidence],
  )

  const gateKey = `${gate?.requestId ?? ''}:${gate?.revision ?? ''}`
  useEffect(() => {
    void gateKey
    setShowTianwenDetail(false)
  }, [gateKey])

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
    const activeGate = inspector.gate
    if (!activeGate) return
    setPendingAction('submit')
    setActionMsg(null)
    try {
      await submitDecisionGate(itemId, activeGate, selectedOption, note)
      setNote('')
      setShowOverride(false)
      setActionMsg({ kind: 'success', text: '已提交，正在同步最新状态…', area: 'gate' })
      onActionSuccess({ advanceNext: autoAdvance && remainingNeedsCount > 0 })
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

  const toggleDiffFileExpand = (fileKey: string) => {
    setExpandedDiffFiles((prev) => {
      const next = new Set(prev)
      if (next.has(fileKey)) next.delete(fileKey)
      else next.add(fileKey)
      return next
    })
  }

  const isActionableGate = gate !== null && (gate.kind !== 'managed_override' || showOverride)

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

      {redlineEvidence && (
        <RedlineSpotlightCard
          evidence={redlineEvidence}
          hasDiff={hasDiffOrArtifacts}
          onOpenDiff={() => setTab('diff')}
        />
      )}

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
          {inspector.prGovernance && <PrGovernanceCard gov={inspector.prGovernance} />}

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
                    onClick={() =>
                      void copy('branch', inspector.worktreePath ?? inspector.workBranch ?? '')
                    }
                    title={`${inspector.worktreePath ?? inspector.workBranch}（点击复制）`}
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
                {parsed.map((file) => {
                  const fileKey = `${d.label}:${file.file}`
                  const isExpanded = expandedDiffFiles.has(fileKey)
                  const totalLines = file.lines.length
                  const visibleLines = isExpanded
                    ? file.lines
                    : file.lines.slice(0, DIFF_PREVIEW_LINES)
                  const hitRedline = redlineFileSet.has(file.file)
                  return (
                    <div key={file.file} style={{ marginBottom: 10 }}>
                      <div
                        className="mono"
                        style={{
                          fontSize: 11.5,
                          marginBottom: 4,
                          display: 'flex',
                          alignItems: 'center',
                          flexWrap: 'wrap',
                          gap: 8,
                        }}
                      >
                        <span>{file.file}</span>
                        {hitRedline && <span className="keel-inline-chip redline">红线文件</span>}
                        <span style={{ color: 'var(--keel-emerald)' }}>+{file.added}</span>
                        <span style={{ color: 'var(--keel-red)' }}>-{file.removed}</span>
                      </div>
                      <pre className="keel-diff-pre">
                        {visibleLines.map((line) => {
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
                      {totalLines > DIFF_PREVIEW_LINES && (
                        <button
                          type="button"
                          className="keel-diff-expand-btn keel-pressable-compact"
                          onClick={() => toggleDiffFileExpand(fileKey)}
                        >
                          {isExpanded
                            ? `收起至前 ${DIFF_PREVIEW_LINES} 行`
                            : `展开完整变更（共 ${totalLines} 行）`}
                        </button>
                      )}
                    </div>
                  )
                })}
              </div>
            )
          })}
        </div>
      )}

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
              {remainingNeedsCount > 0 && (
                <Checkbox
                  checked={autoAdvance}
                  onChange={(e) => setAutoAdvance(e.target.checked)}
                  style={{ fontSize: 12, color: 'var(--keel-ink-2)' }}
                >
                  拍板后自动跳至下一待处理项（剩余 {remainingNeedsCount} 项）
                </Checkbox>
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
