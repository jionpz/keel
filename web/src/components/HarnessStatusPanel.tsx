import {
  CheckCircleOutlined,
  ExclamationCircleOutlined,
  QuestionCircleOutlined,
  ReloadOutlined,
} from '@ant-design/icons'
import { Alert, Button, Card, Col, Row, Space, Tag, Tooltip, Typography } from 'antd'
import type { DoctorHarnessReadiness, DoctorReportResponse } from '../types.js'
import { harnessTierLabel } from '../utils/statusText.js'

interface HarnessStatusPanelProps {
  readonly doctor: DoctorReportResponse
  readonly loading?: boolean
  readonly onRefresh?: () => void
}

const HARNESS_DISPLAY_NAME: Readonly<Record<string, string>> = {
  omp: 'OMP',
  pi: 'Pi',
  claude: 'Claude Code',
  codex: 'Codex',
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

  return (
    <Card
      size="small"
      title={
        <Space size={6} wrap>
          <span>
            本机 AI 编程工具 ({availableCount}/{doctor.harnesses.length} 可用)
          </span>
          <Tag color={doctor.ok ? 'success' : 'error'} className="keel-compact-tag">
            {doctor.ok ? '运行正常' : `有 ${doctor.blockers.length} 项环境问题`}
          </Tag>
          {doctor.managed_write.backend === 'host' && (
            <span className="keel-meta-pill">本机直接运行</span>
          )}
          {doctor.git_capability && (
            <Tooltip title={doctor.git_capability.detail}>
              <Tag
                color={doctor.git_capability.ready ? 'success' : 'error'}
                className="keel-compact-tag"
                data-testid="git-capability-tag"
              >
                {doctor.git_capability.ready
                  ? `Git ${doctor.git_capability.version?.raw ?? 'OK'} 就绪 (${doctor.git_capability.preferredMethod ?? 'ok'})`
                  : 'Git 能力受阻'}
              </Tag>
            </Tooltip>
          )}
          {doctor.github?.hosts?.map((entry) => (
            <Tag
              key={entry.host}
              color={entry.credential === 'available' ? 'success' : 'error'}
              className="keel-compact-tag"
            >
              {entry.host}: {entry.credential === 'available' ? '凭据就绪' : '缺凭据'}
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
            onClick={onRefresh}
            data-testid="refresh-doctor-btn"
          >
            重新检测
          </Button>
        ) : null
      }
    >
      {doctor.blockers.length > 0 && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 8 }}
          title={doctor.blockers.join('；')}
        />
      )}

      <Row gutter={[8, 8]}>
        {doctor.harnesses.map((h) => {
          const isSelected = h.id === doctor.selected_harness
          const cred = credentialBadge(h.credentials.status)
          const CredIcon = cred.icon
          const tier = harnessTierLabel(h.tier)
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
                        当前默认
                      </Tag>
                    )}
                  </Space>
                  <Space size={4} wrap>
                    <Tag color={h.available ? 'success' : 'default'} className="keel-compact-tag">
                      {h.available ? (h.version ?? '已安装') : '未检测到'}
                    </Tag>
                    <Tooltip title={h.credentials.method}>
                      <Tag color={cred.color} icon={<CredIcon />} className="keel-compact-tag">
                        {cred.text}
                      </Tag>
                    </Tooltip>
                  </Space>
                </div>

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
            <span className="keel-meta-pill">
              人工决策 {doctor.autonomy_readiness.human_attention.total_decisions} · 处置{' '}
              {Math.round(doctor.autonomy_readiness.human_attention.total_human_action_ms / 1000)}s
              {' · '}等待{' '}
              {Math.round(doctor.autonomy_readiness.human_attention.total_human_wait_ms / 1000)}s
            </span>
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
                    ? '可降级'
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
                    <span className="mono">{repo.remote_url}</span>
                    {repo.host && <span className="keel-meta-pill">{repo.host}</span>}
                    <span className="keel-meta-pill">{repo.autonomy_preset}</span>
                  </Space>
                  {repo.findings.map((finding) => (
                    <div
                      key={`${repo.repo_id}-${finding.code}`}
                      style={{ color: 'var(--keel-ink-2)', marginLeft: 8, marginTop: 2 }}
                    >
                      [{finding.severity === 'unverified' ? '未核验' : finding.severity}]{' '}
                      {finding.fact} —— 影响：{finding.impact}；建议：
                      {finding.remediation}
                    </div>
                  ))}
                </div>
              )
            })}
          </Space>
        </div>
      )}
    </Card>
  )
}
