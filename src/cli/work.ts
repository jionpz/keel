import { parseArgs } from 'node:util'
import { z } from 'zod'
import { makeError } from '../contracts/errors.js'
import { type InspectWorkResult, inspectWork } from '../control/managed/inspect-work.js'

export const WORK_INSPECT_TOOL = 'keel_inspect_work'
const WORK_REF_DESCRIPTION = 'ticket:<UUID>, workflow:<UUID>, or a registered GitHub Issue/PR URL.'
export const inspectInput = z.strictObject({
  ref: z.string().describe(WORK_REF_DESCRIPTION),
  view: z.enum(['state', 'checks']).optional(),
})

const USAGE = 'keel work inspect <ref> [--json] [--view state|checks]'
const HELP = `${USAGE}

  <ref>   ${WORK_REF_DESCRIPTION}
  --view  state 返回 PR 状态；checks 同时返回状态、head SHA 和必需检查的 check run 与 commit status 证据。省略时包含 managed 工作项。
  --json  输出紧凑 JSON（默认）
`

export function invalidInspectInput(): Extract<InspectWorkResult, { ok: false }> {
  return {
    version: 1,
    ok: false,
    error: {
      ...makeError(
        'CONFIG_INVALID',
        `Provide one ref. ${WORK_REF_DESCRIPTION} Optional PR view: state or checks.`,
      ),
      reason: 'invalid_ref',
    },
  }
}

export async function workMain(args: readonly string[]): Promise<void> {
  const helpArgs = args[0] === 'inspect' ? args.slice(1) : args
  if (helpArgs.length === 1 && (helpArgs[0] === '--help' || helpArgs[0] === '-h')) {
    process.stdout.write(HELP)
    return
  }

  let input: z.infer<typeof inspectInput> | undefined
  if (args[0] === 'inspect') {
    try {
      const { positionals, values } = parseArgs({
        args: args.slice(1),
        allowPositionals: true,
        options: { json: { type: 'boolean' }, view: { type: 'string' } },
      })
      if (positionals.length === 1)
        input = inspectInput.safeParse({ ref: positionals[0], view: values.view }).data
    } catch {
      // 未知参数与缺失值都返回同一输入错误。
    }
  }
  const result = input ? await inspectWork(input.ref, input.view) : invalidInspectInput()
  process.stdout.write(`${JSON.stringify(result)}\n`)
  if (!result.ok) process.exitCode = result.error.kind === 'CONFIG_INVALID' ? 2 : 1
}
