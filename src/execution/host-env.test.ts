import { describe, expect, it } from 'vitest'
import { isControlPlaneSecretKey, sanitizeHostExecutorEnv } from './host-env.js'

describe('sanitizeHostExecutorEnv', () => {
  it('保留宿主 HOME、PATH、代理与用户模型凭据，并剥离控制面凭据与嵌套会话变量', () => {
    const out = sanitizeHostExecutorEnv({
      HOME: '/home/alice',
      PATH: '/usr/local/bin:/usr/bin',
      TMPDIR: '/tmp',
      HTTP_PROXY: 'http://127.0.0.1:7890',
      CODEX_HOME: '/home/alice/.codex',
      PI_AGENT_DIR: '/home/alice/.pi/agent',
      CLAUDE_CONFIG_DIR: '/home/alice/.claude',
      ANTHROPIC_API_KEY: 'sk-ant-user',
      ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
      OPENAI_API_KEY: 'sk-openai-user',
      KEEL_DATABASE_URL: 'postgres://secret/db',
      DATABASE_URL: 'postgres://secret/db',
      PGPASSWORD: 'pg-secret',
      PGHOST: 'localhost',
      PGHOSTADDR: '127.0.0.1',
      PGSSLKEY: '/tmp/client.key',
      PGSSLCERT: '/tmp/client.crt',
      PGSSLROOTCERT: '/tmp/ca.crt',
      PGSSLPASSWORD: 'tls-key-password',
      PGOPTIONS: '-c statement_timeout=1000',
      PGSERVICEFILE: '/tmp/pg_service.conf',
      KEEL_CONSOLE_PASSWORD: 'console-password',
      KEEL_AUTOMATION_TOKEN: 'auto-token',
      KEEL_REVIEW_HMAC_SECRET: 'review-hmac-secret',
      KEEL_GITHUB_TOKEN: 'gho_keel',
      GITHUB_TOKEN: 'gho_github',
      GH_TOKEN: 'gho_gh',
      GITHUB_ENTERPRISE_TOKEN: 'gho_ghes',
      GH_ENTERPRISE_TOKEN: 'gho_ghes2',
      CLAUDECODE: '1',
      CLAUDE_CODE_SESSION_ID: 'parent-session',
      CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1',
      CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/sock',
      JSTACK_SESSION_ID: 'jstack-1',
      PI_SESSION_ID: 'pi-1',
      CODEX_SESSION_ID: 'codex-1',
      CODEX_THREAD_ID: 'thread-1',
      CURSOR_CONVERSATION_ID: 'cursor-1',
      WORKLOOP_SESSION_ID: 'wl-1',
    })

    expect(out.HOME).toBe('/home/alice')
    expect(out.PATH).toBe('/usr/local/bin:/usr/bin')
    expect(out.HTTP_PROXY).toBe('http://127.0.0.1:7890')
    expect(out.CODEX_HOME).toBe('/home/alice/.codex')
    expect(out.PI_AGENT_DIR).toBe('/home/alice/.pi/agent')
    expect(out.CLAUDE_CONFIG_DIR).toBe('/home/alice/.claude')
    expect(out.ANTHROPIC_API_KEY).toBe('sk-ant-user')
    expect(out.ANTHROPIC_BASE_URL).toBe('https://api.anthropic.com')
    expect(out.OPENAI_API_KEY).toBe('sk-openai-user')
    expect(out.GIT_TERMINAL_PROMPT).toBe('0')

    for (const removed of [
      'KEEL_DATABASE_URL',
      'DATABASE_URL',
      'PGPASSWORD',
      'PGHOST',
      'PGHOSTADDR',
      'PGSSLKEY',
      'PGSSLCERT',
      'PGSSLROOTCERT',
      'PGSSLPASSWORD',
      'PGOPTIONS',
      'PGSERVICEFILE',
      'KEEL_CONSOLE_PASSWORD',
      'KEEL_AUTOMATION_TOKEN',
      'KEEL_REVIEW_HMAC_SECRET',
      'KEEL_GITHUB_TOKEN',
      'GITHUB_TOKEN',
      'GH_TOKEN',
      'GITHUB_ENTERPRISE_TOKEN',
      'GH_ENTERPRISE_TOKEN',
      'CLAUDECODE',
      'CLAUDE_CODE_SESSION_ID',
      'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST',
      'CLAUDE_CODE_MESSAGING_SOCKET',
      'JSTACK_SESSION_ID',
      'PI_SESSION_ID',
      'CODEX_SESSION_ID',
      'CODEX_THREAD_ID',
      'CURSOR_CONVERSATION_ID',
      'WORKLOOP_SESSION_ID',
    ]) {
      expect(out[removed]).toBeUndefined()
    }
  })

  it('不修改入参对象，且按 commitAuthor 注入并清理 Git 作者信息', () => {
    const source: NodeJS.ProcessEnv = { HOME: '/home/bob', KEEL_GITHUB_TOKEN: 'secret' }
    const out = sanitizeHostExecutorEnv(source, {
      commitAuthor: { name: ' Alice\r\n ', email: 'alice@example.com\0' },
    })

    expect(source.KEEL_GITHUB_TOKEN).toBe('secret')
    expect(source.GIT_AUTHOR_NAME).toBeUndefined()
    expect(out.GIT_AUTHOR_NAME).toBe('Alice')
    expect(out.GIT_AUTHOR_EMAIL).toBe('alice@example.com')
    expect(out.GIT_COMMITTER_NAME).toBe('Alice')
    expect(out.GIT_COMMITTER_EMAIL).toBe('alice@example.com')
  })

  it('commitAuthor 为空时回退默认 Keel 身份', () => {
    const out = sanitizeHostExecutorEnv({}, { commitAuthor: { name: '  ', email: '\n' } })
    expect(out.GIT_AUTHOR_NAME).toBe('Keel Managed Executor')
    expect(out.GIT_AUTHOR_EMAIL).toBe('keel-managed@invalid')
  })
})

describe('isControlPlaneSecretKey', () => {
  it('识别常见控制面与凭据键名', () => {
    expect(isControlPlaneSecretKey('KEEL_DATABASE_URL')).toBe(true)
    expect(isControlPlaneSecretKey('DATABASE_URL')).toBe(true)
    expect(isControlPlaneSecretKey('PGPASSWORD')).toBe(true)
    expect(isControlPlaneSecretKey('KEEL_GITHUB_TOKEN')).toBe(true)
    expect(isControlPlaneSecretKey('OPENAI_API_KEY')).toBe(true)
    expect(isControlPlaneSecretKey('PATH')).toBe(false)
    expect(isControlPlaneSecretKey('HOME')).toBe(false)
  })
})
