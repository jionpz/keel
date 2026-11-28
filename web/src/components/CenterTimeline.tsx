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

function preview(text: string, max = 110): string {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine
}

function CheckRow({ check }: { readonly check: NonNullable<TimelineEntry['checks']>[number] }) {
  return (
    <div className={`keel-check-row${check.passed ? '' : ' failed'}`}>
      <span className="keel-check-icon">
        {check.passed ? (
          <CheckCircleFilled style={{ color: 'var(--keel-emerald)', fontSize: 13 }} />
        ) : (
          <CloseCircleFilled style={{ color: 'var(--keel-red)', fontSize: 13 }} />
        )}
      </span>
      <div style={{ minWidth: 0 }}>
        <div className="keel-check-command" title={check.command}>
          {check.command}
        </div>
        {check.detail ? (
          <div className="keel-check-detail" title={check.detail}>
            {check.detail}
          </div>
        ) : null}
      </div>
    </div>
  )
}

export function CenterTimeline({ model }: CenterTimelineProps) {
  const [filter, setFilter] = useState<'all' | 'tools'>('all')
  const [view, setView] = useState<'key' | 'detail'>('key')

  const entries = useMemo(() => {
    const filtered =
      filter === 'tools' ? model.timeline.filter((e) => e.isToolEvent) : model.timeline
    if (view === 'key' && filter === 'all') return filtered.filter((entry) => !entry.run)
    return filtered
  }, [model.timeline, filter, view])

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
        「关键事件」只保留状态变化和结论；「显示进展明细」额外显示运行过程，只有带文字说明时才展开。仅工具事件只保留工具调用。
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
                const failedChecks = entry.checks?.filter((check) => !check.passed) ?? []
                const passedChecks = entry.checks?.filter((check) => check.passed) ?? []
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
                        <div className="keel-feed-summary">{entry.summary}</div>
                        {entry.facts && entry.facts.length > 0 ? (
                          <div className="keel-feed-facts">
                            {entry.facts.map((fact) => (
                              <div key={`${fact.label}-${fact.value}`} className="keel-feed-fact">
                                <span className="keel-feed-fact-label">{fact.label}</span>
                                <span
                                  className={`keel-feed-fact-value${fact.mono ? ' mono' : ''}${
                                    fact.tone ? ` ${fact.tone}` : ''
                                  }`}
                                  title={fact.title ?? fact.value}
                                >
                                  {fact.value}
                                </span>
                              </div>
                            ))}
                          </div>
                        ) : null}
                        {entry.checks && entry.checks.length > 0 ? (
                          <div className="keel-feed-checks">
                            <div className="keel-check-title">
                              <span>本次检查</span>
                              <span
                                className={`keel-check-count${failedChecks.length > 0 ? ' failed' : ''}`}
                              >
                                {passedChecks.length}/{entry.checks.length} 通过
                              </span>
                            </div>
                            {failedChecks.length > 0 ? (
                              <div className="keel-check-failed-list">
                                {failedChecks.map((check) => (
                                  <CheckRow
                                    check={check}
                                    key={`${check.command}-${check.detail ?? ''}`}
                                  />
                                ))}
                              </div>
                            ) : null}
                            {passedChecks.length > 0 ? (
                              <details className="keel-check-passed">
                                <summary>查看 {passedChecks.length} 项通过检查</summary>
                                {passedChecks.map((check) => (
                                  <CheckRow
                                    check={check}
                                    key={`${check.command}-${check.detail ?? ''}`}
                                  />
                                ))}
                              </details>
                            ) : null}
                          </div>
                        ) : null}
                        {entry.findings && entry.findings.length > 0 ? (
                          <div className="keel-feed-findings">
                            {entry.findings.map((finding, index) => (
                              <details
                                className="keel-finding"
                                key={`${finding.length}-${finding.slice(0, 48)}`}
                              >
                                <summary>
                                  <span className="keel-finding-index">评审意见 {index + 1}</span>
                                  <span className="keel-finding-preview">{preview(finding)}</span>
                                </summary>
                                <div className="keel-finding-full">{finding}</div>
                              </details>
                            ))}
                          </div>
                        ) : null}
                        {entry.files && entry.files.length > 0 ? (
                          <details className="keel-feed-files">
                            <summary>保留的 {entry.files.length} 个改动文件</summary>
                            <ul>
                              {entry.files.map((file) => (
                                <li key={file} className="mono">
                                  {file}
                                </li>
                              ))}
                            </ul>
                          </details>
                        ) : null}
                        {run ? (
                          <div className="keel-run-meta">
                            运行 {fmtClock(run.firstIso)} – {fmtClock(run.lastIso)}
                            {run.attempt !== null ? ` · 第 ${run.attempt} 次尝试` : ''}
                            {` · ${run.count} 条进展`}
                          </div>
                        ) : null}
                        {run && view === 'detail' && run.readableMessages.length > 0 ? (
                          <div className="keel-run-messages">
                            {run.readableMessages.map((message) => (
                              <div key={message.id} className="keel-run-message">
                                <span className="keel-run-message-time">
                                  {fmtClock(message.timeIso)}
                                </span>
                                <span>{message.summary}</span>
                              </div>
                            ))}
                          </div>
                        ) : null}
                        {run && view === 'detail' && run.readableMessages.length === 0 ? (
                          <div className="keel-run-empty">
                            这 {run.count} 条进展都是运行信号，没有可读文字；请看上面的阶段结论。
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
                                  {entry.techFields && entry.techFields.length > 0 ? (
                                    <dl className="keel-tech-grid">
                                      {entry.techFields.map((field) => (
                                        <div
                                          className="keel-tech-item"
                                          key={`${field.label}-${field.value}`}
                                        >
                                          <dt>{field.label}</dt>
                                          <dd
                                            className={field.mono ? 'mono' : undefined}
                                            title={field.title ?? field.value}
                                          >
                                            {field.value}
                                          </dd>
                                        </div>
                                      ))}
                                    </dl>
                                  ) : (
                                    <div className="keel-tech-grid">
                                      <div className="keel-tech-item">
                                        <dt>事件类型</dt>
                                        <dd className="mono">{entry.rawType}</dd>
                                      </div>
                                    </div>
                                  )}
                                  {(entry.techRaw ?? entry.payload) ? (
                                    <Collapse
                                      ghost
                                      size="small"
                                      style={{ marginTop: 4 }}
                                      items={[
                                        {
                                          key: 'raw',
                                          label: (
                                            <span
                                              style={{
                                                fontSize: 11.5,
                                                color: 'var(--keel-ink-3)',
                                              }}
                                            >
                                              查看原始数据
                                            </span>
                                          ),
                                          children: (
                                            <pre className="keel-tech-raw">
                                              {JSON.stringify(
                                                entry.techRaw ?? entry.payload,
                                                null,
                                                2,
                                              )}
                                            </pre>
                                          ),
                                        },
                                      ]}
                                    />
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
