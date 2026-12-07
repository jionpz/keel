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
import { Alert, Avatar, Badge, Button, Card, Collapse, Input, Popconfirm, Space, Tag } from 'antd'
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
  return { bg: 'var(--keel-surface-hover)', color: 'var(--keel-ink-2)' }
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
          const avColors = avatarColor(msg.senderKind)
          return (
            <div
              key={msg.id}
              className={`keel-groupchat-row${msg.isMe ? ' me' : ''}${
                msg.tone ? ` tone-${msg.tone}` : ''
              }`}
            >
              {!msg.isMe && (
                <Avatar
                  size={24}
                  icon={<ChatAvatarIcon kind={msg.senderKind} />}
                  style={{
                    backgroundColor: avColors.bg,
                    color: avColors.color,
                    flexShrink: 0,
                    fontSize: 12,
                  }}
                />
              )}
              <div className="keel-groupchat-body">
                <div className="keel-groupchat-meta">
                  <strong className="keel-groupchat-sender">{msg.senderName}</strong>
                  <Tag className="keel-compact-tag">{msg.stageTag}</Tag>
                  {msg.badge ? (
                    <Tag color="blue" className="keel-compact-tag tabular">
                      {msg.badge}
                    </Tag>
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
                              <div className="mono" style={{ fontSize: 11 }}>
                                {check.command}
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
                                <span style={{ fontSize: 11, color: 'var(--keel-ink-3)' }}>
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
                              <span style={{ fontSize: 11, color: 'var(--keel-ink-3)' }}>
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
                              <span style={{ fontSize: 11, color: 'var(--keel-ink-3)' }}>
                                {isFoldedRetry ? '查看各轮重试时间' : '查看分析依据'}
                              </span>
                            ),
                            children: (
                              <div style={{ whiteSpace: 'pre-wrap', fontSize: 11.5 }}>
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
              {msg.isMe && (
                <Avatar
                  size={24}
                  icon={<UserOutlined />}
                  style={{
                    backgroundColor: 'var(--keel-emerald)',
                    color: '#fff',
                    flexShrink: 0,
                    fontSize: 12,
                  }}
                />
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
        />
      )}

      {canReplyInline && gate && (
        <Card
          size="small"
          className="keel-inspector-card"
          style={{
            borderColor: 'var(--keel-amber-border)',
            background: 'var(--keel-amber-wash)',
          }}
        >
          {(() => {
            const questionInStream = Boolean(
              gate.question && messages.some((m) => m.text === gate.question),
            )
            const noteInStream = Boolean(
              gate.tianwenNote && messages.some((m) => m.text === gate.tianwenNote),
            )
            return (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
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
                    <span style={{ fontWeight: 500 }}>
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
                  <div style={{ fontSize: 11.5, color: 'var(--keel-ink-2)' }}>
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
                            onClick={() => setSelectedOption(opt.id)}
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
                    <div style={{ display: 'flex', alignItems: 'flex-end', gap: 6 }}>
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
                    {reasonCheck.error && <Alert type="error" showIcon title={reasonCheck.error} />}
                  </div>
                )}
              </div>
            )
          })()}
        </Card>
      )}
    </div>
  )
}
