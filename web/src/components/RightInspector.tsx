import {
  BranchesOutlined,
  CheckCircleOutlined,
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
import { Alert, Button, Collapse, Input, message, Segmented, Space, Tag, Tooltip } from 'antd'
import { useState } from 'react'
import { postAction } from '../api.js'
import type { WorkspaceDetailModel } from '../utils/detailViewModel.js'
import { fmtClock, parseUnifiedDiff } from '../utils/format.js'

interface RightInspectorProps {
  readonly itemId: string
  readonly model: WorkspaceDetailModel
  readonly onActionSuccess: () => void
}

export function RightInspector({ itemId, model, onActionSuccess }: RightInspectorProps) {
  const { inspector } = model
  const [tab, setTab] = useState<'summary' | 'dialogue' | 'diff'>('summary')
  const [selectedOption, setSelectedOption] = useState<string>(
    () => inspector.gate?.suggestedOptionId ?? inspector.gate?.options[0]?.id ?? '',
  )
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [actionMsg, setActionMsg] = useState<{ kind: 'success' | 'error'; text: string } | null>(
    null,
  )
  const [showOverride, setShowOverride] = useState(false)

  const copyText = (text: string) => {
    if (!navigator.clipboard) return
    void navigator.clipboard.writeText(text).then(() => {
      void message.success('已复制到剪贴板')
    })
  }

  const handleControl = async (action: 'pause' | 'resume' | 'cancel' | 'takeover') => {
    setBusy(true)
    setActionMsg(null)
    try {
      if (model.kind === 'ticket') {
        const reason =
          action === 'pause' ? '控制台人工暂停' : action === 'cancel' ? '控制台人工取消' : undefined
        await postAction(`/api/tickets/${encodeURIComponent(itemId)}/control`, {
          action,
          ...(reason ? { reason } : {}),
        })
      } else if (model.kind === 'task') {
        await postAction(`/api/tasks/${encodeURIComponent(itemId)}/control`, {
          action,
          expected_mode: inspector.controlMode ?? 'auto',
          ...(inspector.controlMode === 'human' && action === 'resume'
            ? { note: note.trim() || '控制台交还 Agent 继续执行（无阶段完成标记）' }
            : {}),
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
      setBusy(false)
    }
  }

  const handleSubmitGate = async () => {
    const gate = inspector.gate
    if (!gate) return
    setBusy(true)
    setActionMsg(null)
    try {
      if (gate.kind === 'managed_decision' || gate.kind === 'managed_override') {
        if (!gate.requestId || !gate.revision || !selectedOption) {
          throw new Error('请选择一个决策选项')
        }
        const isOverride = gate.kind === 'managed_override'
        if (isOverride && !note.trim()) {
          throw new Error('人工覆盖必须填写理由')
        }
        await postAction(`/api/tickets/${encodeURIComponent(itemId)}/decision`, {
          request_id: gate.requestId,
          revision: gate.revision,
          option_id: selectedOption,
          mode: isOverride ? 'override' : 'answer',
          ...(note.trim() ? { reason: note.trim() } : {}),
        })
      } else if (gate.kind === 'legacy_review') {
        if (!selectedOption) throw new Error('请选择裁决选项')
        if (selectedOption !== 'approve' && !note.trim()) {
          throw new Error('返工或驳回必须填写理由')
        }
        await postAction(`/api/tasks/${encodeURIComponent(itemId)}/decide`, {
          decision: selectedOption,
          ...(note.trim() ? { note: note.trim() } : {}),
        })
      } else if (gate.kind === 'legacy_clarify') {
        if (!note.trim()) throw new Error('请填写补充澄清内容')
        await postAction(`/api/tasks/${encodeURIComponent(itemId)}/answer`, {
          text: note.trim(),
        })
      }
      setNote('')
      setShowOverride(false)
      setActionMsg({ kind: 'success', text: '已提交，正在同步最新状态…' })
      onActionSuccess()
    } catch (err) {
      setActionMsg({
        kind: 'error',
        text: err instanceof Error ? err.message : '提交失败',
      })
    } finally {
      setBusy(false)
    }
  }

  const gate = inspector.gate
  const isActionableGate = gate !== null && (gate.kind !== 'managed_override' || showOverride)

  const submitDisabled =
    busy ||
    !isActionableGate ||
    (gate.kind === 'legacy_clarify' && !note.trim()) ||
    (gate.kind === 'legacy_review' &&
      (!selectedOption || (selectedOption !== 'approve' && !note.trim()))) ||
    (gate.kind === 'managed_override' && (!selectedOption || !note.trim())) ||
    (gate.kind === 'managed_decision' && !selectedOption)

  const hasOverviewFacts =
    Boolean(inspector.workBranch) ||
    Boolean(inspector.costSummary) ||
    (inspector.candidateCommit !== null && inspector.candidateCommit !== '—')

  const segOptions = [
    { label: '概览', value: 'summary' },
    { label: '完整对话', value: 'dialogue' },
    ...(model.diffPatches.length > 0 || model.artifacts.length > 0
      ? [{ label: '产物 / Diff', value: 'diff' }]
      : []),
  ]

  return (
    <aside className="keel-col-right" aria-label="当前步骤与对话">
      <div
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}
      >
        <h2 className="keel-right-title">{inspector.headerTitle}</h2>
        <Space size={4}>
          {inspector.canPause && (
            <Tooltip title="暂停执行">
              <Button
                size="small"
                icon={<PauseCircleOutlined />}
                onClick={() => void handleControl('pause')}
                disabled={busy}
              >
                暂停
              </Button>
            </Tooltip>
          )}
          {inspector.canResume && (
            <Tooltip title="恢复执行">
              <Button
                size="small"
                type="primary"
                icon={<PlayCircleOutlined />}
                onClick={() => void handleControl('resume')}
                disabled={busy}
              >
                恢复
              </Button>
            </Tooltip>
          )}
          {inspector.canCancel && (
            <Tooltip title="取消该 Ticket">
              <Button
                size="small"
                danger
                icon={<StopOutlined />}
                onClick={() => void handleControl('cancel')}
                disabled={busy}
              />
            </Tooltip>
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

      <div className={`keel-next-step ${inspector.nextStep.kind}`}>
        <div className="keel-next-step-title">{inspector.nextStep.title}</div>
        {inspector.nextStep.detail && (
          <div className="keel-next-step-detail">{inspector.nextStep.detail}</div>
        )}
        <div className="keel-next-step-actions">
          {inspector.nextStep.href && (
            <Button
              size="small"
              type="primary"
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
              onClick={() =>
                document
                  .getElementById(`timeline-${inspector.latestEventId}`)
                  ?.scrollIntoView({ behavior: 'smooth', block: 'center' })
              }
            >
              在中栏查看最近事件
            </Button>
          )}
        </div>
      </div>

      <Segmented
        block
        value={tab}
        onChange={(v) => setTab(v as 'summary' | 'dialogue' | 'diff')}
        options={segOptions}
      />

      {tab === 'summary' && (
        <>
          <div className="keel-kv-list">
            {inspector.candidateCommit && inspector.candidateCommit !== '—' && (
              <div className="keel-kv-row">
                <span className="keel-kv-key">
                  <FileTextOutlined /> 候选提交
                </span>
                <button
                  type="button"
                  className="keel-sha-pill"
                  onClick={() => copyText(inspector.candidateCommit ?? '')}
                  title="点击复制"
                >
                  {inspector.candidateCommit}
                </button>
              </div>
            )}
            {inspector.workBranch && (
              <div className="keel-kv-row">
                <span className="keel-kv-key">
                  <BranchesOutlined /> 工作路径/分支
                </span>
                <span className="keel-kv-val mono" title={inspector.workBranch}>
                  {inspector.workBranch}
                </span>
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

          {inspector.stageHeadline ? (
            <div className="keel-stage-headline-box">
              <div className="keel-stage-headline-label">当前阶段摘要</div>
              <div className="keel-stage-headline-text">{inspector.stageHeadline}</div>
            </div>
          ) : null}

          {inspector.summaryText?.trim() ? (
            hasOverviewFacts ? (
              <details className="keel-summary-collapse">
                <summary>执行摘要（原文）</summary>
                <div className="keel-summary-box">{inspector.summaryText}</div>
              </details>
            ) : (
              <div className="keel-summary-box">{inspector.summaryText}</div>
            )
          ) : null}
        </>
      )}

      {tab === 'diff' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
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
          {model.artifacts.length > 0 && (
            <Collapse
              size="small"
              items={model.artifacts.slice(0, 6).map((a) => ({
                key: a.id,
                label: `${a.kind} v${a.version}${a.key ? ` (${a.key})` : ''}`,
                children: (
                  <pre className="mono" style={{ fontSize: 11, margin: 0, whiteSpace: 'pre-wrap' }}>
                    {JSON.stringify(a.body, null, 2)}
                  </pre>
                ),
              }))}
            />
          )}
        </div>
      )}

      {/* 对话与人工决策区（summary 和 dialogue Tab 下均可见，dialogue Tab 展开更多历史） */}
      {tab !== 'diff' && (gate || inspector.dialogueMessages.length > 0) && (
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
                onClick={() => setShowOverride((v) => !v)}
              >
                {showOverride ? '收起覆盖' : '人工覆盖'}
              </Button>
            )}
          </div>

          {inspector.dialogueMessages.length === 0 ? (
            <div style={{ fontSize: 12.5, color: 'var(--keel-ink-3)', padding: '6px 0' }}>
              暂无对话或决策记录。
            </div>
          ) : (
            <div
              className="keel-chat-thread"
              style={tab === 'dialogue' ? { maxHeight: 440 } : undefined}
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

          {isActionableGate && gate.options.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {gate.tianwenNote && (
                <Alert
                  type="info"
                  showIcon
                  title="天问建议"
                  description={gate.tianwenNote}
                  style={{ fontSize: 12 }}
                />
              )}
              {gate.options.map((opt) => {
                const isSel = selectedOption === opt.id
                return (
                  <button
                    key={opt.id}
                    type="button"
                    className={`keel-decision-option${isSel ? ' selected' : ''}`}
                    style={{ textAlign: 'left' }}
                    onClick={() => setSelectedOption(opt.id)}
                  >
                    <div style={{ fontWeight: 600, fontSize: 13 }}>
                      {opt.label ?? opt.text ?? opt.id}
                    </div>
                    {opt.consequence && (
                      <div style={{ fontSize: 11.5, color: 'var(--keel-ink-3)', marginTop: 2 }}>
                        {opt.consequence}
                      </div>
                    )}
                  </button>
                )
              })}
            </div>
          )}

          {actionMsg && (
            <Alert type={actionMsg.kind} title={actionMsg.text} showIcon style={{ fontSize: 12 }} />
          )}

          {isActionableGate && (
            <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end' }}>
              <Input.TextArea
                autoSize={{ minRows: 1, maxRows: 3 }}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                disabled={busy}
                placeholder={
                  gate.kind === 'legacy_clarify'
                    ? '输入补充澄清说明…'
                    : gate.kind === 'managed_override'
                      ? '填写人工覆盖理由（必填）…'
                      : selectedOption === 'approve'
                        ? '填写裁决理由（可选）…'
                        : '填写理由…'
                }
              />
              <Button
                type="primary"
                icon={<SendOutlined />}
                disabled={submitDisabled}
                loading={busy}
                onClick={() => void handleSubmitGate()}
              >
                发送
              </Button>
            </div>
          )}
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
                    icon={<CopyOutlined />}
                    onClick={() => copyText(inspector.cliStatusCmd)}
                  >
                    复制 status 命令
                  </Button>
                  {inspector.cliTimelineCmd && (
                    <Button
                      size="small"
                      icon={<CopyOutlined />}
                      onClick={() => copyText(inspector.cliTimelineCmd ?? '')}
                    >
                      复制 timeline 命令
                    </Button>
                  )}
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
