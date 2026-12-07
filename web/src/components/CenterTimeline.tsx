import {
  BranchesOutlined,
  CheckCircleFilled,
  CloseCircleFilled,
  CompassOutlined,
  DownOutlined,
  ExportOutlined,
  PauseCircleOutlined,
} from '@ant-design/icons'
import { Empty, Segmented, Tag } from 'antd'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { TimelineEntry, WorkspaceDetailModel } from '../utils/detailViewModel.js'
import { groupTimelineByDay } from '../utils/detailViewModel.js'
import { fmtClock } from '../utils/format.js'
import { antdTagColor } from '../utils/statusText.js'
import {
  groupTimelineByStage,
  type TimelineStageGroup,
  type TimelineStageTone,
} from '../utils/timelineGroups.js'
import { usePrefersReducedMotion } from '../utils/uiHelpers.js'
import { Disclosure } from './Disclosure.js'
import { MarkdownContent } from './MarkdownContent.js'
import { SmoothCollapse } from './SmoothCollapse.js'
import { TeamChatBox } from './TeamChatBox.js'
import { ActorIcon, TimelineEventCard } from './TimelineEventCard.js'

export interface TimelineFocusRequest {
  readonly eventId: string
  readonly seq: number
}

interface CenterTimelineProps {
  readonly itemId?: string | null
  readonly model: WorkspaceDetailModel
  readonly focusRequest?: TimelineFocusRequest | null
  readonly onFocusConsumed?: (seq: number) => void
  readonly onJumpToTaskId?: (taskId: string) => void
  readonly onActionSuccess?: () => void
}

type TimelineMode = 'stages' | 'events' | 'tools'

const STEP_STATUS_LABELS: Readonly<
  Record<WorkspaceDetailModel['steps'][number]['status'], string>
> = {
  done: '已完成',
  active: '执行中',
  waiting: '等待人工',
  failed: '未通过',
  pending: '待开始',
}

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

function isLongObjectiveContent(
  markdown: string | null | undefined,
  extraBody: string | null | undefined,
): boolean {
  if (extraBody && extraBody.trim().length > 0) return true
  if (!markdown) return false
  const trimmed = markdown.trim()
  if (!trimmed) return false
  const nonEmptyLines = trimmed.split('\n').filter((line) => line.trim().length > 0)
  if (nonEmptyLines.length > 3) return true
  if (/```/.test(trimmed) || /\n\|/.test(trimmed)) return true
  return Array.from(trimmed).length > 140
}

function isLongObjectiveText(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  const nonEmptyLines = trimmed.split('\n').filter((line) => line.trim().length > 0)
  if (nonEmptyLines.length > 3) return true
  return Array.from(trimmed).length > 140
}

function ToneTag({ tone, label }: { readonly tone: TimelineStageTone; readonly label: string }) {
  return <span className={`keel-stage-status ${tone}`}>{label}</span>
}

function TimelineStageCard({
  group,
  expanded,
  highlighted,
  onToggle,
}: {
  readonly group: TimelineStageGroup
  readonly expanded: boolean
  readonly highlighted: boolean
  readonly onToggle: () => void
}) {
  const fallback = group.highlights.join(' · ')
  const receipt = group.receipt
  const facts = receipt?.facts ?? []
  return (
    <div
      id={`stage-card-${group.stage}`}
      className={`keel-stage-card ${group.tone}${highlighted ? ' keel-highlight-pulse' : ''}`}
    >
      <button
        type="button"
        className="keel-stage-head keel-pressable"
        aria-expanded={expanded}
        onClick={onToggle}
      >
        <span className="keel-stage-icon">
          <ActorIcon kind={stageActorKind(group.stage)} />
        </span>
        <span className="keel-stage-main">
          <span className="keel-stage-title-line">
            <span className="keel-stage-title">{group.label}</span>
            <ToneTag tone={group.tone} label={group.statusLabel} />
            <span className="keel-stage-attempts">{group.attemptSummary}</span>
            <span className="keel-stage-aside">
              <span className="keel-stage-range">
                {stageRangeLabel(group.firstIso, group.lastIso)}
              </span>
              <span className="keel-stage-toggle">
                <span>{expanded ? '收起' : '展开'}</span>
                <DownOutlined className={`keel-stage-chevron${expanded ? ' expanded' : ''}`} />
              </span>
            </span>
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
      </button>
      <SmoothCollapse open={expanded}>
        <div className="keel-stage-body">
          {group.entries.map((entry) => (
            <TimelineEventCard key={entry.id} entry={entry} showProgress={false} />
          ))}
        </div>
      </SmoothCollapse>
    </div>
  )
}

export function CenterTimeline({
  itemId = null,
  model,
  focusRequest = null,
  onFocusConsumed,
  onJumpToTaskId,
  onActionSuccess,
}: CenterTimelineProps) {
  const [view, setView] = useState<'chat' | 'logs'>('chat')
  const [mode, setMode] = useState<TimelineMode>('stages')
  const [showProgress, setShowProgress] = useState(false)
  const [expandedStages, setExpandedStages] = useState<ReadonlySet<string>>(new Set())
  const itemScope = `${model.kind}:${model.title}:${model.subtitle}`
  const [objectiveExpanded, setObjectiveExpanded] = useState(false)
  const [prevScope, setPrevScope] = useState(itemScope)
  if (prevScope !== itemScope) {
    setPrevScope(itemScope)
    setObjectiveExpanded(false)
  }
  const [highlightedEventId, setHighlightedEventId] = useState<string | null>(null)
  const [highlightedStageKey, setHighlightedStageKey] = useState<string | null>(null)
  const reducedMotion = usePrefersReducedMotion()
  const pulseTimerRef = useRef<number | null>(null)
  const scrollRafRef = useRef<number | null>(null)
  const lastHandledFocusSeqRef = useRef<number>(0)
  const initializedScopeRef = useRef<string | null>(null)
  const modeRef = useRef<TimelineMode>(mode)
  modeRef.current = mode

  const hasProgressRuns = useMemo(
    () => model.timeline.some((entry) => Boolean(entry.run)),
    [model.timeline],
  )
  const hasToolEvents = useMemo(
    () => model.timeline.some((entry) => entry.isToolEvent),
    [model.timeline],
  )
  const effectiveMode: TimelineMode = mode === 'tools' && !hasToolEvents ? 'stages' : mode

  const entries = useMemo(() => {
    if (effectiveMode === 'tools') return model.timeline.filter((entry) => entry.isToolEvent)
    if (effectiveMode === 'events') {
      return showProgress ? model.timeline : model.timeline.filter((entry) => !entry.run)
    }
    return model.timeline.filter((entry) => !entry.run && !entry.isToolEvent)
  }, [model.timeline, effectiveMode, showProgress])

  const dayGroups = useMemo(() => groupTimelineByDay(entries), [entries])
  const stageGroups = useMemo(
    () => groupTimelineByStage(entries, model.steps),
    [entries, model.steps],
  )
  const availableStageKeys = useMemo(
    () => new Set(stageGroups.map((group) => group.stage)),
    [stageGroups],
  )

  useEffect(() => {
    return () => {
      if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current)
      if (scrollRafRef.current !== null) window.cancelAnimationFrame(scrollRafRef.current)
    }
  }, [])

  useEffect(() => {
    if (initializedScopeRef.current === itemScope) return
    initializedScopeRef.current = itemScope
    const baseEntries = model.timeline.filter((entry) => !entry.run && !entry.isToolEvent)
    const groups = groupTimelineByStage(baseEntries, model.steps)
    const defaults = new Set<string>()
    for (const group of groups) {
      if (group.tone === 'running' || group.tone === 'failed' || group.tone === 'rework') {
        defaults.add(group.id)
      }
    }
    if (defaults.size === 0 && model.inspector.latestEventId) {
      const latestEntry = model.timeline.find((item) => item.id === model.inspector.latestEventId)
      const latestGroup = latestEntry
        ? groupTimelineByStage([latestEntry], model.steps)[0]
        : undefined
      if (latestGroup) defaults.add(latestGroup.id)
    }
    setExpandedStages(defaults)
  }, [itemScope, model.timeline, model.steps, model.inspector.latestEventId])

  useEffect(() => {
    if (!focusRequest) return
    if (focusRequest.seq <= lastHandledFocusSeqRef.current) return
    const target = model.timeline.find((item) => item.id === focusRequest.eventId)
    if (!target) return
    lastHandledFocusSeqRef.current = focusRequest.seq
    setView('logs')

    if (target.run || target.isToolEvent) {
      setMode('events')
      if (target.run) setShowProgress(true)
    } else if (modeRef.current === 'stages') {
      const group = groupTimelineByStage([target])[0]
      if (group) {
        setExpandedStages((prev) => (prev.has(group.id) ? prev : new Set([...prev, group.id])))
      }
    }

    setHighlightedEventId(target.id)
    onFocusConsumed?.(focusRequest.seq)
    if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current)
    pulseTimerRef.current = window.setTimeout(() => {
      setHighlightedEventId(null)
    }, 1050)

    if (scrollRafRef.current !== null) window.cancelAnimationFrame(scrollRafRef.current)
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null
      const el = document.getElementById(`timeline-${target.id}`)
      el?.scrollIntoView?.({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'center' })
    })
  }, [focusRequest, model.timeline, reducedMotion, onFocusConsumed])

  const toggleStage = (stageId: string) => {
    setExpandedStages((previous) => {
      const next = new Set(previous)
      if (next.has(stageId)) next.delete(stageId)
      else next.add(stageId)
      return next
    })
  }

  const allExpanded =
    stageGroups.length > 0 && stageGroups.every((group) => expandedStages.has(group.id))

  const toggleAllStages = () => {
    if (allExpanded) {
      setExpandedStages(new Set())
      return
    }
    setExpandedStages(new Set(stageGroups.map((group) => group.id)))
  }

  const handleStepClick = (stepKey: string) => {
    const stageId = `stage-${stepKey}`
    const alreadyExpanded =
      view === 'logs' && effectiveMode === 'stages' && expandedStages.has(stageId)
    if (alreadyExpanded) {
      setExpandedStages((prev) => {
        const next = new Set(prev)
        next.delete(stageId)
        return next
      })
      return
    }
    setView('logs')
    setMode('stages')
    setExpandedStages((prev) => (prev.has(stageId) ? prev : new Set([...prev, stageId])))
    setHighlightedStageKey(stepKey)
    if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current)
    pulseTimerRef.current = window.setTimeout(() => {
      setHighlightedStageKey(null)
    }, 1050)
    window.requestAnimationFrame(() => {
      const el = document.getElementById(`stage-card-${stepKey}`)
      el?.scrollIntoView?.({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'nearest' })
    })
  }

  const emptyDescription =
    model.kind === 'workflow' && entries.length === 0
      ? '尚未拆分出子任务，计划完成后将在此展示执行进展'
      : effectiveMode === 'tools'
        ? '暂无工具事件记录'
        : effectiveMode === 'stages'
          ? '暂无阶段记录'
          : '暂无动态事件'

  const deliverySteps = model.inspector.prGovernance?.deliverySteps ?? []
  const supplements = model.specSupplements ?? []

  return (
    <main className="keel-col-center">
      <div className="keel-center-header">
        <div className="keel-center-header-main">
          <h1 className="keel-center-title">{model.title}</h1>
          <div className="keel-center-subtitle">
            <span>{model.subtitle}</span>
            {model.sourceUrl ? (
              <>
                <span aria-hidden="true">·</span>
                <a
                  href={model.sourceUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="keel-issue-source-link"
                >
                  查看原 Issue <ExportOutlined />
                </a>
              </>
            ) : null}
          </div>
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
        <Tag color={antdTagColor(model.statusTone)} style={{ margin: 0, fontWeight: 600 }}>
          {model.statusLabel}
        </Tag>
      </div>

      <section className="keel-stepper" aria-label="阶段进度">
        {model.steps.map((step, idx) => {
          const canJump = availableStageKeys.has(step.key)
          const nodeInner = (
            <span className="keel-step-main">
              {step.status === 'done' ? (
                <CheckCircleFilled
                  className="keel-step-check"
                  style={{ color: 'var(--keel-emerald)' }}
                />
              ) : step.status === 'active' ? (
                <span className="keel-step-dot-active" />
              ) : step.status === 'waiting' ? (
                <PauseCircleOutlined style={{ color: 'var(--keel-amber)' }} />
              ) : step.status === 'failed' ? (
                <CloseCircleFilled style={{ color: 'var(--keel-red)' }} />
              ) : (
                <span className="keel-step-dot-pending" />
              )}
              <span className="keel-step-copy">
                <span className="keel-step-label">{step.label}</span>
                <span className={`keel-step-status ${step.status}`}>
                  {STEP_STATUS_LABELS[step.status]}
                </span>
              </span>
            </span>
          )

          return (
            <div key={step.key} className="keel-step-item">
              {canJump ? (
                <button
                  type="button"
                  className={`keel-step-node keel-step-btn keel-pressable-compact ${step.status}`}
                  onClick={() => handleStepClick(step.key)}
                  title={`查看「${step.label}」阶段记录`}
                >
                  {nodeInner}
                </button>
              ) : (
                <div className={`keel-step-node ${step.status}`}>{nodeInner}</div>
              )}
              {idx < model.steps.length - 1 && (
                <span className={`keel-step-line${step.status === 'done' ? ' done' : ''}`} />
              )}
            </div>
          )
        })}
      </section>

      {deliverySteps.length > 0 && (
        <section className="keel-center-delivery-bar" aria-label="远端 PR 与合并流水线">
          <span className="keel-center-delivery-tag">
            <BranchesOutlined /> 远端交付链
          </span>
          {deliverySteps.map((st, idx) => (
            <span key={st.key} className={`keel-center-delivery-node ${st.status}`}>
              <span className={`keel-delivery-dot ${st.status}`} />
              <span>{st.label}</span>
              <span className="keel-center-delivery-state">{STEP_STATUS_LABELS[st.status]}</span>
              {idx < deliverySteps.length - 1 && (
                <span className="keel-delivery-arrow" aria-hidden="true">
                  →
                </span>
              )}
            </span>
          ))}
        </section>
      )}

      {model.objectiveMarkdown ? (
        (() => {
          const isLong = isLongObjectiveContent(model.objectiveMarkdown, model.issueBodyMarkdown)
          const clamped = isLong && !objectiveExpanded
          return (
            <section
              className="keel-objective-card"
              aria-label={model.kind === 'workflow' ? 'Issue 内容' : '目标与验收'}
            >
              <div className="keel-objective-card-head">
                <CompassOutlined style={{ color: 'var(--keel-ink-3)', flex: '0 0 auto' }} />
                <span>{model.kind === 'workflow' ? 'Issue 内容' : '目标与验收'}</span>
                {isLong ? (
                  <button
                    type="button"
                    className="keel-objective-toggle"
                    aria-expanded={objectiveExpanded}
                    onClick={() => setObjectiveExpanded((prev) => !prev)}
                  >
                    {objectiveExpanded ? '收起' : '展开看全部'}
                  </button>
                ) : null}
              </div>
              <div className={`keel-objective-body${clamped ? ' clamped' : ''}`}>
                <MarkdownContent content={model.objectiveMarkdown} />
                {clamped ? <div className="keel-objective-fade" aria-hidden="true" /> : null}
              </div>
              {(!isLong || objectiveExpanded) && model.issueBodyMarkdown ? (
                <Disclosure className="keel-issue-body-disclosure" summary="查看原 Issue 内容">
                  <MarkdownContent content={model.issueBodyMarkdown} />
                </Disclosure>
              ) : null}
              {supplements.length > 0 && (
                <Disclosure
                  className="keel-issue-body-disclosure"
                  summary={`查看可信补充需求记录（${supplements.length} 条）`}
                >
                  <div className="keel-supplement-list">
                    {supplements.map((sup) => (
                      <div key={sup.id} className="keel-supplement-item">
                        <div className="keel-supplement-meta">
                          <strong>@{sup.authorLogin}</strong>
                          <span>{sup.sourceLabel}</span>
                          <Tag style={{ margin: 0, fontSize: 10.5 }}>{sup.phaseLabel}</Tag>
                        </div>
                        <div className="keel-supplement-body">{sup.body}</div>
                      </div>
                    ))}
                  </div>
                </Disclosure>
              )}
            </section>
          )
        })()
      ) : isLongObjectiveText(model.objectiveText) ? (
        <section
          className="keel-objective-card"
          aria-label={model.kind === 'workflow' ? 'Issue 内容' : '目标与验收'}
        >
          <div className="keel-objective-card-head">
            <CompassOutlined style={{ color: 'var(--keel-ink-3)', flex: '0 0 auto' }} />
            <span>{model.kind === 'workflow' ? 'Issue 内容' : '目标与验收'}</span>
            <button
              type="button"
              className="keel-objective-toggle"
              aria-expanded={objectiveExpanded}
              onClick={() => setObjectiveExpanded((prev) => !prev)}
            >
              {objectiveExpanded ? '收起' : '展开看全部'}
            </button>
          </div>
          <div className={`keel-objective-body${!objectiveExpanded ? ' clamped' : ''}`}>
            <div className="keel-objective-plain">{model.objectiveText}</div>
            {!objectiveExpanded ? <div className="keel-objective-fade" aria-hidden="true" /> : null}
          </div>
        </section>
      ) : (
        <div className="keel-objective-line">
          <CompassOutlined style={{ color: 'var(--keel-ink-3)', flex: '0 0 auto' }} />
          <span>{model.objectiveText}</span>
        </div>
      )}

      <div className="keel-timeline-head">
        <h3>团队动态</h3>
        <div className="keel-timeline-controls">
          <Segmented
            size="small"
            value={view}
            onChange={(value) => setView(value as 'chat' | 'logs')}
            options={[
              { label: '群聊', value: 'chat' },
              { label: '排查日志', value: 'logs' },
            ]}
          />
          {view === 'logs' && model.kind !== 'workflow' && (
            <>
              <Segmented
                size="small"
                value={effectiveMode}
                onChange={(value) => setMode(value as TimelineMode)}
                options={[
                  { label: '阶段概览', value: 'stages' },
                  { label: '全部事件', value: 'events' },
                  ...(hasToolEvents ? [{ label: '仅工具事件', value: 'tools' }] : []),
                ]}
              />
              {effectiveMode === 'events' && hasProgressRuns ? (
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
            </>
          )}
        </div>
      </div>

      <div
        key={
          view === 'chat'
            ? `chat-${model.kind}`
            : model.kind === 'workflow'
              ? 'workflow-feed'
              : effectiveMode
        }
        className="keel-panel-enter"
      >
        {view === 'chat' ? (
          <TeamChatBox
            itemId={itemId}
            itemTitle={model.title}
            messages={model.chatMessages}
            gate={model.inspector.gate}
            onJumpToTaskId={onJumpToTaskId}
            onActionSuccess={onActionSuccess}
          />
        ) : model.kind !== 'workflow' && effectiveMode === 'stages' ? (
          stageGroups.length === 0 ? (
            <Empty description={emptyDescription} image={Empty.PRESENTED_IMAGE_SIMPLE} />
          ) : (
            <>
              <div className="keel-stage-bar">
                <div className="keel-stage-day">
                  {stageDayLabel(stageGroups[0]?.firstIso ?? '')}
                </div>
                {stageGroups.length >= 2 ? (
                  <button
                    type="button"
                    className="keel-stage-expand-all keel-pressable-compact"
                    onClick={toggleAllStages}
                  >
                    {allExpanded ? '全部收起' : '全部展开'}
                  </button>
                ) : null}
              </div>
              <div className="keel-stage-list">
                {stageGroups.map((group) => (
                  <TimelineStageCard
                    key={group.id}
                    group={group}
                    expanded={expandedStages.has(group.id)}
                    highlighted={highlightedStageKey === group.stage}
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
                  <TimelineEventCard
                    key={entry.id}
                    entry={entry}
                    showProgress={showProgress}
                    highlighted={highlightedEventId === entry.id}
                  />
                ))}
              </div>
            ))}
          </div>
        )}
      </div>
    </main>
  )
}
