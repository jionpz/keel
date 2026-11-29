import {
  CheckCircleFilled,
  CloseCircleFilled,
  CompassOutlined,
  PauseCircleOutlined,
} from '@ant-design/icons'
import { Empty, Segmented, Tag } from 'antd'
import { useEffect, useMemo, useState } from 'react'
import type { TimelineEntry, WorkspaceDetailModel } from '../utils/detailViewModel.js'
import { groupTimelineByDay } from '../utils/detailViewModel.js'
import { fmtClock } from '../utils/format.js'
import {
  groupTimelineByStage,
  type TimelineStageGroup,
  type TimelineStageTone,
} from '../utils/timelineGroups.js'
import { ActorIcon, TimelineEventCard } from './TimelineEventCard.js'

interface CenterTimelineProps {
  readonly model: WorkspaceDetailModel
}

type TimelineMode = 'stages' | 'events' | 'tools'

function stageActorKind(stage: string): TimelineEntry['actorKind'] {
  if (stage === 'execute') return 'dev'
  if (stage === 'verify') return 'verify'
  if (stage === 'review') return 'review'
  if (stage === 'land') return 'dev'
  return 'system'
}

function stageDayLabel(iso: string): string {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return '—'
  return new Date(ms).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' })
}

function stageRangeLabel(firstIso: string, lastIso: string): string {
  const first = Date.parse(firstIso)
  const last = Date.parse(lastIso)
  if (!Number.isFinite(first) || !Number.isFinite(last)) return '—'
  const firstDate = new Date(first)
  const lastDate = new Date(last)
  if (firstDate.toDateString() === lastDate.toDateString()) {
    return `${fmtClock(firstIso)} – ${fmtClock(lastIso)}`
  }
  return `${stageDayLabel(firstIso)} ${fmtClock(firstIso)} – ${stageDayLabel(lastIso)} ${fmtClock(lastIso)}`
}

function ToneTag({ tone, label }: { readonly tone: TimelineStageTone; readonly label: string }) {
  return <span className={`keel-stage-status ${tone}`}>{label}</span>
}

function TimelineStageCard({
  group,
  expanded,
  onToggle,
}: {
  readonly group: TimelineStageGroup
  readonly expanded: boolean
  readonly onToggle: () => void
}) {
  const fallback = group.highlights.join(' · ')
  const receipt = group.receipt
  const facts = receipt?.facts ?? []
  return (
    <div className={`keel-stage-card ${group.tone}`}>
      <button type="button" className="keel-stage-head" aria-expanded={expanded} onClick={onToggle}>
        <span className="keel-stage-icon">
          <ActorIcon kind={stageActorKind(group.stage)} />
        </span>
        <span className="keel-stage-main">
          <span className="keel-stage-title-line">
            <span className="keel-stage-title">{group.label}</span>
            <ToneTag tone={group.tone} label={group.statusLabel} />
            <span className="keel-stage-attempts">{group.attemptSummary}</span>
          </span>
          {receipt?.claim ? (
            <span className="keel-stage-claim" title={receipt.claim}>
              <span className="keel-stage-claim-label">执行者说明</span>
              <span>{receipt.claim}</span>
            </span>
          ) : fallback ? (
            <span className="keel-stage-highlights" title={fallback}>
              {fallback}
            </span>
          ) : null}
          {facts.length > 0 ? (
            <span className="keel-stage-facts">
              {facts.map((fact) => (
                <span key={`${fact.label}:${fact.value}`} className="keel-stage-fact">
                  <span className="keel-stage-fact-label">{fact.label}</span>
                  <span className={`keel-stage-fact-value${fact.mono ? ' mono' : ''}`}>
                    {fact.value}
                  </span>
                </span>
              ))}
            </span>
          ) : null}
          {receipt?.next ? <span className="keel-stage-next">下一步 · {receipt.next}</span> : null}
        </span>
        <span className="keel-stage-aside">
          <span className="keel-stage-range">{stageRangeLabel(group.firstIso, group.lastIso)}</span>
          <span className="keel-stage-toggle">{expanded ? '收起' : '展开'}</span>
        </span>
      </button>
      {expanded ? (
        <div className="keel-stage-body">
          {group.entries.map((entry) => (
            <TimelineEventCard key={entry.id} entry={entry} showProgress={false} />
          ))}
        </div>
      ) : null}
    </div>
  )
}

export function CenterTimeline({ model }: CenterTimelineProps) {
  const [mode, setMode] = useState<TimelineMode>('stages')
  const [showProgress, setShowProgress] = useState(false)
  const [expandedStages, setExpandedStages] = useState<ReadonlySet<string>>(new Set())

  const entries = useMemo(() => {
    if (mode === 'tools') return model.timeline.filter((entry) => entry.isToolEvent)
    if (mode === 'events') {
      return showProgress ? model.timeline : model.timeline.filter((entry) => !entry.run)
    }
    return model.timeline.filter((entry) => !entry.run && !entry.isToolEvent)
  }, [model.timeline, mode, showProgress])

  const dayGroups = useMemo(() => groupTimelineByDay(entries), [entries])
  const stageGroups = useMemo(() => groupTimelineByStage(entries), [entries])

  // “查看最近事件”仍要能滚到节点；阶段卡片折叠时，先把最新事件所在阶段展开。
  useEffect(() => {
    const latest = model.inspector.latestEventId
    if (!latest) return
    const entry = model.timeline.find((item) => item.id === latest)
    if (!entry) return
    const group = groupTimelineByStage([entry])[0]
    if (!group) return
    setExpandedStages((previous) =>
      previous.has(group.id) ? previous : new Set([...previous, group.id]),
    )
  }, [model.inspector.latestEventId, model.timeline])

  const toggleStage = (stageId: string) => {
    setExpandedStages((previous) => {
      const next = new Set(previous)
      if (next.has(stageId)) next.delete(stageId)
      else next.add(stageId)
      return next
    })
  }

  const emptyDescription =
    mode === 'tools' ? '暂无工具事件记录' : mode === 'stages' ? '暂无阶段记录' : '暂无动态事件'
  const hint =
    mode === 'stages'
      ? '按阶段折叠：每张卡汇总该阶段的尝试、结果和检查；展开可看每次尝试。想看逐条记录，切到全部事件。'
      : mode === 'tools'
        ? '只显示工具调用；运行摘要和文字消息需要切到全部事件。'
        : '关键事件只保留状态变化和结论；显示进展明细会额外列出运行过程，只有带文字说明时才展开。'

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

      <section className="keel-stepper" aria-label="阶段进度">
        {model.steps.map((step, idx) => (
          <div key={step.key} className="keel-step-item">
            <div className={`keel-step-node ${step.status}`}>
              <span className="keel-step-main">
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
              </span>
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
            value={mode}
            onChange={(value) => setMode(value as TimelineMode)}
            options={[
              { label: '阶段概览', value: 'stages' },
              { label: '全部事件', value: 'events' },
              { label: '仅工具事件', value: 'tools' },
            ]}
          />
          {mode === 'events' ? (
            <Segmented
              size="small"
              value={showProgress ? 'detail' : 'key'}
              onChange={(value) => setShowProgress(value === 'detail')}
              options={[
                { label: '关键事件', value: 'key' },
                { label: '显示进展明细', value: 'detail' },
              ]}
            />
          ) : null}
        </div>
      </div>
      <p className="keel-timeline-hint">{hint}</p>

      {mode === 'stages' ? (
        stageGroups.length === 0 ? (
          <Empty description={emptyDescription} image={Empty.PRESENTED_IMAGE_SIMPLE} />
        ) : (
          <>
            <div className="keel-stage-day">{stageDayLabel(stageGroups[0]?.firstIso ?? '')}</div>
            <div className="keel-stage-list">
              {stageGroups.map((group) => (
                <TimelineStageCard
                  key={group.id}
                  group={group}
                  expanded={expandedStages.has(group.id)}
                  onToggle={() => toggleStage(group.id)}
                />
              ))}
            </div>
          </>
        )
      ) : entries.length === 0 ? (
        <Empty description={emptyDescription} image={Empty.PRESENTED_IMAGE_SIMPLE} />
      ) : (
        <div className="keel-feed">
          {dayGroups.map((day) => (
            <div key={day.key} className="keel-feed-day-group">
              <div className="keel-feed-day">{day.label}</div>
              {day.entries.map((entry) => (
                <TimelineEventCard key={entry.id} entry={entry} showProgress={showProgress} />
              ))}
            </div>
          ))}
        </div>
      )}
    </main>
  )
}
