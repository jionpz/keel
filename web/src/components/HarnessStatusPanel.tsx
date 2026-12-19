import {
  CheckCircleOutlined,
  CheckOutlined,
  CopyOutlined,
  ExclamationCircleOutlined,
  QuestionCircleOutlined,
  ReloadOutlined,
} from '@ant-design/icons'
import { Alert, Button, Card, Col, message, Row, Space, Tag, Tooltip, Typography } from 'antd'
import type { DoctorHarnessReadiness, DoctorReportResponse } from '../types.js'
import { fmtDurationMs, shortRepo } from '../utils/format.js'
import {
  autonomyPresetLabel,
  findingSeverityLabel,
  harnessTierLabel,
  humanizeStatusPrefix,
} from '../utils/statusText.js'
import { useCopyFeedback } from '../utils/uiHelpers.js'

interface HarnessStatusPanelProps {
  readonly doctor: DoctorReportResponse
  readonly loading?: boolean
  readonly onRefresh?: () => unknown
}

const HARNESS_DISPLAY_NAME: Readonly<Record<string, string>> = {
  omp: 'OMP',
  pi: 'Pi',
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
}

function credentialBadge(status: DoctorHarnessReadiness['credentials']['status']): {
  color: string
  text: string
  icon: typeof CheckCircleOutlined
} {
  switch (status) {
    case 'ready':
      return { color: 'success', text: '账号就绪', icon: CheckCircleOutlined }
    case 'missing':
      return { color: 'error', text: '缺少密钥', icon: ExclamationCircleOutlined }
    case 'unknown':
      return { color: 'warning', text: '待验证', icon: QuestionCircleOutlined }
  }
}

export function harnessDisplayName(id: string): string {
  return HARNESS_DISPLAY_NAME[id] ?? id
}

/** 总览页宿主 Harness 检测面板：展示可用性、版本、能力阶梯、宿主配置摘要与完善提示。 */
export function HarnessStatusPanel({ doctor, loading, onRefresh }: HarnessStatusPanelProps) {
  const availableCount = doctor.harnesses.filter((h) => h.available).length
  const [msgApi, contextHolder] = message.useMessage()
  const { copiedKey, copy } = useCopyFeedback()

  const handleRefresh = async () => {
    if (!onRefresh) return
    const res = await onRefresh()
    if (res === true) msgApi.success('已刷新本机环境检测结果')
    else if (res === false) msgApi.error('环境检测刷新失败，请稍后重试')
  }

  return (
    <Card
      size="small"
      title={
        <Space size={6} wrap>
          <span>
            本机 AI 编程工具（{availableCount}/{doctor.harnesses.length} 可用）
          </span>
          <Tag color={doctor.ok ? 'success' : 'error'} className="keel-compact-tag">
            {doctor.ok ? '运行正常' : `有 ${doctor.blockers.length} 项环境问题`}
          </Tag>
          {doctor.git_capability && (
            <Tooltip title={doctor.git_capability.detail}>
              <Tag
                color={doctor.git_capability.ready ? 'success' : 'error'}
                className="keel-compact-tag"
                data-testid="git-capability-tag"
              >
                {doctor.git_capability.ready
                  ? `Git ${doctor.git_capability.version?.raw ?? 'OK'} 就绪`
                  : 'Git 环境受阻'}
              </Tag>
            </Tooltip>
          )}
          {doctor.github?.hosts?.map((entry) => (
            <Tag
              key={entry.host}
              color={entry.credential === 'available' ? 'success' : 'error'}
              className="keel-compact-tag"
            >
              {entry.host}：{entry.credential === 'available' ? '凭据就绪' : '缺凭据'}
            </Tag>
          ))}
        </Space>
      }
      extra={
        onRefresh ? (
          <Button
            size="small"
            icon={<ReloadOutlined spin={loading === true} />}
            loading={loading === true}
            onClick={() => void handleRefresh()}
            data-testid="refresh-doctor-btn"
          >
            重新检测
          </Button>
        ) : null
      }
    >
      {contextHolder}
      {doctor.blockers.length > 0 && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 8 }}
          title={doctor.blockers.map(humanizeStatusPrefix).join('；')}
        />
      )}

      <Row gutter={[8, 8]}>
        {doctor.harnesses.map((h) => {
          const isSelected = h.id === doctor.selected_harness
          const cred = credentialBadge(h.credentials.status)
          const CredIcon = cred.icon
          const tier = harnessTierLabel(h.tier)
          const showDetail = h.available || isSelected
          return (
            <Col xs={24} md={12} key={h.id}>
              <div
                data-testid={`harness-card-${h.id}`}
                className={`keel-harness-card${isSelected ? ' selected' : ''}`}
              >
                <div className="keel-harness-head">
                  <Space size={5} wrap>
                    <strong style={{ fontSize: 12.5 }}>{harnessDisplayName(h.id)}</strong>
                    <Tooltip title={tier.tip}>
                      <span className="keel-meta-pill">{tier.label}</span>
                    </Tooltip>
                    {isSelected && (
                      <Tag color="green" className="keel-compact-tag">
                        默认
                      </Tag>
                    )}
                  </Space>
                  <Space size={4} wrap>
                    <Tag
                      color={h.available ? 'success' : isSelected ? 'error' : 'default'}
                      className="keel-compact-tag"
                    >
                      {h.available ? (h.version ?? '已安装') : '未安装'}
                    </Tag>
                    {showDetail && (
                      <Tooltip title={h.credentials.method}>
                        <Tag color={cred.color} icon={<CredIcon />} className="keel-compact-tag">
                          {cred.text}
                        </Tag>
                      </Tooltip>
                    )}
                  </Space>
                </div>

                {showDetail ? (
                  <>
                    <div style={{ fontSize: 11.5, color: 'var(--keel-ink-2)' }}>
                      配置：{h.config.config_present ? '已发现' : '未创建'} · Skills{' '}
                      {h.config.skills_count} · MCP {h.config.mcp_count} · Hooks{' '}
                      {h.config.hooks_configured ? '已配置' : '无'}
                      {h.config.extensions_count > 0 ? ` · 扩展 ${h.config.extensions_count}` : ''}
                    </div>

                    {h.config.config_path && (
                      <div>
                        <Typography.Text code className="mono" style={{ fontSize: 10.5 }}>
                          {h.config.config_path}
                        </Typography.Text>
                      </div>
                    )}

                    {h.config.hints.length > 0 && (
                      <div style={{ fontSize: 11, color: 'var(--keel-ink-3)' }}>
                        {h.config.hints.map((hint) => (
                          <div key={hint}>· {hint}</div>
                        ))}
                      </div>
                    )}
                  </>
                ) : (
                  <div style={{ fontSize: 11.5, color: 'var(--keel-ink-3)' }}>
                    本机未安装（可选，无需处理）
                  </div>
                )}
              </div>
            </Col>
          )
        })}
      </Row>

      {doctor.autonomy_readiness && doctor.autonomy_readiness.repos.length > 0 && (
        <div
          data-testid="repo-readiness-list"
          style={{ marginTop: 10, paddingTop: 8, borderTop: '1px solid var(--keel-border-1)' }}
        >
          <Space size={8} wrap style={{ marginBottom: 6 }}>
            <strong style={{ fontSize: 12 }}>仓库自治配置就绪预检</strong>
            {doctor.autonomy_readiness.human_attention &&
              doctor.autonomy_readiness.human_attention.total_decisions > 0 && (
                <span style={{ fontSize: 11.5, color: 'var(--keel-ink-3)' }}>
                  人工介入 {doctor.autonomy_readiness.human_attention.total_decisions} 次 · 处置{' '}
                  {fmtDurationMs(doctor.autonomy_readiness.human_attention.total_human_action_ms)} ·
                  等待{' '}
                  {fmtDurationMs(doctor.autonomy_readiness.human_attention.total_human_wait_ms)}
                </span>
              )}
          </Space>
          <Space orientation="vertical" size={6} style={{ width: '100%' }}>
            {doctor.autonomy_readiness.repos.map((repo) => {
              const unverified = repo.findings.some((f) => f.severity === 'unverified')
              const color =
                repo.status === 'blocker'
                  ? 'error'
                  : repo.status === 'degraded'
                    ? 'warning'
                    : unverified
                      ? 'default'
                      : 'success'
              const label =
                repo.status === 'blocker'
                  ? '存在阻断'
                  : repo.status === 'degraded'
                    ? '部分降级'
                    : unverified
                      ? '配置通过 · 运行未核验'
                      : '配置就绪'
              return (
                <div
                  key={repo.repo_id}
                  data-testid={`repo-readiness-${repo.repo_id}`}
                  style={{ fontSize: 11.5 }}
                >
                  <Space size={6} wrap>
                    <Tag color={color} className="keel-compact-tag">
                      {label}
                    </Tag>
                    <span className="mono" title={repo.remote_url}>
                      {shortRepo(repo.remote_url)}
                    </span>
                    <span className="keel-meta-pill">
                      {autonomyPresetLabel(repo.autonomy_preset)}
                    </span>
                  </Space>
                  {repo.findings.map((finding) => {
                    const copyId = `fix-${repo.repo_id}-${finding.code}`
                    const isCopied = copiedKey === copyId
                    return (
                      <div
                        key={`${repo.repo_id}-${finding.code}`}
                        style={{
                          color: 'var(--keel-ink-2)',
                          marginLeft: 8,
                          marginTop: 3,
                          display: 'flex',
                          alignItems: 'center',
                          gap: 6,
                          flexWrap: 'wrap',
                        }}
                      >
                        <span>
                          [{findingSeverityLabel(finding.severity)}] {finding.fact} —— 影响：
                          {finding.impact}；建议：{finding.remediation}
                        </span>
                        {finding.remediation.includes('keel ') && (
                          <Button
                            size="small"
                            type="link"
                            style={{ padding: 0, height: 'auto', fontSize: 11 }}
                            icon={isCopied ? <CheckOutlined /> : <CopyOutlined />}
                            onClick={() => void copy(copyId, finding.remediation)}
                          >
                            {isCopied ? '已复制建议' : '复制建议'}
                          </Button>
                        )}
                      </div>
                    )
                  })}
                </div>
              )
            })}
          </Space>
        </div>
      )}
    </Card>
  )
}
