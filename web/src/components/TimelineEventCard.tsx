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
import { Collapse, Descriptions, Space, Tag } from 'antd'
import type { TimelineEntry } from '../utils/detailViewModel.js'
import { fmtClock } from '../utils/format.js'

export function ActorIcon({ kind }: { readonly kind: TimelineEntry['actorKind'] }) {
  switch (kind) {
    case 'dev':
      return <CodeOutlined style={{ color: 'var(--keel-emerald)' }} />
    case 'verify':
      return <ExperimentOutlined style={{ color: 'var(--keel-emerald)' }} />
    case 'review':
      return <SafetyCertificateOutlined style={{ color: 'var(--keel-emerald)' }} />
    case 'tianwen':
      return <RobotOutlined style={{ color: 'var(--keel-blue)' }} />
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
      {check.passed ? (
        <CheckCircleFilled
          style={{ color: 'var(--keel-emerald)', fontSize: 12, marginTop: 2, flexShrink: 0 }}
        />
      ) : (
        <CloseCircleFilled
          style={{ color: 'var(--keel-red)', fontSize: 12, marginTop: 2, flexShrink: 0 }}
        />
      )}
      <div style={{ minWidth: 0 }}>
        <div
          className="mono"
          style={{ fontSize: 11, fontWeight: 500, wordBreak: 'break-all' }}
          title={check.command}
        >
          {check.command}
        </div>
        {check.detail ? (
          <div style={{ fontSize: 10.5, color: 'var(--keel-ink-3)' }} title={check.detail}>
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
  const run = entry.run
  const failedChecks = entry.checks?.filter((check) => !check.passed) ?? []
  const passedChecks = entry.checks?.filter((check) => check.passed) ?? []

  return (
    <div
      id={`timeline-${entry.id}`}
      className={highlighted ? 'keel-highlight-pulse' : undefined}
      style={{ display: 'flex', flexDirection: 'column', gap: 4 }}
    >
      <Space size={6} wrap style={{ fontSize: 11.5 }}>
        <ActorIcon kind={entry.actorKind} />
        <strong style={{ color: 'var(--keel-ink)' }}>{entry.actorName}</strong>
        <span className="keel-meta-pill">{entry.tagLabel}</span>
        <span className="mono tabular" style={{ fontSize: 10.5, color: 'var(--keel-ink-3)' }}>
          {fmtClock(entry.timeIso)}
        </span>
      </Space>

      <div className="keel-feed-bubble">
        <div style={{ fontWeight: 500 }}>{entry.summary}</div>

        {entry.facts && entry.facts.length > 0 ? (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 5 }}>
            {entry.facts.map((fact) => {
              const toneCls =
                fact.tone === 'success'
                  ? 'done'
                  : fact.tone === 'danger'
                    ? 'failed'
                    : fact.tone === 'warning'
                      ? 'waiting'
                      : ''
              return (
                <span
                  key={`${fact.label}-${fact.value}`}
                  className={
                    toneCls
                      ? `keel-signal-pill ${toneCls}${fact.mono ? ' mono' : ''}`
                      : fact.mono
                        ? 'keel-mono-chip'
                        : 'keel-meta-pill'
                  }
                  title={fact.title ?? fact.value}
                >
                  {fact.label}: {fact.value}
                </span>
              )
            })}
          </div>
        ) : null}

        {entry.checks && entry.checks.length > 0 ? (
          <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 4 }}>
            <Space size={6} style={{ fontSize: 11 }}>
              <span style={{ color: 'var(--keel-ink-3)', fontWeight: 600 }}>本次检查</span>
              <Tag
                color={failedChecks.length > 0 ? 'error' : 'success'}
                className="keel-compact-tag tabular"
              >
                {passedChecks.length}/{entry.checks.length} 通过
              </Tag>
            </Space>
            {failedChecks.length > 0 ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                {failedChecks.map((check) => (
                  <CheckRow check={check} key={`${check.command}-${check.detail ?? ''}`} />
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
                        {passedChecks.map((check) => (
                          <CheckRow check={check} key={`${check.command}-${check.detail ?? ''}`} />
                        ))}
                      </div>
                    ),
                  },
                ]}
              />
            ) : null}
          </div>
        ) : null}

        {entry.findings && entry.findings.length > 0 ? (
          <Collapse
            ghost
            size="small"
            style={{ marginTop: 4 }}
            items={entry.findings.map((finding, index) => ({
              key: `${index}-${finding.slice(0, 32)}`,
              label: (
                <Space size={5} style={{ fontSize: 11.5 }}>
                  <Tag color="warning" className="keel-compact-tag">
                    评审意见 {index + 1}
                  </Tag>
                  <span style={{ color: 'var(--keel-ink-2)' }}>{preview(finding)}</span>
                </Space>
              ),
              children: <div style={{ fontSize: 12, whiteSpace: 'pre-wrap' }}>{finding}</div>,
            }))}
          />
        ) : null}

        {entry.files && entry.files.length > 0 ? (
          <Collapse
            ghost
            size="small"
            style={{ marginTop: 4 }}
            items={[
              {
                key: 'files',
                label: (
                  <span style={{ fontSize: 11.5, color: 'var(--keel-ink-3)' }}>
                    保留的 {entry.files.length} 个改动文件
                  </span>
                ),
                children: (
                  <ul style={{ margin: 0, paddingLeft: 16, fontSize: 11.5 }}>
                    {entry.files.map((file) => (
                      <li key={file} className="mono">
                        {file}
                      </li>
                    ))}
                  </ul>
                ),
              },
            ]}
          />
        ) : null}

        {run ? (
          <div
            style={{ marginTop: 4, fontSize: 11, color: 'var(--keel-ink-3)' }}
            className="tabular"
          >
            运行 {fmtClock(run.firstIso)} – {fmtClock(run.lastIso)}
            {run.attempt !== null ? ` · 第 ${run.attempt} 次尝试` : ''}
            {` · ${run.count} 条进展`}
          </div>
        ) : null}

        {run && showProgress && run.readableMessages.length > 0 ? (
          <div
            style={{
              marginTop: 5,
              paddingTop: 5,
              borderTop: '1px dashed var(--keel-border)',
              display: 'flex',
              flexDirection: 'column',
              gap: 3,
              fontSize: 11.5,
            }}
          >
            {run.readableMessages.map((message) => (
              <div key={message.id} style={{ display: 'flex', gap: 6 }}>
                <span
                  className="mono tabular"
                  style={{ color: 'var(--keel-ink-3)', flexShrink: 0 }}
                >
                  {fmtClock(message.timeIso)}
                </span>
                <span>{message.summary}</span>
              </div>
            ))}
          </div>
        ) : null}

        {run && showProgress && run.readableMessages.length === 0 ? (
          <div style={{ marginTop: 4, fontSize: 11, color: 'var(--keel-ink-3)' }}>
            这 {run.count} 条仅为后台运行心跳，无文字输出，直接看上方阶段结果即可。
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
                  <Descriptions
                    size="small"
                    column={2}
                    items={
                      entry.techFields && entry.techFields.length > 0
                        ? entry.techFields.map((field) => ({
                            key: `${field.label}-${field.value}`,
                            label: field.label,
                            children: (
                              <span
                                className={field.mono ? 'mono' : undefined}
                                title={field.title ?? field.value}
                              >
                                {field.value}
                              </span>
                            ),
                          }))
                        : [
                            {
                              key: 'rawType',
                              label: '事件类型',
                              children: <span className="mono">{entry.rawType}</span>,
                            },
                          ]
                    }
                  />
                  {(entry.techRaw ?? entry.payload) ? (
                    <Collapse
                      ghost
                      size="small"
                      style={{ marginTop: 4 }}
                      items={[
                        {
                          key: 'raw',
                          label: (
                            <span style={{ fontSize: 11, color: 'var(--keel-ink-3)' }}>
                              查看原始 JSON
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
  )
}
