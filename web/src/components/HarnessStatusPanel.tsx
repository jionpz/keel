import {
  CheckCircleOutlined,
  ExclamationCircleOutlined,
  QuestionCircleOutlined,
  ReloadOutlined,
} from '@ant-design/icons'
import { Alert, Button, Card, Col, message, Row, Space, Tag, Tooltip } from 'antd'
import type { DoctorHarnessReadiness, DoctorReportResponse } from '../types.js'
import { shortRepo } from '../utils/format.js'
import {
  autonomyPresetLabel,
  findingSeverityLabel,
  humanizeStatusPrefix,
} from '../utils/statusText.js'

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

/** 本机 AI 编程工具与仓库状态面板（仅展示已安装/选中的工具与需关注的仓库提示）。 */
export function HarnessStatusPanel({ doctor, loading, onRefresh }: HarnessStatusPanelProps) {
  const visibleHarnesses = doctor.harnesses.filter(
    (h) => h.available || h.id === doctor.selected_harness,
  )
  const [msgApi, contextHolder] = message.useMessage()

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
          <span>本机运行环境</span>
          <Tag color={doctor.ok ? 'success' : 'error'} className="keel-compact-tag">
            {doctor.ok ? '运行正常' : `有 ${doctor.blockers.length} 项环境问题`}
          </Tag>
          {doctor.git_capability && !doctor.git_capability.ready && (
            <Tooltip title={doctor.git_capability.detail}>
              <Tag color="error" className="keel-compact-tag" data-testid="git-capability-tag">
                Git 环境受阻
              </Tag>
            </Tooltip>
          )}
          {doctor.github?.hosts
            ?.filter((entry) => entry.credential !== 'available')
            .map((entry) => (
              <Tag key={entry.host} color="error" className="keel-compact-tag">
                {entry.host}：缺凭据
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

      {visibleHarnesses.length > 0 && (
        <Row gutter={[8, 8]}>
          {visibleHarnesses.map((h) => {
            const isSelected = h.id === doctor.selected_harness
            const cred = credentialBadge(h.credentials.status)
            const CredIcon = cred.icon
            return (
              <Col xs={24} md={12} key={h.id}>
                <div
                  data-testid={`harness-card-${h.id}`}
                  className={`keel-harness-card${isSelected ? ' selected' : ''}`}
                >
                  <div className="keel-harness-head">
                    <Space size={5} wrap>
                      <strong style={{ fontSize: 12.5 }}>{harnessDisplayName(h.id)}</strong>
                      {isSelected && (
                        <Tag color="green" className="keel-compact-tag">
                          默认
                        </Tag>
                      )}
                    </Space>
                    <Space size={4} wrap>
                      <Tag color={h.available ? 'success' : 'error'} className="keel-compact-tag">
                        {h.available ? (h.version ?? '已安装') : '未安装'}
                      </Tag>
                      <Tooltip title={h.credentials.method}>
                        <Tag color={cred.color} icon={<CredIcon />} className="keel-compact-tag">
                          {cred.text}
                        </Tag>
                      </Tooltip>
                    </Space>
                  </div>
                </div>
              </Col>
            )
          })}
        </Row>
      )}

      {doctor.autonomy_readiness && doctor.autonomy_readiness.repos.length > 0 && (
        <div
          data-testid="repo-readiness-list"
          style={{
            marginTop: visibleHarnesses.length > 0 ? 10 : 0,
            paddingTop: visibleHarnesses.length > 0 ? 8 : 0,
            borderTop: visibleHarnesses.length > 0 ? '1px solid var(--keel-border-1)' : undefined,
          }}
        >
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
                  {repo.findings.map((finding) => (
                    <div
                      key={`${repo.repo_id}-${finding.code}`}
                      style={{
                        color: 'var(--keel-ink-2)',
                        marginLeft: 8,
                        marginTop: 3,
                      }}
                    >
                      [{findingSeverityLabel(finding.severity)}] {finding.fact}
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
