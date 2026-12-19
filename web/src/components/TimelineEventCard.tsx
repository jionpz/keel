import {
  CheckCircleFilled,
  CheckOutlined,
  CloseCircleFilled,
  CodeOutlined,
  ControlOutlined,
  CopyOutlined,
  ExperimentOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
  ToolOutlined,
  UserOutlined,
} from '@ant-design/icons'
import { Button, Collapse, Descriptions, Space, Tag } from 'antd'
import type { TimelineEntry } from '../utils/detailViewModel.js'
import { fmtClock, fmtDurationMs } from '../utils/format.js'
import { useCopyFeedback } from '../utils/uiHelpers.js'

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

function withUniqueKeys<T>(
  items: readonly T[],
  baseKeyOf: (item: T) => string,
): Array<{ readonly item: T; readonly key: string; readonly order: number }> {
  const counts = new Map<string, number>()
  return items.map((item, idx) => {
    const base = baseKeyOf(item)
    const count = (counts.get(base) ?? 0) + 1
    counts.set(base, count)
    return {
      item,
      key: count === 1 ? base : `${base}#${count}`,
      order: idx + 1,
    }
  })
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
  const { copiedKey, failedKey, copy } = useCopyFeedback()
  const run = entry.run
  const failedChecks = entry.checks?.filter((check) => !check.passed) ?? []
  const passedChecks = entry.checks?.filter((check) => check.passed) ?? []
  const runDurationMs = run ? Date.parse(run.lastIso) - Date.parse(run.firstIso) : Number.NaN
  const runDurationText =
    Number.isFinite(runDurationMs) && runDurationMs >= 1000 ? fmtDurationMs(runDurationMs) : null
  const rawPayload = entry.techRaw ?? entry.payload
  const hasTechDetails = Boolean((entry.techFields && entry.techFields.length > 0) || rawPayload)

  const factItems = withUniqueKeys(entry.facts ?? [], (fact) => `${fact.label}-${fact.value}`)
  const failedCheckItems = withUniqueKeys(
    failedChecks,
    (check) => `fail-${check.command}-${check.detail ?? ''}`,
  )
  const passedCheckItems = withUniqueKeys(
    passedChecks,
    (check) => `pass-${check.command}-${check.detail ?? ''}`,
  )
  const findingItems = withUniqueKeys(
    entry.findings ?? [],
    (finding) => `${finding.length}-${finding.slice(0, 48)}`,
  )
  const techFieldItems = withUniqueKeys(
    entry.techFields ?? [],
    (field) => `${field.label}-${field.value}`,
  )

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

        {factItems.length > 0 ? (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 5 }}>
            {factItems.map(({ item: fact, key }) => {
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
                  key={key}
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
            {failedCheckItems.length > 0 ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                {failedCheckItems.map(({ item: check, key }) => (
                  <CheckRow check={check} key={key} />
                ))}
              </div>
            ) : null}
            {passedCheckItems.length > 0 ? (
              <Collapse
                ghost
                size="small"
                items={[
                  {
                    key: 'passed',
                    label: (
                      <span style={{ fontSize: 11.5, color: 'var(--keel-ink-3)' }}>
                        查看 {passedCheckItems.length} 项通过检查
                      </span>
                    ),
                    children: (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                        {passedCheckItems.map(({ item: check, key }) => (
                          <CheckRow check={check} key={key} />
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
          <div style={{ marginTop: 5, display: 'flex', flexDirection: 'column', gap: 4 }}>
            {findingItems.map(({ item: finding, key, order }) => {
              const isShort = !finding.includes('\n') && finding.trim().length <= 110
              if (isShort) {
                return (
                  <div
                    key={key}
                    style={{ display: 'flex', alignItems: 'baseline', gap: 6, fontSize: 12 }}
                  >
                    <Tag color="warning" className="keel-compact-tag" style={{ flexShrink: 0 }}>
                      评审意见 {order}
                    </Tag>
                    <span style={{ color: 'var(--keel-ink-2)' }}>{finding.trim()}</span>
                  </div>
                )
              }
              return (
                <Collapse
                  key={key}
                  ghost
                  size="small"
                  items={[
                    {
                      key: `finding-${key}`,
                      label: (
                        <Space size={5} style={{ fontSize: 11.5 }}>
                          <Tag color="warning" className="keel-compact-tag">
                            评审意见 {order}
                          </Tag>
                          <span style={{ color: 'var(--keel-ink-2)' }}>{preview(finding)}</span>
                        </Space>
                      ),
                      children: (
                        <div style={{ fontSize: 12, whiteSpace: 'pre-wrap' }}>{finding}</div>
                      ),
                    },
                  ]}
                />
              )
            })}
          </div>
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
            {runDurationText ? `（耗时 ${runDurationText}）` : ''}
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

        {hasTechDetails ? (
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
                    {techFieldItems.length > 0 ? (
                      <Descriptions
                        size="small"
                        column={1}
                        className="keel-kv-descriptions"
                        style={{ marginBottom: 4 }}
                        items={techFieldItems.map(({ item: field, key }) => ({
                          key,
                          label: field.label,
                          children: (
                            <span
                              className={field.mono ? 'mono' : undefined}
                              title={field.title ?? field.value}
                            >
                              {field.value}
                            </span>
                          ),
                        }))}
                      />
                    ) : null}
                    {rawPayload ? (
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
                              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                                <div>
                                  <Button
                                    size="small"
                                    type="text"
                                    icon={
                                      copiedKey === entry.id ? (
                                        <CheckOutlined className="keel-check-pop" />
                                      ) : (
                                        <CopyOutlined />
                                      )
                                    }
                                    onClick={() =>
                                      void copy(entry.id, JSON.stringify(rawPayload, null, 2))
                                    }
                                  >
                                    {copiedKey === entry.id
                                      ? '已复制 JSON'
                                      : failedKey === entry.id
                                        ? '复制失败'
                                        : '复制 JSON'}
                                  </Button>
                                </div>
                                <pre className="keel-tech-raw">
                                  {JSON.stringify(rawPayload, null, 2)}
                                </pre>
                              </div>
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
        ) : null}
      </div>
    </div>
  )
}
