import {
  BranchesOutlined,
  CheckOutlined,
  CloseOutlined,
  CompassOutlined,
  ExportOutlined,
  PauseOutlined,
  SyncOutlined,
} from '@ant-design/icons'
import { Button, Card, Collapse, Empty, Segmented, Space, Tag, Timeline, Typography } from 'antd'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { TimelineEntry, WorkspaceDetailModel } from '../utils/detailViewModel.js'
import { groupTimelineByDay } from '../utils/detailViewModel.js'
import { fmtClock } from '../utils/format.js'
import { groupTimelineByStage, type TimelineStageTone } from '../utils/timelineGroups.js'
import { usePrefersReducedMotion } from '../utils/uiHelpers.js'
import { MarkdownContent } from './MarkdownContent.js'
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
  cancelled: '已取消',
  paused: '已暂停',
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

function isLongObjectiveContent(markdown: string | null | undefined): boolean {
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

function stageToneTagColor(tone: TimelineStageTone): string {
  if (tone === 'success') return 'success'
  if (tone === 'running') return 'processing'
  if (tone === 'rework') return 'warning'
  if (tone === 'failed') return 'error'
  return 'default'
}

function renderSpineMarker(status: WorkspaceDetailModel['steps'][number]['status'], idx: number) {
  if (status === 'done') return <CheckOutlined style={{ fontSize: 9 }} />
  if (status === 'active') return <SyncOutlined spin style={{ fontSize: 9 }} />
  if (status === 'cancelled') return <CloseOutlined style={{ fontSize: 9 }} />
  if (status === 'waiting' || status === 'paused') return <PauseOutlined style={{ fontSize: 9 }} />
  if (status === 'failed') return <CloseOutlined style={{ fontSize: 9 }} />
  return <span style={{ fontSize: 9.5, fontFamily: 'var(--keel-mono)' }}>{idx + 1}</span>
}

function buildTimelineItems(
  entries: readonly TimelineEntry[],
  showProgress: boolean,
  highlightedEventId: string | null,
) {
  return entries.map((entry) => {
    const isHighlight = highlightedEventId === entry.id
    const hasFailure =
      entry.facts?.some((f) => f.tone === 'danger') ||
      entry.checks?.some((c) => !c.passed) ||
      entry.rawType === 'ManagedTicketStageFailed'
    const color = hasFailure
      ? 'var(--keel-red)'
      : entry.rawType === 'ManagedTicketStageCompleted' ||
          entry.rawType === 'ManagedTicketCompleted'
        ? 'var(--keel-success)'
        : 'var(--keel-ink-3)'
    return {
      key: entry.id,
      color,
      content: (
        <TimelineEventCard entry={entry} showProgress={showProgress} highlighted={isHighlight} />
      ),
    }
  })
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
  const itemScope = `${model.kind}:${itemId ?? model.title}:${model.subtitle}`
  const [objectiveExpanded, setObjectiveExpanded] = useState(false)
  const [prevScope, setPrevScope] = useState(itemScope)
  if (prevScope !== itemScope) {
    setPrevScope(itemScope)
    setObjectiveExpanded(false)
  }
  const [highlightedEventId, setHighlightedEventId] = useState<string | null>(null)
  const [highlightedStageKey, setHighlightedStageKey] = useState<string | null>(null)
  const reducedMotion = usePrefersReducedMotion()
  const eventPulseTimerRef = useRef<number | null>(null)
  const stagePulseTimerRef = useRef<number | null>(null)
  const scrollRafRef = useRef<number | null>(null)
  const stepScrollRafRef = useRef<number | null>(null)
  const lastHandledFocusSeqRef = useRef<number>(0)
  const initializedScopeRef = useRef<string | null>(null)
  const modeRef = useRef<TimelineMode>(mode)
  modeRef.current = mode

  const hasReadableProgressRuns = useMemo(
    () =>
      model.timeline.some((entry) => Boolean(entry.run && entry.run.readableMessages.length > 0)),
    [model.timeline],
  )
  const hasToolEvents = useMemo(
    () => model.timeline.some((entry) => entry.isToolEvent),
    [model.timeline],
  )
  const effectiveMode: TimelineMode =
    model.kind === 'workflow' ? 'events' : mode === 'tools' && !hasToolEvents ? 'stages' : mode

  const baseStageEntries = useMemo(
    () => model.timeline.filter((entry) => !entry.run && !entry.isToolEvent),
    [model.timeline],
  )
  const allStageGroups = useMemo(
    () => groupTimelineByStage(baseStageEntries, model.steps),
    [baseStageEntries, model.steps],
  )

  const entries = useMemo(() => {
    if (effectiveMode === 'tools') return model.timeline.filter((entry) => entry.isToolEvent)
    if (effectiveMode === 'events') {
      return showProgress
        ? model.timeline.filter(
            (entry) =>
              !entry.run ||
              entry.run.readableMessages.length > 0 ||
              entry.id === highlightedEventId,
          )
        : model.timeline.filter((entry) => !entry.run)
    }
    return baseStageEntries
  }, [model.timeline, baseStageEntries, effectiveMode, showProgress, highlightedEventId])

  const dayGroups = useMemo(() => groupTimelineByDay(entries), [entries])
  const stageGroups = allStageGroups
  const availableStageKeys = useMemo(
    () => new Set(allStageGroups.map((group) => group.stage)),
    [allStageGroups],
  )

  useEffect(() => {
    return () => {
      if (eventPulseTimerRef.current !== null) window.clearTimeout(eventPulseTimerRef.current)
      if (stagePulseTimerRef.current !== null) window.clearTimeout(stagePulseTimerRef.current)
      if (scrollRafRef.current !== null) window.cancelAnimationFrame(scrollRafRef.current)
      if (stepScrollRafRef.current !== null) window.cancelAnimationFrame(stepScrollRafRef.current)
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

    if (target.isToolEvent) {
      setMode('tools')
    } else if (target.run) {
      setMode('events')
      setShowProgress(true)
    } else if (modeRef.current === 'tools') {
      setMode('stages')
      const group = groupTimelineByStage([target])[0]
      if (group) {
        setExpandedStages((prev) => (prev.has(group.id) ? prev : new Set([...prev, group.id])))
      }
    } else if (modeRef.current === 'stages') {
      const group = groupTimelineByStage([target])[0]
      if (group) {
        setExpandedStages((prev) => (prev.has(group.id) ? prev : new Set([...prev, group.id])))
      }
    }

    setHighlightedEventId(target.id)
    onFocusConsumed?.(focusRequest.seq)
    if (eventPulseTimerRef.current !== null) window.clearTimeout(eventPulseTimerRef.current)
    eventPulseTimerRef.current = window.setTimeout(() => {
      setHighlightedEventId(null)
    }, 1050)

    if (scrollRafRef.current !== null) window.cancelAnimationFrame(scrollRafRef.current)
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null
      const el = document.getElementById(`timeline-${target.id}`)
      el?.scrollIntoView?.({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'center' })
    })
  }, [focusRequest, model.timeline, reducedMotion, onFocusConsumed])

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
    if (stagePulseTimerRef.current !== null) window.clearTimeout(stagePulseTimerRef.current)
    stagePulseTimerRef.current = window.setTimeout(() => {
      setHighlightedStageKey(null)
    }, 1050)
    if (stepScrollRafRef.current !== null) window.cancelAnimationFrame(stepScrollRafRef.current)
    stepScrollRafRef.current = window.requestAnimationFrame(() => {
      stepScrollRafRef.current = null
      const el = document.getElementById(`stage-card-${stepKey}`)
      el?.scrollIntoView?.({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'nearest' })
    })
  }

  const emptyDescription =
    model.kind === 'workflow' && entries.length === 0
      ? '尚未拆分出子任务，计划完成后将在此展示执行进展'
      : effectiveMode === 'tools'
        ? '暂无底层操作记录'
        : effectiveMode === 'stages'
          ? '暂无阶段记录'
          : '暂无动态事件'

  const deliverySteps = model.inspector.prGovernance?.deliverySteps ?? []
  const supplements = model.specSupplements ?? []
  const statusFacts = [
    model.phaseLabel,
    model.attemptLabel,
    model.reworkLabel,
    model.modeLabel,
  ].filter((text): text is string => Boolean(text))

  return (
    <main className="keel-col-center">
      <div className="keel-center-inner">
        <header className="keel-center-header">
          <div className="keel-center-header-main">
            <div className="keel-center-meta-row">
              <span className="mono">{model.subtitle}</span>
              {model.sourceUrl ? (
                <>
                  <span aria-hidden="true">·</span>
                  <Typography.Link
                    href={model.sourceUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{ fontSize: 12 }}
                  >
                    查看原 Issue <ExportOutlined style={{ fontSize: 10 }} />
                  </Typography.Link>
                </>
              ) : null}
              {statusFacts.map((fact) => (
                <span key={fact} className="keel-meta-pill">
                  {fact}
                </span>
              ))}
            </div>
            <h1 className="keel-center-title">{model.title}</h1>
          </div>
          <span className={`keel-signal-pill ${model.statusTone}`}>{model.statusLabel}</span>
        </header>

        {/* 龙骨全链路轨：本地阶段与远端 PR 交付门禁物理耦合 */}
        <section
          className="keel-spine-rail"
          aria-label="阶段进度"
          data-testid="keel-pipeline-spine"
        >
          <div className="keel-spine-stages">
            {model.steps.map((step, idx) => {
              const canJump = availableStageKeys.has(step.key)
              return (
                <div key={step.key} className={`keel-spine-node ${step.status}`}>
                  <span className="keel-spine-marker" aria-hidden="true">
                    {renderSpineMarker(step.status, idx)}
                  </span>
                  <span className="keel-spine-title">
                    {canJump ? (
                      <button
                        type="button"
                        className="keel-step-btn"
                        onClick={() => handleStepClick(step.key)}
                        title={`查看「${step.label}」阶段记录`}
                      >
                        {step.label}
                      </button>
                    ) : (
                      <span>{step.label}</span>
                    )}
                  </span>
                  <span className="keel-spine-sub">{STEP_STATUS_LABELS[step.status]}</span>
                </div>
              )
            })}
          </div>

          {deliverySteps.length > 0 && (
            <section className="keel-spine-delivery" aria-label="PR 交付进度">
              <span className="keel-spine-delivery-label">
                <BranchesOutlined style={{ color: 'var(--keel-ink-3)' }} />
                <span>远端交付门禁</span>
              </span>
              <div className="keel-spine-delivery-track">
                {deliverySteps.map((st) => (
                  <span key={st.key} className={`keel-delivery-step ${st.status}`}>
                    <span className="keel-delivery-dot" aria-hidden="true" />
                    <span style={{ fontWeight: 600 }}>{st.label}</span>
                    <span>{STEP_STATUS_LABELS[st.status]}</span>
                  </span>
                ))}
              </div>
            </section>
          )}
        </section>

        {(() => {
          const extraCollapseItems = [
            ...(model.issueBodyMarkdown
              ? [
                  {
                    key: 'issue-body',
                    label: (
                      <span style={{ fontSize: 12, color: 'var(--keel-ink-2)' }}>
                        查看原 Issue 内容
                      </span>
                    ),
                    children: <MarkdownContent content={model.issueBodyMarkdown} />,
                  },
                ]
              : []),
            ...(supplements.length > 0
              ? [
                  {
                    key: 'supplements',
                    label: (
                      <span style={{ fontSize: 12, color: 'var(--keel-ink-2)' }}>
                        需求补充记录（{supplements.length} 条）
                      </span>
                    ),
                    children: (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                        {supplements.map((sup) => (
                          <Card key={sup.id} size="small" className="keel-inspector-card">
                            <Space size={6} style={{ marginBottom: 4, fontSize: 11.5 }}>
                              <strong>@{sup.authorLogin}</strong>
                              <span style={{ color: 'var(--keel-ink-3)' }}>{sup.sourceLabel}</span>
                              <span className="keel-meta-pill">{sup.phaseLabel}</span>
                            </Space>
                            <MarkdownContent content={sup.body} />
                          </Card>
                        ))}
                      </div>
                    ),
                  },
                ]
              : []),
          ]
          if (model.objectiveMarkdown) {
            const isLong = isLongObjectiveContent(model.objectiveMarkdown)
            const clamped = isLong && !objectiveExpanded
            return (
              <section
                className="keel-spec-sheet"
                aria-label={model.kind === 'workflow' ? 'Issue 内容' : '目标与验收'}
              >
                <div className="keel-spec-head">
                  <Space size={6}>
                    <CompassOutlined style={{ color: 'var(--keel-ink-3)' }} />
                    <span>{model.kind === 'workflow' ? 'Issue 内容' : '目标与验收'}</span>
                  </Space>
                  {isLong ? (
                    <Button
                      type="link"
                      size="small"
                      style={{ padding: 0, height: 'auto', fontSize: 12 }}
                      aria-expanded={objectiveExpanded}
                      onClick={() => setObjectiveExpanded((prev) => !prev)}
                    >
                      {objectiveExpanded ? '收起' : '展开看全部'}
                    </Button>
                  ) : null}
                </div>
                <div className={`keel-objective-body${clamped ? ' clamped' : ''}`}>
                  <MarkdownContent content={model.objectiveMarkdown} />
                  {clamped ? <div className="keel-objective-fade" aria-hidden="true" /> : null}
                </div>
                {extraCollapseItems.length > 0 && (
                  <Collapse
                    ghost
                    size="small"
                    style={{ marginTop: 6 }}
                    items={extraCollapseItems}
                  />
                )}
              </section>
            )
          }
          if (isLongObjectiveText(model.objectiveText) || extraCollapseItems.length > 0) {
            const isLong = isLongObjectiveText(model.objectiveText)
            return (
              <section
                className="keel-spec-sheet"
                aria-label={model.kind === 'workflow' ? 'Issue 内容' : '目标与验收'}
              >
                <div className="keel-spec-head">
                  <Space size={6}>
                    <CompassOutlined style={{ color: 'var(--keel-ink-3)' }} />
                    <span>{model.kind === 'workflow' ? 'Issue 内容' : '目标与验收'}</span>
                  </Space>
                  {isLong ? (
                    <Button
                      type="link"
                      size="small"
                      style={{ padding: 0, height: 'auto', fontSize: 12 }}
                      aria-expanded={objectiveExpanded}
                      onClick={() => setObjectiveExpanded((prev) => !prev)}
                    >
                      {objectiveExpanded ? '收起' : '展开看全部'}
                    </Button>
                  ) : null}
                </div>
                <div
                  className={`keel-objective-body${isLong && !objectiveExpanded ? ' clamped' : ''}`}
                >
                  <div
                    style={{ whiteSpace: 'pre-wrap', fontSize: 12.5, color: 'var(--keel-ink-2)' }}
                  >
                    {model.objectiveText}
                  </div>
                  {isLong && !objectiveExpanded ? (
                    <div className="keel-objective-fade" aria-hidden="true" />
                  ) : null}
                </div>
                {extraCollapseItems.length > 0 && (
                  <Collapse
                    ghost
                    size="small"
                    style={{ marginTop: 6 }}
                    items={extraCollapseItems}
                  />
                )}
              </section>
            )
          }
          return (
            <div className="keel-objective-line">
              <CompassOutlined
                style={{ color: 'var(--keel-ink-3)', flex: '0 0 auto', marginTop: 3 }}
              />
              <span>{model.objectiveText}</span>
            </div>
          )
        })()}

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
                    ...(hasToolEvents ? [{ label: '底层操作', value: 'tools' }] : []),
                  ]}
                />
                {effectiveMode === 'events' && hasReadableProgressRuns ? (
                  <Segmented
                    size="small"
                    value={showProgress ? 'detail' : 'key'}
                    onChange={(value) => setShowProgress(value === 'detail')}
                    options={[
                      { label: '关键事件', value: 'key' },
                      { label: '含过程明细', value: 'detail' },
                    ]}
                  />
                ) : null}
              </>
            )}
          </div>
        </div>

        {/* 保持群聊组件常驻挂载，切换「排查日志」再切回时不丢失未发送草稿 */}
        <div
          style={{ display: view === 'chat' ? 'block' : 'none' }}
          className={view === 'chat' ? 'keel-panel-enter' : undefined}
        >
          <TeamChatBox
            itemId={itemId}
            itemTitle={model.title}
            messages={model.chatMessages}
            gate={model.inspector.gate}
            onJumpToTaskId={onJumpToTaskId}
            onActionSuccess={onActionSuccess}
          />
        </div>

        {view === 'logs' && (
          <div
            key={model.kind === 'workflow' ? 'workflow-feed' : effectiveMode}
            className="keel-panel-enter"
          >
            {model.kind !== 'workflow' && effectiveMode === 'stages' ? (
              stageGroups.length === 0 ? (
                <Empty
                  description={emptyDescription}
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  styles={{ image: { height: 34, marginBottom: 6 } }}
                />
              ) : (
                <>
                  <div className="keel-stage-bar">
                    <div className="keel-stage-day">
                      {stageDayLabel(stageGroups[0]?.firstIso ?? '')}
                    </div>
                    {stageGroups.length >= 2 ? (
                      <Button size="small" type="text" onClick={toggleAllStages}>
                        {allExpanded ? '全部收起' : '全部展开'}
                      </Button>
                    ) : null}
                  </div>
                  <Collapse
                    size="small"
                    className="keel-stage-collapse"
                    expandIconPlacement="end"
                    classNames={{ header: 'keel-stage-head' }}
                    activeKey={[...expandedStages]}
                    onChange={(keys) => setExpandedStages(new Set(keys))}
                    items={stageGroups.map((group) => {
                      const fallback = group.highlights.join(' · ')
                      const receipt = group.receipt
                      const facts = receipt?.facts ?? []
                      const highlighted = highlightedStageKey === group.stage
                      return {
                        key: group.id,
                        id: `stage-card-${group.stage}`,
                        className: `keel-stage-tone-${group.tone}${highlighted ? ' keel-highlight-pulse' : ''}`,
                        label: (
                          <div className="keel-stage-head-inner">
                            <div className="keel-stage-title-line">
                              <ActorIcon kind={stageActorKind(group.stage)} />
                              <strong style={{ fontSize: 13 }}>{group.label}</strong>
                              <Tag
                                color={stageToneTagColor(group.tone)}
                                className="keel-compact-tag"
                              >
                                {group.statusLabel}
                              </Tag>
                              <span style={{ fontSize: 11.5, color: 'var(--keel-ink-3)' }}>
                                {group.attemptSummary}
                              </span>
                              <span className="keel-stage-aside tabular">
                                {stageRangeLabel(group.firstIso, group.lastIso)}
                              </span>
                            </div>
                            {receipt?.claim ? (
                              <div
                                style={{ fontSize: 12, color: 'var(--keel-ink-2)' }}
                                title={receipt.claim}
                              >
                                <span className="keel-meta-pill" style={{ marginRight: 6 }}>
                                  执行总结
                                </span>
                                <span>{receipt.claim}</span>
                              </div>
                            ) : fallback ? (
                              <div
                                style={{ fontSize: 12, color: 'var(--keel-ink-2)' }}
                                title={fallback}
                              >
                                {fallback}
                              </div>
                            ) : null}
                            {facts.length > 0 ? (
                              <div className="keel-stage-facts">
                                {facts.map((fact) => (
                                  <span
                                    key={`${fact.label}:${fact.value}`}
                                    className={fact.mono ? 'keel-mono-chip' : 'keel-meta-pill'}
                                  >
                                    {fact.label}: {fact.value}
                                  </span>
                                ))}
                              </div>
                            ) : null}
                            {receipt?.next ? (
                              <div style={{ fontSize: 11.5, color: 'var(--keel-emerald-ink)' }}>
                                下一步 · {receipt.next}
                              </div>
                            ) : null}
                          </div>
                        ),
                        children: (
                          <Timeline
                            items={buildTimelineItems(group.entries, false, highlightedEventId)}
                          />
                        ),
                      }
                    })}
                  />
                </>
              )
            ) : entries.length === 0 ? (
              <Empty
                description={emptyDescription}
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                styles={{ image: { height: 34, marginBottom: 6 } }}
              />
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {dayGroups.map((day) => (
                  <div key={day.key}>
                    <div className="keel-feed-day">{day.label}</div>
                    <Timeline
                      items={buildTimelineItems(day.entries, showProgress, highlightedEventId)}
                    />
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </main>
  )
}
