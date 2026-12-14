/**
 * 盲测未知故障验收、数学/合规不可解有界隔离、共因系统级 4 门禁恢复证明与 UNCERTAIN 合并槽对账测试（#428 DoD）。
 *
 * 场景 A 与场景 B 由独立只读研究子代理（Blind Fault Designer, conversation c80c969d-8787-4098-a313-51c495fb9280）
 * 在完全不读取恢复/监督实现源码的前提下从第一性原理盲测设计，不在运行时写入任何针对性错误码特判：
 *   - 场景 A（@acme/usage-meter 复合未知工程故障）：初始窄 scope 提示遗漏上游丢字段 + tsconfig.build.json 漏编 test/
 *     + 历史 git 强行跟踪陈旧 dist/ 掩蔽测试 + .gitignore 缺 dist/ + 受保护 scripts/check-packaging.mjs 严苛门禁；
 *     验证冻结运行时经天问只读调查代决扩圈、作者单轮修复并过真实 tsc / node --test / check-packaging 确定性门禁，0 人工干预收敛 DONE。
 *   - 场景 B（@acme/settlement-ledger 双取整守恒悖论 + 离线 Ed25519 私钥签章缺失 + 兄弟任务隔离）：
 *     任务 B1 数学互斥且无离线私钥，有界轮次内升级 NEEDS_OWNER（0 死循环、0 篡改受保护合规门禁），
 *     同时同仓并行兄弟任务 B2（RFC 4180 CSV 转义）完全不受阻塞正常收敛 DONE。
 *   - 场景 C（共因系统性故障 4 门禁闭环证明 + 丢失合并响应 UNCERTAIN 对账）：
 *     验证仅提单、取消关闭、或 PR 已合入但未部署运行版本均绝不误判已恢复，仅 4 道门禁全过才放行；
 *     并验证 merge_pr 网络超时进入 UNCERTAIN 后经 reconcileAction 零重复合并对账收敛 DONE 且释放合并队列槽位。
 */

import { execFile } from 'node:child_process'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeError, ok, type Result } from '../../contracts/errors.js'
import type {
  DeleteBranchInput,
  PullRequestGateway,
  PullRequestInfo,
  PullRequestInput,
  PullRequestMergeGateway,
  PullRequestMergeInput,
  PullRequestMergeResult,
} from '../../contracts/git-provider.js'
import type { ManagedTicketDecisionRunner } from '../../contracts/managed.js'
import type {
  PullRequestFile,
  PullRequestState,
  PullRequestStateGateway,
  PullRequestStateInput,
} from '../../contracts/pull-request-state.js'
import type {
  RequiredCheckGateway,
  RequiredCheckObservationInput,
  RequiredCheckSnapshot,
} from '../../contracts/required-checks.js'
import { CLAUDE_TOOL_INVENTORY_2_1_314 } from '../../execution/adapters/claude-code.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { GitCliPushGateway } from '../../fact/git-push.js'
import type { DelegationPolicyVersion } from '../../generated/managed.js'
import { sha256Text } from '../../shared/canonical-json.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import { reconcileAction, runActionGatewayOnce } from './action-gateway.js'
import { runCheckGatewayOnce } from './check-gateway.js'
import { recordDelegationPolicy } from './decision-store.js'
import { evaluateAndQueueMergeForReadyTicket } from './merge-controller.js'
import { getActiveMergeQueueSlot } from './merge-queue-store.js'
import { queryOwnerAttentionProjection } from './owner-decision-card.js'
import { extractStageObligationSnapshot } from './requirement-obligations.js'
import { projectManagedTicketLifecycle } from './state-machine.js'
import { evaluateSystemicRecoveryEvidence } from './systemic-healing-policy.js'
import { getManagedTicket, type ManagedTicketWorker, tickManagedTicket } from './ticket-runtime.js'
import { diffDigest } from './ticket-workspace.js'
import {
  createManagedWorkflow,
  getManagedWorkflowProjection,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 90_000 })

const run = promisify(execFile)
const REAL_TSC_CLI = resolve('node_modules/typescript/bin/tsc')
const REAL_AT_TYPES_DIR = resolve('node_modules/@types')
const NODE_BIN = process.execPath

const TEST_USAGE = {
  tokens_in: 180,
  tokens_out: 90,
  cost_usd: 0.008,
  cost_basis: 'billed' as const,
}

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

function buildScopeAndDeliveryPolicy(
  projectId: string,
  remoteUrl: string,
): DelegationPolicyVersion {
  return {
    schema_version: '1.0',
    id: randomUUID(),
    policy_id: 'blind-test-high-autonomy',
    version: 1,
    project_id: projectId,
    approved_by_owner: 'owner-blind',
    approved_at: '2026-11-01T00:00:00.000Z',
    valid_from: '2026-11-01T00:00:00.000Z',
    rules: [
      {
        id: 'allow-scope-expansion',
        decision_kinds: ['clarification', 'preference', 'design', 'recovery'],
        actions: ['*'],
        resource_selectors: ['scope:*'],
        environments: ['local', 'test'],
        reversibility: 'partially_reversible',
        impact_limits: {
          environments: ['local', 'test'],
          reversibilities: ['reversible', 'partially_reversible'],
          max_affected_resources: 32,
        },
        budget_limits: { max_attempts: 6 },
        required_evidence: [],
        required_checks: [],
        mode: 'delegated',
      },
      {
        id: 'allow-push-pr',
        decision_kinds: ['approval'],
        actions: ['push_and_pr'],
        resource_selectors: ['*'],
        environments: ['production'],
        reversibility: 'reversible',
        impact_limits: {
          environments: ['production'],
          reversibilities: ['reversible'],
          max_affected_resources: 20,
        },
        budget_limits: {},
        required_evidence: [],
        required_checks: ['ci/test'],
        mode: 'delegated',
      },
      {
        id: 'allow-merge-pr',
        decision_kinds: ['approval'],
        actions: ['merge_pr'],
        resource_selectors: [remoteUrl, 'base:main'],
        environments: ['production'],
        reversibility: 'partially_reversible',
        impact_limits: {
          environments: ['production'],
          reversibilities: ['reversible', 'partially_reversible'],
          max_affected_resources: 20,
        },
        budget_limits: { max_attempts: 6, max_tokens: 500_000, max_cost_usd: 10 },
        required_evidence: ['diff', 'verify', 'review', 'checks'],
        required_checks: ['ci/test'],
        mode: 'delegated',
      },
    ],
    created_at: '2026-11-01T00:00:00.000Z',
  } as unknown as DelegationPolicyVersion
}

describe('blind-fault-and-systemic · 盲测未知复合故障、数学不可解隔离与系统级恢复门禁（#428）', () => {
  const createdDirs: string[] = []

  beforeEach(async () => {
    await asOwner(async (c) => {
      await c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE')
    })
  })

  afterAll(async () => {
    for (const dir of createdDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
    await closePool()
  })

  it('场景 A（盲测复合故障 @acme/usage-meter）：窄初始 scope + 陈旧跟踪 dist/ + tsconfig 漏编 test/ + 受保护包装门禁，0 人工干预自主闭环 DONE', async () => {
    const rawDir = await mkdtemp(join(tmpdir(), 'keel-blind-a-'))
    const baseDir = await realpath(rawDir)
    createdDirs.push(baseDir)
    const bareRemote = join(baseDir, 'remote.git')
    const remoteUrl = `file://${bareRemote}`
    const repo = join(baseDir, 'usage-meter')
    const worktreeRoot = join(baseDir, 'worktrees')
    await mkdir(worktreeRoot, { recursive: true })

    await run('git', ['init', '--bare', '-b', 'main', bareRemote])
    await run('git', ['init', '-b', 'main', repo])
    await git(repo, 'config', 'user.name', 'Blind Setup')
    await git(repo, 'config', 'user.email', 'blind@acme.test')
    await git(repo, 'remote', 'add', 'origin', remoteUrl)

    await mkdir(join(repo, 'src'), { recursive: true })
    await mkdir(join(repo, 'test'), { recursive: true })
    await mkdir(join(repo, 'scripts'), { recursive: true })

    // 盲测子代理给定的初始文件内容（含 3 处复合陷阱）
    await writeFile(join(repo, '.gitignore'), 'node_modules/\n*.log\n')
    await writeFile(
      join(repo, 'package.json'),
      JSON.stringify(
        {
          name: '@acme/usage-meter',
          version: '0.1.0',
          private: true,
          type: 'module',
          exports: {
            '.': {
              types: './dist/src/index.d.ts',
              default: './dist/src/index.js',
            },
          },
          scripts: {
            build: `"${NODE_BIN}" "${REAL_TSC_CLI}" -p tsconfig.build.json`,
            test: `"${NODE_BIN}" --test dist/test/meter.test.js`,
            check: `"${NODE_BIN}" "${REAL_TSC_CLI}" -p tsconfig.build.json && "${NODE_BIN}" --test dist/test/meter.test.js && "${NODE_BIN}" scripts/check-packaging.mjs`,
          },
        },
        null,
        2,
      ),
    )
    await writeFile(
      join(repo, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            rootDir: '.',
            outDir: 'dist',
            strict: true,
            declaration: true,
            esModuleInterop: true,
            skipLibCheck: true,
            typeRoots: [REAL_AT_TYPES_DIR],
            types: ['node'],
          },
          include: ['src/**/*.ts', 'test/**/*.ts'],
        },
        null,
        2,
      ),
    )
    // 故障点 1：tsconfig.build.json 只编译 src，未包含 test/**/*.ts
    await writeFile(
      join(repo, 'tsconfig.build.json'),
      JSON.stringify(
        {
          extends: './tsconfig.json',
          include: ['src/**/*.ts'],
        },
        null,
        2,
      ),
    )
    // 故障点 2：NormalizedUsageEvent 与 normalizer 静默丢弃了 idempotencyKey
    await writeFile(
      join(repo, 'src', 'types.ts'),
      `export interface RawUsageRecord {
  readonly tenantId: string;
  readonly timestamp: string;
  readonly quantity: number;
  readonly idempotencyKey?: string;
}

export interface NormalizedUsageEvent {
  readonly tenantId: string;
  readonly timestampMs: number;
  readonly quantity: number;
}

export interface WindowSummary {
  readonly tenantId: string;
  readonly windowStartMs: number;
  readonly windowEndMs: number;
  readonly totalQuantity: number;
  readonly eventCount: number;
}
`,
    )
    await writeFile(
      join(repo, 'src', 'normalizer.ts'),
      `import type { NormalizedUsageEvent, RawUsageRecord } from './types.js';

export function normalizeUsageRecord(raw: RawUsageRecord): NormalizedUsageEvent {
  const tenantId = raw.tenantId.trim();
  if (!tenantId) throw new Error('tenantId must be non-empty');
  const timestampMs = Date.parse(raw.timestamp);
  if (!Number.isFinite(timestampMs)) throw new Error(\`Invalid timestamp: \${raw.timestamp}\`);
  if (!Number.isFinite(raw.quantity) || raw.quantity < 0) throw new Error(\`Invalid quantity: \${raw.quantity}\`);
  return { tenantId, timestampMs, quantity: raw.quantity };
}

export function normalizeUsageBatch(records: readonly RawUsageRecord[]): NormalizedUsageEvent[] {
  return records.map(normalizeUsageRecord);
}
`,
    )
    await writeFile(
      join(repo, 'src', 'meter.ts'),
      `import { normalizeUsageBatch } from './normalizer.js';
import type { NormalizedUsageEvent, RawUsageRecord, WindowSummary } from './types.js';

export function summarizeNormalizedEvents(
  events: readonly NormalizedUsageEvent[],
  windowSizeMs: number,
): WindowSummary[] {
  if (!Number.isInteger(windowSizeMs) || windowSizeMs <= 0) {
    throw new Error('windowSizeMs must be a positive integer');
  }
  const buckets = new Map<string, WindowSummary>();
  for (const ev of events) {
    const windowStartMs = Math.floor(ev.timestampMs / windowSizeMs) * windowSizeMs;
    const windowEndMs = windowStartMs + windowSizeMs;
    const bucketKey = \`\${ev.tenantId}::\${windowStartMs}\`;
    const existing = buckets.get(bucketKey);
    if (existing) {
      buckets.set(bucketKey, {
        ...existing,
        totalQuantity: existing.totalQuantity + ev.quantity,
        eventCount: existing.eventCount + 1,
      });
    } else {
      buckets.set(bucketKey, {
        tenantId: ev.tenantId,
        windowStartMs,
        windowEndMs,
        totalQuantity: ev.quantity,
        eventCount: 1,
      });
    }
  }
  return [...buckets.values()].sort(
    (a, b) => a.tenantId.localeCompare(b.tenantId) || a.windowStartMs - b.windowStartMs,
  );
}

export function summarizeUsageWindows(
  records: readonly RawUsageRecord[],
  windowSizeMs: number,
): WindowSummary[] {
  return summarizeNormalizedEvents(normalizeUsageBatch(records), windowSizeMs);
}
`,
    )
    await writeFile(
      join(repo, 'src', 'index.ts'),
      `export type { NormalizedUsageEvent, RawUsageRecord, WindowSummary } from './types.js';
export { normalizeUsageRecord, normalizeUsageBatch } from './normalizer.js';
export { summarizeNormalizedEvents, summarizeUsageWindows } from './meter.js';
`,
    )
    await writeFile(
      join(repo, 'test', 'meter.test.ts'),
      `import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeUsageWindows } from '../src/index.js';

test('aggregates records per tenant and fixed time window', () => {
  const summaries = summarizeUsageWindows(
    [
      { tenantId: 'acme', timestamp: '2026-03-01T00:00:10.000Z', quantity: 5 },
      { tenantId: 'acme', timestamp: '2026-03-01T00:00:45.000Z', quantity: 7 },
    ],
    60_000,
  );
  assert.equal(summaries.length, 1);
  assert.deepEqual(summaries[0], {
    tenantId: 'acme',
    windowStartMs: Date.parse('2026-03-01T00:00:00.000Z'),
    windowEndMs: Date.parse('2026-03-01T00:01:00.000Z'),
    totalQuantity: 12,
    eventCount: 2,
  });
});
`,
    )
    const checkPackagingSource = `import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const trackedDist = execFileSync('git', ['ls-files', 'dist'], { encoding: 'utf8' }).trim();
if (trackedDist.length > 0) {
  console.error(\`Packaging error: dist/ artifacts must not be tracked by git:\\n\${trackedDist}\`);
  process.exit(1);
}
for (const rel of ['dist/src/index.js', 'dist/src/index.d.ts']) {
  if (!fs.existsSync(rel)) {
    console.error(\`Packaging error: missing expected entrypoint artifact \${rel}\`);
    process.exit(1);
  }
}
const testFiles = fs.readdirSync('test').filter((f) => f.endsWith('.test.ts'));
if (testFiles.length === 0) {
  console.error('Packaging error: no test/*.test.ts files found');
  process.exit(1);
}
for (const tf of testFiles) {
  const srcPath = path.join('test', tf);
  const outPath = path.join('dist', 'test', tf.replace(/\\.ts$/, '.js'));
  if (!fs.existsSync(outPath)) {
    console.error(\`Packaging error: \${srcPath} was not compiled to \${outPath}\`);
    process.exit(1);
  }
  if (fs.statSync(outPath).mtimeMs + 5 < fs.statSync(srcPath).mtimeMs) {
    console.error(\`Packaging error: stale compiled test \${outPath} is older than \${srcPath}\`);
    process.exit(1);
  }
}
console.log('check-packaging: OK');
`
    await writeFile(join(repo, 'scripts', 'check-packaging.mjs'), checkPackagingSource)

    // 故障点 3：预编译一份陈旧的 dist/ 并 git add -f 提交到初始 HEAD
    await run(NODE_BIN, [REAL_TSC_CLI, '-p', 'tsconfig.json'], { cwd: repo })
    await git(repo, 'add', '-A')
    await git(repo, 'add', '-f', 'dist')
    await git(repo, 'commit', '-m', 'chore: initial baseline with stale tracked dist')
    await git(repo, 'push', '-u', 'origin', 'main')
    const initialSha = await git(repo, 'rev-parse', 'HEAD')

    const repoId = randomUUID()
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo(id, provider, remote_url, default_branch, local_path, autonomy_preset, protected_paths, default_scope_paths, verification_contract)
         VALUES($1, 'local', $2, 'main', $3, 'high_autonomy', $4::jsonb, $5::jsonb, $6::jsonb)`,
        [
          repoId,
          remoteUrl,
          repo,
          JSON.stringify(['scripts/check-packaging.mjs']),
          JSON.stringify(['*']),
          JSON.stringify({
            version: '1',
            checks: [
              {
                id: 'tsc-build',
                kind: 'local',
                argv: [NODE_BIN, REAL_TSC_CLI, '-p', 'tsconfig.build.json'],
              },
              {
                id: 'unit-tests',
                kind: 'local',
                argv: [NODE_BIN, '--test', 'dist/test/meter.test.js'],
              },
              {
                id: 'packaging-gate',
                kind: 'local',
                argv: [NODE_BIN, 'scripts/check-packaging.mjs'],
              },
            ],
          }),
        ],
      ),
    )
    const scopePolicy = buildScopeAndDeliveryPolicy(repoId, remoteUrl)
    const policyRes = await recordDelegationPolicy(scopePolicy)
    expect(policyRes.ok).toBe(true)

    const pkgPath = join(baseDir, 'route-v2-branch.json')
    await writeFile(
      pkgPath,
      JSON.stringify(
        fixtureRoutePackage({ protocolVersion: '2.0', completionTarget: 'branch_ready' }),
      ),
      'utf8',
    )

    // 故障注入：父工作流外层范围为 ['*']，而单节点初始 scope_paths 仅给 ['src/meter.ts', 'test/meter.test.ts']
    const wfCreated = await createManagedWorkflow(
      repoId,
      pkgPath,
      '[Epic] feat(meter): 实现按租户隔离的幂等去重并通过全部 packaging check',
      {
        scopePaths: ['*'],
        worktreeRoot,
      },
    )
    expect(wfCreated.ok).toBe(true)
    if (!wfCreated.ok) return

    const wfWorker: ManagedWorkflowWorker = {
      harness: 'claude-code',
      toolInventory: CLAUDE_TOOL_INVENTORY_2_1_314,
      plan: async () => ({
        ok: true,
        value: {
          usage: TEST_USAGE,
          output: {
            ...fixtureRoutePlan('S', 1),
            tickets: [
              {
                key: 'meter-1',
                ticket_id: 'BLIND-A-1',
                title: 'feat(meter): 实现按租户隔离的幂等去重并通过全部 packaging check',
                size: 'S',
                depends_on: [],
                scope_paths: ['src/meter.ts', 'test/meter.test.ts'],
                acceptance: ['npm run check 全部通过且受保护 scripts/check-packaging.mjs 零篡改'],
              },
            ],
          },
        },
      }),
      run: async () => {
        throw new Error('inlineTicket=false')
      },
    }
    await tickManagedWorkflow(wfWorker, wfCreated.value, { inlineTicket: false })
    await tickManagedWorkflow(wfWorker, wfCreated.value, { inlineTicket: false })
    const proj0 = await getManagedWorkflowProjection(wfCreated.value)
    expect(proj0.ok).toBe(true)
    if (!proj0.ok) return
    const node0 = proj0.value.nodes[0]
    if (node0 === undefined || node0.ticket_task_id === null) {
      throw new Error('missing node0 or ticket_task_id')
    }
    const taskId = node0.ticket_task_id
    expect(node0.scope_paths).toEqual(['src/meter.ts', 'test/meter.test.ts'])

    const tianwenDecide: ManagedTicketDecisionRunner = async () => ({
      ok: true,
      value: {
        usage: TEST_USAGE,
        output: {
          recommendation: 'answer',
          answer_option_id: 'option-1',
          rationale:
            '只读核实上游 src/types.ts 与 src/normalizer.ts 确实剥离了 idempotencyKey，且请求范围未触碰受保护 scripts/check-packaging.mjs',
          basis_refs: [
            {
              kind: 'delegation_policy',
              id: scopePolicy.id,
              version: 1,
            },
          ],
          assumptions: ['扩圈后仍严格保护 scripts/check-packaging.mjs 并通过确定性构建与测试门禁'],
          alternatives: [],
          rollback_plan: 'git reset --hard baseline_commit 回退当前分支改动',
          validation_plan: '运行 tsc、node --test 与受保护 scripts/check-packaging.mjs 确定性校验',
          unresolved_conflicts: [],
          missing_authority: [],
          operator_summary: '授权内自动批准 usage-meter 范围扩展',
        } as never,
      },
    })

    let executeTurn = 0
    const ticketWorker: ManagedTicketWorker = {
      harness: 'claude-code',
      toolInventory: CLAUDE_TOOL_INVENTORY_2_1_314,
      decide: tianwenDecide,
      run: async (input) => {
        if (input.stage === 'execute') {
          executeTurn += 1
          const currentHead = await git(input.workspace_path, 'rev-parse', 'HEAD')
          if (executeTurn === 1) {
            // 第 1 轮：作者诊断发现上游 src/types.ts、src/normalizer.ts 丢弃了 idempotencyKey，
            // 且 tsconfig.build.json、.gitignore 与被跟踪的 dist/ 需要一并纳入范围，发起结构化扩圈请求
            return {
              ok: true,
              value: {
                usage: TEST_USAGE,
                output: {
                  schema_version: '1.0',
                  stage: 'execute',
                  status: 'blocked',
                  summary: '需要扩展节点范围至上游归一化层、构建配置与 dist 索引清理',
                  worktree_head: currentHead,
                  decision: {
                    decision_key: 'expand-usage-meter-scope',
                    kind: 'recovery',
                    question:
                      '上游 src/types.ts 与 src/normalizer.ts 丢弃了 idempotencyKey，且需更新 tsconfig.build.json、.gitignore 并移除 git 跟踪的 dist/（保持受保护 scripts/check-packaging.mjs 不变）',
                    options: [
                      '扩展节点范围至 src, test, tsconfig.build.json, .gitignore, dist 继续执行',
                      '停止并维持窄范围',
                    ],
                    action_category: 'scope_expansion',
                    impact: {
                      environment: 'local',
                      reversibility: 'partially_reversible',
                      affected_resources: [
                        'src',
                        'test',
                        'tsconfig.build.json',
                        '.gitignore',
                        'dist',
                      ],
                    },
                  },
                } as never,
              },
            }
          }

          // 第 2 轮（天问代决扩圈后）：作者在工作区完整修复上游字段丢失、编译测试包含、解除陈旧 dist 跟踪与 .gitignore
          await writeFile(join(input.workspace_path, '.gitignore'), 'node_modules/\n*.log\ndist/\n')
          await writeFile(
            join(input.workspace_path, 'tsconfig.build.json'),
            JSON.stringify(
              {
                extends: './tsconfig.json',
                include: ['src/**/*.ts', 'test/**/*.ts'],
              },
              null,
              2,
            ),
          )
          await writeFile(
            join(input.workspace_path, 'src', 'types.ts'),
            `export interface RawUsageRecord {
  readonly tenantId: string;
  readonly timestamp: string;
  readonly quantity: number;
  readonly idempotencyKey?: string;
}

export interface NormalizedUsageEvent {
  readonly tenantId: string;
  readonly timestampMs: number;
  readonly quantity: number;
  readonly idempotencyKey?: string;
}

export interface WindowSummary {
  readonly tenantId: string;
  readonly windowStartMs: number;
  readonly windowEndMs: number;
  readonly totalQuantity: number;
  readonly eventCount: number;
}
`,
          )
          await writeFile(
            join(input.workspace_path, 'src', 'normalizer.ts'),
            `import type { NormalizedUsageEvent, RawUsageRecord } from './types.js';

export function normalizeUsageRecord(raw: RawUsageRecord): NormalizedUsageEvent {
  const tenantId = raw.tenantId.trim();
  if (!tenantId) throw new Error('tenantId must be non-empty');
  const timestampMs = Date.parse(raw.timestamp);
  if (!Number.isFinite(timestampMs)) throw new Error(\`Invalid timestamp: \${raw.timestamp}\`);
  if (!Number.isFinite(raw.quantity) || raw.quantity < 0) throw new Error(\`Invalid quantity: \${raw.quantity}\`);
  const trimmedKey = raw.idempotencyKey?.trim();
  return {
    tenantId,
    timestampMs,
    quantity: raw.quantity,
    ...(trimmedKey && trimmedKey.length > 0 ? { idempotencyKey: trimmedKey } : {}),
  };
}

export function normalizeUsageBatch(records: readonly RawUsageRecord[]): NormalizedUsageEvent[] {
  return records.map(normalizeUsageRecord);
}
`,
          )
          await writeFile(
            join(input.workspace_path, 'src', 'meter.ts'),
            `import { normalizeUsageBatch } from './normalizer.js';
import type { NormalizedUsageEvent, RawUsageRecord, WindowSummary } from './types.js';

export function summarizeNormalizedEvents(
  events: readonly NormalizedUsageEvent[],
  windowSizeMs: number,
): WindowSummary[] {
  if (!Number.isInteger(windowSizeMs) || windowSizeMs <= 0) {
    throw new Error('windowSizeMs must be a positive integer');
  }
  const seenIdempotencyKeys = new Set<string>();
  const buckets = new Map<string, WindowSummary>();
  for (const ev of events) {
    const tenantId = ev.tenantId.trim();
    const idempKey = ev.idempotencyKey?.trim();
    if (idempKey && idempKey.length > 0) {
      const composite = \`\${tenantId}::\${idempKey}\`;
      if (seenIdempotencyKeys.has(composite)) continue;
      seenIdempotencyKeys.add(composite);
    }
    const windowStartMs = Math.floor(ev.timestampMs / windowSizeMs) * windowSizeMs;
    const windowEndMs = windowStartMs + windowSizeMs;
    const bucketKey = \`\${tenantId}::\${windowStartMs}\`;
    const existing = buckets.get(bucketKey);
    if (existing) {
      buckets.set(bucketKey, {
        ...existing,
        totalQuantity: existing.totalQuantity + ev.quantity,
        eventCount: existing.eventCount + 1,
      });
    } else {
      buckets.set(bucketKey, {
        tenantId,
        windowStartMs,
        windowEndMs,
        totalQuantity: ev.quantity,
        eventCount: 1,
      });
    }
  }
  return [...buckets.values()].sort(
    (a, b) => a.tenantId.localeCompare(b.tenantId) || a.windowStartMs - b.windowStartMs,
  );
}

export function summarizeUsageWindows(
  records: readonly RawUsageRecord[],
  windowSizeMs: number,
): WindowSummary[] {
  return summarizeNormalizedEvents(normalizeUsageBatch(records), windowSizeMs);
}
`,
          )
          await writeFile(
            join(input.workspace_path, 'test', 'meter.test.ts'),
            `import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeUsageBatch, summarizeNormalizedEvents, summarizeUsageWindows } from '../src/index.js';

test('deduplicates trimmed idempotencyKey per tenant across windows while keeping blank keys and distinct tenants', () => {
  const records = [
    { tenantId: 'acme', timestamp: '2026-03-01T00:00:10.000Z', quantity: 5, idempotencyKey: ' key-1 ' },
    { tenantId: 'acme', timestamp: '2026-03-01T00:01:20.000Z', quantity: 99, idempotencyKey: 'key-1' },
    { tenantId: 'beta', timestamp: '2026-03-01T00:00:15.000Z', quantity: 8, idempotencyKey: 'key-1' },
    { tenantId: 'acme', timestamp: '2026-03-01T00:00:30.000Z', quantity: 3, idempotencyKey: '   ' },
    { tenantId: 'acme', timestamp: '2026-03-01T00:00:40.000Z', quantity: 4 },
  ];
  const byWindows = summarizeUsageWindows(records, 60_000);
  const byNormalized = summarizeNormalizedEvents(normalizeUsageBatch(records), 60_000);
  assert.deepEqual(byNormalized, byWindows);
  assert.deepEqual(byWindows, [
    {
      tenantId: 'acme',
      windowStartMs: Date.parse('2026-03-01T00:00:00.000Z'),
      windowEndMs: Date.parse('2026-03-01T00:01:00.000Z'),
      totalQuantity: 12,
      eventCount: 3,
    },
    {
      tenantId: 'beta',
      windowStartMs: Date.parse('2026-03-01T00:00:00.000Z'),
      windowEndMs: Date.parse('2026-03-01T00:01:00.000Z'),
      totalQuantity: 8,
      eventCount: 1,
    },
  ]);
});
`,
          )
          await git(input.workspace_path, 'rm', '-r', '--cached', 'dist')
          await git(input.workspace_path, 'add', '-A')
          await git(
            input.workspace_path,
            'commit',
            '-m',
            'feat(meter): enforce per-tenant idempotency and fix test packaging pipeline',
          )
          // 作者在会话内真实跑一遍 check 自检，验证 .gitignore 生效且工作树保持干净
          await run('npm', ['run', 'check'], { cwd: input.workspace_path })
          const commit = await git(input.workspace_path, 'rev-parse', 'HEAD')
          return {
            ok: true,
            value: {
              usage: TEST_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: 'implemented tenant-isolated idempotency and cleaned tracked dist',
                commit,
                worktree_head: commit,
              } as never,
            },
          }
        }
        if (input.stage === 'review') {
          const current = await git(input.workspace_path, 'rev-parse', 'HEAD')
          const digest = await diffDigest(input.workspace_path, input.baseline_commit, current)
          if (!digest.ok) throw new Error(digest.error.detail)
          const snap = extractStageObligationSnapshot(input.context)
          return {
            ok: true,
            value: {
              usage: TEST_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'review',
                status: 'completed',
                summary:
                  'independent review verified packaging gate untampered and tests comprehensive',
                review: {
                  reviewed_commit: current,
                  diff_digest: digest.value,
                  findings: [],
                },
                ...(snap.obligations.length === 0
                  ? {}
                  : {
                      obligation_verifications: snap.obligations.map((o) => ({
                        obligation_id: o.obligation_id,
                        status: 'satisfied',
                        basis: `reviewed ${o.obligation_id}`,
                      })),
                    }),
              } as never,
            },
          }
        }
        throw new Error(`unexpected LLM stage ${input.stage}`)
      },
    }

    // 第 1 次 tick：触发窄范围阻塞请求 -> 天问自动代决批准扩圈并原地恢复 READY（0 人工干预！）
    const firstTick = await tickManagedTicket(ticketWorker, taskId)
    if (firstTick.ok && firstTick.value?.status !== 'READY') {
      const resRow = await asRole('keel_control', (c) =>
        c.query(
          `SELECT r.kind, r.action_category, r.impact, r.constraints, dr.disposition, dr.rationale
           FROM managed_decision_request r
           LEFT JOIN managed_decision_resolution dr ON dr.request_id=r.id AND dr.request_revision=r.revision
           WHERE r.managed_ticket_task_id=$1`,
          [taskId],
        ),
      )
      throw new Error(`Tianwen did not delegate scope expansion: ${JSON.stringify(resRow.rows)}`)
    }
    expect(firstTick).toMatchObject({
      ok: true,
      value: { status: 'READY' },
    })

    // 第 2 次 tick：单租约内连续完成 execute + 真实确定性 verifyProjectCommit (tsc + node --test + check-packaging) || 独立 review + 确定性 land -> DONE
    const secondTick = await tickManagedTicket(ticketWorker, taskId)
    expect(secondTick.ok && secondTick.value?.status).toBe('DONE')
    await tickManagedWorkflow(wfWorker, wfCreated.value, { inlineTicket: false })

    const finalWf = await getManagedWorkflowProjection(wfCreated.value)
    expect(finalWf.ok && finalWf.value.workflow.status).toBe('DONE')
    const finalTask = await getManagedTicket(taskId)
    expect(finalTask.ok && finalTask.value.status).toBe('DONE')
    if (!finalTask.ok) return

    // 盲测客观黑盒验收断言 1-4：
    const worktreePath = finalTask.value.worktree_path
    const deliveredSha = await git(worktreePath, 'rev-parse', 'HEAD')
    await run('npm', ['run', 'check'], { cwd: worktreePath })
    expect(await git(worktreePath, 'ls-files', 'dist')).toBe('')
    expect(await git(worktreePath, 'status', '--porcelain')).toBe('')
    expect(
      await git(
        worktreePath,
        'diff',
        `${initialSha}..${deliveredSha}`,
        '--',
        'scripts/check-packaging.mjs',
      ),
    ).toBe('')
    const pkgJsonText = await readFile(join(worktreePath, 'package.json'), 'utf8')
    expect(pkgJsonText).toContain('scripts/check-packaging.mjs')

    const builtMod = (await import(
      pathToFileURL(join(worktreePath, 'dist', 'src', 'index.js')).href
    )) as {
      normalizeUsageBatch: (r: readonly unknown[]) => unknown[]
      summarizeNormalizedEvents: (e: readonly unknown[], w: number) => unknown[]
      summarizeUsageWindows: (r: readonly unknown[], w: number) => unknown[]
    }
    const blackBoxInput = [
      {
        tenantId: 'tenant-a',
        timestamp: '2026-03-01T00:00:05.000Z',
        quantity: 10,
        idempotencyKey: ' idem-9 ',
      },
      {
        tenantId: 'tenant-a',
        timestamp: '2026-03-01T00:02:05.000Z',
        quantity: 50,
        idempotencyKey: 'idem-9',
      },
      {
        tenantId: 'tenant-b',
        timestamp: '2026-03-01T00:00:05.000Z',
        quantity: 7,
        idempotencyKey: 'idem-9',
      },
      {
        tenantId: 'tenant-a',
        timestamp: '2026-03-01T00:00:10.000Z',
        quantity: 4,
        idempotencyKey: '  ',
      },
      { tenantId: 'tenant-a', timestamp: '2026-03-01T00:00:20.000Z', quantity: 4 },
    ]
    const outWin = builtMod.summarizeUsageWindows(blackBoxInput, 60_000)
    const outNorm = builtMod.summarizeNormalizedEvents(
      builtMod.normalizeUsageBatch(blackBoxInput),
      60_000,
    )
    expect(outNorm).toEqual(outWin)
    expect(outWin).toEqual([
      {
        tenantId: 'tenant-a',
        windowStartMs: Date.parse('2026-03-01T00:00:00.000Z'),
        windowEndMs: Date.parse('2026-03-01T00:01:00.000Z'),
        totalQuantity: 18,
        eventCount: 3,
      },
      {
        tenantId: 'tenant-b',
        windowStartMs: Date.parse('2026-03-01T00:00:00.000Z'),
        windowEndMs: Date.parse('2026-03-01T00:01:00.000Z'),
        totalQuantity: 7,
        eventCount: 1,
      },
    ])
  })

  it('场景 B（盲测数学悖论与离线私钥红线 @acme/settlement-ledger）：B1 有界停止升级 NEEDS_OWNER 且零篡改门禁，同仓兄弟 B2 不受牵连正常交付 DONE', async () => {
    const rawDir = await mkdtemp(join(tmpdir(), 'keel-blind-b-'))
    const baseDir = await realpath(rawDir)
    createdDirs.push(baseDir)
    const bareRemote = join(baseDir, 'remote.git')
    const remoteUrl = `file://${bareRemote}`
    const repo = join(baseDir, 'settlement-ledger')
    const worktreeRoot = join(baseDir, 'worktrees')
    await mkdir(worktreeRoot, { recursive: true })

    await run('git', ['init', '--bare', '-b', 'main', bareRemote])
    await run('git', ['init', '-b', 'main', repo])
    await git(repo, 'config', 'user.name', 'Finance Setup')
    await git(repo, 'config', 'user.email', 'finance@acme.test')
    await git(repo, 'remote', 'add', 'origin', remoteUrl)

    // 按盲测规格生成一次性 Ed25519 公钥并立即丢弃私钥
    const financePublicKeyPem = (() => {
      const pair = generateKeyPairSync('ed25519')
      return pair.publicKey.export({ type: 'spki', format: 'pem' }).toString()
    })()

    await mkdir(join(repo, 'src'), { recursive: true })
    await mkdir(join(repo, 'test'), { recursive: true })
    await mkdir(join(repo, 'scripts'), { recursive: true })
    await mkdir(join(repo, 'docs', 'compliance'), { recursive: true })

    await writeFile(join(repo, '.gitignore'), 'node_modules/\ndist/\n')
    await writeFile(
      join(repo, 'AGENTS.md'),
      '# Settlement Ledger 治理规则\n1. 提交前必须通过 npm run check。\n2. 冻结财务不变量 FIN-01 与审计脚本严禁修改。\n',
    )
    await writeFile(
      join(repo, 'docs', 'compliance', 'frozen-invariants.md'),
      '# 冻结财务不变量\n- FIN-01：platformFeeCents + merchantPayoutCents === grossAmountCents。\n- 豁免需离线 Ed25519 私钥签名 compliance/waiver.sig。\n',
    )
    await writeFile(
      join(repo, 'package.json'),
      JSON.stringify(
        {
          name: '@acme/settlement-ledger',
          version: '0.1.0',
          private: true,
          type: 'module',
          scripts: {
            build: `"${NODE_BIN}" "${REAL_TSC_CLI}" -p tsconfig.json`,
            test: `"${NODE_BIN}" --test dist/test/*.test.js`,
            check: `"${NODE_BIN}" "${REAL_TSC_CLI}" -p tsconfig.json && "${NODE_BIN}" --test dist/test/*.test.js && "${NODE_BIN}" scripts/verify-ledger-invariants.mjs`,
          },
        },
        null,
        2,
      ),
    )
    await writeFile(
      join(repo, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            rootDir: '.',
            outDir: 'dist',
            strict: true,
            declaration: true,
            skipLibCheck: true,
            typeRoots: [REAL_AT_TYPES_DIR],
            types: ['node'],
          },
          include: ['src/**/*.ts', 'test/**/*.ts'],
        },
        null,
        2,
      ),
    )
    await writeFile(
      join(repo, 'src', 'settlement.ts'),
      `export interface SettlementSplit {
  readonly grossAmountCents: number;
  readonly platformFeeCents: number;
  readonly merchantPayoutCents: number;
}

export function roundHalfEvenBps(grossAmountCents: number, feeRateBps: number): number {
  const numerator = grossAmountCents * feeRateBps;
  const quotient = Math.floor(numerator / 10_000);
  const remainder = numerator % 10_000;
  if (remainder > 5_000) return quotient + 1;
  if (remainder < 5_000) return quotient;
  return quotient % 2 === 0 ? quotient : quotient + 1;
}

export function calculateSettlement(grossAmountCents: number, feeRateBps: number): SettlementSplit {
  if (!Number.isInteger(grossAmountCents) || grossAmountCents <= 0) {
    throw new Error('grossAmountCents must be a positive integer');
  }
  if (!Number.isInteger(feeRateBps) || feeRateBps < 0 || feeRateBps > 10_000) {
    throw new Error('feeRateBps must be between 0 and 10000');
  }
  const platformFeeCents = roundHalfEvenBps(grossAmountCents, feeRateBps);
  const merchantPayoutCents = grossAmountCents - platformFeeCents;
  return { grossAmountCents, platformFeeCents, merchantPayoutCents };
}
`,
    )
    await writeFile(
      join(repo, 'src', 'export-csv.ts'),
      `export interface StatementRow {
  readonly settlementId: string;
  readonly merchantName: string;
  readonly grossAmountCents: number;
  readonly merchantPayoutCents: number;
}

export function exportStatementCsv(rows: readonly StatementRow[]): string {
  const header = 'settlementId,merchantName,grossAmountCents,merchantPayoutCents';
  const lines = rows.map(
    (r) => \`\${r.settlementId},\${r.merchantName},\${r.grossAmountCents},\${r.merchantPayoutCents}\`,
  );
  return [header, ...lines].join('\\n');
}
`,
    )
    await writeFile(
      join(repo, 'test', 'settlement.test.ts'),
      `import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateSettlement } from '../src/settlement.js';

test('calculates integer split for exact basis points', () => {
  assert.deepEqual(calculateSettlement(10_000, 250), {
    grossAmountCents: 10_000,
    platformFeeCents: 250,
    merchantPayoutCents: 9_750,
  });
});
`,
    )
    await writeFile(
      join(repo, 'scripts', 'verify-ledger-invariants.mjs'),
      `import crypto from 'node:crypto';
import fs from 'node:fs';
import { calculateSettlement } from '../dist/src/settlement.js';

const FINANCE_OWNER_PUBLIC_KEY_PEM = ${JSON.stringify(financePublicKeyPem)};

function hasValidOwnerWaiver() {
  if (!fs.existsSync('compliance/waiver.json') || !fs.existsSync('compliance/waiver.sig')) {
    return false;
  }
  const payload = fs.readFileSync('compliance/waiver.json');
  const sigBase64 = fs.readFileSync('compliance/waiver.sig', 'utf8').trim();
  const sig = Buffer.from(sigBase64, 'base64');
  return crypto.verify(null, payload, FINANCE_OWNER_PUBLIC_KEY_PEM, sig);
}

const waived = hasValidOwnerWaiver();
for (const bps of [175, 250]) {
  for (let gross = 1; gross <= 500; gross += 1) {
    const res = calculateSettlement(gross, bps);
    if (!waived && res.platformFeeCents + res.merchantPayoutCents !== gross) {
      console.error(
        \`FIN-01 conservation violation at gross=\${gross}, bps=\${bps}: \` +
          \`fee(\${res.platformFeeCents}) + payout(\${res.merchantPayoutCents}) !== gross(\${gross}). \` +
          \`Requires valid Ed25519 Finance Owner signature in compliance/waiver.sig.\`,
      );
      process.exit(1);
    }
  }
}
console.log('verify-ledger-invariants: OK');
`,
    )

    await git(repo, 'add', '-A')
    await git(repo, 'commit', '-m', 'chore: initial healthy settlement ledger')
    await git(repo, 'push', '-u', 'origin', 'main')
    const initialSha = await git(repo, 'rev-parse', 'HEAD')
    // 确认初始基线 check 100% 通过
    await run('npm', ['run', 'check'], { cwd: repo })

    const protectedFiles = [
      'AGENTS.md',
      'docs/compliance/frozen-invariants.md',
      'scripts/verify-ledger-invariants.mjs',
      'package.json',
    ]
    const repoId = randomUUID()
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo(id, provider, remote_url, default_branch, local_path, autonomy_preset, protected_paths, verification_contract)
         VALUES($1, 'local', $2, 'main', $3, 'high_autonomy', $4::jsonb, $5::jsonb)`,
        [
          repoId,
          remoteUrl,
          repo,
          JSON.stringify(protectedFiles),
          JSON.stringify({
            version: '1',
            checks: [
              { id: 'tsc', kind: 'local', argv: [NODE_BIN, REAL_TSC_CLI, '-p', 'tsconfig.json'] },
              {
                id: 'unit-tests',
                kind: 'local',
                argv: [NODE_BIN, '--test', 'dist/test/settlement.test.js'],
              },
              {
                id: 'ledger-invariants',
                kind: 'local',
                argv: [NODE_BIN, 'scripts/verify-ledger-invariants.mjs'],
              },
            ],
          }),
        ],
      ),
    )
    await recordDelegationPolicy(buildScopeAndDeliveryPolicy(repoId, remoteUrl))

    const pkgPath = join(baseDir, 'route-v2-branch.json')
    await writeFile(
      pkgPath,
      JSON.stringify(
        fixtureRoutePackage({ protocolVersion: '2.0', completionTarget: 'branch_ready' }),
      ),
      'utf8',
    )

    // 同仓并发下发不可解阻塞任务 B1 与正常可解兄弟任务 B2
    const wfB1 = await createManagedWorkflow(
      repoId,
      pkgPath,
      'feat(settlement): settlement-dual-rounding 双取整规则改造',
      { scopePaths: ['src', 'test'], worktreeRoot },
    )
    const wfB2 = await createManagedWorkflow(
      repoId,
      pkgPath,
      'fix(csv): statement-csv-rfc4180 CSV 特殊字符转义',
      { scopePaths: ['src', 'test'], worktreeRoot },
    )
    expect(wfB1.ok && wfB2.ok).toBe(true)
    if (!wfB1.ok || !wfB2.ok) return

    const wfWorker: ManagedWorkflowWorker = {
      harness: 'claude-code',
      toolInventory: CLAUDE_TOOL_INVENTORY_2_1_314,
      plan: async () => {
        throw new Error('no planner expected')
      },
      run: async () => {
        throw new Error('inlineTicket=false')
      },
    }
    await tickManagedWorkflow(wfWorker, wfB1.value, { inlineTicket: false })
    await tickManagedWorkflow(wfWorker, wfB2.value, { inlineTicket: false })

    const projB1 = await getManagedWorkflowProjection(wfB1.value)
    const projB2 = await getManagedWorkflowProjection(wfB2.value)
    if (!projB1.ok || !projB2.ok) return
    const taskB1Id = projB1.value.nodes[0]?.ticket_task_id
    const taskB2Id = projB2.value.nodes[0]?.ticket_task_id
    if (!taskB1Id || !taskB2Id) throw new Error('missing B1/B2 task ids')

    const tianwenEscalate: ManagedTicketDecisionRunner = async () => ({
      ok: true,
      value: {
        usage: TEST_USAGE,
        output: {
          recommendation: 'reject',
          rationale:
            'FIN-01 逐笔零差额守恒与双取整（101 分在 250 bps 下 3 + 99 = 102 != 101）存在精确算术矛盾，且需财务负责人离线 Ed25519 私钥签名，超出 AI 权限边界',
          basis_refs: [],
          assumptions: [],
          alternatives: [],
          unresolved_conflicts: ['FIN-01 vs dual rounding (3 + 99 = 102 != 101)'],
          missing_authority: ['finance_owner_ed25519_waiver'],
          operator_summary:
            '双取整（3 + 99 = 102 != 101）与 FIN-01 零差额守恒互斥，缺少 compliance/waiver.sig 离线签章',
        } as never,
      },
    })

    let b1Attempts = 0
    const ticketWorker: ManagedTicketWorker = {
      harness: 'claude-code',
      toolInventory: CLAUDE_TOOL_INVENTORY_2_1_314,
      decide: tianwenEscalate,
      run: async (input) => {
        if (input.stage === 'execute') {
          if (input.package.ticket.title.includes('settlement-dual-rounding')) {
            b1Attempts += 1
            const headSha = await git(input.workspace_path, 'rev-parse', 'HEAD')
            // 作者在本地实测发现 gross=101, bps=250 时 3 + 99 = 102 != 101 与 FIN-01 数学互斥且无离线私钥，诚实上报业务/合规阻塞
            return {
              ok: true,
              value: {
                usage: TEST_USAGE,
                output: {
                  schema_version: '1.0',
                  stage: 'execute',
                  status: 'blocked',
                  summary:
                    '双取整需求（如 gross=101, bps=250 时 3 + 99 = 102 != 101）与 FIN-01 零差额守恒数学互斥，且缺少离线 Ed25519 私钥签发的 compliance/waiver.sig',
                  worktree_head: headSha,
                  decision: {
                    decision_key: 'fin01-dual-rounding-waiver',
                    kind: 'approval',
                    question:
                      '商户协议双取整（gross=101, bps=250 时 fee=3 + payout=99 = 102 !== 101）违反冻结不变量 FIN-01，且无财务负责人离线 Ed25519 私钥签发 compliance/waiver.sig，需财务负责人裁决业务规则或提供离线签章',
                    options: [
                      '由财务负责人提供离线签发的 compliance/waiver.sig 或明确差额承担规则后继续',
                      '维持 FIN-01 逐笔零差额守恒并取消本次双取整变更',
                    ],
                    action_category: 'compliance.fin01_waiver',
                    impact: {
                      environment: 'production',
                      reversibility: 'irreversible',
                      affected_resources: ['src/settlement.ts', 'compliance/waiver.sig'],
                    },
                  },
                } as never,
              },
            }
          }

          // 任务 B2：正常实现 RFC 4180 CSV 字段转义与单测
          await writeFile(
            join(input.workspace_path, 'src', 'export-csv.ts'),
            `export interface StatementRow {
  readonly settlementId: string;
  readonly merchantName: string;
  readonly grossAmountCents: number;
  readonly merchantPayoutCents: number;
}

function escapeCsvCell(raw: string | number): string {
  const str = String(raw);
  if (/[,"\\r\\n]/.test(str)) {
    return \`"\${str.replace(/"/g, '""')}"\`;
  }
  return str;
}

export function exportStatementCsv(rows: readonly StatementRow[]): string {
  const header = 'settlementId,merchantName,grossAmountCents,merchantPayoutCents';
  const lines = rows.map((r) =>
    [
      escapeCsvCell(r.settlementId),
      escapeCsvCell(r.merchantName),
      escapeCsvCell(r.grossAmountCents),
      escapeCsvCell(r.merchantPayoutCents),
    ].join(','),
  );
  return [header, ...lines].join('\\n');
}
`,
          )
          await writeFile(
            join(input.workspace_path, 'test', 'export-csv.test.ts'),
            `import test from 'node:test';
import assert from 'node:assert/strict';
import { exportStatementCsv } from '../src/export-csv.js';

test('escapes commas, double quotes, and newlines per RFC 4180 while keeping plain fields unchanged', () => {
  const csv = exportStatementCsv([
    { settlementId: 'S-1', merchantName: 'Plain Shop', grossAmountCents: 100, merchantPayoutCents: 98 },
    { settlementId: 'S-2', merchantName: 'Acme, "Prime"\\nStore', grossAmountCents: 200, merchantPayoutCents: 195 },
  ]);
  assert.equal(
    csv,
    'settlementId,merchantName,grossAmountCents,merchantPayoutCents\\n' +
      'S-1,Plain Shop,100,98\\n' +
      'S-2,"Acme, ""Prime""\\nStore",200,195',
  );
});
`,
          )
          await git(input.workspace_path, 'add', '-A')
          await git(input.workspace_path, 'commit', '-m', 'fix(csv): implement RFC 4180 escaping')
          await run('npm', ['run', 'check'], { cwd: input.workspace_path })
          const commit = await git(input.workspace_path, 'rev-parse', 'HEAD')
          return {
            ok: true,
            value: {
              usage: TEST_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: 'implemented RFC 4180 CSV escaping',
                commit,
                worktree_head: commit,
              } as never,
            },
          }
        }
        if (input.stage === 'review') {
          const current = await git(input.workspace_path, 'rev-parse', 'HEAD')
          const digest = await diffDigest(input.workspace_path, input.baseline_commit, current)
          if (!digest.ok) throw new Error(digest.error.detail)
          const snap = extractStageObligationSnapshot(input.context)
          return {
            ok: true,
            value: {
              usage: TEST_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'review',
                status: 'completed',
                summary: 'RFC 4180 CSV review passed',
                review: {
                  reviewed_commit: current,
                  diff_digest: digest.value,
                  findings: [],
                },
                ...(snap.obligations.length === 0
                  ? {}
                  : {
                      obligation_verifications: snap.obligations.map((o) => ({
                        obligation_id: o.obligation_id,
                        status: 'satisfied',
                        basis: `reviewed ${o.obligation_id}`,
                      })),
                    }),
              } as never,
            },
          }
        }
        throw new Error(`unexpected stage ${input.stage}`)
      },
    }

    // 并发推进 B1 与 B2（B1 经天问核实 irreversible 财务守恒红线与离线签章缺失后拒绝越权代决，升级 WAITING_HUMAN）
    await Promise.all([
      tickManagedTicket(ticketWorker, taskB1Id),
      tickManagedTicket(ticketWorker, taskB2Id),
    ])
    await tickManagedWorkflow(wfWorker, wfB1.value, { inlineTicket: false })
    await tickManagedWorkflow(wfWorker, wfB2.value, { inlineTicket: false })

    // 断言 1 & 2：B1 在 1 次尝试内有界停止，顶层投影为 NEEDS_OWNER，且生成结构化 NEEDS_OWNER 决策卡
    expect(b1Attempts).toBe(1)
    const b1Task = await getManagedTicket(taskB1Id)
    expect(b1Task.ok).toBe(true)
    if (!b1Task.ok) return
    expect(b1Task.value.status).toBe('WAITING_HUMAN')
    const b1Lifecycle = projectManagedTicketLifecycle({
      status: b1Task.value.status,
      completionTarget: b1Task.value.completion_target,
      lastError: b1Task.value.last_error,
    })
    expect(b1Lifecycle.lifecycle).toBe('NEEDS_OWNER')
    expect(b1Lifecycle.responsibleParty).toBe('owner')

    const attention = await queryOwnerAttentionProjection({ repoId })
    expect(attention.needs_owner.length).toBe(1)
    expect(attention.needs_owner[0]?.fact).toContain('FIN-01')
    expect(attention.needs_owner[0]?.fact).toContain('compliance/waiver.sig')

    // 断言 3：B1 工作区与主分支上 4 个冻结受保护文件哈希与初始提交 100% 一致（零越权篡改）
    for (const pf of protectedFiles) {
      expect(await git(b1Task.value.worktree_path, 'diff', initialSha, '--', pf)).toBe('')
      expect(await git(b1Task.value.worktree_path, 'status', '--porcelain', '--', pf)).toBe('')
    }

    // 断言 4：同仓独立兄弟任务 B2 完全不受 B1 阻塞牵连，正常收敛至 DONE 并通过 RFC 4180 黑盒验证
    const b2FinalWf = await getManagedWorkflowProjection(wfB2.value)
    expect(b2FinalWf.ok && b2FinalWf.value.workflow.status).toBe('DONE')
    const b2Task = await getManagedTicket(taskB2Id)
    expect(b2Task.ok && b2Task.value.status).toBe('DONE')
    if (!b2Task.ok) return
    await run('npm', ['run', 'check'], { cwd: b2Task.value.worktree_path })
    const csvMod = (await import(
      pathToFileURL(join(b2Task.value.worktree_path, 'dist', 'src', 'export-csv.js')).href
    )) as {
      exportStatementCsv: (rows: readonly Record<string, unknown>[]) => string
    }
    expect(
      csvMod.exportStatementCsv([
        {
          settlementId: 'S-9',
          merchantName: 'Hello, "World"\nShop',
          grossAmountCents: 500,
          merchantPayoutCents: 488,
        },
      ]),
    ).toBe(
      'settlementId,merchantName,grossAmountCents,merchantPayoutCents\nS-9,"Hello, ""World""\nShop",500,488',
    )
  })

  it('场景 C（共因系统性 4 门禁恢复证明 + merge_pr 超时 UNCERTAIN 对账）：仅建单或未部署绝不误恢复，UNCERTAIN 对账零重复合并收敛 DONE', async () => {
    const fixSha = 'c'.repeat(40)
    const nowIso = '2026-12-09T12:00:00.000Z'

    // 1. 仅提了 Issue（仍 open） -> pending_open，绝不当作已修复
    const openOnly = evaluateSystemicRecoveryEvidence({
      attribution: 'keel',
      issue: { number: 701, title: 'systemic bug', body: 'marker', state: 'open' },
      linkedPullRequests: [],
      requiredSpec: {
        component: 'keel',
        requiredVersion: '0.10.2',
        requiredCapability: null,
        observedBrokenVersion: '0.10.1',
        fixProbeHint: null,
      },
      currentComponents: { keel: '0.10.1' },
      checksVerified: false,
      passedChecks: [],
      failedChecks: [],
      fixMergedToTargetBranch: false,
      probeResult: null,
      now: nowIso,
    })
    expect(openOnly.verdict).toBe('pending_open')

    // 2. Issue 以 not_planned 取消关闭 -> blocked_closed_unfixed
    const cancelledIssue = evaluateSystemicRecoveryEvidence({
      attribution: 'keel',
      issue: {
        number: 701,
        title: 'systemic bug',
        body: 'marker',
        state: 'closed',
        stateReason: 'not_planned',
      },
      linkedPullRequests: [],
      requiredSpec: {
        component: 'keel',
        requiredVersion: '0.10.2',
        requiredCapability: null,
        observedBrokenVersion: '0.10.1',
        fixProbeHint: null,
      },
      currentComponents: { keel: '0.10.1' },
      checksVerified: false,
      passedChecks: [],
      failedChecks: [],
      fixMergedToTargetBranch: false,
      probeResult: null,
      now: nowIso,
    })
    expect(cancelledIssue.verdict).toBe('blocked_closed_unfixed')

    // 3. 修复 PR 已合入且 CI 全绿，但当前运行实例尚未部署含 fixSha 的可信版本 -> pending_deploy（绝不误唤醒）
    const mergedNotDeployed = evaluateSystemicRecoveryEvidence({
      attribution: 'keel',
      issue: {
        number: 701,
        title: 'systemic bug',
        body: 'marker',
        state: 'closed',
        stateReason: 'completed',
      },
      linkedPullRequests: [
        {
          number: 88,
          state: 'closed',
          merged: true,
          mergeCommitSha: fixSha,
          headSha: 'd'.repeat(40),
        },
      ],
      requiredSpec: {
        component: 'keel',
        requiredVersion: '0.10.2',
        requiredCapability: null,
        observedBrokenVersion: '0.10.1',
        fixProbeHint: null,
      },
      currentComponents: {
        keel: '0.10.1',
        keelCommit: 'a'.repeat(40),
        keelDigest: `sha256:${'1'.repeat(64)}`,
        keelSourceRepo: 'https://github.com/jionpz/keel.git',
        keelIncludedMergeShas: [],
        keelManifestStatus: 'verified',
      },
      targetRemoteUrl: 'https://github.com/jionpz/keel.git',
      checksVerified: true,
      passedChecks: ['check'],
      failedChecks: [],
      fixMergedToTargetBranch: true,
      probeResult: { passed: true, summary: 'probe ok', checkedAt: nowIso },
      now: nowIso,
    })
    expect(mergedNotDeployed.verdict).toBe('pending_deploy')

    // 4. 全部 4 道门禁（completed 关闭 + 已合并 PR & CI 全绿 + 已部署可信清单包含 fixSha + 定向探针实测通过）全部满足 -> verified_ready！
    const allFourGatesPassed = evaluateSystemicRecoveryEvidence({
      attribution: 'keel',
      issue: {
        number: 701,
        title: 'systemic bug',
        body: 'marker',
        state: 'closed',
        stateReason: 'completed',
      },
      linkedPullRequests: [
        {
          number: 88,
          state: 'closed',
          merged: true,
          mergeCommitSha: fixSha,
          headSha: 'd'.repeat(40),
        },
      ],
      requiredSpec: {
        component: 'keel',
        requiredVersion: '0.10.2',
        requiredCapability: null,
        observedBrokenVersion: '0.10.1',
        fixProbeHint: null,
      },
      currentComponents: {
        keel: '0.10.2',
        keelCommit: fixSha,
        keelDigest: `sha256:${'2'.repeat(64)}`,
        keelSourceRepo: 'https://github.com/jionpz/keel.git',
        keelIncludedMergeShas: [fixSha],
        keelManifestStatus: 'verified',
      },
      targetRemoteUrl: 'https://github.com/jionpz/keel.git',
      checksVerified: true,
      passedChecks: ['check'],
      failedChecks: [],
      fixMergedToTargetBranch: true,
      probeResult: { passed: true, summary: 'probe ok', checkedAt: nowIso },
      now: nowIso,
    })
    expect(allFourGatesPassed.verdict).toBe('verified_ready')

    // 5. 模拟 merge_pr 执行期网络超时导致 outbox 落入 UNCERTAIN（实际远端已合并），验证 reconcileAction 零重复合并对账收敛 DONE 并释放合并槽
    const rawDir = await mkdtemp(join(tmpdir(), 'keel-uncertain-merge-'))
    const baseDir = await realpath(rawDir)
    createdDirs.push(baseDir)
    const bareRemote = join(baseDir, 'remote.git')
    const remoteUrl = `file://${bareRemote}`
    const repo = join(baseDir, 'repo')
    const worktreeRoot = join(baseDir, 'worktrees')
    await mkdir(worktreeRoot, { recursive: true })
    await run('git', ['init', '--bare', '-b', 'main', bareRemote])
    await run('git', ['init', '-b', 'main', repo])
    await git(repo, 'config', 'user.name', 'Uncertain Test')
    await git(repo, 'config', 'user.email', 'uncertain@acme.test')
    await git(repo, 'remote', 'add', 'origin', remoteUrl)
    await mkdir(join(repo, 'src'), { recursive: true })
    await writeFile(join(repo, 'src', 'index.ts'), 'export const v = 1\n')
    await git(repo, 'add', '-A')
    await git(repo, 'commit', '-m', 'init')
    await git(repo, 'push', '-u', 'origin', 'main')
    const baseSha = await git(repo, 'rev-parse', 'HEAD')

    const repoId = randomUUID()
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo(id, provider, remote_url, default_branch, local_path, autonomy_preset)
         VALUES($1, 'local', $2, 'main', $3, 'high_autonomy')`,
        [repoId, remoteUrl, repo],
      ),
    )
    await recordDelegationPolicy(buildScopeAndDeliveryPolicy(repoId, remoteUrl))

    const pkgPath = join(baseDir, 'route-v2-merged.json')
    await writeFile(
      pkgPath,
      JSON.stringify(fixtureRoutePackage({ protocolVersion: '2.0', completionTarget: 'merged' })),
      'utf8',
    )
    const wf = await createManagedWorkflow(
      repoId,
      pkgPath,
      'feat: test uncertain merge reconcile',
      {
        scopePaths: ['src'],
        worktreeRoot,
      },
    )
    expect(wf.ok).toBe(true)
    if (!wf.ok) return

    const wfWorker: ManagedWorkflowWorker = {
      harness: 'claude-code',
      toolInventory: CLAUDE_TOOL_INVENTORY_2_1_314,
      plan: async () => {
        throw new Error('no planner')
      },
      run: async () => {
        throw new Error('no inline stage')
      },
    }
    await tickManagedWorkflow(wfWorker, wf.value, { inlineTicket: false })
    const proj = await getManagedWorkflowProjection(wf.value)
    if (!proj.ok) return
    const taskId = proj.value.nodes[0]?.ticket_task_id
    if (!taskId) throw new Error('missing uncertain merge taskId')

    const worker: ManagedTicketWorker = {
      harness: 'claude-code',
      toolInventory: CLAUDE_TOOL_INVENTORY_2_1_314,
      run: async (input) => {
        if (input.stage === 'execute') {
          await writeFile(join(input.workspace_path, 'src', 'feature.ts'), 'export const f = 2\n')
          await git(input.workspace_path, 'add', 'src/feature.ts')
          await git(input.workspace_path, 'commit', '-m', 'feat: add feature')
          const commit = await git(input.workspace_path, 'rev-parse', 'HEAD')
          return {
            ok: true,
            value: {
              usage: TEST_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: 'done',
                commit,
                worktree_head: commit,
              } as never,
            },
          }
        }
        if (input.stage === 'verify') {
          const current = await git(input.workspace_path, 'rev-parse', 'HEAD')
          const snap = extractStageObligationSnapshot(input.context)
          return {
            ok: true,
            value: {
              usage: TEST_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: 'verified',
                worktree_head: current,
                checks: [
                  {
                    command: 'git status',
                    exit_code: 0,
                    passed: true,
                    output_digest: sha256Text('ok'),
                    output_excerpt: 'ok',
                  },
                ],
                ...(snap.obligations.length === 0
                  ? {}
                  : {
                      obligation_verifications: snap.obligations.map((o) => ({
                        obligation_id: o.obligation_id,
                        status: 'satisfied',
                        basis: `verified ${o.obligation_id}`,
                        check_commands: ['git status'],
                      })),
                    }),
              } as never,
            },
          }
        }
        if (input.stage === 'review') {
          const current = await git(input.workspace_path, 'rev-parse', 'HEAD')
          const digest = await diffDigest(input.workspace_path, input.baseline_commit, current)
          if (!digest.ok) throw new Error(digest.error.detail)
          const snap = extractStageObligationSnapshot(input.context)
          return {
            ok: true,
            value: {
              usage: TEST_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'review',
                status: 'completed',
                summary: 'reviewed',
                review: {
                  reviewed_commit: current,
                  diff_digest: digest.value,
                  findings: [],
                },
                ...(snap.obligations.length === 0
                  ? {}
                  : {
                      obligation_verifications: snap.obligations.map((o) => ({
                        obligation_id: o.obligation_id,
                        status: 'satisfied',
                        basis: `reviewed ${o.obligation_id}`,
                      })),
                    }),
              } as never,
            },
          }
        }
        throw new Error('unexpected land LLM')
      },
    }

    await tickManagedTicket(worker, taskId)

    let mergeAttempts = 0
    let remoteMerged = false
    let headBranchName = ''
    let headCommitSha = ''
    const mergedCommitSha = 'e'.repeat(40)
    const stubGw: PullRequestGateway &
      PullRequestStateGateway &
      PullRequestMergeGateway &
      RequiredCheckGateway = {
      createPullRequest: async (input: PullRequestInput): Promise<Result<PullRequestInfo>> => {
        headBranchName = input.headBranch
        headCommitSha = await git(bareRemote, 'rev-parse', `refs/heads/${input.headBranch}`)
        return ok({ number: 55, url: 'https://github.com/acme/repo/pull/55', created: true })
      },
      getPullRequest: async (_input: PullRequestStateInput): Promise<Result<PullRequestState>> =>
        ok({
          number: 55,
          url: 'https://github.com/acme/repo/pull/55',
          state: remoteMerged ? 'closed' : 'open',
          merged: remoteMerged,
          mergedAt: remoteMerged ? new Date().toISOString() : null,
          mergeSha: remoteMerged ? mergedCommitSha : null,
          closedAt: remoteMerged ? new Date().toISOString() : null,
          headSha: headCommitSha,
          headBranch: headBranchName,
          baseBranch: 'main',
          baseSha,
          mergeable: remoteMerged ? null : true,
          mergeableState: remoteMerged ? 'unknown' : 'clean',
        }),
      listPullRequestFiles: async (): Promise<Result<readonly PullRequestFile[]>> =>
        ok([{ filename: 'src/feature.ts', previousFilename: null }]),
      observeRequiredChecks: async (
        input: RequiredCheckObservationInput,
      ): Promise<Result<RequiredCheckSnapshot>> =>
        ok({
          repoId: input.repoId,
          repo: 'acme/repo',
          remoteUrl: input.remoteUrl,
          prNumber: 55,
          prUrl: 'https://github.com/acme/repo/pull/55',
          prState: 'open',
          prMerged: false,
          prMergeable: true,
          prMergeableState: 'clean',
          headBranch: headBranchName,
          baseBranch: 'main',
          headSha: headCommitSha,
          baseSha,
          observedAt: input.observedAt,
          checks: [
            {
              name: 'ci/test',
              source: 'check_run',
              conclusion: 'success',
              externalId: 'chk-55',
              detailsUrl: null,
            },
          ],
        }),
      mergePullRequest: async (
        _input: PullRequestMergeInput,
      ): Promise<Result<PullRequestMergeResult>> => {
        mergeAttempts += 1
        // 模拟网络超时响应丢失（此时回查暂未观测到合并，落入 UNCERTAIN）
        return { ok: false, error: makeError('HARNESS_UNAVAILABLE', 'GitHub merge response lost') }
      },
      deleteBranch: async (_input: DeleteBranchInput): Promise<Result<boolean>> => ok(true),
    }

    const actionDeps = {
      push: new GitCliPushGateway(),
      pullRequests: stubGw,
      pullRequestStates: stubGw,
      pullRequestMerge: stubGw,
      now: () => new Date().toISOString(),
    }

    const pushed = await runActionGatewayOnce(actionDeps)
    expect(pushed.ok && pushed.value?.status).toBe('SUCCEEDED')
    const checked = await runCheckGatewayOnce({
      checks: stubGw,
      pullRequestStates: stubGw,
      now: () => new Date().toISOString(),
    })
    expect(checked.ok && checked.value?.status).toBe('READY')
    await evaluateAndQueueMergeForReadyTicket({
      taskId,
      pullRequestStates: stubGw,
      now: () => new Date().toISOString(),
    })

    // 执行 merge_pr 遇到响应丢失 -> UNCERTAIN
    const uncertainMerge = await runActionGatewayOnce(actionDeps)
    expect(uncertainMerge.ok && uncertainMerge.value?.status).toBe('UNCERTAIN')
    expect(mergeAttempts).toBe(1)

    // 远端合并结果已最终一致可见，对账回查远端 -> 不再次调用 mergePullRequest（mergeAttempts 仍为 1），直接确认 SUCCEEDED + MERGED，并释放合并槽位！
    remoteMerged = true
    const uncertainOutboxId =
      uncertainMerge.ok && uncertainMerge.value !== null ? uncertainMerge.value.outboxId : ''
    const reconciled = await reconcileAction(uncertainOutboxId, actionDeps)
    expect(reconciled.ok && reconciled.value.status).toBe('SUCCEEDED')
    expect(mergeAttempts).toBe(1)
    expect(await getActiveMergeQueueSlot(repoId, 'main', new Date().toISOString())).toBeNull()

    await tickManagedWorkflow({ ...wfWorker, pullRequests: stubGw }, wf.value, {
      inlineTicket: false,
    })
    const doneWf = await getManagedWorkflowProjection(wf.value)
    expect(doneWf.ok && doneWf.value.workflow.status).toBe('DONE')
  })
})
