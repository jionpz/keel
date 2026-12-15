#!/usr/bin/env tsx
/**
 * 真实 managed 无人值守隔离验收战役入口 CLI（#391 / #501）。
 */

import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import {
  createInstalledAcceptanceScenarioExecutor,
  readLedgerStrict,
  summarizeDeterministicTrialLedgers,
  verifyExternalAcceptanceDatabaseSafety,
} from '../src/acceptance/campaign-executor.js'
import {
  formatAcceptanceCampaignMarkdown,
  runAcceptanceCampaign,
} from '../src/acceptance/campaign-runner.js'

const rawArgs = process.argv.slice(2)
const cliArgs = rawArgs[0] === '--' ? rawArgs.slice(1) : rawArgs

// The accounting path consumes only explicit ledger paths. Never run preflight or execute scenarios.
if (cliArgs[0] === '--summarize-trials') {
  if (cliArgs.length < 2) {
    console.error('usage: acceptance:campaign -- --summarize-trials <ledger.json> [...]')
    process.exit(2)
  }
  const summary = summarizeDeterministicTrialLedgers(
    cliArgs.slice(1).map((path) => readLedgerStrict(resolve(path))),
  )
  writeFileSync(
    1,
    `${JSON.stringify(summary, null, 2)}
`,
  )
  process.exit(summary.excluded.length === 0 ? 0 : 1)
}

const { values } = parseArgs({
  args: cliArgs,
  options: {
    repo: { type: 'string' },
    'authorized-repo': { type: 'string' },
    'target-branch': { type: 'string', default: 'main' },
    'install-dir': { type: 'string' },
    manifest: { type: 'string' },
    harness: { type: 'string' },
    'route-package': { type: 'string' },
    'required-checks': { type: 'string', default: 'test' },
    'run-id': { type: 'string' },
    'state-dir': { type: 'string' },
    'acceptance-db-url': { type: 'string' },
    scenarios: { type: 'string', default: 'all' },
    'max-tasks': { type: 'string', default: '10' },
    'max-cost-usd': { type: 'string', default: '5' },
    'max-duration-ms': { type: 'string', default: '900000' },
    'max-concurrency': { type: 'string', default: '2' },
    'allow-upgrade-scenario': { type: 'boolean', default: false },
    'preflight-only': { type: 'boolean', default: false },
    'fault-seed': { type: 'string' },
    'out-json': { type: 'string' },
    'out-md': { type: 'string' },
    json: { type: 'boolean', default: false },
  },
})

const parsedScenarios =
  values.scenarios === 'all'
    ? 'all'
    : values.scenarios
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0)

const parsedChecks = values['required-checks']
  .split(',')
  .map((s) => s.trim())
  .filter((s) => s.length > 0)

const preflightOnly = values['preflight-only']

const report = await runAcceptanceCampaign(
  {
    ...(values.repo ? { acceptanceRepo: values.repo } : {}),
    ...(values['authorized-repo'] ? { authorizedRepo: values['authorized-repo'] } : {}),
    requireExplicitAuthorization: !preflightOnly,
    targetBranch: values['target-branch'],
    ...(values['install-dir'] ? { installDir: values['install-dir'] } : {}),
    ...(values.manifest ? { manifestPath: values.manifest } : {}),
    ...(values.harness ? { harness: values.harness } : {}),
    ...(values['route-package'] ? { routePackagePath: values['route-package'] } : {}),
    requiredChecks: parsedChecks,
    ...(values['run-id'] ? { runId: values['run-id'] } : {}),
    ...(values['state-dir'] ? { stateDir: values['state-dir'] } : {}),
    ...(values['acceptance-db-url'] ? { acceptanceDatabaseUrl: values['acceptance-db-url'] } : {}),
    upgradeAuthorized: values['allow-upgrade-scenario'],
    ...(values['fault-seed'] ? { faultSeed: values['fault-seed'] } : {}),
    scenarios: parsedScenarios,
    maxTasks: Number(values['max-tasks']),
    maxCostUsd: Number(values['max-cost-usd']),
    maxDurationMs: Number(values['max-duration-ms']),
    maxConcurrency: Number(values['max-concurrency']),
  },
  preflightOnly
    ? {}
    : {
        verifyAcceptanceDatabase: verifyExternalAcceptanceDatabaseSafety,
        executeScenario: createInstalledAcceptanceScenarioExecutor(),
      },
)

const md = formatAcceptanceCampaignMarkdown(report)
if (values['out-json']) {
  writeFileSync(resolve(values['out-json']), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
}
if (values['out-md']) {
  writeFileSync(resolve(values['out-md']), `${md}\n`, 'utf8')
}

if (values.json) {
  console.log(JSON.stringify(report, null, 2))
} else {
  console.log(md)
}

if (report.overall_status !== 'PASSED') {
  process.exitCode = 1
}
