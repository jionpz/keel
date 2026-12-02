import {
  CheckCircleFilled,
  CloseCircleFilled,
  CodeOutlined,
  ControlOutlined,
  ExperimentOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
  ToolOutlined,
  UserOutlined,
} from '@ant-design/icons'
import { Collapse } from 'antd'
import type { TimelineEntry } from '../utils/detailViewModel.js'
import { fmtClock } from '../utils/format.js'
import { Disclosure } from './Disclosure.js'

export function ActorIcon({ kind }: { readonly kind: TimelineEntry['actorKind'] }) {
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

interface TimelineEventCardProps {
  readonly entry: TimelineEntry
  readonly showProgress: boolean
  readonly highlighted?: boolean
}

export function TimelineEventCard({
  entry,
  showProgress,
  highlighted = false,
}: TimelineEventCardProps) {
  const dotTone =
    entry.actorKind === 'tianwen' || entry.actorKind === 'review' || entry.actorKind === 'human'
      ? 'emerald'
      : ''
  const run = entry.run
  const failedChecks = entry.checks?.filter((check) => !check.passed) ?? []
  const passedChecks = entry.checks?.filter((check) => check.passed) ?? []

  return (
    <div
      id={`timeline-${entry.id}`}
      className={`keel-feed-row${highlighted ? ' keel-highlight-pulse' : ''}`}
    >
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
                <span className={`keel-check-count${failedChecks.length > 0 ? ' failed' : ''}`}>
                  {passedChecks.length}/{entry.checks.length} 通过
                </span>
              </div>
              {failedChecks.length > 0 ? (
                <div className="keel-check-failed-list">
                  {failedChecks.map((check) => (
                    <CheckRow check={check} key={`${check.command}-${check.detail ?? ''}`} />
                  ))}
                </div>
              ) : null}
              {passedChecks.length > 0 ? (
                <Disclosure
                  className="keel-check-passed"
                  summary={`查看 ${passedChecks.length} 项通过检查`}
                >
                  {passedChecks.map((check) => (
                    <CheckRow check={check} key={`${check.command}-${check.detail ?? ''}`} />
                  ))}
                </Disclosure>
              ) : null}
            </div>
          ) : null}
          {entry.findings && entry.findings.length > 0 ? (
            <div className="keel-feed-findings">
              {entry.findings.map((finding, index) => (
                <Disclosure
                  className="keel-finding"
                  key={`${finding.length}-${finding.slice(0, 48)}`}
                  summary={
                    <span className="keel-finding-summary-wrap">
                      <span className="keel-finding-index">评审意见 {index + 1}</span>
                      <span className="keel-finding-preview">{preview(finding)}</span>
                    </span>
                  }
                >
                  <div className="keel-finding-full">{finding}</div>
                </Disclosure>
              ))}
            </div>
          ) : null}
          {entry.files && entry.files.length > 0 ? (
            <Disclosure
              className="keel-feed-files"
              summary={`保留的 ${entry.files.length} 个改动文件`}
            >
              <ul>
                {entry.files.map((file) => (
                  <li key={file} className="mono">
                    {file}
                  </li>
                ))}
              </ul>
            </Disclosure>
          ) : null}
          {run ? (
            <div className="keel-run-meta">
              运行 {fmtClock(run.firstIso)} – {fmtClock(run.lastIso)}
              {run.attempt !== null ? ` · 第 ${run.attempt} 次尝试` : ''}
              {` · ${run.count} 条进展`}
            </div>
          ) : null}
          {run && showProgress && run.readableMessages.length > 0 ? (
            <div className="keel-run-messages">
              {run.readableMessages.map((message) => (
                <div key={message.id} className="keel-run-message">
                  <span className="keel-run-message-time">{fmtClock(message.timeIso)}</span>
                  <span>{message.summary}</span>
                </div>
              ))}
            </div>
          ) : null}
          {run && showProgress && run.readableMessages.length === 0 ? (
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
                label: <span style={{ fontSize: 11.5, color: 'var(--keel-ink-3)' }}>技术详情</span>,
                children: (
                  <div>
                    {entry.techFields && entry.techFields.length > 0 ? (
                      <dl className="keel-tech-grid">
                        {entry.techFields.map((field) => (
                          <div className="keel-tech-item" key={`${field.label}-${field.value}`}>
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
                              <span style={{ fontSize: 11.5, color: 'var(--keel-ink-3)' }}>
                                查看原始数据
                              </span>
                            ),
                            children: (
                              <pre className="keel-tech-raw">
                                {JSON.stringify(entry.techRaw ?? entry.payload, null, 2)}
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
}
