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
            <Tag color="cyan" className="keel-compact-tag">
              本机直接运行
            </Tag>
          )}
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
                    <strong style={{ fontSize: 12 }}>{harnessDisplayName(h.id)}</strong>
                    <Tooltip title={tier.tip}>
                      <Tag className="keel-compact-tag">{tier.label}</Tag>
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

                <div style={{ fontSize: 11, color: 'var(--keel-ink-2)' }}>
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
                  <div style={{ fontSize: 10.5, color: 'var(--keel-ink-3)' }}>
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
    </Card>
  )
}
