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
  Select,
  Space,
  Tag,
  Tooltip,
  Typography,
} from 'antd'
import type { TextAreaRef } from 'antd/es/input/TextArea'
import { useEffect, useMemo, useRef, useState } from 'react'
import { isConflictApiError, isStaleEvidenceApiError, postAction } from '../api.js'
import {
  DuplicateDecisionSubmissionError,
  decisionSubmissionKey,
  getGateReasonError,
  reconcileDecisionSubmissions,
  resolveDefaultGateOption,
  submitDecisionGateOnce,
  useDecisionSubmission,
} from '../utils/decisionGate.js'
import type {
  ActiveDecisionGate,
  NextStepInlineAction,
  PrGovernanceModel,
  RedlineEvidenceModel,
  WorkspaceDetailModel,
} from '../utils/detailViewModel.js'
import { fmtClock, parseUnifiedDiff } from '../utils/format.js'
import {
  actionCategoryLabel,
  decisionKindLabel,
  environmentLabel,
  humanizeLivenessAction,
  humanizeLivenessOwner,
  humanizeLivenessReason,
  reversibilityLabel,
} from '../utils/statusText.js'
import { isMacPlatform, useCopyFeedback } from '../utils/uiHelpers.js'

export interface PartialPromotionState {
  readonly itemId: string
  readonly gateSnapshot: ActiveDecisionGate
  readonly optionId: string
  readonly statement?: string
  readonly polarity: 'select' | 'exclude'
  readonly excludedOptionId: string
  readonly error: string
  readonly recoveryCommand?: string
}

interface RightInspectorProps {
  readonly itemId: string
  readonly model: WorkspaceDetailModel
  readonly repoId?: string | null
  readonly remainingNeedsCount?: number
  readonly partialPromote?: PartialPromotionState | null | undefined
  readonly onPartialPromoteChange?: (next: PartialPromotionState | null) => void
  readonly onActionSuccess: (opts?: {
    readonly advanceNext?: boolean
    readonly navToken?: number | undefined
  }) => void
  /** 打开所属仓库的项目决定台账抽屉 */
  readonly onOpenDecisionsDrawer?: (repoId: string) => void
  /** 提交开始时向 App 领取导航序号；序号失效则成功后不再跳转 */
  readonly onBeginSubmit?: () => number
  /** 取消勾选「自动跳转」时撤销 App 里已排定的跳转 */
  readonly onCancelPendingAdvance?: () => void
  readonly onFocusTimelineEvent?: (eventId: string) => void
}

type PendingAction = 'pause' | 'resume' | 'cancel' | 'submit' | 'retry_promote' | 'inline' | null

const DIFF_PREVIEW_LINES = 160

function tailSegment(pathText: string): string {
  if (pathText.includes('→')) return pathText
  const parts = pathText.split('/').filter(Boolean)
  if (parts.length <= 2) return pathText
  return `…/${parts.slice(-2).join('/')}`
}

function RedlineSpotlightBlock({
  evidence,
  hasDiff,
  onOpenDiff,
}: {
  readonly evidence: RedlineEvidenceModel
  readonly hasDiff: boolean
  readonly onOpenDiff: (filePath?: string) => void
}) {
  return (
    <section
      className="keel-redline-block"
      data-testid="redline-evidence-card"
      aria-label={evidence.label}
    >
      <div className="keel-redline-head">
        <Space size={6}>
          <FireOutlined />
          <span>{evidence.label}</span>
        </Space>
        {evidence.fileCount !== null ? (
          <Tag color="error" className="keel-compact-tag tabular">
            涉及 {evidence.fileCount} 个文件
          </Tag>
        ) : null}
      </div>

      {evidence.reasons.length > 0 && (
        <ul
          style={{
            margin: 0,
            paddingLeft: 16,
            fontSize: 12,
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
        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--keel-red-ink)' }}>
            <FileProtectOutlined style={{ marginRight: 5 }} />
            命中受保护 / 高危路径（{evidence.matchedFiles.length}）
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
            {evidence.matchedFiles.map((fp) =>
              hasDiff ? (
                <button
                  key={fp}
                  type="button"
                  className="keel-mono-chip"
                  title="点击在变更 Diff 中定位并展开该文件"
                  onClick={() => onOpenDiff(fp)}
                  style={{
                    borderColor: 'var(--keel-red-border)',
                    background: 'var(--keel-surface)',
                    color: 'var(--keel-red-ink)',
                    cursor: 'pointer',
                  }}
                >
                  {fp}
                </button>
              ) : (
                <span
                  key={fp}
                  className="keel-mono-chip"
                  style={{
                    borderColor: 'var(--keel-red-border)',
                    background: 'var(--keel-surface)',
                    color: 'var(--keel-red-ink)',
                  }}
                >
                  {fp}
                </span>
              ),
            )}
          </div>
        </div>
      )}

      {hasDiff && (
        <div>
          <Button
            size="small"
            type="link"
            style={{ padding: 0, height: 'auto', fontSize: 12 }}
            onClick={() => onOpenDiff()}
          >
            审阅完整代码 Diff 变更
          </Button>
        </div>
      )}
    </section>
  )
}

function PrGovernanceBlock({ gov }: { readonly gov: PrGovernanceModel }) {
  return (
    <section
      className="keel-pr-gov-block"
      data-testid="pr-governance-card"
      aria-label="PR 检查与合并状态"
    >
      <div className="keel-pr-gov-head">
        <Space size={6}>
          <BranchesOutlined style={{ color: 'var(--keel-ink-3)' }} />
          <span>
            {gov.prNumber !== null ? `PR #${gov.prNumber} 检查与合并状态` : 'PR 检查与合并状态'}
          </span>
        </Space>
        {gov.prUrl ? (
          <Typography.Link
            href={gov.prUrl}
            target="_blank"
            rel="noreferrer"
            style={{ fontSize: 11.5, fontWeight: 500 }}
          >
            打开 PR <ExportOutlined style={{ fontSize: 9 }} />
          </Typography.Link>
        ) : null}
      </div>

      {gov.outboxAlert && <Alert type="error" showIcon title={gov.outboxAlert} />}

      {gov.headBranch && gov.baseBranch && (
        <div className="keel-branch-well" title={`${gov.headBranch} → ${gov.baseBranch}`}>
          {gov.headBranch} → {gov.baseBranch}
        </div>
      )}

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
        {gov.mergeMethodLabel && (
          <span className="keel-meta-pill">
            {gov.mergeMethodLabel}
            {gov.deleteBranchOnMerge ? ' · 合并删分支' : ''}
          </span>
        )}
        {gov.elevatedReview && (
          <span className="keel-meta-pill">
            <SafetyCertificateOutlined style={{ color: 'var(--keel-emerald)' }} />
            <span>
              高危加审 {gov.elevatedReview.completedPasses}/{gov.elevatedReview.requiredPasses} 轮
            </span>
          </span>
        )}
        {gov.outboxActionLabel && gov.outboxStatusLabel && (
          <span
            className={
              gov.outboxStatus === 'UNCERTAIN' || gov.outboxStatus === 'FAILED'
                ? 'keel-signal-pill failed'
                : 'keel-meta-pill'
            }
          >
            {gov.outboxActionLabel} · {gov.outboxStatusLabel}
          </span>
        )}
      </div>

      {gov.mergeSyncLabel && (
        <div style={{ fontSize: 11.5, color: 'var(--keel-ink-3)' }}>{gov.mergeSyncLabel}</div>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            fontSize: 11.5,
          }}
        >
          <span style={{ fontWeight: 600, color: 'var(--keel-ink-2)' }}>CI 必检项</span>
          <span
            className={`keel-signal-pill ${
              gov.checkStatus === 'READY'
                ? 'done'
                : gov.checkStatus === 'FAILED'
                  ? 'failed'
                  : 'running'
            }`}
            style={{ fontSize: 11 }}
          >
            {gov.checkSummaryLabel}
          </span>
        </div>
        {gov.failureKindLabel && (
          <div style={{ fontSize: 11.5, color: 'var(--keel-red-ink)' }}>
            异常原因：{gov.failureKindLabel}
          </div>
        )}
        {gov.checks.length > 0 ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {gov.checks.map((chk) => (
              <div key={chk.name} className={`keel-ci-row ${chk.status}`}>
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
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
                  {chk.required && <span className="keel-meta-pill">必检</span>}
                </span>
                <Space size={6} style={{ flexShrink: 0 }}>
                  <span
                    style={{
                      fontSize: 11,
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
                      style={{ fontSize: 11 }}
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
                <span style={{ fontSize: 11.5, color: 'var(--keel-ink-2)' }}>
                  外部 PR 评审返工记录（{gov.externalRevisions.length} 轮）
                </span>
              ),
              children: (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                  {gov.externalRevisions.map((rev) => (
                    <div
                      key={`${rev.round}:${rev.reviewer}`}
                      style={{
                        padding: '6px 8px',
                        borderRadius: 5,
                        border: '1px solid var(--keel-border-soft)',
                        background: 'var(--keel-surface-subtle)',
                        fontSize: 11.5,
                      }}
                    >
                      <Space size={6} style={{ marginBottom: 2 }}>
                        <strong>第 {rev.round} 轮</strong>
                        <span style={{ color: 'var(--keel-ink-3)' }}>@{rev.reviewer}</span>
                        <span className="keel-meta-pill">{rev.outcomeLabel}</span>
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
    </section>
  )
}

export function RightInspector({
  itemId,
  model,
  repoId = null,
  remainingNeedsCount = 0,
  partialPromote: controlledPartialPromote,
  onPartialPromoteChange,
  onOpenDecisionsDrawer,
  onBeginSubmit,
  onActionSuccess,
  onCancelPendingAdvance,
  onFocusTimelineEvent,
}: RightInspectorProps) {
  const { inspector } = model
  const inspectCommand = `keel work inspect ${model.kind}:${itemId}`
  const [tab, setTab] = useState<'summary' | 'dialogue' | 'diff'>('summary')
  const [selectedOption, setSelectedOption] = useState<string>(() =>
    resolveDefaultGateOption(inspector.gate),
  )
  const [note, setNote] = useState('')
  const [replyScope, setReplyScope] = useState<'this_time_only' | 'promote_same_scope'>(
    'this_time_only',
  )
  const [rulePolarity, setRulePolarity] = useState<'select' | 'exclude'>('select')
  const [excludedOptionId, setExcludedOptionId] = useState('')
  const [localPartialPromote, setLocalPartialPromote] = useState<PartialPromotionState | null>(null)
  const partialPromote =
    controlledPartialPromote !== undefined ? controlledPartialPromote : localPartialPromote
  const setPartialPromote = (next: PartialPromotionState | null) => {
    if (onPartialPromoteChange) onPartialPromoteChange(next)
    if (controlledPartialPromote === undefined) setLocalPartialPromote(next)
  }
  const [autoAdvance, setAutoAdvance] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('keel-auto-advance') !== '0'
    } catch {
      return true
    }
  })
  const [expandedDiffFiles, setExpandedDiffFiles] = useState<ReadonlySet<string>>(new Set())
  const [pendingAction, setPendingAction] = useState<PendingAction>(null)
  const [actionMsg, setActionMsg] = useState<{
    kind: 'success' | 'error' | 'info'
    text: string
    area?: 'top' | 'gate'
  } | null>(null)
  const [showOverride, setShowOverride] = useState(false)
  const [showTianwenDetail, setShowTianwenDetail] = useState(false)
  const [pauseConfirmOpen, setPauseConfirmOpen] = useState(false)
  const [cancelConfirmOpen, setCancelConfirmOpen] = useState(false)
  const [submitConfirmOpen, setSubmitConfirmOpen] = useState(false)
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

  const gateKey = `${itemId}:${gate?.kind ?? ''}:${gate?.requestId ?? ''}:${gate?.revision ?? ''}:${
    gate?.kind === 'managed_pr_decision' ? (gate.headSha ?? '') : ''
  }`
  const [prevItemId, setPrevItemId] = useState(itemId)
  const [prevRequestId, setPrevRequestId] = useState<string | undefined>(gate?.requestId)
  const [prevGateKey, setPrevGateKey] = useState(gateKey)
  const [awaitingReconfirm, setAwaitingReconfirm] = useState(false)
  const [focusedDiffFile, setFocusedDiffFile] = useState<string | null>(null)
  if (prevItemId !== itemId) {
    setPrevItemId(itemId)
    setPrevRequestId(gate?.requestId)
    setPrevGateKey(gateKey)
    setAwaitingReconfirm(false)
    setFocusedDiffFile(null)
    setTab('summary')
    setNote('')
    setActionMsg(null)
    setShowOverride(false)
    setShowTianwenDetail(false)
    setSubmitConfirmOpen(false)
    setSelectedOption(resolveDefaultGateOption(gate))
    setReplyScope('this_time_only')
    setRulePolarity('select')
    setExcludedOptionId('')
    if (controlledPartialPromote === undefined && partialPromote !== null) {
      setLocalPartialPromote(null)
    }
  } else if (prevGateKey !== gateKey) {
    const isSameRequest =
      prevRequestId !== undefined &&
      gate?.requestId !== undefined &&
      prevRequestId === gate.requestId
    setPrevGateKey(gateKey)
    setPrevRequestId(gate?.requestId)
    setShowTianwenDetail(false)
    setSubmitConfirmOpen(false)
    setReplyScope('this_time_only')
    setRulePolarity('select')
    setExcludedOptionId('')
    if (isSameRequest && gate !== null) {
      // 同一请求换版或 PR head 变化：绝不自动选中新推荐，清空选择并强制人工重新确认，同时保留说明草稿
      setSelectedOption('')
      setAwaitingReconfirm(true)
      if (note.trim().length > 0) {
        setActionMsg({
          kind: 'info',
          text: '当前决策版本或代码提交已更新，已为你保留输入的说明并清空旧选择，请重新点击确认方案后再提交。',
          area: 'gate',
        })
      }
    } else {
      // 切换到了全新的决策请求：隔离旧问题草稿，防止把上一个问题的理由误提交给新问题
      setNote('')
      setAwaitingReconfirm(false)
      setSelectedOption(resolveDefaultGateOption(gate))
    }
    if (
      controlledPartialPromote === undefined &&
      partialPromote !== null &&
      (partialPromote.itemId !== itemId ||
        (gate?.requestId !== undefined && gate.requestId !== partialPromote.gateSnapshot.requestId))
    ) {
      setLocalPartialPromote(null)
    }
  }

  useEffect(() => {
    if (!gate || gate.options.length === 0) return
    if (selectedOption && !gate.options.some((opt) => opt.id === selectedOption)) {
      setSelectedOption('')
    }
  }, [gate, selectedOption])

  useEffect(() => {
    if (tab !== 'diff' || !focusedDiffFile) return undefined
    const raf = window.requestAnimationFrame(() => {
      const targetEl = document.querySelector<HTMLElement>(
        `[data-diff-file="${CSS.escape(focusedDiffFile)}"]`,
      )
      targetEl?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })
    })
    return () => window.cancelAnimationFrame(raf)
  }, [tab, focusedDiffFile])

  const openDiffAtFile = (filePath?: string) => {
    setTab('diff')
    if (!filePath) return
    setFocusedDiffFile(filePath)
    setExpandedDiffFiles((prev) => {
      const next = new Set(prev)
      for (const patch of model.diffPatches) {
        next.add(`${patch.label}:${filePath}`)
      }
      return next
    })
  }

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
        const res = await postAction<{ ok?: boolean; error?: string; summary?: string }>(
          `/api/tickets/${encodeURIComponent(action.targetId)}/reconcile-pr`,
          {},
        )
        setActionMsg({
          kind: 'success',
          text: res.summary ?? '已核对远端 PR，未改变 Keel 的工单状态。',
        })
      } else if (action.kind === 'reobserve_checks') {
        const res = await postAction<{ summary?: string }>(
          `/api/tickets/${encodeURIComponent(action.targetId)}/reobserve-checks`,
          {
            ...(action.checkTargetId ? { target_id: action.checkTargetId } : {}),
            ...(action.headSha ? { head_sha: action.headSha } : {}),
          },
        )
        setActionMsg({
          kind: 'success',
          text: res.summary ?? '已开始重新读取当前提交的检查结果，正在同步…',
        })
      } else if (action.kind === 'retry_workflow') {
        const res = await postAction<{ summary?: string }>(
          `/api/workflows/${encodeURIComponent(action.targetId)}/retry`,
          {},
        )
        setActionMsg({
          kind: 'success',
          text: res.summary ?? '已重新调度工作流，正在同步最新状态…',
        })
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
      let summaryText = '控制命令已提交，正在刷新…'
      if (model.kind === 'ticket') {
        const reason =
          action === 'pause' ? '控制台人工暂停' : action === 'cancel' ? '控制台人工取消' : undefined
        const res = await postAction<{ summary?: string }>(
          `/api/tickets/${encodeURIComponent(itemId)}/control`,
          {
            action,
            ...(reason ? { reason } : {}),
          },
        )
        if (res.summary?.trim()) summaryText = res.summary.trim()
      }
      setActionMsg({ kind: 'success', text: summaryText })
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

  const [gateJustDecided, setGateJustDecided] = useState(false)
  // 与群聊共用提交登记：任一入口在途或已成功即禁止重复提交，重挂载后仍保留「已提交」
  const currentSubmissionKey = gate ? decisionSubmissionKey(itemId, gate) : null
  const sharedSubmission = useDecisionSubmission(decisionSubmissionKey(itemId, gate))
  const gateAlreadySubmitted = sharedSubmission !== undefined
  // 服务端最新 gate 到达后：回收本项已关闭或已被替换的 gate 的 done 登记
  useEffect(() => {
    reconcileDecisionSubmissions(itemId, currentSubmissionKey)
  }, [itemId, currentSubmissionKey])
  // 延迟跳转由 App 持有（右栏重挂载不丢）；这里只上报 advanceNext 和取消勾选
  const mountedRef = useRef(true)
  const autoAdvanceRef = useRef(autoAdvance)
  autoAdvanceRef.current = autoAdvance
  const onCancelPendingAdvanceRef = useRef(onCancelPendingAdvance)
  onCancelPendingAdvanceRef.current = onCancelPendingAdvance
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  useEffect(() => {
    if (!autoAdvance) onCancelPendingAdvanceRef.current?.()
  }, [autoAdvance])
  useEffect(() => {
    if (!gateJustDecided) return undefined
    // 打勾反馈结束后再收起人工覆盖区，避免「已拍板」随覆盖区一起消失
    const timer = window.setTimeout(() => {
      setGateJustDecided(false)
      setShowOverride(false)
    }, 900)
    return () => window.clearTimeout(timer)
  }, [gateJustDecided])

  const selectedOptionObj = gate?.options.find((opt) => opt.id === selectedOption)
  const supportsScopeChoice =
    gate !== null &&
    gate.kind !== 'managed_pr_decision' &&
    gate.actionCategory !== 'check_reobservation'
  const canPromoteRequest = supportsScopeChoice && gate?.promotable !== false
  const canPromoteSelected = canPromoteRequest && selectedOptionObj?.promotable !== false
  const effectiveReplyScope: 'this_time_only' | 'promote_same_scope' = canPromoteSelected
    ? replyScope
    : 'this_time_only'
  const excludeCandidateOptions = useMemo(
    () =>
      (gate?.options ?? []).filter((opt) => opt.promotable !== false && opt.id !== selectedOption),
    [gate, selectedOption],
  )
  const resolvedExcludedOptionId =
    rulePolarity === 'exclude' && excludeCandidateOptions.some((opt) => opt.id === excludedOptionId)
      ? excludedOptionId
      : (excludeCandidateOptions[0]?.id ?? '')

  const handleSubmitGate = async () => {
    const activeGate = inspector.gate
    if (!activeGate || gateAlreadySubmitted || pendingAction === 'submit') return
    setPendingAction('submit')
    setActionMsg(null)
    setGateJustDecided(false)
    const navToken = onBeginSubmit?.()
    const ruleStatement = activeGate.kind !== 'managed_override' ? note.trim() : ''
    const scopePayload = supportsScopeChoice
      ? {
          answerScope: effectiveReplyScope,
          ...(effectiveReplyScope === 'promote_same_scope'
            ? {
                rulePolarity,
                ...(rulePolarity === 'exclude' && resolvedExcludedOptionId
                  ? { excludedOptionId: resolvedExcludedOptionId }
                  : {}),
                ...(ruleStatement ? { statement: ruleStatement } : {}),
              }
            : {}),
        }
      : undefined
    try {
      const res = await submitDecisionGateOnce(
        itemId,
        activeGate,
        selectedOption,
        note,
        scopePayload,
      )
      if (res?.promotionStatus === 'partial_failed') {
        const snapshotGate: ActiveDecisionGate = {
          ...activeGate,
          kind: 'managed_decision',
          ...(res.resolvedRevision === undefined ? {} : { revision: res.resolvedRevision }),
        }
        setPendingAction(null)
        setPartialPromote({
          itemId,
          gateSnapshot: snapshotGate,
          optionId: selectedOption,
          ...(ruleStatement ? { statement: ruleStatement } : {}),
          polarity: rulePolarity,
          excludedOptionId: rulePolarity === 'exclude' ? resolvedExcludedOptionId : '',
          error: res.promotionError ?? '规则写入发生版本冲突',
          ...(res.recoveryCommand === undefined ? {} : { recoveryCommand: res.recoveryCommand }),
        })
        if (mountedRef.current) {
          setActionMsg({
            kind: 'info',
            text: '本次答复已生效，但同范围长期规则尚未写入，请按下方提示重试。',
            area: 'gate',
          })
        }
        onActionSuccess()
        return
      }
      if (!mountedRef.current) {
        onActionSuccess(autoAdvanceRef.current ? { advanceNext: true, navToken } : undefined)
        return
      }
      setPartialPromote(null)
      setNote('')
      setGateJustDecided(true)
      const siblingCount = res?.autoResumedSiblingTaskIds?.length ?? 0
      setActionMsg({
        kind: 'success',
        text:
          siblingCount > 0
            ? `已提交并沿用同范围规则（已同步唤醒 ${siblingCount} 个同类等待任务），正在同步最新状态…`
            : '已提交，正在同步最新状态…',
        area: 'gate',
      })
      const advanceNext = autoAdvanceRef.current
      if (!advanceNext) {
        onActionSuccess()
        return
      }
      onActionSuccess({ advanceNext: true, navToken })
    } catch (err) {
      if (err instanceof DuplicateDecisionSubmissionError) {
        setActionMsg({
          kind: 'info',
          text: '该决定正在提交或已提交，请勿重复操作。',
          area: 'gate',
        })
        return
      }
      const errText = err instanceof Error ? err.message : '提交失败'
      if (isStaleEvidenceApiError(err)) {
        setActionMsg({
          kind: 'info',
          text: `${errText}，正在同步最新代码与检查状态…`,
          area: 'gate',
        })
        onActionSuccess()
      } else if (isConflictApiError(err)) {
        setActionMsg({
          kind: 'info',
          text: '该待决已被其他终端处理或版本已更新，正在同步最新结论…',
          area: 'gate',
        })
        onActionSuccess()
      } else {
        setActionMsg({
          kind: 'error',
          text: errText,
          area: 'gate',
        })
      }
    } finally {
      setPendingAction(null)
    }
  }

  const handleRetryPartialPromote = async () => {
    if (!partialPromote || pendingAction === 'retry_promote' || pendingAction === 'submit') return
    setPendingAction('retry_promote')
    try {
      const res = await submitDecisionGateOnce(
        itemId,
        partialPromote.gateSnapshot,
        partialPromote.optionId,
        '',
        {
          answerScope: 'promote_same_scope',
          rulePolarity: partialPromote.polarity,
          ...(partialPromote.polarity === 'exclude' && partialPromote.excludedOptionId
            ? { excludedOptionId: partialPromote.excludedOptionId }
            : {}),
          ...(partialPromote.statement ? { statement: partialPromote.statement } : {}),
          retryScopePromotion: true,
        },
      )
      if (res?.promotionStatus === 'promoted') {
        setPendingAction(null)
        setPartialPromote(null)
        setActionMsg({
          kind: 'success',
          text: '已补写同范围项目决定，未重复消费人工答复。',
          area: 'gate',
        })
        onActionSuccess()
      } else if (res?.promotionStatus === 'partial_failed') {
        setPartialPromote({
          ...partialPromote,
          error: res.promotionError ?? partialPromote.error,
          ...(res.recoveryCommand === undefined ? {} : { recoveryCommand: res.recoveryCommand }),
        })
      }
    } catch (err) {
      setActionMsg({
        kind: 'error',
        text: err instanceof Error ? err.message : '补写项目决定失败',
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
    gateAlreadySubmitted ||
    pendingAction === 'submit' ||
    !isActionableGate ||
    missingRequiredReason ||
    (supportsScopeChoice &&
      effectiveReplyScope === 'promote_same_scope' &&
      rulePolarity === 'exclude' &&
      !resolvedExcludedOptionId) ||
    (gate.kind === 'managed_override' && !selectedOption) ||
    (gate.kind === 'managed_decision' && !selectedOption) ||
    (gate.kind === 'managed_pr_decision' && (!selectedOption || !gate.headSha))

  const isDestructiveGate =
    (gate?.kind === 'managed_pr_decision' && selectedOption === 'reject') ||
    gate?.kind === 'managed_override' ||
    gate?.isDestructive === true

  const destructiveConfirmCopy =
    gate?.kind === 'managed_pr_decision' && selectedOption === 'reject'
      ? {
          title: `确认否决并关闭 PR「${model.title}」？`,
          description: '否决后将关闭对应 PR 并彻底取消任务，无法恢复。',
          okText: '确认否决',
        }
      : gate?.kind === 'managed_override'
        ? {
            title: `确认人工覆盖「${model.title}」？`,
            description: '人工覆盖会绕过当前流程状态，请确认已完成必要核验。',
            okText: '确认覆盖',
          }
        : {
            title: `确认提交高影响操作「${model.title}」？`,
            description: gate?.impactWarning ?? '该操作涉及不可逆或高影响范围，提交前请再次确认。',
            okText: '确认提交',
          }

  const disabledHintText = useMemo(() => {
    if (!isActionableGate || gateAlreadySubmitted || busy) return null
    if (reasonCheck.error) return reasonCheck.error
    if (gate.kind === 'managed_pr_decision' && !gate.headSha) {
      return 'PR 最新提交尚未同步完成，请先核对远端 PR 状态后再裁决。'
    }
    if (!selectedOption && gate.options.length > 0) {
      return awaitingReconfirm
        ? '决策版本或提交已更新，请重新点击上方方案以确认本次执行意图。'
        : '请先在上方选择一个处理方案。'
    }
    return null
  }, [
    isActionableGate,
    gateAlreadySubmitted,
    busy,
    reasonCheck.error,
    gate,
    selectedOption,
    awaitingReconfirm,
  ])

  const hasBranchDisplay = Boolean(inspector.workBranch && !inspector.workBranch.startsWith('/'))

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
    ...(hasBranchDisplay && inspector.workBranch
      ? [
          {
            key: 'branch',
            label: (
              <Space size={4}>
                <BranchesOutlined />
                <span>代码分支</span>
              </Space>
            ),
            children: (
              <Typography.Text
                ellipsis={{ tooltip: inspector.workBranch }}
                copyable={{ text: inspector.workBranch }}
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
      icon={gateJustDecided ? <CheckOutlined className="keel-check-pop" /> : <SendOutlined />}
      disabled={submitDisabled || gateJustDecided}
      loading={pendingAction === 'submit'}
      data-decided={gateJustDecided ? 'true' : undefined}
      onClick={isDestructiveGate ? undefined : () => void handleSubmitGate()}
    >
      <span key={gateJustDecided ? 'done' : 'idle'} className="keel-icon-swap">
        {gateJustDecided ? '已拍板' : gateSubmitLabel}
      </span>
    </Button>
  )

  const pulseTone =
    inspector.nextStep.kind === 'failed' || inspector.bannerTone === 'failed'
      ? 'failed'
      : inspector.nextStep.kind === 'waiting_human'
        ? 'waiting'
        : inspector.bannerTone === 'done'
          ? 'done'
          : inspector.bannerTone === 'running'
            ? 'running'
            : 'waiting'

  const pulseIcon =
    inspector.bannerTone === 'running' ? (
      <SyncOutlined spin />
    ) : inspector.bannerTone === 'done' ? (
      <CheckCircleOutlined />
    ) : inspector.bannerTone === 'failed' ? (
      <CloseCircleOutlined />
    ) : (
      <ClockCircleOutlined />
    )

  const partialPromoteAlert = partialPromote ? (
    <Alert
      type="warning"
      showIcon
      data-testid="partial-promotion-alert"
      title="本次答复已生效（仅本次），但同范围规则写入失败"
      description={
        <div style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 11.5 }}>
          <div>失败原因：{partialPromote.error}</div>
          {partialPromote.recoveryCommand ? (
            <Typography.Text
              code
              copyable={{ text: partialPromote.recoveryCommand }}
              className="mono"
              style={{ fontSize: 11 }}
            >
              {partialPromote.recoveryCommand}
            </Typography.Text>
          ) : null}
          <div>
            <Button
              size="small"
              type="primary"
              loading={pendingAction === 'retry_promote'}
              onClick={() => void handleRetryPartialPromote()}
            >
              重试写入规则（不重复答复）
            </Button>
          </div>
        </div>
      }
    />
  ) : null

  const dockGate = effectiveTab !== 'diff' && gate !== null
  const dockClass = `keel-gate-dock${
    redlineEvidence ? ' is-redline' : gate?.kind !== 'managed_override' ? ' is-waiting' : ''
  }`

  const normalizedBanner = inspector.bannerTitle.replace(/[·，,。\s你]/g, '')
  const normalizedNext = inspector.nextStep.title.replace(/[·，,。\s你]/g, '')
  const showDistinctNextTitle = Boolean(
    inspector.nextStep.title && normalizedNext !== normalizedBanner,
  )

  const dialogueThread =
    inspector.dialogueMessages.length > 0 ? (
      <div
        className="keel-chat-thread"
        style={effectiveTab === 'dialogue' ? { maxHeight: 'none' } : undefined}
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
              {msg.badge && <span className="keel-meta-pill">{msg.badge}</span>}
            </Space>
            <div className="keel-chat-bubble">{msg.text}</div>
          </div>
        ))}
      </div>
    ) : null

  const dialogueContent = (
    <>
      <div className="keel-gate-dock-head">
        <Space size={6}>
          <span className="keel-gate-dock-title">{inspector.dialogueTitle}</span>
          <Tooltip title={inspector.dialogueHint}>
            <InfoCircleOutlined style={{ color: 'var(--keel-ink-3)', fontSize: 12 }} />
          </Tooltip>
        </Space>
        {gate?.kind === 'managed_override' ? (
          <Button
            size="small"
            type="link"
            style={{ padding: 0, height: 'auto', fontSize: 12 }}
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
        ) : null}
      </div>

      {isActionableGate && effectiveTab !== 'dialogue' && gate?.question ? (
        <div style={{ fontSize: 12, fontWeight: 550, color: 'var(--keel-ink)' }}>
          {gate.question}
        </div>
      ) : null}

      {/* 当切到「完整对话」Tab 时，完整聊天记录已在上方主滚动区展示，底部裁决台不再重复挤占空间 */}
      {effectiveTab !== 'dialogue' && !isActionableGate && dialogueThread}

      {isActionableGate &&
        (gate.options.length > 0 || Boolean(gate.tianwenNote) || Boolean(gate.scopeGuidance)) && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {gate.tianwenNote && (
              <Alert
                type="info"
                showIcon
                title="AI 顾问（天问）分析"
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
                            copyable={{ text: cmd }}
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
                    setAwaitingReconfirm(false)
                    if (opt.promotable === false) {
                      setReplyScope('this_time_only')
                    }
                    if (excludedOptionId === opt.id) {
                      setExcludedOptionId('')
                    }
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
                    <span style={{ fontWeight: 600, fontSize: 12.5 }}>
                      {opt.label ?? opt.text ?? opt.id}
                    </span>
                    {isSuggested && (
                      <Tag color="green" className="keel-compact-tag" style={{ marginLeft: 4 }}>
                        推荐
                      </Tag>
                    )}
                  </div>
                  {opt.consequence && (
                    <div
                      style={{
                        fontSize: 11.5,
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

      {isActionableGate && supportsScopeChoice && gate?.outreach ? (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <Tag
            color={
              gate.outreach.status === 'delivered'
                ? 'green'
                : gate.outreach.status === 'unknown_needs_reconcile'
                  ? 'warning'
                  : 'default'
            }
            className="keel-compact-tag"
            data-testid="gate-outreach-badge"
          >
            {gate.outreach.label}
          </Tag>
        </div>
      ) : null}

      {isActionableGate && supportsScopeChoice && (
        <div
          data-testid="decision-scope-controls"
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            padding: '7px 9px',
            borderRadius: 6,
            border: '1px solid var(--keel-border-soft)',
            background: 'var(--keel-surface)',
          }}
        >
          {canPromoteRequest ? (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 6,
                flexWrap: 'wrap',
              }}
            >
              <span style={{ fontSize: 11.5, fontWeight: 600 }}>回答适用范围</span>
              <Segmented
                size="small"
                value={effectiveReplyScope}
                onChange={(v) => setReplyScope(v as 'this_time_only' | 'promote_same_scope')}
                options={[
                  { label: '仅本次（默认）', value: 'this_time_only' },
                  {
                    label: '同范围以后沿用',
                    value: 'promote_same_scope',
                    disabled: !canPromoteSelected,
                  },
                ]}
              />
            </div>
          ) : null}
          {!canPromoteSelected ? (
            <Typography.Text type="secondary" style={{ fontSize: 11 }}>
              {gate.unpromotableReason ??
                '当前所选操作或审批类门禁仅限本次生效，不可转为长期项目决定。'}
            </Typography.Text>
          ) : effectiveReplyScope === 'promote_same_scope' ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {excludeCandidateOptions.length > 0 ? (
                <Radio.Group
                  size="small"
                  value={rulePolarity}
                  onChange={(e) => setRulePolarity(e.target.value as 'select' | 'exclude')}
                >
                  <Radio value="select" style={{ fontSize: 11.5 }}>
                    正向沿用所选项
                  </Radio>
                  <Radio value="exclude" style={{ fontSize: 11.5 }}>
                    记录为排除规则
                  </Radio>
                </Radio.Group>
              ) : null}
              {rulePolarity === 'exclude' && excludeCandidateOptions.length > 0 && (
                <Select
                  size="small"
                  data-testid="decision-exclude-option-select"
                  placeholder="选择要在同范围长期排除的业务选项"
                  value={resolvedExcludedOptionId || undefined}
                  onChange={(val) => setExcludedOptionId(val ?? '')}
                  options={excludeCandidateOptions.map((opt) => ({
                    value: opt.id,
                    label: opt.label ?? opt.text ?? opt.id,
                  }))}
                />
              )}
              <div
                data-testid="decision-scope-preview"
                style={{
                  fontSize: 11,
                  lineHeight: 1.5,
                  color: 'var(--keel-ink-2)',
                  background: 'var(--keel-surface-well)',
                  padding: '6px 8px',
                  borderRadius: 5,
                }}
              >
                {(() => {
                  const excludedOptObj = excludeCandidateOptions.find(
                    (o) => o.id === resolvedExcludedOptionId,
                  )
                  const excludedLabel =
                    excludedOptObj?.label ??
                    excludedOptObj?.text ??
                    (resolvedExcludedOptionId || '未选')
                  const selectedLabel =
                    selectedOptionObj?.label ??
                    selectedOptionObj?.text ??
                    (selectedOption || '未选')
                  return (
                    <>
                      <div>
                        <strong>生效预览（确认前核对）：</strong>
                        {rulePolarity === 'exclude'
                          ? `同范围以后禁止选用「${excludedLabel}」（剩余 ${Math.max(0, gate.options.filter((o) => o.promotable !== false).length - (resolvedExcludedOptionId ? 1 : 0))} 个业务选项${
                              gate.options.filter((o) => o.promotable !== false).length > 2
                                ? '，存在多个剩余选项时不会擅自推定唯一答案'
                                : ''
                            }）`
                          : `同范围以后自动采用「${selectedLabel}」`}
                      </div>
                      <div>
                        范围：{gate.decisionKey ?? '—'} · 类型：
                        {gate.decisionKindLabel ?? decisionKindLabel(gate.decisionKind)} · 动作：
                        {gate.actionCategoryLabel ?? actionCategoryLabel(gate.actionCategory)}
                      </div>
                      <div>
                        环境：
                        {gate.impact?.environmentLabel ??
                          environmentLabel(gate.impact?.environment)}{' '}
                        · 可逆性：
                        {gate.impact?.reversibilityLabel ??
                          reversibilityLabel(gate.impact?.reversibility)}{' '}
                        · 涉及资源：{gate.impact?.affectedResources.join(', ') || '无'}
                      </div>
                    </>
                  )
                })()}
              </div>
            </div>
          ) : null}
        </div>
      )}

      {partialPromoteAlert}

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
                  if (isDestructiveGate) setSubmitConfirmOpen(true)
                  else void handleSubmitGate()
                }
              }}
              disabled={busy}
              placeholder={
                gate.kind === 'managed_pr_decision' && selectedOption === 'rework'
                  ? `输入修改意见（必填，${submitShortcut} 发送）…`
                  : reasonRequired
                    ? `填写理由（必填，${submitShortcut} ${isDestructiveGate ? '确认' : '发送'}）…`
                    : effectiveReplyScope === 'promote_same_scope'
                      ? `填写规则说明（将记入项目决定，可选，${submitShortcut} ${isDestructiveGate ? '确认' : '发送'}）…`
                      : `填写补充说明（可选，${submitShortcut} ${isDestructiveGate ? '确认' : '发送'}）…`
              }
            />
            {isDestructiveGate ? (
              <Popconfirm
                open={submitConfirmOpen}
                onOpenChange={setSubmitConfirmOpen}
                title={destructiveConfirmCopy.title}
                description={destructiveConfirmCopy.description}
                okText={destructiveConfirmCopy.okText}
                cancelText="取消"
                okButtonProps={{ danger: true, loading: pendingAction === 'submit' }}
                placement="topRight"
                onConfirm={() => {
                  setSubmitConfirmOpen(false)
                  void handleSubmitGate()
                }}
              >
                {sendButton}
              </Popconfirm>
            ) : (
              sendButton
            )}
          </div>
          {disabledHintText && (
            <div
              style={{
                fontSize: 11.5,
                color: missingRequiredReason ? 'var(--keel-red-ink)' : 'var(--keel-ink-3)',
              }}
            >
              {disabledHintText}
            </div>
          )}
          {remainingNeedsCount > 0 && (
            <Checkbox
              checked={autoAdvance}
              onChange={(e) => {
                const next = e.target.checked
                setAutoAdvance(next)
                try {
                  window.localStorage.setItem('keel-auto-advance', next ? '1' : '0')
                } catch {
                  // 忽略隐私模式存储限制
                }
              }}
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
          closable={actionMsg.kind !== 'success'}
          onClose={() => setActionMsg(null)}
        />
      ) : null}
    </>
  )

  return (
    <aside className="keel-col-right" aria-label="当前步骤与对话">
      {/* 1. 顶部固定控制与状态脉搏头 */}
      <div className="keel-inspector-header">
        <div className="keel-inspector-title-row">
          <h2 className="keel-right-title">{inspector.headerTitle}</h2>
          <Space size={4} wrap>
            {model.sourceUrl ? (
              <Button
                size="small"
                icon={<ExportOutlined />}
                href={model.sourceUrl}
                target="_blank"
                rel="noreferrer"
              >
                {model.sourceIssueLabel ? `返回原单 (${model.sourceIssueLabel})` : '返回原单'}
              </Button>
            ) : null}
            {repoId && onOpenDecisionsDrawer ? (
              <Button size="small" onClick={() => onOpenDecisionsDrawer(repoId)}>
                项目决定
              </Button>
            ) : null}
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
                    >
                      取消
                    </Button>
                  </Tooltip>
                </Popconfirm>
              </>
            )}
          </Space>
        </div>

        <div className={`keel-pulse-strip ${pulseTone}`}>
          <div className="keel-pulse-head">
            {pulseIcon}
            <span>{inspector.bannerTitle}</span>
          </div>
          {showDistinctNextTitle && (
            <div style={{ fontWeight: 600, fontSize: 12, color: 'var(--keel-ink)' }}>
              {inspector.nextStep.title}
            </div>
          )}
          {inspector.nextStep.detail && (
            <div className="keel-pulse-detail">{inspector.nextStep.detail}</div>
          )}
          {inspector.liveness &&
            (inspector.liveness.liveness_state === 'anomalous' ||
              inspector.liveness.liveness_state === 'expired_wait') && (
              <div
                className="keel-pulse-detail"
                style={{ fontSize: 11, color: 'var(--keel-muted)', marginTop: 2 }}
              >
                {[
                  `当前负责：${inspector.liveness.owner_label ?? humanizeLivenessOwner(inspector.liveness.owner)}`,
                  inspector.liveness.waiting_reason_label ??
                    humanizeLivenessReason(inspector.liveness.waiting_reason),
                  inspector.liveness.last_meaningful_progress_at
                    ? `最近进展：${fmtClock(inspector.liveness.last_meaningful_progress_at)}`
                    : null,
                  inspector.liveness.deadline_at
                    ? `期限：${fmtClock(inspector.liveness.deadline_at)}`
                    : null,
                  (() => {
                    const actionLabel =
                      inspector.liveness.next_action_label ??
                      humanizeLivenessAction(inspector.liveness.next_eligible_action)
                    if (!actionLabel || actionLabel === '无需操作') return null
                    return `建议动作：${actionLabel}${inspector.liveness.next_eligible_at ? ` (${fmtClock(inspector.liveness.next_eligible_at)})` : ''}`
                  })(),
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </div>
            )}
          {hasNextStepActions && (
            <Space size={6} wrap style={{ marginTop: 2 }}>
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
                  style={{ paddingInline: 2, height: 'auto' }}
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
        </div>

        {actionMsg && actionMsg.area !== 'gate' ? (
          <Alert
            type={actionMsg.kind}
            title={actionMsg.text}
            showIcon
            closable={actionMsg.kind !== 'success'}
            onClose={() => setActionMsg(null)}
          />
        ) : null}
      </div>

      {/* 2. 中部可滚动证据与遥测槽 */}
      <div className="keel-inspector-body">
        {!dockGate && partialPromoteAlert ? partialPromoteAlert : null}
        {(gate === null || gate.kind === 'managed_override') &&
        inspector.latestResolutionSummary ? (
          <Card
            size="small"
            data-testid="latest-resolution-conclusion"
            title={
              <Space size={6}>
                <Tag color="green" className="keel-compact-tag">
                  {inspector.latestResolutionSummary.conclusionLabel}
                </Tag>
                <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                  第 {inspector.latestResolutionSummary.revision} 版
                </Typography.Text>
              </Space>
            }
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
              {inspector.latestResolutionSummary.chosenOptionText ? (
                <div>
                  <strong>裁决选择：</strong>
                  <span>{inspector.latestResolutionSummary.chosenOptionText}</span>
                </div>
              ) : null}
              <div>
                <strong>执行结果：</strong>
                <span>{inspector.latestResolutionSummary.downstreamStatusText}</span>
              </div>
              <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                决策方：{inspector.latestResolutionSummary.actorLabel} ·{' '}
                {fmtClock(inspector.latestResolutionSummary.resolvedAt)}
              </Typography.Text>
              <Space size={6} wrap style={{ marginTop: 2 }}>
                {model.sourceUrl ? (
                  <Button
                    size="small"
                    icon={<ExportOutlined />}
                    href={model.sourceUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {model.sourceIssueLabel ? `返回原单 (${model.sourceIssueLabel})` : '返回原单'}
                  </Button>
                ) : null}
                {repoId && onOpenDecisionsDrawer ? (
                  <Button size="small" onClick={() => onOpenDecisionsDrawer(repoId)}>
                    查看项目决定
                  </Button>
                ) : null}
              </Space>
            </div>
          </Card>
        ) : null}

        {redlineEvidence && (
          <RedlineSpotlightBlock
            evidence={redlineEvidence}
            hasDiff={hasDiffOrArtifacts}
            onOpenDiff={openDiffAtFile}
          />
        )}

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
            {inspector.prGovernance && <PrGovernanceBlock gov={inspector.prGovernance} />}

            {hasOverviewFacts && (
              <div className="keel-facts-ledger">
                <Descriptions
                  size="small"
                  column={1}
                  colon={false}
                  className="keel-kv-descriptions"
                  items={overviewDescItems}
                />
              </div>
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
                        <span style={{ fontSize: 12, color: 'var(--keel-ink-2)' }}>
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

        {effectiveTab === 'dialogue' && (
          <div key="tab-dialogue" className="keel-panel-enter keel-inspector-panel">
            {dialogueThread ?? (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                暂无历史沟通记录，可在下方直接答复或提交裁决。
              </Typography.Text>
            )}
          </div>
        )}

        {effectiveTab === 'diff' && (
          <div
            key="tab-diff"
            className="keel-panel-enter"
            style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
          >
            {gate !== null && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  padding: '6px 10px',
                  borderRadius: 6,
                  background: 'var(--keel-surface-well)',
                  border: '1px solid var(--keel-border-soft)',
                  fontSize: 12,
                }}
              >
                <span>审阅完成后可返回拍板台提交决定</span>
                <Button size="small" type="primary" onClick={() => setTab('summary')}>
                  返回拍板
                </Button>
              </div>
            )}
            {model.diffPatches.map((d) => {
              const parsed = parseUnifiedDiff(d.patch)
              return (
                <div key={d.label} className="keel-diff-panel">
                  <div className="keel-diff-panel-head">
                    {d.label}（{parsed.length} 个文件）
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column' }}>
                    {parsed.map((file) => {
                      const fileKey = `${d.label}:${file.file}`
                      const isExpanded = expandedDiffFiles.has(fileKey)
                      const totalLines = file.lines.length
                      const visibleLines = isExpanded
                        ? file.lines
                        : file.lines.slice(0, DIFF_PREVIEW_LINES)
                      const hitRedline = redlineFileSet.has(file.file)
                      return (
                        <div
                          key={file.file}
                          data-diff-file={file.file}
                          className={
                            focusedDiffFile === file.file ? 'keel-highlight-pulse' : undefined
                          }
                          style={{ borderTop: '1px solid var(--keel-border-soft)' }}
                        >
                          <div className="keel-diff-file-head">
                            <span style={{ fontWeight: 600, wordBreak: 'break-all' }}>
                              {file.file}
                            </span>
                            {hitRedline && (
                              <Tag color="error" className="keel-compact-tag">
                                红线文件
                              </Tag>
                            )}
                            <span
                              className="keel-signal-pill done tabular"
                              style={{ fontSize: 10 }}
                            >
                              +{file.added}
                            </span>
                            <span
                              className="keel-signal-pill failed tabular"
                              style={{ fontSize: 10 }}
                            >
                              -{file.removed}
                            </span>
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
                            <div style={{ padding: '4px 8px' }}>
                              <Button
                                size="small"
                                type="link"
                                style={{ padding: 0, height: 'auto', fontSize: 11.5 }}
                                onClick={() => toggleDiffFileExpand(fileKey)}
                              >
                                {isExpanded
                                  ? `收起至前 ${DIFF_PREVIEW_LINES} 行`
                                  : `展开完整变更（共 ${totalLines} 行）`}
                              </Button>
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                </div>
              )
            })}
          </div>
        )}

        {!dockGate && effectiveTab === 'summary' && hasDialogue && (
          <section className="keel-pr-gov-block" aria-label={inspector.dialogueTitle}>
            {dialogueContent}
          </section>
        )}

        <Collapse
          ghost
          size="small"
          items={[
            {
              key: 'logs',
              label: <span style={{ fontWeight: 600, fontSize: 12 }}>技术详情与命令行</span>,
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
                      onClick={() => void copy('cli-status', inspectCommand)}
                    >
                      {copiedKey === 'cli-status'
                        ? '已复制状态命令'
                        : failedKey === 'cli-status'
                          ? '复制失败'
                          : '复制状态命令'}
                    </Button>
                    <Button
                      size="small"
                      icon={
                        copiedKey === 'logs-json' ? (
                          <CheckOutlined className="keel-check-pop" />
                        ) : (
                          <CopyOutlined />
                        )
                      }
                      onClick={() =>
                        void copy('logs-json', JSON.stringify(inspector.logsPayload, null, 2))
                      }
                    >
                      {copiedKey === 'logs-json'
                        ? '已复制技术 JSON'
                        : failedKey === 'logs-json'
                          ? '复制失败'
                          : '复制技术 JSON'}
                    </Button>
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
                    {inspectCommand}
                  </div>
                  <pre className="keel-tech-raw" style={{ maxHeight: 240 }}>
                    {JSON.stringify(inspector.logsPayload, null, 2)}
                  </pre>
                </div>
              ),
            },
          ]}
        />
      </div>

      {/* 3. 底部锚定人工拍板裁决台 */}
      {dockGate && (
        <section className={dockClass} aria-label={inspector.dialogueTitle}>
          {dialogueContent}
        </section>
      )}
    </aside>
  )
}
