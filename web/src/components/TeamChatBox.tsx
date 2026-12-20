import {
  BranchesOutlined,
  CheckCircleFilled,
  CloseCircleFilled,
  CodeOutlined,
  CompassOutlined,
  ControlOutlined,
  ExperimentOutlined,
  ExportOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
  SendOutlined,
  UserOutlined,
} from '@ant-design/icons'
import { Alert, Avatar, Badge, Button, Collapse, Empty, Input, Popconfirm, Space, Tag } from 'antd'
import { useEffect, useState } from 'react'
import { isConflictApiError, isStaleEvidenceApiError } from '../api.js'
import {
  DuplicateDecisionSubmissionError,
  decisionSubmissionKey,
  getGateReasonError,
  resolveDefaultGateOption,
  submitDecisionGateOnce,
  useDecisionSubmission,
} from '../utils/decisionGate.js'
import type { ActiveDecisionGate } from '../utils/detailViewModel.js'
import { fmtClock } from '../utils/format.js'
import type { TeamChatMessage, TeamChatSenderKind } from '../utils/teamChat.js'
import { isMacPlatform } from '../utils/uiHelpers.js'

interface TeamChatBoxProps {
  readonly itemId?: string | null | undefined
  readonly itemTitle: string
  readonly messages: readonly TeamChatMessage[]
  readonly gate?: ActiveDecisionGate | null | undefined
  readonly onJumpToTaskId?: ((taskId: string) => void) | undefined
  readonly onActionSuccess?: (() => void) | undefined
}

function isSafeHttpUrl(url: string | null | undefined): url is string {
  return typeof url === 'string' && /^https?:\/\//i.test(url.trim())
}

function withUniqueKeys<T>(
  items: readonly T[],
  baseKeyOf: (item: T) => string,
): Array<{ readonly item: T; readonly key: string }> {
  const counts = new Map<string, number>()
  return items.map((item) => {
    const base = baseKeyOf(item)
    const count = (counts.get(base) ?? 0) + 1
    counts.set(base, count)
    return {
      item,
      key: count === 1 ? base : `${base}#${count}`,
    }
  })
}

function ChatAvatarIcon({ kind }: { readonly kind: TeamChatSenderKind }) {
  switch (kind) {
    case 'plan':
      return <CompassOutlined />
    case 'dev':
      return <CodeOutlined />
    case 'verify':
      return <ExperimentOutlined />
    case 'review':
      return <SafetyCertificateOutlined />
    case 'tianwen':
      return <RobotOutlined />
    case 'land':
      return <BranchesOutlined />
    case 'human':
      return <UserOutlined />
    default:
      return <ControlOutlined />
  }
}

function avatarColor(kind: TeamChatSenderKind): { bg: string; color: string } {
  if (kind === 'human') return { bg: 'var(--keel-emerald)', color: '#fff' }
  if (kind === 'tianwen') return { bg: 'var(--keel-blue-wash)', color: 'var(--keel-blue-ink)' }
  if (kind === 'dev' || kind === 'verify' || kind === 'review' || kind === 'land') {
    return { bg: 'var(--keel-emerald-wash)', color: 'var(--keel-emerald-ink)' }
  }
  return { bg: 'var(--keel-surface-well)', color: 'var(--keel-ink-2)' }
}

export function TeamChatBox({
  itemId = null,
  itemTitle,
  messages,
  gate = null,
  onJumpToTaskId,
  onActionSuccess,
}: TeamChatBoxProps) {
  const [composerOpen, setComposerOpen] = useState(false)
  const [selectedOption, setSelectedOption] = useState<string>(() => resolveDefaultGateOption(gate))
  const [note, setNote] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [submitConfirmOpen, setSubmitConfirmOpen] = useState(false)
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error' | 'info'
    text: string
  } | null>(null)
  const isMac = isMacPlatform()
  const submitShortcut = isMac ? '⌘↵' : 'Ctrl+Enter'

  // head 变化也必须清空选择：旧 head 上的「批准」不能带到新 head 提交
  const gateKey = `${itemId ?? ''}:${gate?.kind ?? ''}:${gate?.requestId ?? ''}:${gate?.revision ?? ''}:${
    gate?.kind === 'managed_pr_decision'
      ? `${gate.headSha ?? ''}${gate.observedHeadSha ? `:${gate.observedHeadSha}` : ''}`
      : ''
  }`
  const [prevItemId, setPrevItemId] = useState(itemId)
  const [prevRequestId, setPrevRequestId] = useState<string | undefined>(gate?.requestId)
  const [prevGateKey, setPrevGateKey] = useState(gateKey)
  const [awaitingReconfirm, setAwaitingReconfirm] = useState(false)
  if (prevItemId !== itemId) {
    setPrevItemId(itemId)
    setPrevRequestId(gate?.requestId)
    setPrevGateKey(gateKey)
    setAwaitingReconfirm(false)
    setComposerOpen(false)
    setSubmitConfirmOpen(false)
    setSelectedOption(resolveDefaultGateOption(gate))
    setNote('')
    setFeedback(null)
  } else if (prevGateKey !== gateKey) {
    const isSameRequest =
      prevRequestId !== undefined &&
      gate?.requestId !== undefined &&
      prevRequestId === gate.requestId
    setPrevGateKey(gateKey)
    setPrevRequestId(gate?.requestId)
    setSubmitConfirmOpen(false)
    if (isSameRequest && gate !== null) {
      // 同一请求换版或 PR head 变化：清空旧选择且不自动选新推荐，强制人工重新确认，保留草稿
      setSelectedOption('')
      setAwaitingReconfirm(true)
      if (note.trim().length > 0) {
        setFeedback({
          kind: 'info',
          text: '当前决策版本或提交已更新，已保留你的草稿并清空旧选择，请重新选择方案后再发送。',
        })
      } else {
        setComposerOpen(false)
        setNote('')
        setFeedback(null)
      }
    } else {
      // 新决策请求：隔离旧草稿，避免跨问题串台
      setComposerOpen(false)
      setAwaitingReconfirm(false)
      setSelectedOption(resolveDefaultGateOption(gate))
      setNote('')
      setFeedback(null)
    }
  }

  useEffect(() => {
    if (feedback?.kind !== 'success') return undefined
    const timer = window.setTimeout(() => {
      setFeedback((curr) => (curr?.kind === 'success' ? null : curr))
    }, 3200)
    return () => window.clearTimeout(timer)
  }, [feedback])

  useEffect(() => {
    if (!gate || gate.options.length === 0) return
    if (selectedOption && !gate.options.some((opt) => opt.id === selectedOption)) {
      setSelectedOption('')
    }
  }, [gate, selectedOption])

  const canReplyInline =
    Boolean(itemId) &&
    Boolean(onActionSuccess) &&
    gate !== null &&
    (gate.kind === 'managed_decision' || gate.kind === 'managed_pr_decision') &&
    gate.options.length > 0

  const selectedConsequence = gate?.options.find((opt) => opt.id === selectedOption)?.consequence
  const reasonCheck = canReplyInline
    ? getGateReasonError(gate, selectedOption, note)
    : { required: false, error: null }
  // 与右栏共用登记：任一入口在途或已成功，即禁止再次提交
  const sharedSubmission = useDecisionSubmission(decisionSubmissionKey(itemId ?? '', gate))
  const submitDisabled =
    submitting ||
    sharedSubmission !== undefined ||
    !canReplyInline ||
    reasonCheck.error !== null ||
    !selectedOption ||
    (gate?.kind === 'managed_pr_decision' &&
      !(selectedOption === 'adopt_head' ? gate.observedHeadSha : gate.headSha))
  const isDestructive =
    (gate?.kind === 'managed_pr_decision' && selectedOption === 'reject') ||
    gate?.isDestructive === true

  const handleSendReply = async () => {
    if (!itemId || !gate || !onActionSuccess || submitDisabled) return
    setSubmitting(true)
    setFeedback(null)
    try {
      await submitDecisionGateOnce(itemId, gate, selectedOption, note)
      setNote('')
      setComposerOpen(false)
      setFeedback({ kind: 'success', text: '回复已提交，正在同步最新状态…' })
      onActionSuccess()
    } catch (err) {
      if (err instanceof DuplicateDecisionSubmissionError) {
        setFeedback({ kind: 'info', text: '该回复正在提交或已提交，请勿重复发送。' })
        return
      }
      const errText = err instanceof Error ? err.message : '发送失败'
      if (isStaleEvidenceApiError(err)) {
        setFeedback({ kind: 'info', text: `${errText}，正在同步最新代码与检查状态…` })
        onActionSuccess()
      } else if (isConflictApiError(err)) {
        setFeedback({ kind: 'info', text: '该待决已被其他终端处理或版本已更新，正在同步…' })
        onActionSuccess()
      } else {
        setFeedback({ kind: 'error', text: errText })
      }
    } finally {
      setSubmitting(false)
    }
  }

  const sendButton = (
    <Button
      type="primary"
      size="small"
      danger={isDestructive}
      icon={<SendOutlined />}
      disabled={submitDisabled}
      loading={submitting}
      onClick={isDestructive ? undefined : () => void handleSendReply()}
    >
      {gate?.kind === 'managed_pr_decision' && selectedOption === 'reject'
        ? '否决并关闭 PR'
        : gate?.kind === 'managed_pr_decision' && selectedOption === 'adopt_head'
          ? '采纳当前 head'
          : '发送回复'}
    </Button>
  )

  return (
    <div className="keel-activity-stream" role="log" aria-label="Agent 群聊动态">
      {messages.length === 0 ? (
        <Empty
          description="暂无动态消息"
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          styles={{ image: { height: 32, marginBottom: 6 } }}
        />
      ) : (
        <div className="keel-groupchat-stream">
          {messages.map((msg) => {
            const checks = msg.checks ?? []
            const failedChecks = withUniqueKeys(
              checks.filter((c) => !c.passed),
              (check) => `${check.command}-${check.detail ?? ''}`,
            )
            const passedChecks = withUniqueKeys(
              checks.filter((c) => c.passed),
              (check) => `${check.command}-${check.detail ?? ''}`,
            )
            const findingItems = withUniqueKeys(
              msg.findings ?? [],
              (finding) => `${finding.length}-${finding.slice(0, 48)}`,
            )
            const safeHref = isSafeHttpUrl(msg.linkHref) ? msg.linkHref.trim() : null
            const isFoldedRetry = Boolean(msg.badge?.startsWith('连续'))
            const avColors = avatarColor(msg.senderKind)
            return (
              <div
                key={msg.id}
                className={`keel-groupchat-row${msg.isMe ? ' me' : ''}${
                  msg.tone ? ` tone-${msg.tone}` : ''
                }`}
              >
                <Avatar
                  size={24}
                  icon={<ChatAvatarIcon kind={msg.senderKind} />}
                  style={{
                    backgroundColor: avColors.bg,
                    color: avColors.color,
                    border: '1px solid var(--keel-border)',
                    flexShrink: 0,
                    fontSize: 12,
                  }}
                />
                <div className="keel-groupchat-body">
                  <div className="keel-groupchat-meta">
                    <strong className="keel-groupchat-sender">{msg.senderName}</strong>
                    <span className="keel-meta-pill">{msg.stageTag}</span>
                    {msg.badge ? (
                      <span className="keel-mono-chip" style={{ fontSize: 10.5 }}>
                        {msg.badge}
                      </span>
                    ) : null}
                    {msg.isLive && <Badge status="processing" />}
                    <span className="keel-groupchat-time tabular">{fmtClock(msg.timeIso)}</span>
                  </div>
                  <div className="keel-groupchat-bubble">
                    <div>{msg.text}</div>

                    {checks.length > 0 ? (
                      <div className="keel-groupchat-extra">
                        {failedChecks.length > 0 ? (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                            {failedChecks.map(({ item: check, key }) => (
                              <div key={key} className="keel-check-row failed">
                                <CloseCircleFilled
                                  style={{
                                    color: 'var(--keel-red)',
                                    fontSize: 12,
                                    marginTop: 2,
                                    flexShrink: 0,
                                  }}
                                />
                                <div style={{ minWidth: 0 }}>
                                  <div className="mono" style={{ fontSize: 11 }}>
                                    {check.command}
                                  </div>
                                  {check.detail ? (
                                    <div style={{ fontSize: 10.5, color: 'var(--keel-ink-3)' }}>
                                      {check.detail}
                                    </div>
                                  ) : null}
                                </div>
                              </div>
                            ))}
                          </div>
                        ) : null}
                        {passedChecks.length > 0 ? (
                          <Collapse
                            ghost
                            size="small"
                            items={[
                              {
                                key: 'passed',
                                label: (
                                  <span style={{ fontSize: 11.5, color: 'var(--keel-ink-3)' }}>
                                    查看 {passedChecks.length} 项通过检查
                                  </span>
                                ),
                                children: (
                                  <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                                    {passedChecks.map(({ item: check, key }) => (
                                      <div key={key} className="keel-check-row">
                                        <CheckCircleFilled
                                          style={{
                                            color: 'var(--keel-emerald)',
                                            fontSize: 12,
                                            marginTop: 2,
                                            flexShrink: 0,
                                          }}
                                        />
                                        <div className="mono" style={{ fontSize: 11 }}>
                                          {check.command}
                                        </div>
                                      </div>
                                    ))}
                                  </div>
                                ),
                              },
                            ]}
                          />
                        ) : null}
                      </div>
                    ) : null}

                    {findingItems.length > 0 ? (
                      <div className="keel-groupchat-extra">
                        <Collapse
                          ghost
                          size="small"
                          items={[
                            {
                              key: 'findings',
                              label: (
                                <span style={{ fontSize: 11.5, color: 'var(--keel-ink-3)' }}>
                                  查看 {findingItems.length} 条评审意见
                                </span>
                              ),
                              children: (
                                <ul className="keel-groupchat-findings">
                                  {findingItems.map(({ item: finding, key }) => (
                                    <li key={key}>{finding}</li>
                                  ))}
                                </ul>
                              ),
                            },
                          ]}
                        />
                      </div>
                    ) : null}

                    {msg.detailText ? (
                      <div className="keel-groupchat-extra">
                        <Collapse
                          ghost
                          size="small"
                          items={[
                            {
                              key: 'detail',
                              label: (
                                <span style={{ fontSize: 11.5, color: 'var(--keel-ink-3)' }}>
                                  {isFoldedRetry ? '查看各轮重试时间' : '查看分析依据'}
                                </span>
                              ),
                              children: (
                                <div style={{ whiteSpace: 'pre-wrap', fontSize: 12 }}>
                                  {msg.detailText}
                                </div>
                              ),
                            },
                          ]}
                        />
                      </div>
                    ) : null}

                    {(safeHref || (msg.jumpTaskId && onJumpToTaskId)) && (
                      <div className="keel-groupchat-actions">
                        {safeHref ? (
                          <Button
                            size="small"
                            href={safeHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            icon={<ExportOutlined style={{ fontSize: 10 }} />}
                            iconPlacement="end"
                          >
                            {msg.linkLabel ?? '查看详情'}
                          </Button>
                        ) : null}
                        {msg.jumpTaskId && onJumpToTaskId ? (
                          <Button
                            size="small"
                            onClick={() => onJumpToTaskId(msg.jumpTaskId as string)}
                          >
                            {msg.jumpLabel ?? '查看子任务'}
                          </Button>
                        ) : null}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {feedback && (
        <Alert
          type={feedback.kind}
          showIcon
          title={feedback.text}
          closable
          onClose={() => setFeedback(null)}
        />
      )}

      {canReplyInline && gate && (
        <div className="keel-inline-gate-box">
          {(() => {
            const questionInStream = Boolean(
              gate.question && messages.some((m) => m.text === gate.question),
            )
            const noteInStream = Boolean(
              gate.tianwenNote && messages.some((m) => m.text === gate.tianwenNote),
            )
            return (
              <>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    flexWrap: 'wrap',
                  }}
                >
                  <Space size={6} style={{ fontSize: 12 }}>
                    <Tag color="warning" className="keel-compact-tag">
                      待你确认
                    </Tag>
                    <span style={{ fontWeight: 550, color: 'var(--keel-ink)' }}>
                      {questionInStream
                        ? '上方问题需要你拍板，可直接在此选择并回复'
                        : (gate.question ?? '请选择下一步处理方式')}
                    </span>
                  </Space>
                  <Button
                    size="small"
                    type={composerOpen ? 'default' : 'primary'}
                    onClick={() => setComposerOpen((prev) => !prev)}
                  >
                    {composerOpen ? '收起' : '在群聊中回复'}
                  </Button>
                </div>

                {!noteInStream && gate.tianwenNote ? (
                  <div style={{ fontSize: 12, color: 'var(--keel-ink-2)' }}>
                    AI 顾问（天问）建议：{gate.tianwenNote}
                  </div>
                ) : null}

                {gate.scopeGuidance ? (
                  <Alert
                    type={gate.scopeGuidance.tone}
                    showIcon
                    title={gate.scopeGuidance.title}
                    description={gate.scopeGuidance.detail}
                  />
                ) : null}

                {composerOpen && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <Space size={5} wrap>
                      {gate.options.map((opt) => {
                        const active = selectedOption === opt.id
                        const isRec = gate.suggestedOptionId === opt.id
                        return (
                          <Button
                            key={opt.id}
                            size="small"
                            color={active ? 'primary' : 'default'}
                            variant={active ? 'filled' : 'outlined'}
                            aria-pressed={active}
                            onClick={() => {
                              setSelectedOption(opt.id)
                              setAwaitingReconfirm(false)
                            }}
                          >
                            <span>{opt.label ?? opt.text ?? opt.id}</span>
                            {isRec ? (
                              <Tag
                                color="green"
                                className="keel-compact-tag"
                                style={{ marginLeft: 4 }}
                              >
                                推荐
                              </Tag>
                            ) : null}
                          </Button>
                        )
                      })}
                    </Space>
                    {selectedConsequence && <span role="note">{selectedConsequence}</span>}
                    <div style={{ display: 'flex', alignItems: 'flex-end', gap: 6 }}>
                      <Input.TextArea
                        autoSize={{ minRows: 1, maxRows: 3 }}
                        value={note}
                        onChange={(e) => setNote(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing || e.keyCode === 229) return
                          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !submitDisabled) {
                            e.preventDefault()
                            if (isDestructive) setSubmitConfirmOpen(true)
                            else void handleSendReply()
                          }
                        }}
                        disabled={submitting}
                        placeholder={
                          reasonCheck.required
                            ? `填写说明或修改意见（必填，${submitShortcut} ${isDestructive ? '确认' : '发送'}）…`
                            : `补充回复说明（可选，${submitShortcut} ${isDestructive ? '确认' : '发送'}）…`
                        }
                      />
                      {isDestructive ? (
                        <Popconfirm
                          open={submitConfirmOpen}
                          onOpenChange={setSubmitConfirmOpen}
                          title={
                            gate.kind === 'managed_pr_decision' && selectedOption === 'reject'
                              ? `确认否决并关闭 PR「${itemTitle}」？`
                              : `确认提交高影响操作「${itemTitle}」？`
                          }
                          description={
                            gate.kind === 'managed_pr_decision' && selectedOption === 'reject'
                              ? '否决后将关闭对应 PR 并彻底取消任务，无法恢复。'
                              : (gate.impactWarning ??
                                '该操作涉及高影响或不可逆变更，提交前请再次确认。')
                          }
                          okText={
                            gate.kind === 'managed_pr_decision' && selectedOption === 'reject'
                              ? '确认否决'
                              : '确认提交'
                          }
                          cancelText="取消"
                          okButtonProps={{ danger: true, loading: submitting }}
                          placement="topRight"
                          onConfirm={() => {
                            setSubmitConfirmOpen(false)
                            void handleSendReply()
                          }}
                        >
                          {sendButton}
                        </Popconfirm>
                      ) : (
                        sendButton
                      )}
                    </div>
                    {reasonCheck.error ? (
                      <div style={{ fontSize: 11.5, color: 'var(--keel-red-ink)' }}>
                        {reasonCheck.error}
                      </div>
                    ) : !selectedOption && gate.options.length > 0 ? (
                      <div style={{ fontSize: 11.5, color: 'var(--keel-ink-3)' }}>
                        {awaitingReconfirm
                          ? '决策版本或提交已更新，请重新点击上方方案以确认本次执行意图。'
                          : '请先在上方选择一个处理方案。'}
                      </div>
                    ) : null}
                  </div>
                )}
              </>
            )
          })()}
        </div>
      )}
    </div>
  )
}
