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
import { Alert, Button, Input, Popconfirm } from 'antd'
import { useEffect, useState } from 'react'
import {
  getGateReasonError,
  resolveDefaultGateOption,
  submitDecisionGate,
} from '../utils/decisionGate.js'
import type { ActiveDecisionGate } from '../utils/detailViewModel.js'
import { fmtClock } from '../utils/format.js'
import type { TeamChatMessage, TeamChatSenderKind } from '../utils/teamChat.js'
import { isMacPlatform } from '../utils/uiHelpers.js'
import { Disclosure } from './Disclosure.js'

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
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; text: string } | null>(null)
  const isMac = isMacPlatform()
  const submitShortcut = isMac ? '⌘↵' : 'Ctrl+Enter'

  const gateKey = `${itemId ?? ''}:${gate?.requestId ?? ''}:${gate?.revision ?? ''}`
  const [prevGateKey, setPrevGateKey] = useState(gateKey)
  if (prevGateKey !== gateKey) {
    setPrevGateKey(gateKey)
    setComposerOpen(false)
    setSelectedOption(resolveDefaultGateOption(gate))
    setNote('')
    setFeedback(null)
  }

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

  const canReplyInline =
    Boolean(itemId) &&
    Boolean(onActionSuccess) &&
    gate !== null &&
    (gate.kind === 'managed_decision' || gate.kind === 'managed_pr_decision') &&
    gate.options.length > 0

  const reasonCheck = canReplyInline
    ? getGateReasonError(gate, selectedOption, note)
    : { required: false, error: null }
  const submitDisabled =
    submitting ||
    !canReplyInline ||
    reasonCheck.error !== null ||
    !selectedOption ||
    (gate?.kind === 'managed_pr_decision' && !gate.headSha)
  const isDestructive = gate?.kind === 'managed_pr_decision' && selectedOption === 'reject'

  const handleSendReply = async () => {
    if (!itemId || !gate || !onActionSuccess) return
    setSubmitting(true)
    setFeedback(null)
    try {
      await submitDecisionGate(itemId, gate, selectedOption, note)
      setNote('')
      setComposerOpen(false)
      setFeedback({ kind: 'success', text: '回复已发送，正在推进流程…' })
      onActionSuccess()
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : '发送失败',
      })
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
      发送回复
    </Button>
  )

  return (
    <div className="keel-groupchat" role="log" aria-label="Agent 群聊动态">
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
          return (
            <div
              key={msg.id}
              className={`keel-groupchat-row${msg.isMe ? ' me' : ''}${
                msg.tone ? ` tone-${msg.tone}` : ''
              }`}
            >
              {!msg.isMe && (
                <div className={`keel-chat-avatar ${msg.senderKind}`} aria-hidden="true">
                  <ChatAvatarIcon kind={msg.senderKind} />
                </div>
              )}
              <div className="keel-groupchat-body">
                <div className="keel-groupchat-meta">
                  <strong className="keel-groupchat-sender">{msg.senderName}</strong>
                  <span className="keel-groupchat-tag">{msg.stageTag}</span>
                  {msg.badge ? (
                    <span className="keel-groupchat-fold-badge tabular">{msg.badge}</span>
                  ) : null}
                  {msg.isLive && <span className="keel-status-dot running" aria-hidden="true" />}
                  <span className="keel-groupchat-time tabular">{fmtClock(msg.timeIso)}</span>
                </div>
                <div className="keel-groupchat-bubble">
                  <div className="keel-groupchat-text">{msg.text}</div>

                  {checks.length > 0 ? (
                    <div className="keel-groupchat-extra">
                      {failedChecks.length > 0 ? (
                        <div className="keel-check-failed-list">
                          {failedChecks.map(({ item: check, key }) => (
                            <div key={key} className="keel-check-row failed">
                              <CloseCircleFilled
                                style={{ color: 'var(--keel-red)', fontSize: 12, marginTop: 2 }}
                              />
                              <div className="keel-check-command">{check.command}</div>
                            </div>
                          ))}
                        </div>
                      ) : null}
                      {passedChecks.length > 0 ? (
                        <Disclosure
                          className="keel-check-passed"
                          summary={`查看 ${passedChecks.length} 项通过检查`}
                        >
                          {passedChecks.map(({ item: check, key }) => (
                            <div key={key} className="keel-check-row">
                              <CheckCircleFilled
                                style={{ color: 'var(--keel-emerald)', fontSize: 12, marginTop: 2 }}
                              />
                              <div className="keel-check-command">{check.command}</div>
                            </div>
                          ))}
                        </Disclosure>
                      ) : null}
                    </div>
                  ) : null}

                  {findingItems.length > 0 ? (
                    <Disclosure
                      className="keel-groupchat-extra keel-check-passed"
                      summary={`查看 ${findingItems.length} 条评审意见`}
                    >
                      <ul className="keel-groupchat-findings">
                        {findingItems.map(({ item: finding, key }) => (
                          <li key={key}>{finding}</li>
                        ))}
                      </ul>
                    </Disclosure>
                  ) : null}

                  {msg.detailText ? (
                    <Disclosure
                      className="keel-groupchat-extra keel-check-passed"
                      summary={isFoldedRetry ? '查看合并重试轮次时间' : '查看分析依据'}
                    >
                      <div style={{ whiteSpace: 'pre-wrap', fontSize: 12 }}>{msg.detailText}</div>
                    </Disclosure>
                  ) : null}

                  {(safeHref || (msg.jumpTaskId && onJumpToTaskId)) && (
                    <div className="keel-groupchat-actions">
                      {safeHref ? (
                        <a
                          href={safeHref}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="keel-groupchat-pill"
                        >
                          <span>{msg.linkLabel ?? '查看详情'}</span>
                          <ExportOutlined style={{ fontSize: 10 }} />
                        </a>
                      ) : null}
                      {msg.jumpTaskId && onJumpToTaskId ? (
                        <button
                          type="button"
                          className="keel-groupchat-pill keel-pressable-compact"
                          onClick={() => onJumpToTaskId(msg.jumpTaskId as string)}
                        >
                          {msg.jumpLabel ?? '查看子任务'}
                        </button>
                      ) : null}
                    </div>
                  )}
                </div>
              </div>
              {msg.isMe && (
                <div className="keel-chat-avatar human" aria-hidden="true">
                  <UserOutlined />
                </div>
              )}
            </div>
          )
        })}
      </div>

      {feedback && (
        <Alert
          type={feedback.kind}
          showIcon
          title={feedback.text}
          closable
          onClose={() => setFeedback(null)}
          style={{ fontSize: 12 }}
        />
      )}

      {canReplyInline && gate && (
        <div className="keel-groupchat-composer">
          {(() => {
            const questionInStream = Boolean(
              gate.question && messages.some((m) => m.text === gate.question),
            )
            const noteInStream = Boolean(
              gate.tianwenNote && messages.some((m) => m.text === gate.tianwenNote),
            )
            return (
              <>
                <div className="keel-groupchat-composer-head">
                  <div className="keel-groupchat-composer-q">
                    <span className="keel-groupchat-composer-badge">待你确认</span>
                    <span>
                      {questionInStream
                        ? '上方问题等待你的裁决，可直接在此选择回复'
                        : (gate.question ?? '请选择下一步处理方式')}
                    </span>
                  </div>
                  <Button
                    size="small"
                    type={composerOpen ? 'default' : 'primary'}
                    onClick={() => setComposerOpen((prev) => !prev)}
                  >
                    {composerOpen ? '收起' : '在群聊中回复'}
                  </Button>
                </div>

                {!noteInStream && gate.tianwenNote ? (
                  <div className="keel-groupchat-composer-hint">天问建议：{gate.tianwenNote}</div>
                ) : null}

                {gate.scopeGuidance ? (
                  <Alert
                    type={gate.scopeGuidance.tone}
                    showIcon
                    title={gate.scopeGuidance.title}
                    description={gate.scopeGuidance.detail}
                    style={{ fontSize: 12 }}
                  />
                ) : null}
              </>
            )
          })()}

          {composerOpen && (
            <div className="keel-groupchat-composer-body">
              <div className="keel-groupchat-composer-options">
                {gate.options.map((opt) => {
                  const active = selectedOption === opt.id
                  const isRec = gate.suggestedOptionId === opt.id
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      className={`keel-groupchat-opt keel-pressable-compact${active ? ' selected' : ''}`}
                      aria-pressed={active}
                      onClick={() => setSelectedOption(opt.id)}
                    >
                      <span>{opt.label ?? opt.text ?? opt.id}</span>
                      {isRec ? <span className="keel-option-recommend">推荐</span> : null}
                    </button>
                  )
                })}
              </div>
              <div className="keel-groupchat-composer-input">
                <Input.TextArea
                  autoSize={{ minRows: 1, maxRows: 3 }}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return
                    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !submitDisabled) {
                      e.preventDefault()
                      if (!isDestructive) void handleSendReply()
                    }
                  }}
                  disabled={submitting}
                  placeholder={
                    reasonCheck.required
                      ? `填写说明或修改意见（必填，${submitShortcut} 发送）…`
                      : `补充回复说明（可选，${submitShortcut} 发送）…`
                  }
                />
                {isDestructive ? (
                  <Popconfirm
                    title={`确认否决并关闭 PR「${itemTitle}」？`}
                    description="否决后将关闭对应 PR 并彻底取消任务，无法恢复。"
                    okText="确认否决"
                    cancelText="取消"
                    okButtonProps={{ danger: true, loading: submitting }}
                    placement="topRight"
                    onConfirm={() => void handleSendReply()}
                  >
                    {sendButton}
                  </Popconfirm>
                ) : (
                  sendButton
                )}
              </div>
              {reasonCheck.error && (
                <div className="keel-groupchat-composer-err">{reasonCheck.error}</div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
