import { once } from 'node:events'
import { setImmediate } from 'node:timers/promises'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type Tool,
  ToolSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { inspectWork } from '../control/managed/inspect-work.js'
import { redactError } from '../shared/redact.js'
import { inspectInput, invalidInspectInput, WORK_INSPECT_TOOL } from './work.js'

const tool = {
  name: WORK_INSPECT_TOOL,
  description:
    'Inspect work. PR view state gives disposition. checks includes disposition, head SHA, check runs and commit statuses. queue reads branch capability, current open PR membership and exact merge queue entry group/check rollup when bound. Confirmed throttling may include a read retry time; it does not schedule work.',
  inputSchema: ToolSchema.shape.inputSchema.parse(z.toJSONSchema(inspectInput)),
  annotations: { readOnlyHint: true },
} satisfies Tool

const outputSchema = {
  type: 'object',
  required: ['version', 'ok'],
  properties: { version: { const: 1 } },
  oneOf: [
    { properties: { ok: { const: true } }, required: ['value'] },
    { properties: { ok: { const: false } }, required: ['error'] },
  ],
} satisfies NonNullable<Tool['outputSchema']>

export async function mcpMain(args: readonly string[], version: string): Promise<void> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    process.stdout.write(`keel mcp\n\n通过 stdio 提供 ${WORK_INSPECT_TOOL}。\n`)
    return
  }
  if (args.length !== 0) {
    console.error('用法: keel mcp')
    process.exitCode = 2
    return
  }

  const server = new Server({ name: 'keel', version }, { capabilities: { tools: {} } })
  const transport = new StdioServerTransport()
  const active = new Set<ReturnType<typeof inspectWork>>()
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [{ ...tool, outputSchema }],
  }))
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    if (params.name !== WORK_INSPECT_TOOL) {
      throw new McpError(ErrorCode.InvalidParams, 'Unknown tool')
    }
    signal.throwIfAborted()
    const parsed = inspectInput.safeParse(params.arguments)
    const inspection = parsed.success ? inspectWork(parsed.data.ref, parsed.data.view) : undefined
    if (inspection) active.add(inspection)
    try {
      const result = inspection ? await inspection : invalidInspectInput()
      return {
        content: [],
        structuredContent: result,
        ...(!result.ok && { isError: true }),
      }
    } finally {
      if (inspection) active.delete(inspection)
    }
  })

  const shutdown = new AbortController()
  const stopped = once(shutdown.signal, 'abort')
  const stop = () => shutdown.abort(null)
  const onInputError = (error: Error) => shutdown.abort(error)
  server.onclose = stop
  server.onerror = (error) => console.error(`keel mcp: ${redactError(error)}`)
  process.stdin.once('end', stop)
  process.stdin.once('close', stop)
  process.stdin.once('error', onInputError)
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    if (process.stdin.isTTY) {
      console.error('keel mcp: 正在通过 stdio 等待 MCP 客户端连接（按 Ctrl+C 退出）')
    }
    await server.connect(transport)
    await stopped
    if (shutdown.signal.reason !== null) throw shutdown.signal.reason
  } finally {
    process.stdin.pause()
    try {
      await Promise.allSettled(active)
      // SDK 在处理函数返回后的微任务中发送响应。让已接收的请求写完再关闭传输。
      await setImmediate()
      await server.close()
    } finally {
      process.stdin.off('end', stop)
      process.stdin.off('close', stop)
      process.stdin.off('error', onInputError)
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
    }
  }
}
