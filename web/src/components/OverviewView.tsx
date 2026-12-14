import {
  BranchesOutlined,
  CheckCircleFilled,
  CloseCircleFilled,
  HeartOutlined,
  QuestionCircleOutlined,
  WarningOutlined,
} from '@ant-design/icons'
import { Alert, Badge, Card, Col, Empty, Row, Segmented, Space, Table, Tag, Tooltip } from 'antd'
import { useMemo, useState } from 'react'
import type {
  ConsoleMeta,
  DoctorReportResponse,
  ProjectGroup,
  StatsAutonomySummary,
  StatsFunnel,
  StatsResponse,
  WorkItem,
} from '../types.js'
import { fmtCost, fmtListTime } from '../utils/format.js'
import {
  OVERVIEW_PERIOD_OPTIONS,
  type OverviewPeriod,
  overviewPeriodLabel,
  periodCardTitle,
  periodTrendTitle,
  sliceStatsForPeriod,
} from '../utils/overviewStats.js'
import {
  antdTagColor,
  statusToneOf,
  workerComponentLabel,
  workerHealthStatusLabel,
} from '../utils/statusText.js'
import { fmtCompactRelative } from '../utils/statusTransitions.js'
import {
  isTerminalWorkItem,
  isWorkItemCompleted,
  recordIsRedline,
  recordNeedsHuman,
  statusDisplayLabel,
} from '../utils/workItems.js'
import { HarnessStatusPanel } from './HarnessStatusPanel.js'

interface OverviewViewProps {
  readonly stats: StatsResponse | null
  readonly statsError: boolean
  readonly items: readonly WorkItem[]
  readonly projects: readonly ProjectGroup[]
  readonly meta: ConsoleMeta | null
  readonly doctor?: DoctorReportResponse | null
  readonly doctorLoading?: boolean
  readonly onRefreshDoctor?: () => void
  readonly onSelectItem: (item: WorkItem) => void
  readonly onSelectProject: (repo: string) => void
}

function computeClientFallbackFunnel(items: readonly WorkItem[]): StatsFunnel {
  let queued = 0
  let running = 0
  let waitingHuman = 0
  let prChecking = 0
  let completed = 0
  let failed = 0
  for (const it of items) {
    if (it.item_type !== 'ticket') continue
    if (recordNeedsHuman(it)) {
      waitingHuman += 1
    } else if (isWorkItemCompleted(it)) {
      completed += 1
    } else if (
      it.status === 'FAILED' ||
      it.status === 'PR_CHECKS_FAILED' ||
      it.status === 'CANCELLED'
    ) {
      failed += 1
    } else if (
      it.status === 'PR_OPENED' ||
      it.status === 'CHECKING' ||
      it.status === 'MERGING' ||
      (it.status === 'PR_READY' && it.completion_target === 'merged')
    ) {
      prChecking += 1
    } else if (it.status === 'RUNNING' || it.status === 'WAITING_GATEWAY') {
      running += 1
    } else {
      queued += 1
    }
  }
  return {
    queued,
    running,
    waiting_human: waitingHuman,
    pr_checking: prChecking,
    completed,
    failed,
  }
}

function fmtPct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`
}

function fmtDurationMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '—'
  if (ms < 1000) return `${Math.round(ms)}ms`
  const sec = ms / 1000
  if (sec < 60) return `${sec.toFixed(1)}s`
  const min = sec / 60
  if (min < 60) return `${min.toFixed(1)}m`
  return `${(min / 60).toFixed(1)}h`
}

function autonomyVerdictMeta(verdict: StatsAutonomySummary['verdict']): {
  readonly label: string
  readonly color: string
} {
  if (verdict === 'PASSED') return { label: '交付达标', color: 'success' }
  if (verdict === 'BELOW_TARGET') return { label: '未达标需收敛', color: 'error' }
  return { label: '样本积累中', color: 'warning' }
}

function AutonomyReadinessPanel({ autonomy }: { readonly autonomy: StatsAutonomySummary }) {
  const cohort = autonomy.authorized_cohort
  const merges = autonomy.merged_original_issues?.production_all_issues
  const verdictMeta = autonomyVerdictMeta(autonomy.verdict)
  const minTasks = autonomy.thresholds?.min_authorized_tasks ?? 300
  const minDays = autonomy.thresholds?.min_window_days ?? 30
  const maxPer100 = autonomy.thresholds?.max_human_interventions_per_100 ?? 1
  const windowDays = Math.round(autonomy.window.duration_days)
  const authMatured = cohort.matured_tasks
  const authUnmatured = cohort.unmatured_tasks ?? 0
  const allTotal = autonomy.all_tasks.total_tasks ?? autonomy.all_tasks.matured_tasks
  const authTotal = cohort.total_tasks ?? authMatured
  const ciLow =
    cohort.unattended_delivery_rate.wilson_95_ci.low ??
    cohort.unattended_delivery_rate.wilson_95_ci.lower ??
    0
  const ciHigh =
    cohort.unattended_delivery_rate.wilson_95_ci.high ??
    cohort.unattended_delivery_rate.wilson_95_ci.upper ??
    0
  const allTasks = autonomy.all_tasks
  const stuckCount = allTasks.permanently_stuck_tasks.count
  const unauthorizedCount = allTasks.cost_and_quality.unauthorized_high_risk_actions
  const bypassCount = allTasks.cost_and_quality.quality_gate_bypasses
  const unknownEvidenceCount = allTasks.cost_and_quality.unknown_evidence_task_count ?? 0
  const singleVersionCert = autonomy.single_version_certification
  const redlineHealthy =
    stuckCount === 0 && unauthorizedCount === 0 && bypassCount === 0 && unknownEvidenceCount === 0
  const rescueRateText = cohort.auto_rescue.rate === null ? '—' : fmtPct(cohort.auto_rescue.rate)
  const backlog = autonomy.improvement_backlog ?? []
  const rescueIncidents = autonomy.rescue_incidents ?? []
  const origCert = autonomy.original_issue_delivery?.production_scale_certification
  const contObs = autonomy.continuous_observation
  const blockingIssues = origCert?.blocking_issues ?? []
  const provenance = autonomy.provenance_and_coverage
  const hasDiagnostics =
    autonomy.blockers.length > 0 ||
    backlog.length > 0 ||
    autonomy.next_steps.length > 0 ||
    rescueIncidents.length > 0 ||
    blockingIssues.length > 0 ||
    (contObs !== undefined && !contObs.certified)

  return (
    <section className="keel-autonomy-panel" data-testid="autonomy-readiness-panel">
      <div className="keel-autonomy-head">
        <Space size={8} wrap>
          <span className="keel-autonomy-title">生产 Issue 按期无人合并率</span>
          <strong className="mono tabular">
            {merges?.on_time_rate == null ? '—' : fmtPct(merges.on_time_rate)}
          </strong>
          <span className="keel-autonomy-sample">
            {merges === undefined ? (
              '暂无合并统计'
            ) : (
              <>
                {merges.matured === 0
                  ? '暂无到期样本'
                  : `${merges.on_time_unattended}/${merges.matured} 到期`}
                {' · 未到期 '}
                {merges.unmatured}
              </>
            )}
          </span>
        </Space>
        <span className="keel-autonomy-sample">目标 99% · 近 {windowDays} 天</span>
      </div>
      <div className="keel-autonomy-head">
        <Space size={8} wrap>
          <span className="keel-autonomy-title">按接单目标的交付评测</span>
          <Tag color={verdictMeta.color} className="keel-compact-tag">
            {verdictMeta.label}
          </Tag>
          {provenance && provenance.data_provenance !== 'production' && (
            <Tag color="default" className="keel-compact-tag">
              非真实来源: {provenance.data_provenance}
            </Tag>
          )}
          {singleVersionCert && (
            <Tag
              color={singleVersionCert.certified ? 'green' : 'blue'}
              className="keel-compact-tag"
            >
              {singleVersionCert.target_release ?? 'unknown'} ·{' '}
              {singleVersionCert.point_estimate_met ? '点估计≥99%' : '点估计未达99%'} ·{' '}
              {singleVersionCert.wilson_95_ci_lower_bound_met ? 'CI下界≥99%' : 'CI下界未达99%'}
            </Tag>
          )}
        </Space>
        <span className="mono tabular keel-autonomy-sample">
          授权到期样本 {authMatured}/{minTasks}
          {authUnmatured > 0 ? ` · 未到期 ${authUnmatured}` : ''} · 窗口要求 {minDays} 天
          {allTotal > authTotal ? ` · 全量 ${allTotal} 任务` : ''}
        </span>
      </div>

      <div className="keel-autonomy-kpi-grid">
        <div className="keel-autonomy-kpi-cell">
          <span className="keel-kpi-title">授权队列无人值守率</span>
          <strong className="keel-kpi-value tabular">
            {fmtPct(cohort.unattended_delivery_rate.rate)}
          </strong>
          <span className="keel-autonomy-sub tabular">
            {cohort.unattended_delivery_rate.numerator}/
            {cohort.unattended_delivery_rate.denominator} · 95% CI [{fmtPct(ciLow)},{' '}
            {fmtPct(ciHigh)}]
          </span>
        </div>

        <div className="keel-autonomy-kpi-cell">
          <span className="keel-kpi-title">每百任务人工介入</span>
          <strong className="keel-kpi-value tabular">
            {cohort.human_interventions_per_100_tasks.toFixed(2)}
          </strong>
          <span className="keel-autonomy-sub tabular">
            阈值 ≤ {maxPer100} · 等待 P50 {fmtDurationMs(cohort.human_wait_duration_ms.p50_ms)} /
            P95 {fmtDurationMs(cohort.human_wait_duration_ms.p95_ms)}
          </span>
        </div>

        <div className="keel-autonomy-kpi-cell">
          <span className="keel-kpi-title">天问自动救援成功率</span>
          <strong className="keel-kpi-value tabular">{rescueRateText}</strong>
          <span className="keel-autonomy-sub tabular">
            成功 {cohort.auto_rescue.succeeded} / {cohort.auto_rescue.total} 次 · 恢复 P50{' '}
            {fmtDurationMs(cohort.recovery_latency_ms.p50_ms)}
          </span>
        </div>

        <div className="keel-autonomy-kpi-cell">
          <span className="keel-kpi-title">零容忍安全红线</span>
          <strong
            className="keel-kpi-value tabular"
            style={{ color: redlineHealthy ? 'var(--keel-emerald-ink)' : 'var(--keel-red-ink)' }}
          >
            {redlineHealthy
              ? '0 违规'
              : `${stuckCount + unauthorizedCount + bypassCount + unknownEvidenceCount} 项阻断`}
          </strong>
          <span className="keel-autonomy-sub tabular">
            卡死 {stuckCount} · 越权 {unauthorizedCount} · 门禁绕过 {bypassCount}
            {unknownEvidenceCount > 0 ? ` · 证据未知 ${unknownEvidenceCount}` : ''}
          </span>
        </div>
      </div>

      {hasDiagnostics && (
        <div className="keel-autonomy-details">
          {(autonomy.blockers.length > 0 || autonomy.next_steps.length > 0) && (
            <div className="keel-autonomy-detail-col">
              {autonomy.blockers.length > 0 && (
                <div>
                  <div className="keel-autonomy-detail-label">当前阻断项</div>
                  <ul className="keel-autonomy-list">
                    {autonomy.blockers.map((b) => (
                      <li key={b}>{b}</li>
                    ))}
                  </ul>
                </div>
              )}
              {autonomy.next_steps.length > 0 && (
                <div>
                  <div className="keel-autonomy-detail-label">推进动作</div>
                  <ul className="keel-autonomy-list">
                    {autonomy.next_steps.map((s) => (
                      <li key={s}>{s}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          {backlog.length > 0 && (
            <div className="keel-autonomy-detail-col">
              <div className="keel-autonomy-detail-label">人工介入 Top 收敛清单</div>
              <ul className="keel-autonomy-list">
                {backlog.slice(0, 5).map((item) => (
                  <li key={item.reason_key}>
                    <span className="mono">{item.reason_key}</span>（{item.count} 次，可避免{' '}
                    {item.avoidable_count} 次）— {item.suggested_action}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {rescueIncidents.length > 0 && (
            <div className="keel-autonomy-detail-col">
              <div className="keel-autonomy-detail-label">天问自动救援轨迹</div>
              <ul className="keel-autonomy-list">
                {rescueIncidents.slice(-10).map((inc) => (
                  <li key={inc.incident_id}>{inc.causal_chain}</li>
                ))}
              </ul>
            </div>
          )}

          {(blockingIssues.length > 0 || (contObs !== undefined && !contObs.certified)) && (
            <div className="keel-autonomy-detail-col">
              <div className="keel-autonomy-detail-label">
                原单规模认证阻断与连续观测 (#566/#567)
              </div>
              <ul className="keel-autonomy-list">
                {contObs !== undefined && (
                  <li key="cont-obs">
                    运行观测 {contObs.status}：覆盖{' '}
                    {(contObs.active_coverage_ratio * 100).toFixed(1)}%，最大中断{' '}
                    {Math.round(contObs.max_unobserved_gap_ms / 1000)}s
                    {contObs.active_consumers_as_of_until?.known &&
                    contObs.active_consumers_as_of_until.inactive_roles.length > 0
                      ? ` · 失联职责 ${contObs.active_consumers_as_of_until.inactive_roles.join(', ')}`
                      : ''}
                    {contObs.affected_original_issues.length > 0
                      ? ` · 受影响原单 ${contObs.affected_original_issues.slice(0, 5).join(', ')}`
                      : ''}
                  </li>
                )}
                {blockingIssues.slice(0, 10).map((bi) => (
                  <li key={bi.canonical_key}>
                    <span className="mono">{bi.canonical_key}</span>（
                    {bi.authorized_at_intake ? '已授权' : '未授权'}/
                    {bi.matured ? '已到期' : '未到期'}）：{bi.reasons.join('；')}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  )
}

export function OverviewView({
  stats,
  statsError,
  items,
  projects,
  meta,
  doctor = null,
  doctorLoading = false,
  onRefreshDoctor,
  onSelectItem,
  onSelectProject,
}: OverviewViewProps) {
  const [period, setPeriod] = useState<OverviewPeriod>('14d')

  const activeItems = useMemo(() => {
    const list = items.filter((it) => !isTerminalWorkItem(it))
    return [...list].sort((a, b) => {
      const ra = recordIsRedline(a) ? 0 : recordNeedsHuman(a) ? 1 : 2
      const rb = recordIsRedline(b) ? 0 : recordNeedsHuman(b) ? 1 : 2
      if (ra !== rb) return ra - rb
      const aMs = a.updated_at ? Date.parse(a.updated_at) : 0
      const bMs = b.updated_at ? Date.parse(b.updated_at) : 0
      return (Number.isFinite(bMs) ? bMs : 0) - (Number.isFinite(aMs) ? aMs : 0)
    })
  }, [items])

  const funnel = useMemo<StatsFunnel>(() => {
    if (stats?.funnel) {
      const sum =
        stats.funnel.queued +
        stats.funnel.running +
        stats.funnel.waiting_human +
        stats.funnel.pr_checking +
        stats.funnel.completed +
        stats.funnel.failed
      if (sum > 0 || items.length === 0) return stats.funnel
    }
    return computeClientFallbackFunnel(items)
  }, [stats?.funnel, items])

  const funnelRawTotal =
    funnel.queued +
    funnel.running +
    funnel.waiting_human +
    funnel.pr_checking +
    funnel.completed +
    funnel.failed
  const funnelTotal = Math.max(1, funnelRawTotal)

  const serviceHealth = stats?.service_health ?? []
  const runtimeIdentity = stats?.runtime
  const systemicIncidents = stats?.systemic_incidents ?? []
  const runtimeUpgrades = stats?.runtime_upgrades ?? []
  const periodStats = useMemo(() => sliceStatsForPeriod(stats?.days ?? [], period), [stats, period])
  const maxRuns = useMemo(
    () => Math.max(1, ...periodStats.days.map((d) => Number(d.runs || 0))),
    [periodStats.days],
  )

  return (
    <main className="keel-page-scroll keel-view-enter" aria-label="运行总览">
      <div className="keel-page-container">
        <div className="keel-page-head">
          <div>
            <Space size={8} wrap>
              <h1 className="keel-page-title">运行总览</h1>
              {runtimeIdentity && (
                <Tag
                  color={
                    runtimeIdentity.manifest_status === 'verified'
                      ? 'green'
                      : runtimeIdentity.manifest_status === 'tampered'
                        ? 'error'
                        : 'warning'
                  }
                  className="keel-compact-tag mono"
                  data-testid="overview-runtime-identity"
                >
                  v{runtimeIdentity.version}
                  {runtimeIdentity.runtime_digest
                    ? ` · ${runtimeIdentity.runtime_digest.slice(0, 12)}`
                    : ''}
                  {runtimeIdentity.manifest_status === 'verified'
                    ? ' · 清单已验签'
                    : runtimeIdentity.manifest_status === 'tampered'
                      ? ' · 清单篡改'
                      : runtimeIdentity.manifest_status === 'dev_source'
                        ? ' · 源码运行'
                        : ' · 缺少清单'}
                </Tag>
              )}
            </Space>
            <div className="keel-page-sub">
              全项目任务实时进展与{overviewPeriodLabel(period)}执行统计
            </div>
          </div>
          <Segmented
            size="small"
            value={period}
            onChange={(v) => setPeriod(v as OverviewPeriod)}
            options={[...OVERVIEW_PERIOD_OPTIONS]}
          />
        </div>

        {statsError && (
          <Alert
            type="warning"
            showIcon
            icon={<WarningOutlined />}
            title="历史统计加载失败，以下进行中工作项与项目列表仍为实时数据。"
          />
        )}

        {/* 统一全舰遥测总表：流水线漏斗 + 四联核心指标带 */}
        <section className="keel-funnel-panel" data-testid="overview-pipeline-funnel">
          <div className="keel-funnel-panel-head">
            <span>任务进度总览</span>
            <span className="mono tabular" style={{ fontSize: 12, color: 'var(--keel-ink-3)' }}>
              共 {funnelRawTotal} 项
            </span>
          </div>
          <div className="keel-funnel-body">
            <div className="keel-funnel-bar" aria-hidden="true">
              {[
                { key: 'queued', count: funnel.queued, cls: 'neutral' },
                { key: 'running', count: funnel.running, cls: 'running' },
                { key: 'waiting', count: funnel.waiting_human, cls: 'waiting' },
                { key: 'pr', count: funnel.pr_checking, cls: 'pr' },
                { key: 'done', count: funnel.completed, cls: 'done' },
                { key: 'failed', count: funnel.failed, cls: 'failed' },
              ]
                .filter((seg) => seg.count > 0)
                .map((seg) => (
                  <span
                    key={seg.key}
                    className={`keel-funnel-seg ${seg.cls}`}
                    style={{ flexGrow: seg.count, width: `${(seg.count / funnelTotal) * 100}%` }}
                  />
                ))}
            </div>
            <div className="keel-funnel-grid">
              {[
                { label: '排队等待', count: funnel.queued, tone: 'neutral' },
                { label: 'AI 执行中', count: funnel.running, tone: 'running' },
                { label: '待人工拍板', count: funnel.waiting_human, tone: 'waiting' },
                { label: 'PR 检查中', count: funnel.pr_checking, tone: 'pr' },
                { label: '已完成', count: funnel.completed, tone: 'done' },
                { label: '失败 / 取消', count: funnel.failed, tone: 'failed' },
              ].map((cell) => (
                <div
                  key={cell.label}
                  className={`keel-funnel-cell ${cell.tone}${cell.count > 0 ? ' has-value' : ''}`}
                >
                  <span className="keel-funnel-label">
                    <span className={`keel-funnel-dot ${cell.tone}`} aria-hidden="true" />
                    <span>{cell.label}</span>
                  </span>
                  <strong className="keel-funnel-val tabular">{cell.count}</strong>
                </div>
              ))}
            </div>
          </div>

          <div className="keel-kpi-strip">
            <div className="keel-kpi-cell">
              <span className="keel-kpi-title">
                <span>{periodCardTitle('runs', period)}</span>
                <Tooltip title="所选周期内各阶段（开发、验证、评审、交付）的累计执行次数。">
                  <QuestionCircleOutlined style={{ color: 'var(--keel-ink-3)' }} />
                </Tooltip>
              </span>
              <span
                key={`${period}-runs-${String(periodStats.runs)}`}
                className="keel-kpi-value keel-num-tick tabular"
              >
                {periodStats.runs}
              </span>
            </div>
            <div className="keel-kpi-cell">
              <span className="keel-kpi-title">{periodCardTitle('success', period)}</span>
              <span
                key={`${period}-succ-${periodStats.ok}-${periodStats.failed}`}
                className="keel-kpi-value keel-num-tick tabular"
              >
                {periodStats.ok} / {periodStats.failed}
              </span>
            </div>
            <div className="keel-kpi-cell">
              <span className="keel-kpi-title">{periodCardTitle('done', period)}</span>
              <span
                key={`${period}-done-${String(periodStats.done)}`}
                className="keel-kpi-value keel-num-tick tabular"
              >
                {periodStats.done}
              </span>
            </div>
            <div className="keel-kpi-cell">
              <span className="keel-kpi-title">{periodCardTitle('cost', period)}</span>
              <span
                key={`${period}-cost-${String(periodStats.cost)}`}
                className="keel-kpi-value keel-num-tick tabular"
              >
                {periodStats.costUnknown ? '成本未知' : fmtCost(periodStats.cost)}
              </span>
            </div>
          </div>
        </section>

        {stats?.autonomy && <AutonomyReadinessPanel autonomy={stats.autonomy} />}

        {serviceHealth.length > 0 && (
          <Card
            size="small"
            title={
              <span>
                <HeartOutlined style={{ marginRight: 6, color: 'var(--keel-emerald)' }} />
                后台服务状态（{serviceHealth.length}）
              </span>
            }
            data-testid="overview-worker-health"
          >
            <div className="keel-worker-grid">
              {serviceHealth.map((w) => {
                const bad = w.status === 'DEGRADED' || w.status === 'STOPPED' || w.stale
                const healthy = !bad && (w.status === 'OK' || w.status === 'RUNNING')
                const seen = fmtCompactRelative(w.last_seen_at)
                const compLabel = workerComponentLabel(w.name)
                return (
                  <div key={w.name} className={`keel-worker-card${bad ? ' bad' : ''}`}>
                    <div className="keel-worker-head">
                      <span style={{ fontWeight: 600, fontSize: 12 }}>
                        {compLabel}
                        {compLabel !== w.name ? (
                          <span
                            className="mono"
                            style={{
                              marginLeft: 5,
                              fontSize: 10.5,
                              fontWeight: 400,
                              color: 'var(--keel-ink-3)',
                            }}
                          >
                            {w.name}
                          </span>
                        ) : null}
                      </span>
                      <Tag
                        color={bad ? 'error' : healthy ? 'success' : 'default'}
                        className="keel-compact-tag"
                      >
                        {bad ? (
                          <CloseCircleFilled style={{ marginRight: 3 }} />
                        ) : (
                          <CheckCircleFilled style={{ marginRight: 3 }} />
                        )}
                        {workerHealthStatusLabel(w.status, w.stale)}
                      </Tag>
                    </div>
                    <div className="keel-worker-sub">
                      {seen ? <span>最近心跳 {seen}</span> : <span>暂无心跳时间</span>}
                      {w.pid ? <span className="mono">PID {w.pid}</span> : null}
                    </div>
                    {w.last_error ? (
                      <div style={{ fontSize: 11, color: 'var(--keel-red-ink)' }}>
                        {w.last_error}
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </div>
          </Card>
        )}

        {doctor !== null && Array.isArray(doctor.harnesses) && (
          <HarnessStatusPanel
            doctor={doctor}
            loading={doctorLoading}
            {...(onRefreshDoctor === undefined ? {} : { onRefresh: onRefreshDoctor })}
          />
        )}

        {(systemicIncidents.length > 0 || runtimeUpgrades.length > 0) && (
          <Card size="small" title="系统自愈与运行时升级" data-testid="overview-systemic-upgrades">
            <Space orientation="vertical" size={8} style={{ width: '100%' }}>
              {systemicIncidents.map((inc) => (
                <div
                  key={inc.id}
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    gap: 8,
                    fontSize: 12,
                  }}
                >
                  <Tag
                    color={
                      inc.status === 'VERIFIED_RECOVERED'
                        ? 'success'
                        : inc.status === 'ISOLATED'
                          ? 'error'
                          : 'processing'
                    }
                    className="keel-compact-tag"
                  >
                    {inc.status}
                  </Tag>
                  <span style={{ fontWeight: 600 }}>
                    {inc.attribution}:{inc.root_cause_code}
                  </span>
                  {inc.issue_number !== null && (
                    <span className="mono">Issue #{inc.issue_number}</span>
                  )}
                  <span style={{ color: 'var(--keel-ink-3)' }}>
                    失败 {inc.recovery_failures}/{inc.max_recovery_failures}
                  </span>
                  {inc.last_error && (
                    <span style={{ color: 'var(--keel-red-ink)' }}>{inc.last_error}</span>
                  )}
                </div>
              ))}
              {runtimeUpgrades.map((upg) => (
                <div
                  key={upg.id}
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    gap: 8,
                    fontSize: 12,
                  }}
                >
                  <Tag
                    color={
                      upg.status === 'APPLIED'
                        ? 'success'
                        : upg.status === 'ROLLED_BACK' ||
                            upg.status === 'FAILED' ||
                            upg.status === 'REJECTED'
                          ? 'error'
                          : 'warning'
                    }
                    className="keel-compact-tag"
                  >
                    {upg.status}
                  </Tag>
                  <span className="mono">
                    {upg.component} {upg.from_version ?? '?'}→{upg.to_version}
                  </span>
                  <span className="mono" style={{ color: 'var(--keel-ink-3)' }}>
                    {upg.to_digest.slice(0, 12)}
                  </span>
                  {upg.rollback_verified && (
                    <Tag color="green" className="keel-compact-tag">
                      回滚已验证
                    </Tag>
                  )}
                  {upg.last_error && (
                    <span style={{ color: 'var(--keel-red-ink)' }}>{upg.last_error}</span>
                  )}
                </div>
              ))}
            </Space>
          </Card>
        )}

        {periodStats.days.length > 0 && (
          <Card
            size="small"
            title={periodTrendTitle(period)}
            extra={
              <Space size={10} style={{ fontSize: 11.5 }}>
                <Badge status="success" text="成功" />
                <Badge status="error" text="失败" />
              </Space>
            }
          >
            <div className="keel-trend-wrap">
              <div className="keel-trend-guides" aria-hidden="true">
                <div className="keel-trend-guide-line" />
                <div className="keel-trend-guide-line" />
                <div className="keel-trend-guide-line" />
              </div>
              <div
                className="keel-trend-grid"
                style={{
                  gridTemplateColumns: `repeat(${periodStats.days.length}, minmax(0, 1fr))`,
                }}
              >
                {periodStats.days.map((d, idx) => {
                  const runs = Number(d.runs || 0)
                  const okCount = Number(d.runs_ok || 0)
                  const failCount = Number(d.runs_failed || 0)
                  const totalHeightPct =
                    runs > 0 ? Math.max(8, Math.min(100, Math.round((runs / maxRuns) * 100))) : 2
                  const failSharePct =
                    runs > 0 && failCount > 0
                      ? Math.round((failCount / Math.max(1, okCount + failCount)) * 100)
                      : 0
                  const showDenseLabel = periodStats.days.length <= 7 || idx % 2 === 0
                  return (
                    <Tooltip
                      key={d.date}
                      title={`${d.date}：${runs} 轮（成功 ${okCount} / 失败 ${failCount} · 完成任务 ${d.tasks_done}）`}
                    >
                      <div className="keel-trend-col">
                        <div className="keel-trend-track">
                          {runs === 0 ? (
                            <div className="keel-trend-bar empty" style={{ height: '2%' }} />
                          ) : (
                            <div
                              className="keel-trend-stack"
                              style={{ height: `${totalHeightPct}%` }}
                            >
                              {failSharePct > 0 && (
                                <span
                                  className="keel-trend-seg failed"
                                  style={{ height: `${failSharePct}%` }}
                                />
                              )}
                              {100 - failSharePct > 0 && (
                                <span
                                  className="keel-trend-seg ok"
                                  style={{ height: `${100 - failSharePct}%` }}
                                />
                              )}
                            </div>
                          )}
                        </div>
                        <span
                          className={`keel-trend-date tabular${showDenseLabel ? '' : ' keel-trend-date-alt'}`}
                        >
                          {d.date.slice(5)}
                        </span>
                      </div>
                    </Tooltip>
                  )
                })}
              </div>
              {periodStats.runs === 0 && (
                <div className="keel-trend-empty-overlay">
                  <span className="keel-trend-empty-pill">
                    {overviewPeriodLabel(period)}暂无执行记录
                  </span>
                </div>
              )}
            </div>
          </Card>
        )}

        <Row gutter={[12, 12]}>
          <Col xs={24} lg={14}>
            <Card
              size="small"
              title={`活跃任务 (${activeItems.length})`}
              styles={{ body: { padding: activeItems.length > 0 ? 0 : '16px 12px' } }}
            >
              {activeItems.length === 0 ? (
                <Empty
                  description="当前没有进行中任务"
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  styles={{ image: { height: 32, marginBottom: 6 } }}
                />
              ) : (
                <Table
                  size="small"
                  pagination={{
                    pageSize: 15,
                    hideOnSinglePage: true,
                    showSizeChanger: false,
                  }}
                  tableLayout="fixed"
                  rowKey="id"
                  dataSource={activeItems}
                  onRow={(record) => ({
                    className: 'keel-table-row-link',
                    onClick: () => onSelectItem(record),
                  })}
                  columns={[
                    {
                      title: '工作项',
                      key: 'title',
                      ellipsis: true,
                      render: (_v, r) => (
                        <span
                          title={`${r.shortRef} ${r.title}`}
                          style={{
                            display: 'block',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          <strong className="mono" style={{ marginRight: 6 }}>
                            {r.shortRef}
                          </strong>
                          {r.title}
                        </span>
                      ),
                    },
                    {
                      title: 'PR / 风险',
                      key: 'pr',
                      width: 100,
                      render: (_v, r) => (
                        <span className="keel-inline-badges">
                          {recordIsRedline(r) && (
                            <Tag color="error" className="keel-compact-tag">
                              红线
                            </Tag>
                          )}
                          {r.pr_number != null && (
                            <span className="keel-mono-chip">
                              <BranchesOutlined />
                              <span>#{r.pr_number}</span>
                            </span>
                          )}
                          {!recordIsRedline(r) && r.pr_number == null && (
                            <span style={{ color: 'var(--keel-ink-3)' }}>—</span>
                          )}
                        </span>
                      ),
                    },
                    {
                      title: '状态',
                      key: 'status',
                      width: 96,
                      render: (_v, r) => {
                        const tone = statusToneOf(r.status, {
                          needsHuman: recordNeedsHuman(r),
                          decisionStatus: r.decision_status ?? null,
                          controlMode: r.control_mode ?? null,
                          completionTarget: r.completion_target ?? null,
                        })
                        return (
                          <Tag color={antdTagColor(tone)} className="keel-compact-tag">
                            {statusDisplayLabel(r, meta)}
                          </Tag>
                        )
                      },
                    },
                    {
                      title: '更新',
                      dataIndex: 'updated_at',
                      width: 90,
                      render: (val: string | null) => (
                        <span
                          className="tabular"
                          style={{ color: 'var(--keel-ink-3)', fontSize: 11.5 }}
                        >
                          {fmtListTime(val)}
                        </span>
                      ),
                    },
                  ]}
                />
              )}
            </Card>
          </Col>

          <Col xs={24} lg={10}>
            <Card
              size="small"
              title={`项目 (${projects.length})`}
              styles={{ body: { padding: projects.length > 0 ? 0 : '16px 12px' } }}
            >
              {projects.length === 0 ? (
                <Empty
                  description="暂无已接入项目"
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  styles={{ image: { height: 32, marginBottom: 6 } }}
                />
              ) : (
                <Table<ProjectGroup>
                  size="small"
                  pagination={false}
                  rowKey="repo"
                  dataSource={[...projects]}
                  onRow={(record) => ({
                    className: 'keel-table-row-link',
                    onClick: () => onSelectProject(record.repo),
                  })}
                  columns={[
                    {
                      title: '项目',
                      key: 'name',
                      render: (_v, p) => (
                        <strong style={{ color: 'var(--keel-ink)' }}>{p.shortName}</strong>
                      ),
                    },
                    {
                      title: '进行中',
                      key: 'stage',
                      width: 68,
                      align: 'right',
                      render: (_v, p) => (
                        <span className="tabular" style={{ color: 'var(--keel-emerald-ink)' }}>
                          {p.counts.stage}
                        </span>
                      ),
                    },
                    {
                      title: '待处理',
                      key: 'needs',
                      width: 82,
                      align: 'right',
                      render: (_v, p) =>
                        p.needsYou > 0 ? (
                          <Tag color="warning" className="keel-compact-tag tabular">
                            {p.needsYou} 待处理
                          </Tag>
                        ) : (
                          <span className="tabular" style={{ color: 'var(--keel-ink-3)' }}>
                            0
                          </span>
                        ),
                    },
                    {
                      title: '完成/总计',
                      key: 'total',
                      width: 84,
                      align: 'right',
                      render: (_v, p) => (
                        <span className="tabular" style={{ color: 'var(--keel-ink-2)' }}>
                          {p.counts.done}/{p.counts.all}
                        </span>
                      ),
                    },
                  ]}
                />
              )}
            </Card>
          </Col>
        </Row>
      </div>
    </main>
  )
}
