/** JT-01 managed CLI：参数拒绝与 worker 认领前置检查。 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fixtureRoutePackage, fixtureRoutePlan } from '../control/managed/route-test-utils.js'
import { getManagedTask } from '../control/managed/store.js'
import { asOwner, closePool } from '../fact/db.js'
import { createManagedTicketWorker, managedMain } from './managed.js'

const run = promisify(execFile)

const WORKFLOW = {
  protocol_version: '1.0',
  workflow_id: 'jstack',
  mode: 'investigation',
  source_commit: 'fixture',
  stages: ['execute'],
  instructions: {
    route: '| Question | investigation | execute only |',
    stages: '| execute |',
    execute: '只读调查并引用事实。',
  },
}

const ENV_KEYS = [
  'PATH',
  'KEEL_HARNESS',
  'KEEL_MANAGED_HARNESS_ROUTING_FILE',
  'KEEL_MODEL',
  'KEEL_MODEL_PROFILE',
  'KEEL_MODEL_PROFILES_FILE',
  'KEEL_MODEL_ALLOWLIST',
] as const
let savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>
let savedExitCode: typeof process.exitCode

beforeEach(() => {
  savedExitCode = process.exitCode
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))
})

afterEach(() => {
  process.exitCode = savedExitCode
  for (const key of ENV_KEYS) {
    const value = savedEnv[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  vi.restoreAllMocks()
})

afterAll(closePool)

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await run('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    },
  })
  return result.stdout.trim()
}

async function expectRejected(argv: readonly string[], message?: string): Promise<void> {
  const priorExitCode = process.exitCode
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  await managedMain(argv)
  expect(process.exitCode).toBe(1)
  expect(error).toHaveBeenCalledOnce()
  if (message !== undefined) expect(error.mock.calls[0]?.[0]).toContain(message)
  process.exitCode = priorExitCode
  error.mockRestore()
}

async function seedReadyTask(): Promise<{ taskId: string; root: string; packagePath: string }> {
  const base = await mkdtemp(join(tmpdir(), 'keel-managed-cli-'))
  const root = join(base, 'repo')
  await mkdir(root, { recursive: true })
  await git(root, 'init', '-b', 'main')
  await git(root, 'config', 'user.name', 'Keel Test')
  await git(root, 'config', 'user.email', 'keel@example.test')
  await git(root, 'config', 'commit.gpgsign', 'false')
  await writeFile(join(root, 'README.md'), '项目事实：源码只读。', 'utf8')
  await git(root, 'add', 'README.md')
  await git(root, 'commit', '-m', 'init')
  const packagePath = join(base, 'workflow.json')
  await writeFile(packagePath, JSON.stringify(WORKFLOW), 'utf8')
  const repoId = randomUUID()
  await asOwner((c) =>
    c.query(
      `INSERT INTO repo(id,provider,remote_url,default_branch,local_path)
       VALUES($1,'local',$2,'main',$3)`,
      [repoId, `file://${root}`, root],
    ),
  )
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  await managedMain([
    'investigate',
    '--repo',
    repoId,
    '--question',
    '说明项目约束',
    '--package',
    packagePath,
  ])
  expect(process.exitCode).not.toBe(1)
  const taskId = String(output.mock.calls[0]?.[0] ?? '')
  output.mockRestore()
  expect(taskId).toMatch(/^[0-9a-f-]{36}$/i)
  return { taskId, root: base, packagePath }
}

describe('managed CLI · 参数拒绝', () => {
  it('拒绝未知子命令、未知/重复选项、空值、非法 UUID 和非法 interval', async () => {
    await expectRejected(['unknown'], '用法')
    await expectRejected(
      ['investigate', '--repo', randomUUID(), '--question', 'q', '--package', 'x', '--extra', 'v'],
      '未知选项',
    )
    await expectRejected(
      [
        'investigate',
        '--repo',
        randomUUID(),
        '--repo',
        randomUUID(),
        '--question',
        'q',
        '--package',
        'x',
      ],
      '重复',
    )
    await expectRejected(
      ['investigate', '--repo', randomUUID(), '--question', '   ', '--package', 'x'],
      '不能为空',
    )
    await expectRejected(['status', 'not-a-uuid'], 'UUID')
    await expectRejected(['worker', '--interval', '0'], '正整数')
    await expectRejected(['memory-status', 'not-a-uuid'], 'UUID')
    await expectRejected(['memory-summary', '--generated-by', 'local-operator'], '用法')
    await expectRejected(
      ['memory-retrieve', randomUUID(), '--query', '报告', '--budget-entries', '0'],
      '正整数',
    )
  })
})

describe('managed worker · 模型路由预检', () => {
  it('非法 profile 在探测 harness / 认领之前失败', async () => {
    process.env.KEEL_MODEL_PROFILE = 'enterprize'
    await expect(createManagedTicketWorker({ harness: 'omp' })).rejects.toThrow(
      /KEEL_MODEL_PROFILE=enterprize/,
    )
  })

  it('profile 缺少当前 harness 的表时失败，不静默执行', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-managed-profile-'))
    try {
      const file = join(dir, 'profiles.json')
      await writeFile(
        file,
        JSON.stringify({
          profiles: {
            'team-a': {
              pi: { stages: { develop: { model: 'deployment/pi-model' } } },
            },
          },
        }),
        'utf8',
      )
      process.env.KEEL_MODEL_PROFILES_FILE = file
      process.env.KEEL_MODEL_PROFILE = 'team-a'

      await expect(createManagedTicketWorker({ harness: 'omp' })).rejects.toThrow(/harness=omp/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('managed worker · 按阶段选择 Harness', () => {
  it('使用阶段覆盖与默认值，并按实际 Harness 的阶段超时计算租约上限', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-harness-routing-'))
    try {
      await writeFile(join(dir, 'pi'), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
      await writeFile(join(dir, 'claude'), '#!/bin/sh\nprintf \'{"loggedIn":true}\\n\'\n', {
        mode: 0o700,
      })
      process.env.PATH = `${dir}:${process.env.PATH ?? ''}`
      process.env.KEEL_HARNESS = 'omp'
      delete process.env.KEEL_MODEL
      delete process.env.KEEL_MODEL_ALLOWLIST
      const modelConfig = join(dir, 'models.json')
      await writeFile(
        modelConfig,
        JSON.stringify({
          profiles: {
            routing: {
              pi: { stages: { review: { timeout_s: 3600 } } },
              claude: { stages: { review: { timeout_s: 1200 } } },
            },
          },
        }),
      )
      process.env.KEEL_MODEL_PROFILES_FILE = modelConfig
      process.env.KEEL_MODEL_PROFILE = 'routing'

      const harnessConfig = join(dir, 'harnesses.json')
      process.env.KEEL_MANAGED_HARNESS_ROUTING_FILE = harnessConfig
      await writeFile(
        harnessConfig,
        JSON.stringify({ default_harness: 'pi', stage_harnesses: { review: 'claude' } }),
      )
      const worker = await createManagedTicketWorker()
      expect(worker.harness).toBe('pi')
      expect(worker.selectStage?.('execute').harness).toBe('pi')
      expect(worker.selectStage?.('review').harness).toBe('claude-code')
      expect(worker.maxRunMs).toBe(1_200_000)

      const forced = await createManagedTicketWorker({ harness: 'pi' })
      expect(forced.harness).toBe('pi')
      expect(forced.selectStage).toBeUndefined()
      expect(forced.maxRunMs).toBe(3_600_000)

      await writeFile(
        modelConfig,
        JSON.stringify({
          profiles: { routing: { pi: { stages: { review: { timeout_s: 3600 } } } } },
        }),
      )
      await expect(createManagedTicketWorker()).rejects.toThrow(/harness=claude/)
      await writeFile(harnessConfig, JSON.stringify({ stage_harnesses: { qa: 'omp' } }))
      await expect(createManagedTicketWorker()).rejects.toThrow(/未知阶段 stage_harnesses.qa/)
      await writeFile(
        harnessConfig,
        JSON.stringify({ stage_harnesses: { review: 'unknown-harness' } }),
      )
      await expect(createManagedTicketWorker()).rejects.toThrow(/stage_harnesses.review/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('managed CLI · ticket-stages 输出', () => {
  it('阶段 result 连同 claim 原样输出，不改变既有 JSON 形状', async () => {
    await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
    const repoId = randomUUID()
    const taskId = randomUUID()
    const digest = 'a'.repeat(64)
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO repo(id,provider,remote_url,default_branch,local_path)
         VALUES($1,'local','file:///tmp/keel-cli','main',$2)`,
        [repoId, `/tmp/keel-cli-${repoId}`],
      )
      await c.query(`INSERT INTO managed_package(digest,body) VALUES($1,'{}'::jsonb)`, [digest])
      await c.query(
        `INSERT INTO managed_ticket_task(
           id,repo_id,package_digest,ticket_id,ticket_title,baseline_commit,worktree_path,current_stage
         ) VALUES($1,$2,$3,'#193','控制台阶段摘要','abc1234','/tmp/keel-cli-ticket','execute')`,
        [taskId, repoId, digest],
      )
      await c.query(
        `INSERT INTO managed_ticket_stage(
           id,task_id,stage,attempt,status,package_digest,baseline_commit,input_commit,
           input_digest,result
         ) VALUES($1,$2,'execute',1,'SUCCEEDED',$3,'abc1234','abc1234',$4,$5::jsonb)`,
        [
          randomUUID(),
          taskId,
          digest,
          'b'.repeat(64),
          JSON.stringify({ claim: '按节点展示阶段收据', summary: '技术证据保持原样' }),
        ],
      )
    })

    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    try {
      await managedMain(['ticket-stages', taskId])
      expect(process.exitCode).not.toBe(1)
      const rows = JSON.parse(String(log.mock.calls.at(-1)?.[0] ?? '[]')) as Array<
        Record<string, unknown>
      >
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        task_id: taskId,
        stage: 'execute',
        attempt: 1,
        status: 'SUCCEEDED',
        result: { claim: '按节点展示阶段收据', summary: '技术证据保持原样' },
      })
    } finally {
      log.mockRestore()
    }
  })
})

describe('managed CLI · workflow 接线', () => {
  it('创建、导入计划、查询和列出 route workflow', async () => {
    await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
    const base = await mkdtemp(join(tmpdir(), 'keel-workflow-cli-'))
    const repo = join(base, 'repo')
    try {
      await run('git', ['init', '-b', 'main', repo])
      await git(repo, 'config', 'user.name', 'Keel Test')
      await git(repo, 'config', 'user.email', 'keel@example.test')
      await mkdir(join(repo, 'src'), { recursive: true })
      await writeFile(join(repo, 'src', 'README.md'), '# fixture\n')
      await git(repo, 'add', '-A')
      await git(repo, 'commit', '-m', 'initial')
      const repoId = randomUUID()
      await asOwner((c) =>
        c.query(
          `INSERT INTO repo(id,provider,remote_url,default_branch,local_path)
           VALUES($1,'local',$2,'main',$3)`,
          [repoId, `file://${repo}`, repo],
        ),
      )
      const routePath = join(base, 'route.json')
      const planPath = join(base, 'plan.json')
      await writeFile(
        routePath,
        JSON.stringify(fixtureRoutePackage({ completionTarget: 'branch_ready' })),
      )
      await writeFile(planPath, JSON.stringify(fixtureRoutePlan('S', 1)))

      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
      await managedMain([
        'workflow-create',
        '--repo',
        repoId,
        '--package',
        routePath,
        '--worktree-root',
        join(base, 'worktrees'),
        '--scope',
        'src',
        '--request',
        '实现 fixture',
      ])
      expect(process.exitCode).not.toBe(1)
      const workflowId = String(log.mock.calls.at(-1)?.[0] ?? '')
      expect(workflowId).toMatch(/^[0-9a-f-]{36}$/i)

      await managedMain(['workflow-plan', '--workflow', workflowId, '--plan', planPath])
      expect(process.exitCode).not.toBe(1)
      await managedMain(['workflow-status', workflowId])
      const status = JSON.parse(String(log.mock.calls.at(-1)?.[0] ?? '{}')) as {
        projection: string
        workflow: { id: string; current_graph_version: number }
        nodes: unknown[]
      }
      expect(status.projection).toBe('jstack-managed-v1')
      expect(status.workflow.id).toBe(workflowId)
      expect(status.workflow.current_graph_version).toBe(1)
      expect(status.nodes).toHaveLength(1)

      await managedMain(['workflow-list'])
      const list = JSON.parse(String(log.mock.calls.at(-1)?.[0] ?? '[]')) as unknown[]
      expect(list).toHaveLength(1)
      log.mockRestore()

      await expectRejected(
        ['ticket-resume', randomUUID(), '--adopt-commit', '--reset-worktree'],
        '不能同时使用',
      )
      await expectRejected(
        ['ticket-resume', randomUUID(), '--reverify', '--adopt-commit'],
        '不能同时使用',
      )
      await expectRejected(
        ['ticket-resume', randomUUID(), '--expand-scope', '   ,  '],
        '至少需要指定一个相对路径',
      )
      await expectRejected(['ticket-resume', randomUUID(), '--expand-scope'], '缺少值')
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })
})

describe('managed worker · harness 预检早于认领', () => {
  it('坏 harness 或缺少 omp 时 READY 任务保持未认领', async () => {
    await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
    const { taskId, root } = await seedReadyTask()
    try {
      await expectRejected(['worker', '--once', '--task', taskId, '--harness', 'bad'], 'harness')
      let task = await getManagedTask(taskId)
      expect(task?.status).toBe('READY')
      expect(task?.attempts).toBe(0)

      const emptyPath = await mkdtemp(join(tmpdir(), 'keel-no-harness-'))
      process.env.PATH = emptyPath
      delete process.env.KEEL_MODEL
      await expectRejected(['worker', '--once', '--task', taskId, '--harness', 'omp'], 'omp CLI')
      task = await getManagedTask(taskId)
      expect(task?.status).toBe('READY')
      expect(task?.attempts).toBe(0)
      await rm(emptyPath, { recursive: true, force: true })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('managed CLI · Git 仓库门禁', () => {
  it('investigate 明确拒绝非 Git 目录', async () => {
    await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
    const root = await mkdtemp(join(tmpdir(), 'keel-managed-cli-'))
    try {
      const packagePath = join(root, 'workflow.json')
      await writeFile(packagePath, JSON.stringify(WORKFLOW), 'utf8')
      const repoId = randomUUID()
      await asOwner((c) =>
        c.query(
          `INSERT INTO repo(id,provider,remote_url,default_branch,local_path)
           VALUES($1,'local',$2,'main',$3)`,
          [repoId, `file://${root}`, root],
        ),
      )
      await expectRejected(
        ['investigate', '--repo', repoId, '--question', '说明项目约束', '--package', packagePath],
        'git',
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
