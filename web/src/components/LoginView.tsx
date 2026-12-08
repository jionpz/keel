import { MoonOutlined, SunOutlined } from '@ant-design/icons'
import { Alert, Button, Checkbox, Form, Input, Typography } from 'antd'
import { useState } from 'react'
import { readConsoleToken, updateConsoleToken } from '../api.js'

interface LoginViewProps {
  readonly isDark: boolean
  readonly onToggleTheme: () => void
  readonly onLoginSuccess?: () => void
}

interface LoginFormValues {
  readonly password?: string
  readonly remember?: boolean
}

function KeelArchitectureDiagram() {
  return (
    <div className="keel-login-diagram" aria-hidden="true">
      <svg
        width="100%"
        viewBox="0 0 460 158"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        style={{ display: 'block' }}
        aria-hidden="true"
      >
        {/* 主龙骨基准线 */}
        <line
          x1="18"
          y1="78"
          x2="442"
          y2="78"
          stroke="var(--keel-border-strong)"
          strokeWidth="1.5"
          strokeDasharray="4 4"
        />
        <line x1="40" y1="78" x2="296" y2="78" stroke="var(--keel-emerald)" strokeWidth="2.5" />

        {/* 节点 1：Fact Plane */}
        <rect
          x="18"
          y="20"
          width="124"
          height="44"
          rx="5"
          fill="var(--keel-surface-subtle)"
          stroke="var(--keel-border-strong)"
          strokeWidth="1.2"
        />
        <rect x="18" y="20" width="3.5" height="44" rx="1.5" fill="var(--keel-emerald)" />
        <text
          x="30"
          y="38"
          fill="var(--keel-ink)"
          fontSize="11.5"
          fontWeight="700"
          fontFamily="var(--keel-mono)"
        >
          Fact Plane
        </text>
        <text x="30" y="54" fill="var(--keel-ink-3)" fontSize="10.5">
          PostgreSQL · 私有 Git
        </text>
        <line x1="80" y1="64" x2="80" y2="78" stroke="var(--keel-emerald)" strokeWidth="1.5" />
        <circle cx="80" cy="78" r="4.5" fill="var(--keel-emerald)" />

        {/* 节点 2：Control Plane */}
        <rect
          x="168"
          y="20"
          width="128"
          height="44"
          rx="5"
          fill="var(--keel-surface-subtle)"
          stroke="var(--keel-emerald)"
          strokeWidth="1.4"
        />
        <rect x="168" y="20" width="3.5" height="44" rx="1.5" fill="var(--keel-emerald)" />
        <text
          x="180"
          y="38"
          fill="var(--keel-ink)"
          fontSize="11.5"
          fontWeight="700"
          fontFamily="var(--keel-mono)"
        >
          Control Plane
        </text>
        <text x="180" y="54" fill="var(--keel-ink-3)" fontSize="10.5">
          状态转移 · 决策接纳
        </text>
        <line x1="232" y1="64" x2="232" y2="78" stroke="var(--keel-emerald)" strokeWidth="1.5" />
        <circle cx="232" cy="78" r="4.5" fill="var(--keel-emerald)" />

        {/* 节点 3：受控网关 & 红线拍板 */}
        <rect
          x="322"
          y="20"
          width="120"
          height="44"
          rx="5"
          fill="var(--keel-red-wash)"
          stroke="var(--keel-red-border)"
          strokeWidth="1.2"
        />
        <rect x="322" y="20" width="3.5" height="44" rx="1.5" fill="var(--keel-red)" />
        <text
          x="334"
          y="38"
          fill="var(--keel-red-ink)"
          fontSize="11.5"
          fontWeight="700"
          fontFamily="var(--keel-mono)"
        >
          Redline Gate
        </text>
        <text x="334" y="54" fill="var(--keel-red-ink)" fontSize="10.5">
          受保护路径人工拍板
        </text>
        <line x1="382" y1="64" x2="382" y2="78" stroke="var(--keel-red)" strokeWidth="1.5" />
        <circle
          cx="382"
          cy="78"
          r="4.5"
          fill="var(--keel-surface)"
          stroke="var(--keel-red)"
          strokeWidth="2"
        />

        {/* 下方 Execution Plane */}
        <rect
          x="92"
          y="96"
          width="276"
          height="44"
          rx="5"
          fill="var(--keel-surface-subtle)"
          stroke="var(--keel-border)"
          strokeWidth="1.2"
        />
        <line
          x1="232"
          y1="78"
          x2="232"
          y2="96"
          stroke="var(--keel-border-strong)"
          strokeWidth="1.5"
        />
        <text
          x="108"
          y="114"
          fill="var(--keel-ink)"
          fontSize="11.5"
          fontWeight="700"
          fontFamily="var(--keel-mono)"
        >
          Execution Plane
        </text>
        <text x="108" y="130" fill="var(--keel-ink-3)" fontSize="10.5">
          宿主直连 omp / pi / claude / codex · 只读回传结构化结果
        </text>
      </svg>
    </div>
  )
}

export function LoginView({ isDark, onToggleTheme, onLoginSuccess }: LoginViewProps) {
  const [submitting, setSubmitting] = useState(false)
  const [errorText, setErrorText] = useState('')

  const handleFinish = async (values: LoginFormValues) => {
    const password = values.password ?? ''
    if (!password) {
      setErrorText('请输入控制台口令')
      return
    }
    setSubmitting(true)
    setErrorText('')
    try {
      const res = await fetch('/api/login', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-keel-console': readConsoleToken(),
        },
        body: JSON.stringify({ password, remember: Boolean(values.remember) }),
      })
      if (res.ok) {
        const headerCsrf = res.headers.get('x-keel-csrf-token')?.trim() ?? ''
        let bodyCsrf = ''
        try {
          const okBody = (await res.json()) as { csrf_token?: string }
          bodyCsrf = typeof okBody.csrf_token === 'string' ? okBody.csrf_token : ''
        } catch {
          // 兼容无 JSON body 的响应
        }
        const rotatedCsrf = bodyCsrf !== '' ? bodyCsrf : headerCsrf
        if (rotatedCsrf !== '') {
          updateConsoleToken(rotatedCsrf)
        }
        if (onLoginSuccess) {
          onLoginSuccess()
        } else {
          window.location.replace('/')
        }
        return
      }
      let body: { error?: string } | null = null
      try {
        body = (await res.json()) as { error?: string }
      } catch {
        body = null
      }
      if (res.status === 429) {
        const retry = res.headers.get('retry-after') ?? '60'
        setErrorText(`尝试过多，请 ${retry} 秒后再试`)
      } else {
        setErrorText(body?.error || `登录失败（HTTP ${res.status}）`)
      }
    } catch {
      setErrorText('无法连接控制台，请确认 keel console 正在运行')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <main className="keel-login-shell">
      <section className="keel-login-poster" aria-label="Keel 系统架构说明">
        <div className="keel-login-poster-head">
          <span className="keel-login-logo" aria-hidden="true">
            <svg
              width="18"
              height="18"
              viewBox="0 0 18 18"
              fill="none"
              stroke="var(--keel-emerald)"
              strokeWidth="1.9"
              aria-hidden="true"
            >
              <path
                d="M9 2v13M4 6.5l5 3.2 5-3.2M5.2 12.2L9 15l3.8-2.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </span>
          <div>
            <div className="keel-login-brand-name">Keel · 龙骨运行层</div>
            <div className="keel-login-brand-sub">AI 工程研发控制台</div>
          </div>
        </div>

        <div className="keel-login-hero">
          <h1 className="keel-login-headline">持久推进软件研发流水线，人工仅在安全红线处拍板</h1>
          <p className="keel-login-lead">
            由 jstack 固定路线驱动规划、开发、验证、评审与受控 PR
            交付；所有事实状态落入持久化台账，控制台只做只读投影与受控事务转发。
          </p>
          <KeelArchitectureDiagram />
        </div>

        <div className="keel-login-poster-foot">
          <span className="keel-meta-pill">本机回环校验</span>
          <span className="keel-meta-pill">零外部 CDN 连接</span>
          <span className="keel-meta-pill">只读事实投影</span>
        </div>
      </section>

      <section className="keel-login-bench" aria-label="控制台登录">
        <div className="keel-login-theme-btn">
          <Button
            type="text"
            size="small"
            icon={isDark ? <SunOutlined /> : <MoonOutlined />}
            onClick={onToggleTheme}
            aria-label={isDark ? '切换到亮色主题' : '切换到暗色主题'}
          >
            {isDark ? '亮色' : '暗色'}
          </Button>
        </div>

        <div className="keel-login-panel">
          <div className="keel-login-panel-head">
            <h2 className="keel-login-panel-title">进入 Keel 控制台</h2>
            <div className="keel-login-panel-sub">输入本机访问口令以建立加密会话</div>
          </div>

          <Form<LoginFormValues>
            id="login-form"
            layout="vertical"
            initialValues={{ remember: false }}
            onFinish={(vals) => void handleFinish(vals)}
          >
            <Form.Item
              label="访问口令"
              name="password"
              htmlFor="password"
              style={{ marginBottom: 12 }}
            >
              <Input.Password
                id="password"
                size="middle"
                autoFocus
                autoComplete="current-password"
                placeholder="输入访问口令（KEEL_CONSOLE_PASSWORD）"
              />
            </Form.Item>

            <Form.Item name="remember" valuePropName="checked" style={{ marginBottom: 14 }}>
              <Checkbox id="remember">保持登录（7 天）</Checkbox>
            </Form.Item>

            {errorText ? (
              <Alert
                type="error"
                showIcon
                role="alert"
                title={errorText}
                style={{ marginBottom: 14 }}
              />
            ) : null}

            <Button
              type="primary"
              size="middle"
              htmlType="submit"
              block
              loading={submitting}
              id="submit-btn"
            >
              {submitting ? '正在验证…' : '进入控制台'}
            </Button>
          </Form>

          <Typography.Paragraph
            type="secondary"
            style={{ margin: 0, fontSize: 12, lineHeight: 1.55 }}
          >
            登录状态仅保存在本机浏览器；访问口令可在启动日志中查看，或通过环境变量{' '}
            <Typography.Text code>KEEL_CONSOLE_PASSWORD</Typography.Text> 指定。
          </Typography.Paragraph>
        </div>
      </section>
    </main>
  )
}
