export interface HostExecutorEnvOptions {
  readonly commitAuthor?: { readonly name: string; readonly email: string }
  /** 运行时签发的规范执行 ID（写入 KEEL_EXECUTION_ID，不伪造上游原生 Session ID）。 */
  readonly executionId?: string
  /** 隔离的 jstack 状态目录（写入 JSTACK_STATE_DIR，避免多任务状态污染）。 */
  readonly jstackStateDir?: string
}

const CONTROL_PLANE_ENV_KEYS = new Set([
  'KEEL_DATABASE_URL',
  'DATABASE_URL',
  'PGPASSWORD',
  'PGUSER',
  'PGHOST',
  'PGHOSTADDR',
  'PGPORT',
  'PGDATABASE',
  'PGSSLMODE',
  'PGSSLKEY',
  'PGSSLCERT',
  'PGSSLROOTCERT',
  'PGSSLPASSWORD',
  'PGOPTIONS',
  'PGPASSFILE',
  'PGSERVICE',
  'PGSERVICEFILE',
  'KEEL_CONSOLE_PASSWORD',
  'KEEL_AUTOMATION_TOKEN',
  'KEEL_REVIEW_HMAC_SECRET',
  'KEEL_GITHUB_TOKEN',
  'KEEL_GITHUB_TOKENS',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'GH_ENTERPRISE_TOKEN',
])

const NESTED_HARNESS_ENV_KEYS = new Set([
  'CLAUDECODE',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_HOST_SESSION_ID',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST',
  'CLAUDE_CODE_MODEL_CATALOG',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_HOST_AUTH_ENV_VAR',
  'CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH',
  'JSTACK_SESSION_ID',
  'PI_SESSION_ID',
  'CODEX_SESSION_ID',
  'CODEX_THREAD_ID',
  'CURSOR_CONVERSATION_ID',
  'WORKLOOP_SESSION_ID',
])

const CONTROL_PLANE_SECRET_PATTERN =
  /(?:^|_)(?:TOKENS?|SECRET|PASSWORD|PASSWD|CREDENTIALS?|API_KEY|PRIVATE_KEY|COOKIE)(?:_|$)|^KEEL_DATABASE_URL$|^DATABASE_URL$|^PGPASSWORD$/i

/** 用于控制面脱敏：识别可能包含敏感凭据的环境变量名。 */
export function isControlPlaneSecretKey(key: string): boolean {
  return CONTROL_PLANE_SECRET_PATTERN.test(key)
}

/**
 * 为宿主直连执行构造子进程环境：
 * 保留用户 HOME、PATH、代理及模型凭据（ANTHROPIC_* / OPENAI_* 等），
 * 只剥离 Keel 控制面/数据库/GitHub 网关凭据与父 Harness 嵌套会话变量。
 */
export function sanitizeHostExecutorEnv(
  source: NodeJS.ProcessEnv = process.env,
  options: HostExecutorEnvOptions = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue
    if (CONTROL_PLANE_ENV_KEYS.has(key) || key.startsWith('KEEL_GITHUB_TOKEN_')) {
      continue
    }
    if (NESTED_HARNESS_ENV_KEYS.has(key)) continue
    env[key] = value
  }
  env.GIT_TERMINAL_PROMPT = '0'
  if (options.commitAuthor !== undefined) {
    const name = sanitizeGitValue(options.commitAuthor.name) || 'Keel Managed Executor'
    const email = sanitizeGitValue(options.commitAuthor.email) || 'keel-managed@invalid'
    env.GIT_AUTHOR_NAME = name
    env.GIT_AUTHOR_EMAIL = email
    env.GIT_COMMITTER_NAME = name
    env.GIT_COMMITTER_EMAIL = email
  }
  if (options.executionId !== undefined && options.executionId.trim() !== '') {
    const execId = sanitizeGitValue(options.executionId).trim()
    if (execId !== '') env.KEEL_EXECUTION_ID = execId
  }
  if (options.jstackStateDir !== undefined && options.jstackStateDir.trim() !== '') {
    const stateDir = sanitizeGitValue(options.jstackStateDir).trim()
    if (stateDir !== '') env.JSTACK_STATE_DIR = stateDir
  }
  return env
}

function sanitizeGitValue(value: string): string {
  return value.replaceAll(/[\r\n\0]/g, '').trim()
}
