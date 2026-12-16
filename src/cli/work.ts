import { parseArgs } from 'node:util'
import { z } from 'zod'
import { makeError } from '../contracts/errors.js'
import { type InspectWorkResult, inspectWork } from '../control/managed/inspect-work.js'

export const WORK_INSPECT_TOOL = 'keel_inspect_work'
const WORK_REF_DESCRIPTION = 'ticket:<UUID>, workflow:<UUID>, or a registered GitHub Issue/PR URL.'
export const inspectInput = z.strictObject({
  ref: z.string().describe(WORK_REF_DESCRIPTION),
  view: z.enum(['state', 'checks', 'queue']).optional(),
})

const USAGE = 'keel inspect <ref> [-v|--view state|checks|queue] [--json]'
const HELP = `${USAGE}\nref: ${WORK_REF_DESCRIPTION}\nview: state (disposition) | checks (disposition, head SHA, check runs & commit statuses) | queue (exact open PR, read-only).\n`

export function invalidInspectInput(): Extract<InspectWorkResult, { ok: false }> {
  return {
    version: 1,
    ok: false,
    error: {
      ...makeError(
        'CONFIG_INVALID',
        `Provide one ref. ${WORK_REF_DESCRIPTION} Optional PR view: state, checks or queue.`,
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
        options: { json: { type: 'boolean' }, view: { type: 'string', short: 'v' } },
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
