import {
  CheckCircleFilled,
  CloseCircleFilled,
  CodeOutlined,
  CompassOutlined,
  ControlOutlined,
  ExperimentOutlined,
  PauseCircleOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
  ToolOutlined,
  UserOutlined,
} from '@ant-design/icons'
import { Collapse, Empty, Segmented, Tag } from 'antd'
import { useMemo, useState } from 'react'
import type { TimelineEntry, WorkspaceDetailModel } from '../utils/detailViewModel.js'
import { groupTimelineByDay } from '../utils/detailViewModel.js'
import { fmtClock } from '../utils/format.js'

interface CenterTimelineProps {
  readonly model: WorkspaceDetailModel
}

function ActorIcon({ kind }: { readonly kind: TimelineEntry['actorKind'] }) {
  switch (kind) {
    case 'dev':
      return <CodeOutlined style={{ color: 'var(--keel-emerald)' }} />
    case 'verify':
      return <ExperimentOutlined style={{ color: 'var(--keel-emerald)' }} />
    case 'review':
      return <SafetyCertificateOutlined style={{ color: 'var(--keel-emerald)' }} />
    case 'tianwen':
      return <RobotOutlined style={{ color: '#0284c7' }} />
    case 'tool':
      return <ToolOutlined style={{ color: 'var(--keel-ink-3)' }} />
    case 'human':
      return <UserOutlined style={{ color: 'var(--keel-emerald)' }} />
    default:
      return <ControlOutlined style={{ color: 'var(--keel-ink-3)' }} />
  }
}

export function CenterTimeline({ model }: CenterTimelineProps) {
  const [filter, setFilter] = useState<'all' | 'tools'>('all')
  const [view, setView] = useState<'key' | 'detail'>('key')

  const entries = useMemo(() => {
    if (filter === 'tools') return model.timeline.filter((e) => e.isToolEvent)
    return model.timeline
  }, [model.timeline, filter])

  const dayGroups = useMemo(() => groupTimelineByDay(entries), [entries])

  return (
    <main className="keel-col-center">
      <div className="keel-center-header">
        <div>
          <h1 className="keel-center-title">{model.title}</h1>
          <div className="keel-center-subtitle">{model.subtitle}</div>
          <div className="keel-center-statusline">
            {[model.phaseLabel, model.attemptLabel, model.reworkLabel, model.modeLabel]
              .filter((text): text is string => Boolean(text))
              .map((text) => (
                <span key={text} className="keel-center-status-fact">
                  {text}
                </span>
              ))}
          </div>
        </div>
        <Tag
          color={
            model.statusTone === 'done'
              ? 'success'
              : model.statusTone === 'failed'
                ? 'error'
                : model.statusTone === 'waiting'
                  ? 'warning'
                  : model.statusTone === 'running'
                    ? 'green'
                    : 'default'
          }
          style={{ margin: 0, fontWeight: 600 }}
        >
          {model.statusLabel}
        </Tag>
      </div>

      {/* 阶段进度条（对齐样例图：计划 ✓ — 开发 ✓ — [验证 ●] — 评审 ○） */}
      <section className="keel-stepper" aria-label="阶段进度">
        {model.steps.map((step, idx) => (
          <div key={step.key} style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <div className={`keel-step-node ${step.status}`}>
              {step.status === 'done' ? (
                <CheckCircleFilled style={{ color: 'var(--keel-emerald)' }} />
              ) : step.status === 'active' ? (
                <span
                  style={{
                    width: 12,
                    height: 12,
                    borderRadius: '50%',
                    background: 'var(--keel-emerald)',
                    display: 'inline-block',
                  }}
                />
              ) : step.status === 'waiting' ? (
                <PauseCircleOutlined style={{ color: 'var(--keel-amber)' }} />
              ) : step.status === 'failed' ? (
                <CloseCircleFilled style={{ color: 'var(--keel-red)' }} />
              ) : (
                <span
                  style={{
                    width: 12,
                    height: 12,
                    borderRadius: '50%',
                    border: '1.5px solid var(--keel-ink-3)',
                    display: 'inline-block',
                  }}
                />
              )}
              <span>{step.label}</span>
              {step.status === 'done' ? (
                <span style={{ color: 'var(--keel-emerald)', fontSize: 12 }}>✓</span>
              ) : step.status === 'active' ? (
                <span style={{ color: 'var(--keel-emerald)', fontSize: 11 }}>●</span>
              ) : step.status === 'pending' ? (
                <span style={{ color: 'var(--keel-ink-3)', fontSize: 11 }}>○</span>
              ) : null}
            </div>
            {idx < model.steps.length - 1 && (
              <span className={`keel-step-line${step.status === 'done' ? ' done' : ''}`} />
            )}
          </div>
        ))}
      </section>

      <div className="keel-objective-line">
        <CompassOutlined style={{ color: 'var(--keel-ink-3)', flex: '0 0 auto' }} />
        <span>{model.objectiveText}</span>
      </div>

      <div className="keel-timeline-head">
        <h3>团队动态</h3>
        <div className="keel-timeline-controls">
          <Segmented
            size="small"
            value={view}
            onChange={(val) => setView(val as 'key' | 'detail')}
            options={[
              { label: '关键事件', value: 'key' },
              { label: '显示进展明细', value: 'detail' },
            ]}
          />
          <Segmented
            size="small"
            value={filter}
            onChange={(val) => setFilter(val as 'all' | 'tools')}
            options={[
              { label: '全部', value: 'all' },
              { label: '仅工具事件', value: 'tools' },
            ]}
          />
        </div>
      </div>
      <p className="keel-timeline-hint">
        默认只显示关键事件与运行摘要；「显示进展明细」展开运行块内每条心跳。「仅工具事件」保留工具调用和运行摘要，不展开单条心跳。
      </p>

      {entries.length === 0 ? (
        <Empty
          description={filter === 'tools' ? '暂无工具事件记录' : '暂无动态事件'}
          image={Empty.PRESENTED_IMAGE_SIMPLE}
        />
      ) : (
        <div className="keel-feed">
          {dayGroups.map((day) => (
            <div key={day.key} className="keel-feed-day-group">
              <div className="keel-feed-day">{day.label}</div>
              {day.entries.map((entry) => {
                const dotTone =
                  entry.actorKind === 'tianwen' || entry.actorKind === 'review'
                    ? 'emerald'
                    : entry.actorKind === 'human'
                      ? 'emerald'
                      : ''
                const run = entry.run
                return (
                  <div key={entry.id} id={`timeline-${entry.id}`} className="keel-feed-row">
                    <div className="keel-feed-time">{fmtClock(entry.timeIso)}</div>
                    <div className="keel-feed-rail">
                      <span className={`keel-feed-dot ${dotTone}`} />
                    </div>
                    <div className="keel-feed-content">
                      <div className="keel-feed-actor">
                        <ActorIcon kind={entry.actorKind} />
                        <span className="keel-feed-actor-name">{entry.actorName}</span>
                        <span className="keel-feed-tag">{entry.tagLabel}</span>
                      </div>
                      <div className="keel-feed-bubble">
                        <div>{entry.summary}</div>
                        {run ? (
                          <div className="keel-run-meta">
                            运行 {fmtClock(run.firstIso)} – {fmtClock(run.lastIso)}
                            {run.attempt !== null ? ` · 第 ${run.attempt} 次尝试` : ''}
                            {` · ${run.count} 条心跳`}
                          </div>
                        ) : null}
                        {run && view === 'detail' ? (
                          <div className="keel-run-messages">
                            {run.messages.map((message) => (
                              <div key={message.id} className="keel-run-message">
                                <span className="keel-run-message-time">
                                  {fmtClock(message.timeIso)}
                                </span>
                                <span>{message.summary}</span>
                              </div>
                            ))}
                          </div>
                        ) : null}
                        <Collapse
                          ghost
                          size="small"
                          style={{ marginTop: 4 }}
                          items={[
                            {
                              key: 'tech',
                              label: (
                                <span style={{ fontSize: 11.5, color: 'var(--keel-ink-3)' }}>
                                  技术详情
                                </span>
                              ),
                              children: (
                                <div>
                                  <div
                                    className="mono"
                                    style={{ fontSize: 11, color: 'var(--keel-ink-3)' }}
                                  >
                                    事件类型：{entry.rawType}
                                  </div>
                                  {entry.payload && Object.keys(entry.payload).length > 0 ? (
                                    <pre
                                      className="mono"
                                      style={{
                                        margin: '6px 0 0',
                                        fontSize: 11,
                                        whiteSpace: 'pre-wrap',
                                        wordBreak: 'break-all',
                                        color: 'var(--keel-ink-2)',
                                      }}
                                    >
                                      {JSON.stringify(entry.payload, null, 2)}
                                    </pre>
                                  ) : null}
                                </div>
                              ),
                            },
                          ]}
                        />
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          ))}
        </div>
      )}
    </main>
  )
}
