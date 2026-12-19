import { MoonOutlined, SunOutlined } from '@ant-design/icons'
import { Alert, Button, Checkbox, Form, Input, Typography } from 'antd'
import { useState } from 'react'
import { readConsoleToken, resolveSafeNextPath, updateConsoleToken } from '../api.js'

interface LoginViewProps {
  readonly isDark: boolean
  readonly onToggleTheme: () => void
  readonly onLoginSuccess?: () => void
}

interface LoginFormValues {
  readonly password?: string
  readonly remember?: boolean
}

function KeelFlowDiagram() {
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

        {/* 节点 1：需求自动接单 */}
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
        <text x="30" y="38" fill="var(--keel-ink)" fontSize="12" fontWeight="700">
          需求自动接单
        </text>
        <text x="30" y="54" fill="var(--keel-ink-3)" fontSize="10.5">
          任务与代码全程留痕
        </text>
        <line x1="80" y1="64" x2="80" y2="78" stroke="var(--keel-emerald)" strokeWidth="1.5" />
        <circle cx="80" cy="78" r="4.5" fill="var(--keel-emerald)" />

        {/* 节点 2：自动开发与验证 */}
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
        <text x="180" y="38" fill="var(--keel-ink)" fontSize="12" fontWeight="700">
          自动开发与验证
        </text>
        <text x="180" y="54" fill="var(--keel-ink-3)" fontSize="10.5">
          测试 · 评审 · 持续推进
        </text>
        <line x1="232" y1="64" x2="232" y2="78" stroke="var(--keel-emerald)" strokeWidth="1.5" />
        <circle cx="232" cy="78" r="4.5" fill="var(--keel-emerald)" />

        {/* 节点 3：安全红线拍板 */}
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
        <text x="334" y="38" fill="var(--keel-red-ink)" fontSize="12" fontWeight="700">
          安全红线拍板
        </text>
        <text x="334" y="54" fill="var(--keel-red-ink)" fontSize="10.5">
          高危改动人工确认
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

        {/* 下方 AI 执行层 */}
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
        <text x="108" y="114" fill="var(--keel-ink)" fontSize="12" fontWeight="700">
          独立 Git 工作区执行
        </text>
        <text x="108" y="130" fill="var(--keel-ink-3)" fontSize="10.5">
          调用本机 AI 编程工具，按项目设置完成验证与交付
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
          window.location.replace(resolveSafeNextPath(window.location.search))
        }
        return
      }
      let body: { error?: string; retry_after_sec?: number } | null = null
      try {
        body = (await res.json()) as { error?: string; retry_after_sec?: number }
      } catch {
        body = null
      }
      if (res.status === 429) {
        const retry =
          body?.retry_after_sec !== undefined
            ? String(body.retry_after_sec)
            : (res.headers.get('retry-after') ?? '60')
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
      <section className="keel-login-poster" aria-label="Keel 工作流程说明">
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
            <div className="keel-login-brand-name">Keel 控制台</div>
            <div className="keel-login-brand-sub">自动化软件研发驾驶舱</div>
          </div>
        </div>

        <div className="keel-login-hero">
          <h1 className="keel-login-headline">后台持续推进研发任务，你只需在关键节点拍板</h1>
          <p className="keel-login-lead">
            从接手 Issue 到开发、验证、评审与按项目设置交付（本地分支、PR 或自动合并），
            常规流程由系统自动推进；遇到受保护文件、异常卡顿或需要业务决策时，统一汇总到控制台等你一键确认。
          </p>
          <KeelFlowDiagram />
        </div>

        <div className="keel-login-poster-foot">
          <span className="keel-meta-pill">本机安全会话</span>
          <span className="keel-meta-pill">全程可回溯留痕</span>
          <span className="keel-meta-pill">高危改动人工把关</span>
        </div>
      </section>

      <section className="keel-login-bench" aria-label="控制台登录">
        <div className="keel-login-theme-btn">
          <Button
            type="text"
            size="small"
            icon={isDark ? <SunOutlined /> : <MoonOutlined />}
            onClick={onToggleTheme}
            aria-label={isDark ? '切换为浅色外观' : '切换为深色外观'}
          >
            {isDark ? '浅色外观' : '深色外观'}
          </Button>
        </div>

        <div className="keel-login-panel">
          <div className="keel-login-panel-head">
            <h2 className="keel-login-panel-title">进入 Keel 控制台</h2>
            <div className="keel-login-panel-sub">
              输入已配置的访问口令（或启动终端显示的随机口令）即可进入
            </div>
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
                placeholder="输入访问口令"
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
            登录状态仅保存在当前浏览器；访问口令可在启动终端日志中查看，或通过{' '}
            <Typography.Text code>KEEL_CONSOLE_PASSWORD</Typography.Text> 固定设置。
          </Typography.Paragraph>
        </div>
      </section>
    </main>
  )
}
