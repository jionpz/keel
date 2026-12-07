import { LockOutlined, MoonOutlined, SunOutlined } from '@ant-design/icons'
import { Alert, Button, Card, Checkbox, Form, Input, Space, Typography } from 'antd'
import { useState } from 'react'
import { readConsoleToken } from '../api.js'

interface LoginViewProps {
  readonly isDark: boolean
  readonly onToggleTheme: () => void
  readonly onLoginSuccess?: () => void
}

interface LoginFormValues {
  readonly password?: string
  readonly remember?: boolean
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
      <Card className="keel-login-card" variant="outlined">
        <Space align="center" size={10} style={{ marginBottom: 12 }}>
          <span className="keel-login-logo" aria-hidden="true">
            <LockOutlined />
          </span>
          <div>
            <Typography.Title level={5} style={{ margin: 0 }}>
              Keel 控制台
            </Typography.Title>
            <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
              AI 自动研发控制台 · 本地安全登录
            </Typography.Text>
          </div>
        </Space>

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
            style={{ marginBottom: 10 }}
          >
            <Input.Password
              id="password"
              autoFocus
              autoComplete="current-password"
              placeholder="输入访问口令（KEEL_CONSOLE_PASSWORD）"
            />
          </Form.Item>

          <Form.Item name="remember" valuePropName="checked" style={{ marginBottom: 12 }}>
            <Checkbox id="remember">保持登录（7 天）</Checkbox>
          </Form.Item>

          {errorText ? (
            <Alert
              type="error"
              showIcon
              role="alert"
              title={errorText}
              style={{ marginBottom: 12 }}
            />
          ) : null}

          <Button type="primary" htmlType="submit" block loading={submitting} id="submit-btn">
            {submitting ? '正在验证…' : '进入控制台'}
          </Button>
        </Form>

        <Typography.Paragraph
          type="secondary"
          style={{ marginTop: 12, marginBottom: 0, fontSize: 11.5 }}
        >
          登录状态仅保存在本机浏览器；访问口令可在启动日志中查看，或通过环境变量{' '}
          <Typography.Text code>KEEL_CONSOLE_PASSWORD</Typography.Text> 指定。
        </Typography.Paragraph>
      </Card>
    </main>
  )
}
