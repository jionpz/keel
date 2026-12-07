import {
  BranchesOutlined,
  CheckCircleFilled,
  CloseCircleFilled,
  CompassOutlined,
  ExportOutlined,
  PauseCircleOutlined,
  SyncOutlined,
} from '@ant-design/icons'
import {
  Button,
  Card,
  Collapse,
  Empty,
  Segmented,
  Space,
  Steps,
  Tag,
  Timeline,
  Typography,
} from 'antd'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { TimelineEntry, WorkspaceDetailModel } from '../utils/detailViewModel.js'
import { groupTimelineByDay } from '../utils/detailViewModel.js'
import { fmtClock } from '../utils/format.js'
import { antdTagColor } from '../utils/statusText.js'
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

function stageToneTagColor(tone: TimelineStageTone): string {
  if (tone === 'success') return 'success'
  if (tone === 'running') return 'processing'
  if (tone === 'rework') return 'warning'
  if (tone === 'failed') return 'error'
  return 'default'
}

function deliveryStatusTagColor(status: WorkspaceDetailModel['steps'][number]['status']): string {
  if (status === 'done') return 'success'
  if (status === 'active') return 'processing'
  if (status === 'waiting') return 'warning'
  if (status === 'failed') return 'error'
  return 'default'
}

function renderStepIcon(status: WorkspaceDetailModel['steps'][number]['status']) {
  if (status === 'done') return <CheckCircleFilled style={{ color: 'var(--keel-emerald)' }} />
  if (status === 'active') return <SyncOutlined spin style={{ color: 'var(--keel-emerald)' }} />
  if (status === 'waiting') return <PauseCircleOutlined style={{ color: 'var(--keel-amber)' }} />
  if (status === 'failed') return <CloseCircleFilled style={{ color: 'var(--keel-red)' }} />
  return undefined
}

function buildTimelineItems(
  entries: readonly TimelineEntry[],
  showProgress: boolean,
  highlightedEventId: string | null,
) {
  return entries.map((entry) => {
    const isHighlight = highlightedEventId === entry.id
    const color =
      entry.actorKind === 'tianwen' || entry.actorKind === 'review' || entry.actorKind === 'human'
        ? 'green'
        : 'gray'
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
      <div className="keel-center-header">
        <div className="keel-center-header-main">
          <h1 className="keel-center-title">{model.title}</h1>
          <div className="keel-center-meta-row">
            <span>{model.subtitle}</span>
            {model.sourceUrl ? (
              <>
                <span aria-hidden="true">·</span>
                <Typography.Link
                  href={model.sourceUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{ fontSize: 11.5 }}
                >
                  查看原 Issue <ExportOutlined style={{ fontSize: 10 }} />
                </Typography.Link>
              </>
            ) : null}
            {statusFacts.map((fact) => (
              <Tag key={fact} className="keel-compact-tag">
                {fact}
              </Tag>
            ))}
          </div>
        </div>
        <Tag color={antdTagColor(model.statusTone)} style={{ margin: 0, fontWeight: 600 }}>
          {model.statusLabel}
        </Tag>
      </div>

      <section className="keel-steps-wrap" aria-label="阶段进度">
        <Steps
          size="small"
          items={model.steps.map((step) => {
            const canJump = availableStageKeys.has(step.key)
            const stepStatus: 'finish' | 'process' | 'error' | 'wait' =
              step.status === 'done'
                ? 'finish'
                : step.status === 'active' || step.status === 'waiting'
                  ? 'process'
                  : step.status === 'failed'
                    ? 'error'
                    : 'wait'
            const stepIcon = renderStepIcon(step.status)

            return {
              key: step.key,
              status: stepStatus,
              icon: stepIcon,
              title: canJump ? (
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
              ),
              content: (
                <span style={{ fontSize: 10.5, color: 'var(--keel-ink-3)' }}>
                  {STEP_STATUS_LABELS[step.status]}
                </span>
              ),
            }
          })}
        />
      </section>

      {deliverySteps.length > 0 && (
        <section className="keel-center-delivery-bar" aria-label="PR 交付进度">
          <Tag color="blue" icon={<BranchesOutlined />} className="keel-compact-tag">
            PR 交付进度
          </Tag>
          {deliverySteps.map((st, idx) => (
            <Space key={st.key} size={4}>
              <Tag color={deliveryStatusTagColor(st.status)} className="keel-compact-tag">
                {st.label} · {STEP_STATUS_LABELS[st.status]}
              </Tag>
              {idx < deliverySteps.length - 1 ? (
                <span style={{ color: 'var(--keel-ink-3)', fontSize: 10 }} aria-hidden="true">
                  →
                </span>
              ) : null}
            </Space>
          ))}
        </section>
      )}

      {model.objectiveMarkdown ? (
        (() => {
          const isLong = isLongObjectiveContent(model.objectiveMarkdown, model.issueBodyMarkdown)
          const clamped = isLong && !objectiveExpanded
          const extraCollapseItems = [
            ...((!isLong || objectiveExpanded) && model.issueBodyMarkdown
              ? [
                  {
                    key: 'issue-body',
                    label: (
                      <span style={{ fontSize: 11.5, color: 'var(--keel-ink-2)' }}>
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
                      <span style={{ fontSize: 11.5, color: 'var(--keel-ink-2)' }}>
                        需求补充记录（{supplements.length} 条）
                      </span>
                    ),
                    children: (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                        {supplements.map((sup) => (
                          <Card key={sup.id} size="small" className="keel-inspector-card">
                            <Space size={6} style={{ marginBottom: 4, fontSize: 11 }}>
                              <strong>@{sup.authorLogin}</strong>
                              <span style={{ color: 'var(--keel-ink-3)' }}>{sup.sourceLabel}</span>
                              <Tag className="keel-compact-tag">{sup.phaseLabel}</Tag>
                            </Space>
                            <div style={{ fontSize: 12, whiteSpace: 'pre-wrap' }}>{sup.body}</div>
                          </Card>
                        ))}
                      </div>
                    ),
                  },
                ]
              : []),
          ]
          return (
            <Card
              size="small"
              className="keel-objective-card"
              aria-label={model.kind === 'workflow' ? 'Issue 内容' : '目标与验收'}
              title={
                <Space size={6}>
                  <CompassOutlined style={{ color: 'var(--keel-ink-3)' }} />
                  <span>{model.kind === 'workflow' ? 'Issue 内容' : '目标与验收'}</span>
                </Space>
              }
              extra={
                isLong ? (
                  <Button
                    type="link"
                    size="small"
                    style={{ padding: 0, height: 'auto', fontSize: 11.5 }}
                    aria-expanded={objectiveExpanded}
                    onClick={() => setObjectiveExpanded((prev) => !prev)}
                  >
                    {objectiveExpanded ? '收起' : '展开看全部'}
                  </Button>
                ) : null
              }
            >
              <div className={`keel-objective-body${clamped ? ' clamped' : ''}`}>
                <MarkdownContent content={model.objectiveMarkdown} />
                {clamped ? <div className="keel-objective-fade" aria-hidden="true" /> : null}
              </div>
              {extraCollapseItems.length > 0 && (
                <Collapse ghost size="small" style={{ marginTop: 6 }} items={extraCollapseItems} />
              )}
            </Card>
          )
        })()
      ) : isLongObjectiveText(model.objectiveText) ? (
        <Card
          size="small"
          className="keel-objective-card"
          aria-label={model.kind === 'workflow' ? 'Issue 内容' : '目标与验收'}
          title={
            <Space size={6}>
              <CompassOutlined style={{ color: 'var(--keel-ink-3)' }} />
              <span>{model.kind === 'workflow' ? 'Issue 内容' : '目标与验收'}</span>
            </Space>
          }
          extra={
            <Button
              type="link"
              size="small"
              style={{ padding: 0, height: 'auto', fontSize: 11.5 }}
              aria-expanded={objectiveExpanded}
              onClick={() => setObjectiveExpanded((prev) => !prev)}
            >
              {objectiveExpanded ? '收起' : '展开看全部'}
            </Button>
          }
        >
          <div className={`keel-objective-body${!objectiveExpanded ? ' clamped' : ''}`}>
            <div style={{ whiteSpace: 'pre-wrap', fontSize: 12, color: 'var(--keel-ink-2)' }}>
              {model.objectiveText}
            </div>
            {!objectiveExpanded ? <div className="keel-objective-fade" aria-hidden="true" /> : null}
          </div>
        </Card>
      ) : (
        <div className="keel-objective-line">
          <CompassOutlined style={{ color: 'var(--keel-ink-3)', flex: '0 0 auto', marginTop: 2 }} />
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
                  ...(hasToolEvents ? [{ label: '底层操作', value: 'tools' }] : []),
                ]}
              />
              {effectiveMode === 'events' && hasProgressRuns ? (
                <Segmented
                  size="small"
                  value={showProgress ? 'detail' : 'key'}
                  onChange={(value) => setShowProgress(value === 'detail')}
                  options={[
                    { label: '关键事件', value: 'key' },
                    { label: '含心跳明细', value: 'detail' },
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
                          <strong style={{ fontSize: 12.5 }}>{group.label}</strong>
                          <Tag color={stageToneTagColor(group.tone)} className="keel-compact-tag">
                            {group.statusLabel}
                          </Tag>
                          <span style={{ fontSize: 11, color: 'var(--keel-ink-3)' }}>
                            {group.attemptSummary}
                          </span>
                          <span className="keel-stage-aside tabular">
                            {stageRangeLabel(group.firstIso, group.lastIso)}
                          </span>
                        </div>
                        {receipt?.claim ? (
                          <div
                            style={{ fontSize: 11.5, color: 'var(--keel-ink-2)' }}
                            title={receipt.claim}
                          >
                            <Tag className="keel-compact-tag" style={{ marginRight: 5 }}>
                              执行总结
                            </Tag>
                            <span>{receipt.claim}</span>
                          </div>
                        ) : fallback ? (
                          <div
                            style={{ fontSize: 11.5, color: 'var(--keel-ink-2)' }}
                            title={fallback}
                          >
                            {fallback}
                          </div>
                        ) : null}
                        {facts.length > 0 ? (
                          <div className="keel-stage-facts">
                            {facts.map((fact) => (
                              <Tag
                                key={`${fact.label}:${fact.value}`}
                                className={`keel-compact-tag${fact.mono ? ' mono' : ''}`}
                              >
                                {fact.label}: {fact.value}
                              </Tag>
                            ))}
                          </div>
                        ) : null}
                        {receipt?.next ? (
                          <div style={{ fontSize: 11, color: 'var(--keel-emerald-ink)' }}>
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
    </main>
  )
}
