/**
 * 真实隔离验收战役场景执行器（#501 / #495）。
 *
 * 严格使用被验发行安装包（`<installDir>/dist/cli/index.js`）子进程与独立临时 PG / 工作目录：
 * - 写入前强制核验显式授权隔离仓库、非生产目标数据库与整场累计预算；
 * - 按 `runId` 持久化对账台账（`run-ledger.json`），支持崩溃/中断重跑时先查远端再续跑，绝不重复开单或重复合并；
 * - 仅清理本 `runId` 创建的临时标签、临时工作目录与未合并探测资源。
 */

import { type ChildProcess, execFile, execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { Client } from 'pg'
import { validateRoutePackage } from '../control/managed/route-protocol.js'
import { authEnvFor, gitAuthSecrets, redactSecrets } from '../fact/github-auth.js'
import { GitHubProvider } from '../fact/github-provider.js'
import { parseRemoteUrl } from '../fact/github-remote.js'
import type {
  AcceptanceScenarioExecutionContext,
  ScenarioExecutionOutcome,
} from './campaign-runner.js'
import type { CampaignScenarioSpec } from './campaign-types.js'

const execFileAsync = promisify(execFile)

interface RunScenarioLedger {
  readonly runId: string
  readonly scenarioId: string
  readonly acceptanceRepo: string
  readonly label: string
  readonly issueNumber?: number
  readonly issueUrl?: string
  readonly prNumber?: number
  readonly prUrl?: string
  readonly headBranch?: string
  readonly headSha?: string
  readonly mergeSha?: string
  readonly completed?: boolean
}

function readLedger(path: string): RunScenarioLedger | null {
  if (!existsSync(path)) return null
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as RunScenarioLedger
  } catch {
    return null
  }
}

function writeLedger(path: string, ledger: RunScenarioLedger): void {
  writeFileSync(path, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
}

function resolveToken(env: NodeJS.ProcessEnv): string | undefined {
  for (const key of ['KEEL_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'] as const) {
    const val = env[key]?.trim()
    if (val) return val
  }
  return undefined
}

function canonicalSlugOf(remoteUrl: string): string | null {
  const parsed = parseRemoteUrl(remoteUrl)
  if (!parsed.ok) return null
  const authority = parsed.value.authority ?? parsed.value.host
  return `${authority}/${parsed.value.owner}/${parsed.value.repo}`.toLowerCase()
}

/**
 * 写入前外部数据库安全预检：拒绝生产库名及包含非授权仓库记录的共享数据库。
 */
export async function verifyExternalAcceptanceDatabaseSafety(
  dbUrl: string,
  authorizedRepoSlug: string,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  let parsed: URL
  try {
    parsed = new URL(dbUrl)
  } catch {
    return { ok: false, reason: '验收数据库 URL 无法解析' }
  }
  const dbName = decodeURIComponent(parsed.pathname.replace(/^\//, '')).toLowerCase()
  if (dbName === '' || dbName === 'keel' || dbName.includes('prod')) {
    return { ok: false, reason: `拒绝直连生产或保留数据库 (${dbName || 'unknown'})` }
  }
  const client = new Client({ connectionString: dbUrl, connectionTimeoutMillis: 8_000 })
  try {
    await client.connect()
    const reg = await client.query<{ tbl: string | null }>(
      "SELECT to_regclass('public.repo') AS tbl",
    )
    if (reg.rows[0]?.tbl !== null) {
      const repos = await client.query<{ remote_url: string }>('SELECT remote_url FROM repo')
      const expected = authorizedRepoSlug.toLowerCase()
      for (const row of repos.rows) {
        const slug = canonicalSlugOf(row.remote_url)
        if (slug !== expected) {
          return {
            ok: false,
            reason: `外部数据库已存在非目标仓库记录 (${slug ?? row.remote_url})，拒绝混用非隔离库`,
          }
        }
      }
    }
    return { ok: true }
  } catch (error) {
    return {
      ok: false,
      reason: `验收数据库预检连接失败: ${error instanceof Error ? error.message : String(error)}`,
    }
  } finally {
    await client.end().catch(() => undefined)
  }
}

async function provisionIsolatedPgCluster(workRoot: string): Promise<{
  readonly dbUrl: string
  readonly stopAndClean: () => Promise<void>
}> {
  const socketDir = join(workRoot, 'pg-sock')
  const dataDir = join(workRoot, 'pg-data')
  const logFile = join(workRoot, 'postgres.log')
  mkdirSync(socketDir, { recursive: true, mode: 0o700 })
  const pgEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
    HOME: process.env.HOME ?? tmpdir(),
    LANG: 'C',
    LC_ALL: 'C',
  }
  await execFileAsync(
    'initdb',
    ['-D', dataDir, '-A', 'trust', '-U', 'keel', '--no-locale', '-E', 'UTF8'],
    { env: pgEnv, timeout: 30_000 },
  )
  await execFileAsync(
    'pg_ctl',
    [
      '-D',
      dataDir,
      '-l',
      logFile,
      '-o',
      `-k '${socketDir.replaceAll("'", "'\\''")}' -h '' -c fsync=off -c synchronous_commit=off -c full_page_writes=off`,
      '-w',
      'start',
    ],
    { env: pgEnv, timeout: 30_000 },
  )
  let stopped = false
  const stopAndClean = async () => {
    if (stopped) return
    stopped = true
    await execFileAsync('pg_ctl', ['-D', dataDir, '-m', 'fast', '-w', 'stop'], {
      env: pgEnv,
      timeout: 20_000,
    }).catch(() => undefined)
  }
  try {
    await execFileAsync('createdb', ['-h', socketDir, '-U', 'keel', 'keel_acc'], {
      env: pgEnv,
      timeout: 20_000,
    })
  } catch (error) {
    await stopAndClean()
    throw error
  }
  const dbUrl = `postgres://keel@localhost/keel_acc?host=${encodeURIComponent(socketDir)}`
  return { dbUrl, stopAndClean }
}

function githubApiBaseUrl(
  host: string,
  origin: string | undefined,
  env: NodeJS.ProcessEnv,
): string {
  const override = env.KEEL_GITHUB_API_ROOT?.trim()
  if (override) return override.replace(/\/+$/, '')
  return host === 'github.com' ? 'https://api.github.com' : `${origin ?? `https://${host}`}/api/v3`
}

async function ensureGitHubLabel(
  remoteUrl: string,
  token: string,
  label: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const parsed = parseRemoteUrl(remoteUrl)
  if (!parsed.ok) throw new Error(parsed.error.detail)
  const { owner, repo, host, origin } = parsed.value
  const base = githubApiBaseUrl(host, origin, env)
  const res = await fetch(`${base}/repos/${owner}/${repo}/labels`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: JSON.stringify({
      name: label,
      color: '0e8a16',
      description: 'Keel isolated acceptance campaign probe',
    }),
  })
  if (res.status !== 201 && res.status !== 422) {
    const txt = await res.text().catch(() => '')
    throw new Error(`创建临时验收标签失败 (HTTP ${res.status}): ${txt.slice(0, 300)}`)
  }
}

async function deleteGitHubLabel(
  remoteUrl: string,
  token: string,
  label: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const parsed = parseRemoteUrl(remoteUrl)
  if (!parsed.ok) return
  const { owner, repo, host, origin } = parsed.value
  const base = githubApiBaseUrl(host, origin, env)
  await fetch(`${base}/repos/${owner}/${repo}/labels/${encodeURIComponent(label)}`, {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  }).catch(() => undefined)
}

function buildInstalledCliEnv(
  context: AcceptanceScenarioExecutionContext,
  dbUrl: string,
  keelHome: string,
  token: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: context.env.PATH ?? process.env.PATH ?? '/usr/bin:/bin',
    HOME: context.env.HOME ?? process.env.HOME ?? tmpdir(),
    TMPDIR: context.env.TMPDIR ?? process.env.TMPDIR ?? tmpdir(),
    KEEL_DATABASE_URL: dbUrl,
    KEEL_HOME: keelHome,
    KEEL_GITHUB_TOKEN: token,
  }
  for (const key of [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'OPENAI_API_KEY',
    'CODEX_API_KEY',
    'OPENCODE_API_KEY',
    'DEEPSEEK_API_KEY',
    'KEEL_MODEL',
    'KEEL_MODEL_PROFILES_FILE',
    'KEEL_MODEL_PROFILE',
    'KEEL_MANAGED_HARNESS_ROUTING_FILE',
    'KEEL_GITHUB_API_ROOT',
  ] as const) {
    const val = context.env[key]?.trim()
    if (val) env[key] = val
  }
  return env
}

async function runCliCommand(
  cliEntry: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  secrets: readonly string[],
  timeoutMs = 60_000,
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  try {
    const res = await execFileAsync(process.execPath, [cliEntry, ...args], {
      cwd,
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
    })
    return { stdout: res.stdout, stderr: res.stderr }
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error)
    throw new Error(redactSecrets(raw, secrets))
  }
}

function resolveRoutePackage(
  context: AcceptanceScenarioExecutionContext,
  workRoot: string,
): { readonly ok: true; readonly path: string } | { readonly ok: false; readonly reason: string } {
  const explicit = context.routePackagePath?.trim()
  if (explicit && existsSync(explicit)) {
    const parsed = JSON.parse(readFileSync(explicit, 'utf8')) as {
      completion_target?: unknown
    }
    const validated = validateRoutePackage(parsed)
    if (!validated.ok) {
      return { ok: false, reason: `route 包校验失败: ${validated.error.detail}` }
    }
    if (validated.value.package.completion_target !== 'merged') {
      return {
        ok: false,
        reason: `隔离验收要求 completion_target=merged 的 route 包（当前为 ${validated.value.package.completion_target}）`,
      }
    }
    return { ok: true, path: resolve(explicit) }
  }
  const dest = join(workRoot, 'route-package-merged.json')
  try {
    // 仅从 PATH 中的 jstack 可执行文件导出：优先协商 advisory 规划契约，旧版 jstack CLI 自动回退 strict 2.0
    let out: string
    try {
      out = execFileSync(
        'jstack',
        [
          'managed-export',
          '--route',
          '--protocol-version',
          '2.0',
          '--planning-contract',
          'advisory',
          '--completion-target',
          'merged',
        ],
        { encoding: 'utf8', env: context.env, timeout: 15_000 },
      )
    } catch {
      out = execFileSync(
        'jstack',
        ['managed-export', '--route', '--protocol-version', '2.0', '--completion-target', 'merged'],
        { encoding: 'utf8', env: context.env, timeout: 15_000 },
      )
    }
    const validated = validateRoutePackage(JSON.parse(out))
    if (!validated.ok) {
      return { ok: false, reason: `导出 route 包校验失败: ${validated.error.detail}` }
    }
    writeFileSync(dest, out, 'utf8')
    return { ok: true, path: dest }
  } catch {
    return {
      ok: false,
      reason:
        '缺少 completion_target=merged 的 route 包（请传入 --route-package 或 KEEL_JSTACK_ROUTE_PACKAGE）',
    }
  }
}

async function stopChildProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise<void>((resolveStop) => {
    const killer = setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL')
    }, 10_000)
    child.once('exit', () => {
      clearTimeout(killer)
      resolveStop()
    })
    child.kill('SIGTERM')
  })
}

/**
 * 构建使用正式安装目录 CLI 子进程的真实场景执行器（#501）。
 */
export function createInstalledAcceptanceScenarioExecutor(): (
  spec: CampaignScenarioSpec,
  context: AcceptanceScenarioExecutionContext,
) => Promise<ScenarioExecutionOutcome> {
  return async (spec, context) => {
    if (spec.id !== 'happy_path_merge') {
      return {
        status: 'NOT_RUN',
        duration_ms: 0,
        recovery_latency_ms: null,
        duplicate_actions: 0,
        evidence_refs: [],
        failure_reason: `步骤 03（#501）仅跑通 happy_path_merge 最小真实交付；场景 ${spec.id} 由全矩阵票 #515 执行`,
      }
    }

    const token = resolveToken(context.env)
    if (!token) {
      return {
        status: 'BLOCKED_MISSING_PREREQ',
        duration_ms: 0,
        recovery_latency_ms: null,
        duplicate_actions: 0,
        evidence_refs: [],
        failure_reason: '缺少 GitHub 写凭据',
      }
    }

    const cliEntry = join(resolve(context.installDir), 'dist', 'cli', 'index.js')
    if (!existsSync(cliEntry)) {
      return {
        status: 'BLOCKED_MISSING_PREREQ',
        duration_ms: 0,
        recovery_latency_ms: null,
        duplicate_actions: 0,
        evidence_refs: [],
        failure_reason: `安装目录缺少可执行入口: ${cliEntry}`,
      }
    }

    const secrets = gitAuthSecrets(token)
    const startedAt = Date.now()
    const workRoot = await mkdtemp(join(tmpdir(), 'keel-acc-run-'))
    const stateDir = context.stateDir ? resolve(context.stateDir) : workRoot
    mkdirSync(stateDir, { recursive: true })
    const ledgerPath = join(stateDir, `${context.runId}-${spec.id}.json`)

    const routePkg = resolveRoutePackage(context, workRoot)
    if (!routePkg.ok) {
      await rm(workRoot, { recursive: true, force: true })
      return {
        status: 'BLOCKED_MISSING_PREREQ',
        duration_ms: 0,
        recovery_latency_ms: null,
        duplicate_actions: 0,
        evidence_refs: [],
        failure_reason: routePkg.reason,
      }
    }

    const provider = new GitHubProvider({ token })
    const existingLedger = readLedger(ledgerPath)

    // 重启/重跑幂等对账：若上次运行已真实合并并关闭原单，绝不重复开单或重复合并
    if (existingLedger?.issueNumber !== undefined) {
      const remoteIssue = await provider.getIssue(context.remoteUrl, existingLedger.issueNumber)
      const linkedPrs = await provider.listLinkedPullRequests(
        context.remoteUrl,
        existingLedger.issueNumber,
      )
      const linked = linkedPrs.ok ? linkedPrs.value[0] : undefined
      const prNum = existingLedger.prNumber ?? linked?.number
      if (prNum !== undefined) {
        const prState = await provider.getPullRequest({
          repoId: existingLedger.runId,
          remoteUrl: context.remoteUrl,
          number: prNum,
        })
        if (
          prState.ok &&
          prState.value.merged &&
          remoteIssue.ok &&
          remoteIssue.value.state === 'closed'
        ) {
          await rm(workRoot, { recursive: true, force: true })
          return {
            status: 'PASSED',
            duration_ms: Date.now() - startedAt,
            recovery_latency_ms: null,
            duplicate_actions: 0,
            evidence_refs: [
              existingLedger.issueUrl ?? `issue#${existingLedger.issueNumber}`,
              existingLedger.prUrl ?? prState.value.url,
              ...(prState.value.mergeSha ? [`merge:${prState.value.mergeSha}`] : []),
            ],
            failure_reason: null,
            tasks_count: 1,
            human_interventions: 0,
            human_action_ms: 0,
            human_wait_ms: 0,
            delivery_cost_usd: null,
          }
        }
      }
    }

    let pgStop: (() => Promise<void>) | undefined
    let serveChild: ChildProcess | undefined
    let repoId = ''
    let createdLabel: string | undefined
    let createdIssueNumber: number | undefined
    let createdIssueUrl: string | undefined
    let trackedPrNumber: number | undefined
    let trackedPrUrl: string | undefined
    let trackedBranch: string | undefined
    let mergedOk = false

    try {
      let dbUrl: string
      if (context.acceptanceDatabaseUrl) {
        const check = await verifyExternalAcceptanceDatabaseSafety(
          context.acceptanceDatabaseUrl,
          context.acceptanceRepo,
        )
        if (!check.ok) {
          return {
            status: 'BLOCKED_MISSING_PREREQ',
            duration_ms: Date.now() - startedAt,
            recovery_latency_ms: null,
            duplicate_actions: 0,
            evidence_refs: [],
            failure_reason: check.reason,
          }
        }
        dbUrl = context.acceptanceDatabaseUrl
      } else {
        const pg = await provisionIsolatedPgCluster(workRoot)
        dbUrl = pg.dbUrl
        pgStop = pg.stopAndClean
      }

      const keelHome = join(workRoot, 'keel-home')
      const localRepo = join(workRoot, 'local-repo')
      mkdirSync(keelHome, { recursive: true })
      const cliEnv = buildInstalledCliEnv(context, dbUrl, keelHome, token)

      // 1. 迁移隔离数据库
      await runCliCommand(
        cliEntry,
        ['db-migrate', 'up', '--allow-empty-init'],
        cliEnv,
        workRoot,
        secrets,
      )

      // 2. 克隆授权目标分支到隔离工作目录
      const cloneEnv: NodeJS.ProcessEnv = {
        PATH: cliEnv.PATH ?? '/usr/bin:/bin',
        HOME: cliEnv.HOME ?? tmpdir(),
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
        ...authEnvFor(context.remoteUrl, token, cliEnv),
      }
      await execFileAsync(
        'git',
        ['clone', '--branch', context.targetBranch, context.remoteUrl, localRepo],
        { env: cloneEnv, timeout: 60_000 },
      )
      await execFileAsync('git', ['-C', localRepo, 'config', 'user.name', 'Keel Acceptance'], {
        env: cloneEnv,
      })
      await execFileAsync(
        'git',
        ['-C', localRepo, 'config', 'user.email', 'keel-acceptance@invalid'],
        { env: cloneEnv },
      )
      await execFileAsync('git', ['-C', localRepo, 'config', 'commit.gpgsign', 'false'], {
        env: cloneEnv,
      })

      const runShort =
        context.runId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || randomUUID().slice(0, 8)
      const label = existingLedger?.label ?? `keel-acc-${runShort}`
      createdLabel = label

      // 3. 注册仓库并发布带 required-checks 的高自治策略
      const regOut = await runCliCommand(
        cliEntry,
        [
          'register-repo',
          context.remoteUrl,
          '--default-branch',
          context.targetBranch,
          '--local-path',
          localRepo,
          '--issue-label',
          label,
          '--issue-writeback',
          'comment_and_close',
          '--route-package',
          routePkg.path,
          '--autonomy-preset',
          'high-autonomy',
          '--owner',
          'acceptance-runner',
          '--confirm',
          '--max-cost-usd',
          String(context.remainingCostUsd),
        ],
        cliEnv,
        workRoot,
        secrets,
      )
      const repoIdMatch = /repoId:\s*([0-9a-f-]+)/i.exec(regOut.stdout)
      const parsedRepoId = repoIdMatch?.[1]
      if (!parsedRepoId) {
        throw new Error(`register-repo 未输出 repoId: ${regOut.stdout}`)
      }
      repoId = parsedRepoId
      await runCliCommand(
        cliEntry,
        [
          'managed',
          'policy-publish',
          '--preset',
          'high-autonomy',
          '--project',
          repoId,
          '--owner',
          'acceptance-runner',
          '--confirm',
          '--required-checks',
          context.requiredChecks.join(','),
          '--max-cost-usd',
          String(context.remainingCostUsd),
        ],
        cliEnv,
        workRoot,
        secrets,
      )

      // 4. 创建临时标签与单目标真实探测 Issue（若台账已有则复用）
      await ensureGitHubLabel(context.remoteUrl, token, label, context.env)
      if (existingLedger?.issueNumber !== undefined) {
        createdIssueNumber = existingLedger.issueNumber
        createdIssueUrl = existingLedger.issueUrl
      } else {
        const suffix = `${runShort}-${Date.now().toString(36)}`
        const created = await provider.createIssue(context.remoteUrl, {
          title: `[keel-acc] ${runShort} 新增独立 node:test 冒烟测试并通过 npm test`,
          body: [
            `隔离验收运行 ID：\`${context.runId}\``,
            '',
            '## 任务目标',
            `在仓库新增一个独立测试文件 \`test/keel-acc-${suffix}.test.mjs\`，使用 \`node:test\` 与 \`node:assert/strict\` 编写最小冒烟断言，并确保 \`npm test\` 退出码为 0。`,
            '',
            '## 约束',
            '- 仅新增上述单个测试文件，不修改现有业务代码、package.json 或 .github/workflows。',
            '- 确保提交干净并通过独立验证与独立评审。',
          ].join('\n'),
          labels: [label],
        })
        if (!created.ok) throw new Error(created.error.detail)
        createdIssueNumber = created.value.number
        const parsed = parseRemoteUrl(context.remoteUrl)
        createdIssueUrl = parsed.ok
          ? `https://${parsed.value.host}/${parsed.value.owner}/${parsed.value.repo}/issues/${created.value.number}`
          : `issue#${created.value.number}`
        writeLedger(ledgerPath, {
          runId: context.runId,
          scenarioId: spec.id,
          acceptanceRepo: context.acceptanceRepo,
          label,
          issueNumber: createdIssueNumber,
          issueUrl: createdIssueUrl,
        })
      }

      // 5. 启动被验制品 `keel serve` 黑盒常驻进程
      const serveArgs = [
        cliEntry,
        'serve',
        '--harness',
        context.harness,
        '--ingress-interval',
        '2000',
        '--managed-interval',
        '1000',
        '--outbox-interval',
        '1000',
        '--checks-interval',
        '3000',
      ]
      const logs: string[] = []
      const pushLog = (chunk: Buffer | string) => {
        const text = redactSecrets(String(chunk), secrets)
        logs.push(text)
        if (logs.length > 100) logs.shift()
      }
      serveChild = spawn(process.execPath, serveArgs, {
        cwd: workRoot,
        env: cliEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      serveChild.stdout?.on('data', pushLog)
      serveChild.stderr?.on('data', pushLog)

      let earlyExit: string | null = null
      serveChild.once('exit', (code, signal) => {
        if (code !== null && code !== 0) {
          earlyExit = `keel serve 提前退出 (code=${code})`
        } else if (signal !== null && signal !== 'SIGTERM') {
          earlyExit = `keel serve 被信号终止 (${signal})`
        }
      })

      // 6. 轮询隔离库与 GitHub 直到归档完成或超限/失败
      const client = new Client({ connectionString: dbUrl })
      await client.connect()
      try {
        const deadline = Date.now() + context.remainingDurationMs
        let persistentWaitingHumanSinceMs: number | null = null
        while (Date.now() < deadline) {
          if (earlyExit !== null) {
            throw new Error(`${earlyExit}\n${logs.slice(-15).join('')}`)
          }
          const targetRes = await client.query<{
            pr_number: number | null
            pr_url: string | null
            head_branch: string | null
            head_sha: string | null
          }>(
            'SELECT pr_number, pr_url, head_branch, head_sha FROM managed_check_target WHERE repo_id=$1 ORDER BY updated_at DESC LIMIT 1',
            [repoId],
          )
          const target = targetRes.rows[0]
          if (target?.pr_number != null) {
            trackedPrNumber = target.pr_number
            trackedPrUrl = target.pr_url ?? undefined
            trackedBranch = target.head_branch ?? undefined
            writeLedger(ledgerPath, {
              runId: context.runId,
              scenarioId: spec.id,
              acceptanceRepo: context.acceptanceRepo,
              label,
              ...(createdIssueNumber === undefined ? {} : { issueNumber: createdIssueNumber }),
              ...(createdIssueUrl === undefined ? {} : { issueUrl: createdIssueUrl }),
              prNumber: trackedPrNumber,
              ...(trackedPrUrl === undefined ? {} : { prUrl: trackedPrUrl }),
              ...(trackedBranch === undefined ? {} : { headBranch: trackedBranch }),
              ...(target.head_sha ? { headSha: target.head_sha } : {}),
            })
          }

          const wfRes = await client.query<{ status: string; last_error: string | null }>(
            'SELECT status, last_error FROM managed_workflow WHERE repo_id=$1 ORDER BY created_at DESC LIMIT 1',
            [repoId],
          )
          const taskRes = await client.query<{ status: string; last_error: string | null }>(
            'SELECT status, last_error FROM managed_ticket_task WHERE repo_id=$1 ORDER BY created_at DESC LIMIT 1',
            [repoId],
          )
          const wf = wfRes.rows[0]
          const task = taskRes.rows[0]

          if (
            wf?.status === 'DONE' &&
            trackedPrNumber !== undefined &&
            createdIssueNumber !== undefined
          ) {
            const prState = await provider.getPullRequest({
              repoId,
              remoteUrl: context.remoteUrl,
              number: trackedPrNumber,
            })
            const issueState = await provider.getIssue(context.remoteUrl, createdIssueNumber)
            if (
              prState.ok &&
              prState.value.merged &&
              issueState.ok &&
              issueState.value.state === 'closed'
            ) {
              mergedOk = true
              const mergeSha = prState.value.mergeSha ?? ''
              writeLedger(ledgerPath, {
                runId: context.runId,
                scenarioId: spec.id,
                acceptanceRepo: context.acceptanceRepo,
                label,
                issueNumber: createdIssueNumber,
                ...(createdIssueUrl === undefined ? {} : { issueUrl: createdIssueUrl }),
                prNumber: trackedPrNumber,
                prUrl: prState.value.url,
                ...(trackedBranch === undefined ? {} : { headBranch: trackedBranch }),
                ...(prState.value.headSha ? { headSha: prState.value.headSha } : {}),
                mergeSha,
                completed: true,
              })

              const statsRes = await client.query<{
                cost_usd: string | null
                human_decisions: string
                pr_count: string
              }>(
                `SELECT
                   COALESCE((SELECT SUM((usage->>'cost_usd')::double precision) FROM managed_ticket_stage s JOIN managed_ticket_task t ON t.id=s.task_id WHERE t.repo_id=$1 AND usage->>'cost_usd' IS NOT NULL), NULL) AS cost_usd,
                   (SELECT COUNT(*) FROM managed_decision_request r JOIN managed_ticket_task t ON t.id=r.managed_ticket_task_id WHERE t.repo_id=$1 AND r.status='WAITING_HUMAN')::text AS human_decisions,
                   (SELECT COUNT(*) FROM managed_action_outbox o JOIN managed_action_intent i ON i.id=o.action_intent_id WHERE i.repo_id=$1 AND i.action='merge_pr' AND o.status='SUCCEEDED')::text AS pr_count`,
                [repoId],
              )
              const stats = statsRes.rows[0]
              const mergeOutboxCount = Number(stats?.pr_count ?? '1')
              const duplicateActions = Math.max(0, mergeOutboxCount - 1)
              const humanInterventions = Number(stats?.human_decisions ?? '0')
              const costUsd = stats?.cost_usd != null ? Number(stats.cost_usd) : null

              await stopChildProcess(serveChild)
              return {
                status: 'PASSED',
                duration_ms: Date.now() - startedAt,
                recovery_latency_ms: null,
                duplicate_actions: duplicateActions,
                evidence_refs: [
                  createdIssueUrl ?? `issue#${createdIssueNumber}`,
                  prState.value.url,
                  ...(mergeSha ? [`merge:${mergeSha}`] : []),
                ],
                failure_reason: null,
                tasks_count: 1,
                human_interventions: humanInterventions,
                human_action_ms: 0,
                human_wait_ms: 0,
                delivery_cost_usd: costUsd,
              }
            }
          }

          let waitingHumanTimedOut = false
          if (task?.status === 'WAITING_HUMAN') {
            const pendingReqRes = await client.query<{ cnt: number }>(
              `SELECT COUNT(*)::int AS cnt
               FROM managed_decision_request r
               JOIN managed_ticket_task t ON t.id = r.managed_ticket_task_id
               WHERE t.repo_id = $1 AND r.status = 'WAITING_HUMAN'`,
              [repoId],
            )
            if ((pendingReqRes.rows[0]?.cnt ?? 0) > 0) {
              if (persistentWaitingHumanSinceMs === null) {
                persistentWaitingHumanSinceMs = Date.now()
              } else if (Date.now() - persistentWaitingHumanSinceMs >= 20_000) {
                waitingHumanTimedOut = true
              }
            } else {
              persistentWaitingHumanSinceMs = null
            }
          } else {
            persistentWaitingHumanSinceMs = null
          }

          if (
            wf?.status === 'FAILED' ||
            wf?.status === 'CANCELLED' ||
            task?.status === 'FAILED' ||
            task?.status === 'CANCELLED' ||
            waitingHumanTimedOut
          ) {
            await stopChildProcess(serveChild)
            return {
              status: 'FAILED',
              duration_ms: Date.now() - startedAt,
              recovery_latency_ms: null,
              duplicate_actions: 0,
              evidence_refs: [
                ...(createdIssueUrl ? [createdIssueUrl] : []),
                ...(trackedPrUrl ? [trackedPrUrl] : []),
              ],
              failure_reason: `工作流停靠或失败 (wf=${wf?.status}, task=${task?.status}): ${task?.last_error ?? wf?.last_error ?? 'unknown'}`,
              tasks_count: 1,
            }
          }

          await new Promise((r) => setTimeout(r, 2_000))
        }

        await stopChildProcess(serveChild)
        return {
          status: 'FAILED',
          duration_ms: Date.now() - startedAt,
          recovery_latency_ms: null,
          duplicate_actions: 0,
          evidence_refs: [
            ...(createdIssueUrl ? [createdIssueUrl] : []),
            ...(trackedPrUrl ? [trackedPrUrl] : []),
          ],
          failure_reason: `隔离验收场景超时 (${context.remainingDurationMs}ms)`,
          tasks_count: 1,
        }
      } finally {
        await client.end().catch(() => undefined)
      }
    } finally {
      if (serveChild !== undefined) {
        await stopChildProcess(serveChild).catch(() => undefined)
      }
      if (!mergedOk) {
        if (trackedPrNumber !== undefined && repoId !== '') {
          await provider
            .closePullRequest({
              repoId,
              remoteUrl: context.remoteUrl,
              prNumber: trackedPrNumber,
            })
            .catch(() => undefined)
        }
        if (trackedBranch !== undefined && repoId !== '') {
          await provider
            .deleteBranch({
              repoId,
              remoteUrl: context.remoteUrl,
              branch: trackedBranch,
            })
            .catch(() => undefined)
        }
        if (createdIssueNumber !== undefined) {
          await provider
            .closeIssue(context.remoteUrl, createdIssueNumber, 'not_planned')
            .catch(() => undefined)
        }
      }
      if (createdLabel !== undefined) {
        await deleteGitHubLabel(context.remoteUrl, token, createdLabel, context.env)
      }
      if (pgStop !== undefined) {
        await pgStop().catch(() => undefined)
      }
      await rm(workRoot, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}
