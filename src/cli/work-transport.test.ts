import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterAll, expect, it } from 'vitest'
import { asOwnerTx, closePool } from '../fact/db.js'

const argv = ['--import', 'tsx', 'src/cli/index.ts']
const tool = 'keel_inspect_work'

function childEnv(): Record<string, string> {
  return {
    ...getDefaultEnvironment(),
    KEEL_DATABASE_URL: process.env.KEEL_DATABASE_URL ?? '',
    KEEL_DB_IDLE_TIMEOUT_MS: '600000',
  }
}

function runCli(...args: string[]) {
  return new Promise<{ code: number | string | null | undefined; stdout: string; stderr: string }>(
    (resolve) => {
      execFile(
        process.execPath,
        [...argv, ...args],
        { env: childEnv(), timeout: 25_000 },
        (error, stdout, stderr) => {
          resolve({ code: error ? error.code : 0, stdout, stderr })
        },
      )
    },
  )
}

async function seedWorkflow(): Promise<string> {
  const repoId = randomUUID()
  const workflowId = randomUUID()
  const digest = 'a'.repeat(64)
  await asOwnerTx(async (client) => {
    await client.query(
      `INSERT INTO repo (id, provider, remote_url, default_branch, ingress_engine, issue_label)
       VALUES ($1, 'github', $2, 'main', 'managed', 'keel')`,
      [repoId, `https://github.com/acme/transport-${repoId}.git`],
    )
    await client.query(
      `INSERT INTO managed_package (digest, body)
       VALUES ($1, '{}'::jsonb) ON CONFLICT (digest) DO NOTHING`,
      [digest],
    )
    await client.query(
      `INSERT INTO managed_workflow
         (id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
          request, scope_paths, completion_target, status, current_graph_version)
       VALUES ($1, $2, $3, $4, $5, '/tmp/wf', 'transport', '["*"]'::jsonb, 'pr_ready', 'READY', 0)`,
      [workflowId, repoId, digest, 'b'.repeat(64), 'c'.repeat(40)],
    )
  })
  return `workflow:${workflowId}`
}

afterAll(closePool)

it('从命令帮助发现唯一 inspect 入口，缺参或多余参数返回结构化错误', async () => {
  const [root, help, topHelp, missing, unknownFlag, extra] = await Promise.all([
    runCli('--help'),
    runCli('work', 'inspect', '--help'),
    runCli('inspect', '--help'),
    runCli('work', 'inspect', '--json'),
    runCli('work', 'inspect', 'workflow:bad', '--extra'),
    runCli('work', 'inspect', 'workflow:bad', 'ticket:bad', '--json'),
  ])
  expect(root.code).toBe(0)
  expect(root.stdout).toContain('work inspect <ref> [--json]')
  expect(root.stdout).toContain('inspect <ref> [-v|--view state|checks|queue] [--json]')
  expect(root.stdout).toContain(tool)
  expect(help.code).toBe(0)
  expect(topHelp).toEqual(help)
  expect(help.stdout).toContain('ticket:<UUID>')
  expect(help.stdout).toContain('workflow:<UUID>')
  for (const rejected of [missing, unknownFlag, extra]) {
    expect(rejected.code).toBe(2)
    expect(rejected.stderr).toBe('')
    expect(rejected.stdout).toBe(missing.stdout)
    expect(JSON.parse(rejected.stdout)).toMatchObject({
      version: 1,
      ok: false,
      error: { kind: 'CONFIG_INVALID', reason: 'invalid_ref', retryable: false },
    })
  }
}, 30_000)

it('SDK 客户端通过真实 stdio 列出一个工具并获得与 CLI 一致的输入错误', async () => {
  const client = new Client({ name: 'keel-transport-test', version: '1.0.0' })
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [...argv, 'mcp'],
    env: childEnv(),
    stderr: 'pipe',
  })
  const failures: Error[] = []
  let stderr = ''
  client.onerror = (error) => failures.push(error)
  transport.stderr?.on('data', (data: Buffer) => {
    stderr += data.toString()
  })
  try {
    await client.connect(transport)
    expect(client.getServerVersion()?.name).toBe('keel')
    expect(client.getServerCapabilities()).toEqual({ tools: {} })
    const { tools } = await client.listTools()
    expect(tools.map(({ name }) => name)).toEqual([tool])
    expect(tools[0]).toMatchObject({
      inputSchema: {
        required: ['ref'],
        additionalProperties: false,
        properties: { view: { enum: ['state', 'checks', 'queue'] } },
      },
      outputSchema: { required: ['version', 'ok'] },
      annotations: { readOnlyHint: true },
    })

    const invalidRef = 'https://github.com/acme/demo/pull/1?token=fixture-redacted'
    const [missing, invalid] = await Promise.all([
      runCli('work', 'inspect'),
      runCli('work', 'inspect', invalidRef, '--json'),
    ])
    expect(invalid.code).toBe(2)
    expect(invalid.stdout).not.toContain('fixture-redacted')
    expect(await client.callTool({ name: tool, arguments: { ref: invalidRef } })).toEqual({
      content: [],
      isError: true,
      structuredContent: JSON.parse(invalid.stdout),
    })
    for (const args of [{}, { ref: 7 }, { ref: invalidRef, verbose: true }]) {
      expect(await client.callTool({ name: tool, arguments: args })).toEqual({
        content: [],
        isError: true,
        structuredContent: JSON.parse(missing.stdout),
      })
    }
    await expect(client.callTool({ name: 'inspect_work', arguments: {} })).rejects.toMatchObject({
      code: -32602,
    })
  } finally {
    await client.close()
  }
  expect(failures).toEqual([])
  expect(stderr).toBe('')
}, 30_000)

it('STDIO 保持 CLI 成功和缺失结果一致并在 EOF 后正常退出', async () => {
  const protocolVersion = '2025-11-25'
  const ref = await seedWorkflow()
  const missingRef = `ticket:${randomUUID()}`
  const [found, explicit, topInspect, shortView, longView, missing] = await Promise.all([
    runCli('work', 'inspect', ref),
    runCli('work', 'inspect', ref, '--json'),
    runCli('inspect', ref, '--json'),
    runCli('inspect', ref, '-v', 'state', '--json'),
    runCli('work', 'inspect', ref, '--view', 'state', '--json'),
    runCli('work', 'inspect', missingRef, '--json'),
  ])
  expect(found).toEqual({ code: 0, stdout: explicit.stdout, stderr: '' })
  expect(topInspect).toEqual(found)
  expect(shortView).toEqual(longView)
  const expected: unknown = JSON.parse(found.stdout)
  expect(found.stdout).toBe(`${JSON.stringify(expected)}\n`)
  expect(expected).toMatchObject({
    version: 1,
    ok: true,
    value: {
      kind: 'workflow',
      managed: { ref, raw_status: 'READY', completion_target: 'pr_ready' },
    },
  })
  expect(missing.code).toBe(1)
  expect(JSON.parse(missing.stdout)).toMatchObject({
    version: 1,
    ok: false,
    error: { kind: 'NOT_FOUND', reason: 'not_found', retryable: false },
  })

  const child = spawn(process.execPath, [...argv, 'mcp'], {
    env: childEnv(),
    signal: AbortSignal.timeout(20_000),
  })
  const closed = once(child, 'close')
  const lines = createInterface({ input: child.stdout })
  const records = lines[Symbol.asyncIterator]()
  let stderr = ''
  child.stderr.on('data', (data: Buffer) => {
    stderr += data.toString()
  })
  function send(message: Record<string, unknown>): void {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  }
  async function request(id: number, method: string, params?: Record<string, unknown>) {
    send({ id, method, params })
    const line = await records.next()
    if (line.done) throw new Error('MCP stdout closed before the response')
    return JSON.parse(line.value)
  }
  try {
    expect(
      await request(1, 'initialize', {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: 'keel-wire-test', version: '1.0.0' },
      }),
    ).toMatchObject({ jsonrpc: '2.0', id: 1, result: { protocolVersion } })
    send({ method: 'notifications/initialized' })
    const listed = await request(2, 'tools/list')
    expect(listed.result.tools).toHaveLength(1)
    expect(listed.result.tools[0].name).toBe(tool)
    expect(Object.hasOwn(listed.result.tools[0], 'outputSchema')).toBe(true)
    for (const [index, args] of [{ ref }, { ref: missingRef }].entries()) {
      const pending = request(index + 3, 'tools/call', { name: tool, arguments: args })
      if (index === 1) child.stdin.end()
      const response = await pending
      const stdout = index === 0 ? found.stdout : missing.stdout
      expect(response).toEqual({
        jsonrpc: '2.0',
        id: index + 3,
        result: {
          content: [],
          structuredContent: JSON.parse(stdout),
          ...(index === 1 && { isError: true }),
        },
      })
    }
    expect(await closed).toEqual([0, null])
    expect(stderr).toBe('')
    expect(await records.next()).toMatchObject({ done: true })
  } finally {
    lines.close()
    child.kill()
    await closed
  }
}, 30_000)
