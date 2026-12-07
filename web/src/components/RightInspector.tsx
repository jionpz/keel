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
  PauseCircleOutlined,
  PlayCircleOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
  SendOutlined,
  StopOutlined,
  SyncOutlined,
  UserOutlined,
} from '@ant-design/icons'
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Collapse,
  Descriptions,
  Divider,
  Input,
  Popconfirm,
  Radio,
  Segmented,
  Space,
  Tag,
  Tooltip,
  Typography,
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

function deliveryStatusColor(status: 'done' | 'active' | 'waiting' | 'failed' | 'pending'): string {
  if (status === 'done') return 'success'
  if (status === 'active') return 'processing'
  if (status === 'waiting') return 'warning'
  if (status === 'failed') return 'error'
  return 'default'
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
    <Card
      size="small"
      className="keel-inspector-card keel-redline-card"
      data-testid="redline-evidence-card"
      title={
        <Space size={5} style={{ color: 'var(--keel-red-ink)', fontSize: 12 }}>
          <FireOutlined />
          <span>{evidence.label}</span>
        </Space>
      }
      extra={
        evidence.fileCount !== null ? (
          <Tag color="error" className="keel-compact-tag tabular">
            涉及 {evidence.fileCount} 个文件
          </Tag>
        ) : null
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {evidence.reasons.length > 0 && (
          <ul
            style={{
              margin: 0,
              paddingLeft: 16,
              fontSize: 11.5,
              color: 'var(--keel-red-ink)',
              display: 'flex',
              flexDirection: 'column',
              gap: 2,
            }}
          >
            {evidence.reasons.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        )}

        {evidence.matchedFiles.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--keel-red-ink)' }}>
              <FileProtectOutlined style={{ marginRight: 4 }} />
              命中受保护 / 高危路径（{evidence.matchedFiles.length}）
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
              {evidence.matchedFiles.map((fp) => (
                <Tag key={fp} color="error" className="keel-compact-tag mono">
                  {fp}
                </Tag>
              ))}
            </div>
          </div>
        )}

        {hasDiff && (
          <div>
            <Button
              size="small"
              type="link"
              style={{ padding: 0, height: 'auto', fontSize: 11.5 }}
              onClick={onOpenDiff}
            >
              审阅完整代码 Diff 变更 →
            </Button>
          </div>
        )}
      </div>
    </Card>
  )
}

function PrGovernanceCard({ gov }: { readonly gov: PrGovernanceModel }) {
  return (
    <Card
      size="small"
      className="keel-inspector-card"
      data-testid="pr-governance-card"
      title={
        <Space size={5} style={{ fontSize: 12 }}>
          <BranchesOutlined />
          <span>
            {gov.prNumber !== null ? `PR #${gov.prNumber} 检查与合并状态` : 'PR 检查与合并状态'}
          </span>
        </Space>
      }
      extra={
        gov.prUrl ? (
          <Typography.Link
            href={gov.prUrl}
            target="_blank"
            rel="noreferrer"
            style={{ fontSize: 11 }}
          >
            打开 PR <ExportOutlined style={{ fontSize: 9 }} />
          </Typography.Link>
        ) : null
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {gov.deliverySteps.length > 0 && (
          <section
            style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 4 }}
            aria-label="交付与合并进度"
          >
            {gov.deliverySteps.map((st, idx) => (
              <Space key={st.key} size={3}>
                <Tag color={deliveryStatusColor(st.status)} className="keel-compact-tag">
                  {st.label}
                </Tag>
                {idx < gov.deliverySteps.length - 1 ? (
                  <span style={{ color: 'var(--keel-ink-3)', fontSize: 10 }} aria-hidden="true">
                    →
                  </span>
                ) : null}
              </Space>
            ))}
          </section>
        )}

        {gov.outboxAlert && <Alert type="error" showIcon title={gov.outboxAlert} />}

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
          {gov.headBranch && gov.baseBranch && (
            <Tag className="keel-compact-tag mono" title={`${gov.headBranch} → ${gov.baseBranch}`}>
              {gov.headBranch} → {gov.baseBranch}
            </Tag>
          )}
          {gov.mergeMethodLabel && (
            <Tag className="keel-compact-tag">
              {gov.mergeMethodLabel}
              {gov.deleteBranchOnMerge ? ' · 合并删分支' : ''}
            </Tag>
          )}
          {gov.elevatedReview && (
            <Tag color="blue" icon={<SafetyCertificateOutlined />} className="keel-compact-tag">
              高危加审 {gov.elevatedReview.completedPasses}/{gov.elevatedReview.requiredPasses} 轮
            </Tag>
          )}
          {gov.outboxActionLabel && gov.outboxStatusLabel && (
            <Tag
              color={
                gov.outboxStatus === 'UNCERTAIN' || gov.outboxStatus === 'FAILED'
                  ? 'error'
                  : 'default'
              }
              className="keel-compact-tag"
            >
              {gov.outboxActionLabel} · {gov.outboxStatusLabel}
            </Tag>
          )}
        </div>

        {gov.mergeSyncLabel && (
          <div style={{ fontSize: 11, color: 'var(--keel-ink-3)' }}>{gov.mergeSyncLabel}</div>
        )}

        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              fontSize: 11,
            }}
          >
            <span style={{ fontWeight: 600, color: 'var(--keel-ink-2)' }}>CI 必检项</span>
            <Tag
              color={
                gov.checkStatus === 'READY'
                  ? 'success'
                  : gov.checkStatus === 'FAILED'
                    ? 'error'
                    : 'processing'
              }
              className="keel-compact-tag"
            >
              {gov.checkSummaryLabel}
            </Tag>
          </div>
          {gov.failureKindLabel && (
            <div style={{ fontSize: 11, color: 'var(--keel-red-ink)' }}>
              异常原因：{gov.failureKindLabel}
            </div>
          )}
          {gov.checks.length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
              {gov.checks.map((chk) => (
                <div key={chk.name} className={`keel-ci-row ${chk.status}`}>
                  <span
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      minWidth: 0,
                    }}
                  >
                    {chk.status === 'passed' ? (
                      <CheckCircleFilled style={{ color: 'var(--keel-emerald)' }} />
                    ) : chk.status === 'failed' ? (
                      <CloseCircleFilled style={{ color: 'var(--keel-red)' }} />
                    ) : (
                      <ClockCircleOutlined style={{ color: 'var(--keel-amber)' }} />
                    )}
                    <span
                      className="mono"
                      style={{
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {chk.name}
                    </span>
                    {chk.required && (
                      <Tag color="blue" className="keel-compact-tag">
                        必检
                      </Tag>
                    )}
                  </span>
                  <Space size={6} style={{ flexShrink: 0 }}>
                    <span
                      style={{
                        fontSize: 10.5,
                        color:
                          chk.status === 'failed'
                            ? 'var(--keel-red-ink)'
                            : chk.status === 'passed'
                              ? 'var(--keel-emerald-ink)'
                              : 'var(--keel-ink-3)',
                      }}
                    >
                      {chk.conclusionLabel}
                    </span>
                    {chk.detailsUrl ? (
                      <Typography.Link
                        href={chk.detailsUrl}
                        target="_blank"
                        rel="noreferrer"
                        style={{ fontSize: 10.5 }}
                      >
                        日志 <ExportOutlined style={{ fontSize: 9 }} />
                      </Typography.Link>
                    ) : null}
                  </Space>
                </div>
              ))}
            </div>
          ) : null}
        </div>

        {gov.externalRevisions.length > 0 && (
          <Collapse
            ghost
            size="small"
            items={[
              {
                key: 'revisions',
                label: (
                  <span style={{ fontSize: 11, color: 'var(--keel-ink-2)' }}>
                    外部 PR 评审返工记录（{gov.externalRevisions.length} 轮）
                  </span>
                ),
                children: (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                    {gov.externalRevisions.map((rev) => (
                      <div
                        key={`${rev.round}:${rev.reviewer}`}
                        style={{
                          padding: '5px 7px',
                          borderRadius: 5,
                          border: '1px solid var(--keel-border-soft)',
                          background: 'var(--keel-surface-subtle)',
                          fontSize: 11.5,
                        }}
                      >
                        <Space size={6} style={{ marginBottom: 2 }}>
                          <strong>第 {rev.round} 轮</strong>
                          <span style={{ color: 'var(--keel-ink-3)' }}>@{rev.reviewer}</span>
                          <Tag className="keel-compact-tag">{rev.outcomeLabel}</Tag>
                        </Space>
                        {rev.summary && (
                          <div style={{ color: 'var(--keel-ink-2)', whiteSpace: 'pre-wrap' }}>
                            {rev.summary}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                ),
              },
            ]}
          />
        )}
      </div>
    </Card>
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

  const overviewDescItems = [
    ...(inspector.candidateCommit && inspector.candidateCommit !== '—'
      ? [
          {
            key: 'sha',
            label: (
              <Space size={4}>
                <FileTextOutlined />
                <span>最新提交</span>
              </Space>
            ),
            children: (
              <Typography.Text
                code
                copyable={{ text: inspector.candidateCommit }}
                className="mono"
                style={{ fontSize: 11 }}
              >
                {inspector.candidateCommit}
              </Typography.Text>
            ),
          },
        ]
      : []),
    ...(inspector.workBranch
      ? [
          {
            key: 'branch',
            label: (
              <Space size={4}>
                <BranchesOutlined />
                <span>
                  {inspector.workBranch.includes('→') || !inspector.workBranch.startsWith('/')
                    ? '代码分支'
                    : '本地目录'}
                </span>
              </Space>
            ),
            children: (
              <Typography.Text
                ellipsis={{ tooltip: inspector.worktreePath ?? inspector.workBranch }}
                copyable={{ text: inspector.worktreePath ?? inspector.workBranch }}
                className="mono"
                style={{ fontSize: 11, maxWidth: 196 }}
              >
                {tailSegment(inspector.workBranch)}
              </Typography.Text>
            ),
          },
        ]
      : []),
    ...(inspector.costSummary
      ? [
          {
            key: 'cost',
            label: (
              <Space size={4}>
                <DollarOutlined />
                <span>AI 费用与用量</span>
              </Space>
            ),
            children: <span className="tabular">{inspector.costSummary}</span>,
          },
        ]
      : []),
  ]

  const hasOverviewFacts = overviewDescItems.length > 0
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
      size="small"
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

  const bannerAlertType =
    inspector.bannerTone === 'done'
      ? 'success'
      : inspector.bannerTone === 'failed'
        ? 'error'
        : inspector.bannerTone === 'running'
          ? 'info'
          : 'warning'

  const bannerIcon =
    inspector.bannerTone === 'running' ? (
      <SyncOutlined spin />
    ) : inspector.bannerTone === 'done' ? (
      <CheckCircleOutlined />
    ) : inspector.bannerTone === 'failed' ? (
      <CloseCircleOutlined />
    ) : (
      <ClockCircleOutlined />
    )

  return (
    <aside className="keel-col-right" aria-label="当前步骤与对话">
      <div
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}
      >
        <h2 className="keel-right-title">{inspector.headerTitle}</h2>
        <Space size={4}>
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
                <Divider orientation="vertical" style={{ margin: '0 1px', height: 14 }} />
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
                <Tooltip title="取消此任务" {...(cancelConfirmOpen ? { open: false } : {})}>
                  <Button
                    size="small"
                    danger
                    icon={<StopOutlined />}
                    loading={pendingAction === 'cancel'}
                    disabled={busy}
                    aria-label="取消此任务"
                  />
                </Tooltip>
              </Popconfirm>
            </>
          )}
        </Space>
      </div>

      <Alert type={bannerAlertType} showIcon icon={bannerIcon} title={inspector.bannerTitle} />

      {actionMsg && actionMsg.area !== 'gate' ? (
        <Alert
          type={actionMsg.kind}
          title={actionMsg.text}
          showIcon
          closable={actionMsg.kind === 'error'}
          onClose={() => setActionMsg(null)}
        />
      ) : null}

      {redlineEvidence && (
        <RedlineSpotlightCard
          evidence={redlineEvidence}
          hasDiff={hasDiffOrArtifacts}
          onOpenDiff={() => setTab('diff')}
        />
      )}

      <Card
        size="small"
        className="keel-inspector-card"
        {...(inspector.nextStep.kind === 'waiting_human'
          ? {
              style: {
                borderColor: 'var(--keel-amber-border)',
                background: 'var(--keel-amber-wash)',
              },
            }
          : inspector.nextStep.kind === 'failed'
            ? {
                style: {
                  borderColor: 'var(--keel-red-border)',
                  background: 'var(--keel-red-wash)',
                },
              }
            : {})}
      >
        <div style={{ fontWeight: 600, fontSize: 12, color: 'var(--keel-ink)' }}>
          {inspector.nextStep.title}
        </div>
        {inspector.nextStep.detail && (
          <div style={{ fontSize: 11.5, color: 'var(--keel-ink-2)', marginTop: 3 }}>
            {inspector.nextStep.detail}
          </div>
        )}
        {hasNextStepActions && (
          <Space size={6} wrap style={{ marginTop: 6 }}>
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
                style={{ paddingInline: 2 }}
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
          </Space>
        )}
      </Card>

      {segOptions.length > 1 && (
        <Segmented
          size="small"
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
            <Card size="small" className="keel-inspector-card">
              <Descriptions
                size="small"
                column={1}
                colon={false}
                className="keel-kv-descriptions"
                items={overviewDescItems}
              />
            </Card>
          )}

          {inspector.summaryText?.trim() ? (
            hasOverviewFacts ? (
              <Collapse
                ghost
                size="small"
                items={[
                  {
                    key: 'summary',
                    label: (
                      <span style={{ fontSize: 11.5, color: 'var(--keel-ink-2)' }}>
                        执行结果详情
                      </span>
                    ),
                    children: <div className="keel-summary-box">{inspector.summaryText}</div>,
                  },
                ]}
              />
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
          style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
        >
          {model.diffPatches.map((d) => {
            const parsed = parseUnifiedDiff(d.patch)
            return (
              <Card
                key={d.label}
                size="small"
                className="keel-inspector-card"
                title={`${d.label}（${parsed.length} 个文件）`}
              >
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {parsed.map((file) => {
                    const fileKey = `${d.label}:${file.file}`
                    const isExpanded = expandedDiffFiles.has(fileKey)
                    const totalLines = file.lines.length
                    const visibleLines = isExpanded
                      ? file.lines
                      : file.lines.slice(0, DIFF_PREVIEW_LINES)
                    const hitRedline = redlineFileSet.has(file.file)
                    return (
                      <div key={file.file}>
                        <div
                          className="mono"
                          style={{
                            fontSize: 11,
                            marginBottom: 4,
                            display: 'flex',
                            alignItems: 'center',
                            flexWrap: 'wrap',
                            gap: 5,
                          }}
                        >
                          <span style={{ fontWeight: 600, wordBreak: 'break-all' }}>
                            {file.file}
                          </span>
                          {hitRedline && (
                            <Tag color="error" className="keel-compact-tag">
                              红线文件
                            </Tag>
                          )}
                          <Tag color="success" className="keel-compact-tag tabular">
                            +{file.added}
                          </Tag>
                          <Tag color="error" className="keel-compact-tag tabular">
                            -{file.removed}
                          </Tag>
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
                          <Button
                            size="small"
                            type="link"
                            style={{ padding: 0, height: 'auto', marginTop: 4, fontSize: 11.5 }}
                            onClick={() => toggleDiffFileExpand(fileKey)}
                          >
                            {isExpanded
                              ? `收起至前 ${DIFF_PREVIEW_LINES} 行`
                              : `展开完整变更（共 ${totalLines} 行）`}
                          </Button>
                        )}
                      </div>
                    )
                  })}
                </div>
              </Card>
            )
          })}
        </div>
      )}

      {effectiveTab !== 'diff' && hasDialogue && (
        <Card
          size="small"
          className="keel-inspector-card"
          title={
            <Space size={5} style={{ fontSize: 12 }}>
              <span>{inspector.dialogueTitle}</span>
              <Tooltip title={inspector.dialogueHint}>
                <InfoCircleOutlined style={{ color: 'var(--keel-ink-3)', fontSize: 12 }} />
              </Tooltip>
            </Space>
          }
          extra={
            gate?.kind === 'managed_override' ? (
              <Button
                size="small"
                type="link"
                style={{ padding: 0, height: 'auto', fontSize: 11.5 }}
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
            ) : null
          }
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {inspector.dialogueMessages.length > 0 && (
              <div
                className="keel-chat-thread"
                style={effectiveTab === 'dialogue' ? { maxHeight: 420 } : undefined}
              >
                {inspector.dialogueMessages.map((msg) => (
                  <div
                    key={msg.id}
                    className={`keel-chat-msg ${msg.sender === 'human' ? 'human' : ''}`}
                    style={{ display: 'flex', flexDirection: 'column', gap: 3 }}
                  >
                    <Space size={5} style={{ fontSize: 11, color: 'var(--keel-ink-3)' }}>
                      {msg.sender === 'human' ? (
                        <UserOutlined />
                      ) : (
                        <RobotOutlined style={{ color: 'var(--keel-emerald)' }} />
                      )}
                      <strong style={{ color: 'var(--keel-ink)' }}>{msg.senderLabel}</strong>
                      <span className="mono tabular">{fmtClock(msg.timeIso)}</span>
                      {msg.badge && <Tag className="keel-compact-tag">{msg.badge}</Tag>}
                    </Space>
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
                      title="AI 顾问（天问）建议"
                      description={
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                          <div style={{ whiteSpace: 'pre-wrap' }}>{gate.tianwenNote}</div>
                          {gate.tianwenDetail && (
                            <div>
                              <Button
                                size="small"
                                type="link"
                                style={{ padding: 0, height: 'auto', fontSize: 11.5 }}
                                onClick={() => setShowTianwenDetail((prev) => !prev)}
                              >
                                {showTianwenDetail ? '收起详细分析过程' : '查看详细分析过程'}
                              </Button>
                              {showTianwenDetail && (
                                <div
                                  style={{
                                    marginTop: 4,
                                    paddingTop: 5,
                                    borderTop: '1px dashed var(--keel-border)',
                                    fontSize: 11,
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
                                <Typography.Text
                                  key={cmd}
                                  code
                                  className="mono"
                                  style={{ fontSize: 11, wordBreak: 'break-all' }}
                                >
                                  {cmd}
                                </Typography.Text>
                              ))}
                            </div>
                          )}
                        </div>
                      }
                    />
                  )}
                  {gate.options.map((opt) => {
                    const isSel = selectedOption === opt.id
                    const isSuggested = gate.suggestedOptionId === opt.id
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        className={`keel-decision-option${isSel ? ' selected' : ''}`}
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
                        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                          <Radio
                            checked={isSel}
                            tabIndex={-1}
                            style={{ pointerEvents: 'none', marginInlineEnd: 2 }}
                          />
                          <span style={{ fontWeight: 600, fontSize: 12 }}>
                            {opt.label ?? opt.text ?? opt.id}
                          </span>
                          {isSuggested && (
                            <Tag
                              color="green"
                              className="keel-compact-tag"
                              style={{ marginLeft: 4 }}
                            >
                              推荐
                            </Tag>
                          )}
                        </div>
                        {opt.consequence && (
                          <div
                            style={{
                              fontSize: 11,
                              color: 'var(--keel-ink-3)',
                              paddingLeft: 22,
                            }}
                          >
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
                <div style={{ display: 'flex', gap: 6, alignItems: 'flex-end' }}>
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
                  <div style={{ fontSize: 11, color: 'var(--keel-ink-3)' }}>
                    当前操作必须填写理由后才可发送。
                  </div>
                )}
                {remainingNeedsCount > 0 && (
                  <Checkbox
                    checked={autoAdvance}
                    onChange={(e) => setAutoAdvance(e.target.checked)}
                    style={{ fontSize: 11.5, color: 'var(--keel-ink-2)' }}
                  >
                    拍板后自动跳至下一待处理项（剩余 {remainingNeedsCount} 项）
                  </Checkbox>
                )}
              </div>
            )}

            {actionMsg?.area === 'gate' ? (
              <Alert
                type={actionMsg.kind}
                title={actionMsg.text}
                showIcon
                closable={actionMsg.kind === 'error'}
                onClose={() => setActionMsg(null)}
              />
            ) : null}
          </div>
        </Card>
      )}

      <Collapse
        ghost
        size="small"
        items={[
          {
            key: 'logs',
            label: <span style={{ fontWeight: 600, fontSize: 12 }}>排查日志与命令行</span>,
            children: (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <Space size={6} wrap>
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
                      ? '已复制状态命令'
                      : failedKey === 'cli-status'
                        ? '复制失败'
                        : '复制状态命令'}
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
                        ? '已复制日志命令'
                        : failedKey === 'cli-timeline'
                          ? '复制失败'
                          : '复制日志命令'}
                    </Button>
                  )}
                </Space>
                <div
                  className="mono"
                  style={{
                    fontSize: 11,
                    color: 'var(--keel-ink-2)',
                    background: 'var(--keel-surface)',
                    border: '1px solid var(--keel-border-soft)',
                    padding: '6px 8px',
                    borderRadius: 6,
                    wordBreak: 'break-all',
                  }}
                >
                  <div>{inspector.cliStatusCmd}</div>
                  {inspector.cliTimelineCmd && <div>{inspector.cliTimelineCmd}</div>}
                </div>
                <pre className="keel-tech-raw" style={{ maxHeight: 240 }}>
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
