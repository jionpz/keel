import { execFile, type spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { err, makeError, ok } from '../../contracts/errors.js'
import type { HarnessDescriptor, ProgressEvent } from '../../contracts/harness-adapter.js'
import type { ManagedTicketStageRunner } from '../../contracts/managed.js'
import { ZERO_USAGE } from '../../contracts/types.js'
import { ClaudeCodeAdapter } from '../../execution/adapters/claude-code.js'
import { parseClaudeStream } from '../../execution/adapters/claude-code-parse.js'
import { CodexAdapter } from '../../execution/adapters/codex.js'
import { parseCodexStream } from '../../execution/adapters/codex-parse.js'
import { OmpAdapter } from '../../execution/adapters/omp.js'
import { parseOmpStream } from '../../execution/adapters/omp-parse.js'
import { PiAdapter } from '../../execution/adapters/pi.js'
import { parsePiStream } from '../../execution/adapters/pi-parse.js'
import {
  assessHarnessGateCompatibility,
  HARNESS_GATE_SUPPORT_MATRIX,
} from '../../execution/adapters/tier.js'
import { sanitizeHostExecutorEnv } from '../../execution/host-env.js'
import { createIsolatedTicketWorker } from '../../execution/isolated-ticket-worker.js'
import type { ModelRoutingSettings } from '../../execution/model-routing.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { GitCliPushGateway } from '../../fact/git-push.js'
import type { ManagedTicketStageResult, RepoVerificationContract } from '../../generated/managed.js'
import { sha256CanonicalJson, sha256Text } from '../../shared/canonical-json.js'
import { fixtureTicketPackage } from '../../test-support/ticket-test-utils.js'
import { runActionGatewayOnce } from './action-gateway.js'
import { enqueueMergeActionIntent } from './action-store.js'
import { readTaskAvailableEvidence } from './budget-evidence.js'
import { recordDelegationPolicy } from './decision-store.js'
import {
  buildCanonicalExecutionIdentity,
  buildManagedExecutionBinding,
  computeCanonicalExecutionId,
  computeStagePolicyDigest,
  verifyStageEvidenceRecord,
} from './execution-identity.js'
import { findQualifyingReviewStage } from './merge-controller.js'
import { pauseManagedTicket } from './ticket-control.js'
import { workflowEvidenceTarget } from './ticket-gates.js'
import {
  createManagedTicketTask,
  getManagedTicket,
  listManagedTicketStages,
  type ManagedTicketWorker,
  tickManagedTicket,
} from './ticket-runtime.js'
import {
  claimManagedTicketTask,
  renewManagedTicketLease,
  withManagedTicketClaim,
} from './ticket-store.js'
import { diffDigest } from './ticket-workspace.js'

vi.setConfig({ testTimeout: 30_000 })

const runExecFile = promisify(execFile)

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await runExecFile('git', ['-C', cwd, ...args], {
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

async function commitFile(root: string, relPath: string, body: string): Promise<string> {
  const full = join(root, relPath)
  await mkdir(join(full, '..'), { recursive: true })
  await writeFile(full, body)
  await git(root, 'add', relPath)
  await git(root, 'commit', '-m', `update ${relPath}`)
  return git(root, 'rev-parse', 'HEAD')
}

function fakeHangingStreamSpawn(initialChunk: string) {
  const emitCloseList: Array<(code: number | null) => void> = []
  const spawnFn = (() => {
    const p = new EventEmitter() as EventEmitter & {
      stdout: Readable
      stderr: Readable
      pid: number
    }
    p.pid = 51234
    const stdout = new Readable({ read() {} })
    const stderr = new Readable({ read() {} })
    p.stdout = stdout
    p.stderr = stderr
    queueMicrotask(() => {
      stdout.push(initialChunk)
    })
    emitCloseList.push((code) => {
      stdout.push(null)
      stderr.push(null)
      p.emit('close', code)
    })
    return p
  }) as unknown as typeof spawn
  return { spawnFn, closeFirst: (code: number | null) => emitCloseList[0]?.(code) }
}

const PROBE_WORKER_TOOLS = [
  'read',
  'grep',
  'find',
  'ls',
  'edit',
  'write',
  'bash',
  'Agent',
  'web_search',
  'fetch_content',
] as const

function fakeImmediateStreamSpawn(chunks: readonly string[], exitCode = 0) {
  const spawnFn = (() => {
    const p = new EventEmitter() as EventEmitter & {
      stdout: Readable
      stderr: Readable
      pid: number
    }
    p.pid = 52345
    const stdout = new Readable({ read() {} })
    const stderr = new Readable({ read() {} })
    p.stdout = stdout
    p.stderr = stderr
    stdout.on('end', () => {
      p.emit('close', exitCode)
    })
    queueMicrotask(() => {
      for (const c of chunks) stdout.push(c)
      stdout.push(null)
      stderr.push(null)
    })
    return p
  }) as unknown as typeof spawn
  return spawnFn
}

function baseSpec(workspacePath = '/tmp/ws') {
  return {
    run: {
      run_id: 'run-exec-id-1',
      task_id: 'task-1',
      stage: 'develop' as const,
      role: 'Developer' as const,
      attempt: 1,
    },
    idempotency_key: 'run-exec-id-1',
    workspace: { path: workspacePath, repo_id: 'repo-1', branch: 'ai/t', untrusted: true },
    context: {
      context_id: 'ctx-test',
      recipe_id: 'r-test',
      recipe_version: '1.0',
      system_prompt: 'sys',
      total_tokens: 10,
      sections: [],
      dropped: [],
    },
    output_contract: { schema_ref: 'managed-ticket', mode: 'post_validate' as const },
    permissions: { allowed_tools: ['read'], mode: 'accept_edits' as const },
    limits: { wall_clock_s: 60, budget_usd: null, max_turns: 4 },
  }
}

const PROBE_DESCRIPTOR: HarnessDescriptor = {
  harness_id: 'claude',
  version: 'fixture',
  tier: 'L2',
  capabilities: [],
  tool_inventory: ['read'],
  cost_basis: 'estimated',
  limits: { max_input_bytes: null, max_wall_clock_s: null },
}

describe('跨 Harness 门禁支持矩阵与事件流会话解析 (#390)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('omp / pi / claude / codex 支持矩阵允许原生 Session ID 缺失且拒绝未认证门禁适配器', () => {
    for (const key of ['omp', 'pi', 'claude', 'claude-code', 'codex'] as const) {
      expect(HARNESS_GATE_SUPPORT_MATRIX[key]).toBeDefined()
      expect(HARNESS_GATE_SUPPORT_MATRIX[key]?.nativeSessionOptionalForKeelGates).toBe(true)
    }

    const ompCompat = assessHarnessGateCompatibility(new OmpAdapter({ env: {} }).describe())
    expect(ompCompat).toMatchObject({
      compatible: true,
      enforcementMode: 'keel_canonical_enforced',
      nativeSessionRequired: false,
    })

    const piCompat = assessHarnessGateCompatibility(new PiAdapter({ env: {} }).describe())
    expect(piCompat.compatible).toBe(true)

    const claudeCompat = assessHarnessGateCompatibility(
      new ClaudeCodeAdapter({ env: {} }).describe(),
    )
    expect(claudeCompat.compatible).toBe(true)

    const codexCompat = assessHarnessGateCompatibility(new CodexAdapter({ env: {} }).describe())
    expect(codexCompat.compatible).toBe(true)

    const missingIsolation = assessHarnessGateCompatibility({
      harness_id: 'omp',
      capabilities: ['CAP-HEADLESS'],
    })
    expect(missingIsolation.compatible).toBe(false)
    expect(missingIsolation.enforcementMode).toBe('unsupported_gate')
    expect(missingIsolation.missingRequiredCapabilities).toContain('CAP-UNTRUSTED_WORKSPACE')

    const unknownHarness = assessHarnessGateCompatibility({
      harness_id: 'custom-unverified',
      capabilities: ['CAP-HEADLESS', 'CAP-UNTRUSTED_WORKSPACE'],
    })
    expect(unknownHarness.compatible).toBe(false)
    expect(unknownHarness.enforcementMode).toBe('unsupported_gate')
  })

  it('四个 parser 均支持缺失原生 ID、空白 ID 过滤与流中会话 ID 轮换追踪', () => {
    // 1. OMP: 空白 id 忽略；两次不同 id 记录变更
    const ompEmpty = parseOmpStream(
      '{"type":"session","id":"   "}\n{"type":"agent_end","messages":[{"role":"assistant","content":[{"type":"text","text":"ok"}]}]}\n',
    )
    expect(ompEmpty.sessionRef).toBeNull()
    expect(ompEmpty.sessionRefsObserved).toEqual([])
    expect(ompEmpty.sessionRefChanged).toBe(false)

    const ompRotated = parseOmpStream(
      '{"type":"session","id":"omp-1"}\n{"type":"session","id":"omp-2"}\n{"type":"agent_end","messages":[{"role":"assistant","content":[{"type":"text","text":"ok"}]}]}\n',
    )
    expect(ompRotated.sessionRef).toBe('omp-2')
    expect(ompRotated.sessionRefsObserved).toEqual(['omp-1', 'omp-2'])
    expect(ompRotated.sessionRefChanged).toBe(true)

    // 2. Pi: 缺少 session 时 null；session 轮换标记 changed
    const piRotated = parsePiStream(
      '{"type":"session","id":"pi-1"}\n{"type":"session","id":"pi-2"}\n{"type":"message_end","message":{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":"ok"}]}}\n{"type":"agent_end"}\n{"type":"agent_settled"}\n',
    )
    expect(piRotated.sessionRef).toBe('pi-2')
    expect(piRotated.sessionRefsObserved).toEqual(['pi-1', 'pi-2'])
    expect(piRotated.sessionRefChanged).toBe(true)

    // 3. Codex: 两次 thread.started 追踪变更；缺失 thread.started 为 null
    const codexMissing = parseCodexStream(
      '{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}\n{"type":"turn.completed","usage":{"input_tokens":5,"output_tokens":2}}\n',
    )
    expect(codexMissing.sessionRef).toBeNull()
    expect(codexMissing.sessionRefsObserved).toEqual([])

    const codexRotated = parseCodexStream(
      '{"type":"thread.started","thread_id":"thr-1"}\n{"type":"thread.started","thread_id":"thr-2"}\n{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}\n{"type":"turn.completed"}\n',
    )
    expect(codexRotated.sessionRef).toBe('thr-2')
    expect(codexRotated.sessionRefsObserved).toEqual(['thr-1', 'thr-2'])
    expect(codexRotated.sessionRefChanged).toBe(true)

    // 4. Claude: system/init session_id 在 result 未携带时保留，且轮换可观测
    const claudeKept = parseClaudeStream(
      '{"type":"system","subtype":"init","session_id":"cl-init-1"}\n{"type":"result","subtype":"success","is_error":false,"result":"done","total_cost_usd":0.01}\n',
    )
    expect(claudeKept.sessionRef).toBe('cl-init-1')
    expect(claudeKept.sessionRefsObserved).toEqual(['cl-init-1'])
    expect(claudeKept.sessionRefChanged).toBe(false)

    const claudeRotated = parseClaudeStream(
      '{"type":"system","subtype":"init","session_id":"cl-1"}\n{"type":"result","subtype":"success","is_error":false,"result":"done","session_id":"cl-2"}\n',
    )
    expect(claudeRotated.sessionRef).toBe('cl-2')
    expect(claudeRotated.sessionRefsObserved).toEqual(['cl-1', 'cl-2'])
    expect(claudeRotated.sessionRefChanged).toBe(true)
  })

  it('ClaudeCodeAdapter 真正触发 CAP-STREAM 增量进展事件，且 4 个适配器在超时/中断时保留已观测 session_ref', async () => {
    // Claude 增量 streaming 验证
    const events: ProgressEvent[] = []
    const claudeStreamSpawn = fakeImmediateStreamSpawn([
      '{"type":"system","subtype":"init","session_id":"cl-stream-1"}\n',
      '{"type":"assistant","message":{"id":"m1","usage":{"input_tokens":5,"output_tokens":2}}}\n',
      '{"type":"result","subtype":"success","is_error":false,"result":"ok","total_cost_usd":0.01}\n',
    ])
    const claude = new ClaudeCodeAdapter({
      spawnFn: claudeStreamSpawn,
      env: { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'sk-test' },
    })
    const started = await claude.startRun(
      { ...baseSpec(), permissions: { allowed_tools: ['Read'], mode: 'deny_unlisted' } },
      { onProgress: (e) => events.push(e) },
    )
    expect(started.ok).toBe(true)
    if (!started.ok) return
    const res = await claude.awaitResult(started.value)
    expect(res.ok && res.value.session_ref).toBe('cl-stream-1')
    expect(events.some((e) => e.kind === 'system' && e.sessionRef === 'cl-stream-1')).toBe(true)
    expect(events.some((e) => e.kind === 'assistant' && e.sessionRef === 'cl-stream-1')).toBe(true)
    expect(events.some((e) => e.kind === 'result' && e.sessionRef === 'cl-stream-1')).toBe(true)

    // 四个适配器在 abort/timeout 下均保留 session_ref
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)
    try {
      const ompFake = fakeHangingStreamSpawn('{"type":"session","id":"omp-abort-ref"}\n')
      const ompAdapter = new OmpAdapter({ spawnFn: ompFake.spawnFn, env: { PATH: '/usr/bin' } })
      const ompRun = await ompAdapter.startRun(baseSpec())
      if (!ompRun.ok) throw new Error(ompRun.error.detail)
      await new Promise((r) => setTimeout(r, 15))
      await ompAdapter.interrupt(ompRun.value, 'timeout')
      ompFake.closeFirst(143)
      const ompRes = await ompAdapter.awaitResult(ompRun.value)
      expect(ompRes.ok && ompRes.value.status).toBe('TIMEOUT')
      expect(ompRes.ok && ompRes.value.session_ref).toBe('omp-abort-ref')

      const piFake = fakeHangingStreamSpawn('{"type":"session","id":"pi-abort-ref"}\n')
      const piAdapter = new PiAdapter({ spawnFn: piFake.spawnFn, env: { PATH: '/usr/bin' } })
      const piRun = await piAdapter.startRun(baseSpec())
      if (!piRun.ok) throw new Error(piRun.error.detail)
      await new Promise((r) => setTimeout(r, 15))
      await piAdapter.interrupt(piRun.value, 'timeout')
      piFake.closeFirst(143)
      const piRes = await piAdapter.awaitResult(piRun.value)
      expect(piRes.ok && piRes.value.status).toBe('TIMEOUT')
      expect(piRes.ok && piRes.value.session_ref).toBe('pi-abort-ref')

      const codexFake = fakeHangingStreamSpawn(
        '{"type":"thread.started","thread_id":"codex-abort-ref"}\n',
      )
      const codexAdapter = new CodexAdapter({
        spawnFn: codexFake.spawnFn,
        env: { PATH: '/usr/bin' },
      })
      const codexRun = await codexAdapter.startRun(baseSpec())
      if (!codexRun.ok) throw new Error(codexRun.error.detail)
      await new Promise((r) => setTimeout(r, 15))
      await codexAdapter.interrupt(codexRun.value, 'timeout')
      codexFake.closeFirst(143)
      const codexRes = await codexAdapter.awaitResult(codexRun.value)
      expect(codexRes.ok && codexRes.value.status).toBe('TIMEOUT')
      expect(codexRes.ok && codexRes.value.session_ref).toBe('codex-abort-ref')

      const clFake = fakeHangingStreamSpawn(
        '{"type":"system","subtype":"init","session_id":"claude-abort-ref"}\n',
      )
      const clAdapter = new ClaudeCodeAdapter({
        spawnFn: clFake.spawnFn,
        env: { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'sk-test' },
      })
      const clRun = await clAdapter.startRun({
        ...baseSpec(),
        permissions: { allowed_tools: ['Read'], mode: 'deny_unlisted' },
      })
      if (!clRun.ok) throw new Error(clRun.error.detail)
      await new Promise((r) => setTimeout(r, 15))
      await clAdapter.interrupt(clRun.value, 'timeout')
      clFake.closeFirst(143)
      const clRes = await clAdapter.awaitResult(clRun.value)
      expect(clRes.ok && clRes.value.status).toBe('TIMEOUT')
      expect(clRes.ok && clRes.value.session_ref).toBe('claude-abort-ref')
    } finally {
      killSpy.mockRestore()
    }
  })

  it('isolated-ticket-worker 累加故障转移 usage，且真实 git 工作树被脏改时拒绝直接切换备用模型重试', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'keel-failover-git-'))
    try {
      await runExecFile('git', ['init', '-b', 'main', workDir], { encoding: 'utf8' })
      await git(workDir, 'config', 'user.name', 'Keel Test')
      await git(workDir, 'config', 'user.email', 'keel@example.test')
      const headSha = await commitFile(workDir, 'README.md', '# clean\n')

      let call = 0
      vi.spyOn(ClaudeCodeAdapter.prototype, 'startRun').mockImplementation(async () => {
        call++
        if (call === 1) {
          // 第一次调用在工作树留下未提交改动后因瞬态故障失败
          await writeFile(join(workDir, 'README.md'), '# dirty half edit\n')
          return err(makeError('HARNESS_UNAVAILABLE', '429 rate limit'))
        }
        return ok({ run_id: 'should-not-run', harness_id: 'claude' })
      })

      const routing: ModelRoutingSettings = {
        profile: 'main',
        profiles: {
          profiles: {
            main: {
              claude: {
                stages: {
                  execute: {
                    model: 'primary-model',
                    fallback_models: ['backup-model'],
                  },
                },
              },
            },
          },
        },
        allowlist: [],
      }
      const pkg = fixtureTicketPackage()
      const stageDef = pkg.stages[0]
      if (stageDef === undefined) throw new Error('missing stage')
      const worker = createIsolatedTicketWorker({
        harness: 'claude',
        routing,
        descriptor: PROBE_DESCRIPTOR,
      })

      const blocked = await worker.run({
        attempt_id: 'stage-failover-1',
        task_id: 'task-failover-1',
        repo_id: 'repo-1',
        stage: 'execute',
        context: baseSpec(workDir).context,
        workspace_path: workDir,
        package: pkg,
        stage_definition: stageDef,
        tool_plan: {
          harness: 'claude-code',
          stage: 'execute',
          profile: 'default',
          role: 'developer',
          native_tools: ['read'],
          degradations: [],
          missing_optional: [],
        },
        baseline_commit: headSha,
        input_commit: headSha,
        rework_notes: [],
        human_decisions: [],
      })

      expect(blocked.ok).toBe(false)
      if (!blocked.ok) {
        expect(blocked.error.kind).toBe('HARNESS_UNAVAILABLE')
        expect(blocked.error.detail).toContain('工作区已被前一次尝试修改')
      }
      // backup-model 绝不应在脏工作树上被拉起
      expect(call).toBe(1)
    } finally {
      await rm(workDir, { recursive: true, force: true })
    }
  })

  it('在隔离仓复现 PR #387/#382 原生 session 剥离场景，并用 KEEL_EXECUTION_ID + JSTACK_STATE_DIR 隔离传递规范身份（不伪造原生会话）', async () => {
    const repoDir = await mkdtemp(join(tmpdir(), 'keel-repro-jstack-'))
    try {
      const stageSh = join(repoDir, 'stage.sh')
      await writeFile(
        stageSh,
        [
          '#!/usr/bin/env bash',
          'set -eu',
          'sid=$' +
            '{JSTACK_SESSION_ID:-$' +
            '{PI_SESSION_ID:-$' +
            '{CLAUDE_CODE_SESSION_ID:-$' +
            '{CURSOR_CONVERSATION_ID:-$' +
            '{CODEX_SESSION_ID:-$' +
            '{WORKLOOP_SESSION_ID:-}}}}}}',
          'if [ -z "$sid" ]; then',
          '  echo "jstack: 这个 harness 没有会话 id，阶段门禁不生效"',
          '  echo "keel_exec=$' +
            '{KEEL_EXECUTION_ID:-missing} state=$' +
            '{JSTACK_STATE_DIR:-missing}"',
          '  exit 0',
          'fi',
          'echo "native_sid=$sid"',
        ].join('\n'),
      )
      await chmod(stageSh, 0o755)

      const hostEnv = {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        JSTACK_SESSION_ID: 'parent-jstack',
        PI_SESSION_ID: 'parent-pi',
        CLAUDE_CODE_SESSION_ID: 'parent-claude',
        CODEX_SESSION_ID: 'parent-codex',
        CODEX_THREAD_ID: 'parent-codex-thread',
        WORKLOOP_SESSION_ID: 'parent-workloop',
      }
      // 1. 复现：剥离父会话变量后无规范身份，上游脚本触发 "jstack: 这个 harness 没有会话 id，阶段门禁不生效"
      const bareEnv = sanitizeHostExecutorEnv(hostEnv)
      const repro = await runExecFile('bash', [stageSh], { encoding: 'utf8', env: bareEnv })
      expect(repro.stdout).toContain('jstack: 这个 harness 没有会话 id，阶段门禁不生效')
      expect(repro.stdout).toContain('keel_exec=missing')

      // 2. 修复：注入运行期不可伪造 KEEL_EXECUTION_ID 与隔离 JSTACK_STATE_DIR，仍绝不伪造任何原生会话 env
      const execId = computeCanonicalExecutionId({
        workflowId: null,
        ticketId: 'JT-390',
        taskId: 'task-390',
        stage: 'execute',
        stageId: 'stage-390',
        attempt: 1,
        controlGeneration: 0,
        leaseToken: 'lease-390',
        packageDigest: 'a'.repeat(64),
        policyDigest: 'b'.repeat(64),
        inputCommit: 'c'.repeat(40),
        harnessId: 'codex',
      })
      const managedEnv = sanitizeHostExecutorEnv(hostEnv, {
        executionId: execId,
        jstackStateDir: join(repoDir, '.keel-jstack-state'),
      })
      expect(managedEnv.JSTACK_SESSION_ID).toBeUndefined()
      expect(managedEnv.CLAUDE_CODE_SESSION_ID).toBeUndefined()
      expect(managedEnv.CODEX_SESSION_ID).toBeUndefined()
      expect(managedEnv.KEEL_EXECUTION_ID).toBe(execId)
      const bridged = await runExecFile('bash', [stageSh], { encoding: 'utf8', env: managedEnv })
      expect(bridged.stdout).toContain(`keel_exec=${execId}`)
    } finally {
      await rm(repoDir, { recursive: true, force: true })
    }
  })
})

describe('PostgreSQL 规范执行身份绑定、Control Generation 互斥与门禁防伪造 (#390)', () => {
  beforeEach(async () => {
    await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
  })

  afterAll(closePool)

  async function seedRepoAndTicket(options?: {
    readonly verificationContract?: RepoVerificationContract | null
    readonly ticketFiles?: Readonly<Record<string, string>>
  }) {
    const base = await mkdtemp(join(tmpdir(), 'keel-exec-pg-'))
    const root = join(base, 'repo')
    await runExecFile('git', ['init', '-b', 'main', root], { encoding: 'utf8' })
    await git(root, 'config', 'user.name', 'Keel Test')
    await git(root, 'config', 'user.email', 'keel@example.test')
    await commitFile(root, 'README.md', '# base\n')
    await git(root, 'checkout', '-b', 'ai/ticket-test')
    const repoId = randomUUID()
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo(id,provider,remote_url,default_branch,local_path,verification_contract)
         VALUES($1,'local',$2,'main',$3,$4::jsonb)`,
        [repoId, `file://${root}`, root, JSON.stringify(options?.verificationContract ?? null)],
      ),
    )
    const pkgPath = join(base, 'ticket-package.json')
    await writeFile(
      pkgPath,
      JSON.stringify(
        fixtureTicketPackage({
          completionTarget: 'branch_ready',
          ...(options?.verificationContract == null
            ? {}
            : {
                projectVerificationDigest: sha256CanonicalJson({
                  version: '1',
                  checks: options.verificationContract.checks,
                }),
              }),
        }),
      ),
    )
    const created = await createManagedTicketTask(repoId, pkgPath, root)
    if (!created.ok) throw new Error(created.error.detail)
    return { base, root, repoId, taskId: created.value }
  }

  it('缺少原生 Session ID（native_session_ref=null）的 Harness 仍完整绑定 execution_identity 并推进全部阶段门禁', async () => {
    const seeded = await seedRepoAndTicket()
    try {
      const seenBindings: Array<{ stage: string; executionId: string }> = []
      const worker: ManagedTicketWorker = {
        harness: 'pi',
        toolInventory: [...PROBE_WORKER_TOOLS],
        run: (async (input) => {
          expect(input.execution).toBeDefined()
          if (input.execution !== undefined) {
            seenBindings.push({ stage: input.stage, executionId: input.execution.execution_id })
          }
          if (input.stage === 'execute') {
            const commit = await commitFile(seeded.root, 'feature.ts', 'export const ok = true\n')
            return {
              ok: true as const,
              value: {
                output: {
                  schema_version: '1.0' as const,
                  stage: 'execute' as const,
                  status: 'completed' as const,
                  summary: 'executed without native session id',
                  commit,
                  worktree_head: commit,
                },
                usage: ZERO_USAGE,
                provenance: {
                  harness_id: 'pi',
                  model: 'test-model',
                  native_session_ref: null,
                  session_refs_observed: [],
                  session_ref_changed: false,
                  failover_trace: [],
                },
              },
            }
          }
          if (input.stage === 'verify') {
            const excerpt = '1 passed'
            return {
              ok: true as const,
              value: {
                output: {
                  schema_version: '1.0' as const,
                  stage: 'verify' as const,
                  status: 'completed' as const,
                  summary: 'verified without native session id',
                  worktree_head: input.input_commit,
                  checks: [
                    {
                      command: 'pnpm test',
                      exit_code: 0,
                      passed: true,
                      output_digest: sha256Text(excerpt),
                      output_excerpt: excerpt,
                    },
                  ],
                },
                usage: ZERO_USAGE,
                provenance: {
                  harness_id: 'pi',
                  model: null,
                  native_session_ref: null,
                  session_refs_observed: [],
                  session_ref_changed: false,
                  failover_trace: [],
                },
              },
            }
          }
          if (input.stage === 'review') {
            const diff = await diffDigest(
              input.workspace_path,
              input.baseline_commit,
              input.input_commit,
            )
            if (!diff.ok) throw new Error(diff.error.detail)
            return {
              ok: true as const,
              value: {
                output: {
                  schema_version: '1.0' as const,
                  stage: 'review' as const,
                  status: 'completed' as const,
                  summary: 'review passed',
                  review: {
                    reviewed_commit: input.input_commit,
                    diff_digest: diff.value,
                    findings: [],
                  },
                },
                usage: ZERO_USAGE,
              },
            }
          }
          return {
            ok: true as const,
            value: {
              output: {
                schema_version: '1.0' as const,
                stage: 'land' as const,
                status: 'completed' as const,
                summary: 'branch_ready',
                land: {
                  commit: input.input_commit,
                  branch: 'ai/ticket-test',
                  action_intent: {
                    kind: 'push_and_pr' as const,
                    remote: 'origin',
                    pr_title: 'fixture branch ready',
                    pr_body: 'fixture body',
                  },
                },
              } as ManagedTicketStageResult,
              usage: ZERO_USAGE,
            },
          }
        }) satisfies ManagedTicketStageRunner,
      }

      for (const stage of ['execute', 'verify', 'review', 'land'] as const) {
        const res = await tickManagedTicket(worker, seeded.taskId)
        if (res.ok && res.value !== null && res.value.status === 'PAUSED') {
          const snap = await getManagedTicket(seeded.taskId)
          throw new Error(`stage ${stage} paused: ${snap.ok ? snap.value.last_error : 'unknown'}`)
        }
        expect(res).toMatchObject({ ok: true, value: { stage } })
      }
      expect(seenBindings.map((b) => b.stage)).toEqual(['execute', 'verify', 'review', 'land'])
      expect(new Set(seenBindings.map((b) => b.executionId)).size).toBe(4)

      const taskRes = await getManagedTicket(seeded.taskId)
      expect(taskRes.ok && taskRes.value.status).toBe('DONE')

      const stages = await listManagedTicketStages(seeded.taskId)
      const reviewStage = stages.find((s) => s.stage === 'review')
      expect(reviewStage).toBeDefined()
      expect(reviewStage?.evidence).toMatchObject({
        execution_identity: {
          authoritative_identity_source: 'keel_runtime',
          native_session_optional: true,
          stage: 'review',
          native_session_ref: null,
        },
        review_gate: {
          author_harness: 'pi',
          reviewer_harness: 'pi',
          open_findings: 0,
        },
      })
    } finally {
      await rm(seeded.base, { recursive: true, force: true })
    }
  })

  it('control_generation 变化后，陈旧 worker 的 lease 续约与 claim 写回立即被 CONFLICT 拦截', async () => {
    const seeded = await seedRepoAndTicket()
    try {
      const claim = await claimManagedTicketTask(new Date().toISOString(), seeded.taskId, 60)
      expect(claim).not.toBeNull()
      if (claim === null) return

      expect(
        await renewManagedTicketLease(
          seeded.taskId,
          claim.token,
          60,
          Number(claim.task.control_generation),
        ),
      ).toBe(true)

      // 模拟管理面暂停触发 control_generation 递增（例如人工接管或恢复切换）
      const paused = await pauseManagedTicket(
        seeded.taskId,
        'control takeover',
        new Date().toISOString(),
      )
      expect(paused.ok).toBe(true)
      // 模拟并发下旧 lease_token 与旧 control_generation 残留试图续约/提交结果
      await asOwner((c) =>
        c.query(
          `UPDATE managed_ticket_task
           SET status='RUNNING', lease_token=$2, lease_until=clock_timestamp() + interval '60 seconds'
           WHERE id=$1`,
          [seeded.taskId, claim.token],
        ),
      )
      expect(
        await renewManagedTicketLease(
          seeded.taskId,
          claim.token,
          60,
          Number(claim.task.control_generation),
        ),
      ).toBe(false)
      const writeRes = await withManagedTicketClaim(claim, async () => true)
      expect(writeRes.ok).toBe(false)
      if (!writeRes.ok) expect(writeRes.error.kind).toBe('CONFLICT')
    } finally {
      await rm(seeded.base, { recursive: true, force: true })
    }
  })

  it('拒绝篡改的 JSONB result/evidence、伪造 control_generation、跳过 verify 及错误 SHA', async () => {
    const baseTime = '2026-12-01T00:00:00.000Z'
    const commitSha = 'a'.repeat(40)
    const baselineSha = '0'.repeat(40)
    const pkgDigest = '1'.repeat(64)
    const policyDigest = '2'.repeat(64)
    const diffHex = '3'.repeat(64)
    const stageId = randomUUID()
    const taskStub = {
      id: randomUUID(),
      package_digest: pkgDigest,
      baseline_commit: baselineSha,
      control_generation: 1,
    }
    const execBinding = buildManagedExecutionBinding({
      executionId: computeCanonicalExecutionId({
        workflowId: null,
        ticketId: 'JT-SEC-1',
        taskId: taskStub.id,
        stage: 'review',
        stageId,
        attempt: 2,
        controlGeneration: 1,
        leaseToken: 'lease-sec',
        packageDigest: pkgDigest,
        policyDigest,
        inputCommit: commitSha,
        harnessId: 'claude-code',
      }),
      workflowId: null,
      ticketId: 'JT-SEC-1',
      taskId: taskStub.id,
      stageId,
      attempt: 2,
      controlGeneration: 1,
      leaseToken: 'lease-sec',
      packageDigest: pkgDigest,
      policyDigest,
    })
    const validIdentity = buildCanonicalExecutionIdentity({
      binding: execBinding,
      stage: 'review',
      baselineCommit: baselineSha,
      inputCommit: commitSha,
      fallbackHarnessId: 'claude-code',
      issuedAt: baseTime,
    })
    const validResult = {
      schema_version: '1.0',
      stage: 'review',
      status: 'completed',
      review: { reviewed_commit: commitSha, diff_digest: diffHex, findings: [] },
    }
    const validEvidence = {
      execution_identity: validIdentity,
      git: { diff_digest: diffHex, output_commit: commitSha },
      review_gate: {
        independent_context_id: 'ctx-1',
        reviewer_harness: 'claude-code',
        author_harness: 'codex',
        heterogeneous: true,
        reviewed_commit: commitSha,
        diff_digest: diffHex,
        open_findings: 0,
      },
    }
    const validRecord = {
      id: stageId,
      task_id: taskStub.id,
      stage: 'review' as const,
      attempt: 2,
      status: 'SUCCEEDED' as const,
      package_digest: pkgDigest,
      baseline_commit: baselineSha,
      input_commit: commitSha,
      output_commit: commitSha,
      output_digest: sha256CanonicalJson(validResult),
      evidence_digest: sha256CanonicalJson(validEvidence),
      result: validResult,
      evidence: validEvidence,
    }

    expect(
      verifyStageEvidenceRecord({
        record: validRecord,
        task: taskStub,
        expectedStage: 'review',
        expectedOutputCommit: commitSha,
        expectedDiffDigest: diffHex,
        expectedPolicyDigest: policyDigest,
        requireExecutionIdentity: true,
      }).ok,
    ).toBe(true)

    // 1. 篡改 result JSON
    const tamperedResult = verifyStageEvidenceRecord({
      record: {
        ...validRecord,
        result: { ...validResult, status: 'rework' },
      },
      task: taskStub,
      expectedStage: 'review',
    })
    expect(tamperedResult.ok).toBe(false)

    // 2. 伪造超前 control_generation 的 execution_identity（连带重写 digest 模拟 DB 行注入）
    const forgedEvidence = {
      ...validEvidence,
      execution_identity: { ...validIdentity, control_generation: 99 },
    }
    const forgedRes = verifyStageEvidenceRecord({
      record: {
        ...validRecord,
        evidence: forgedEvidence,
        evidence_digest: sha256CanonicalJson(forgedEvidence),
      },
      task: taskStub,
      expectedStage: 'review',
    })
    expect(forgedRes.ok).toBe(false)

    // 3. 错误提交 SHA / 跨固定包 / policy 漂移
    expect(
      verifyStageEvidenceRecord({
        record: validRecord,
        task: taskStub,
        expectedOutputCommit: 'b'.repeat(40),
      }).ok,
    ).toBe(false)
    expect(
      verifyStageEvidenceRecord({
        record: validRecord,
        task: { ...taskStub, package_digest: 'f'.repeat(64) },
      }).ok,
    ).toBe(false)
    expect(
      verifyStageEvidenceRecord({
        record: validRecord,
        task: taskStub,
        expectedPolicyDigest: 'e'.repeat(64),
      }).ok,
    ).toBe(false)

    // 4. PG 层：findQualifyingReviewStage & readTaskAvailableEvidence 拦截篡改证据
    const seeded = await seedRepoAndTicket()
    try {
      const headSha = await commitFile(seeded.root, 'app.ts', 'export const v = 1\n')
      const headDiff = await diffDigest(
        seeded.root,
        (await getManagedTicket(seeded.taskId)).ok
          ? (
              (await getManagedTicket(seeded.taskId)) as {
                ok: true
                value: { baseline_commit: string }
              }
            ).value.baseline_commit
          : '',
        headSha,
      )
      if (!headDiff.ok) throw new Error(headDiff.error.detail)
      const t = await getManagedTicket(seeded.taskId)
      if (!t.ok) throw new Error(t.error.detail)
      const forgedRevEv = {
        git: { diff_digest: headDiff.value, output_commit: headSha },
        review_gate: {
          reviewed_commit: headSha,
          diff_digest: headDiff.value,
          open_findings: 0,
        },
      }
      const forgedStageId = randomUUID()
      await asOwner((c) =>
        c.query(
          `INSERT INTO managed_ticket_stage(
             id,task_id,stage,attempt,status,package_digest,baseline_commit,
             input_commit,output_commit,input_digest,output_digest,evidence_digest,result,evidence
           ) VALUES($1,$2,'review',1,'SUCCEEDED',$3,$4,$5,$5,$6,$7,$8,$9::jsonb,$10::jsonb)`,
          [
            forgedStageId,
            t.value.id,
            t.value.package_digest,
            t.value.baseline_commit,
            headSha,
            'a'.repeat(64),
            sha256CanonicalJson({ status: 'completed', review: { findings: [] } }),
            // 故意写不匹配的假 evidence_digest（模拟篡改）
            'd'.repeat(64),
            JSON.stringify({ status: 'completed', review: { findings: [] } }),
            JSON.stringify(forgedRevEv),
          ],
        ),
      )
      const qCheck = await asRole('keel_control', (c) =>
        findQualifyingReviewStage(c, t.value.id, headSha, headDiff.value),
      )
      expect(qCheck.ok).toBe(false)
      const avail = await asRole('keel_control', (c) =>
        readTaskAvailableEvidence(c, {
          taskId: t.value.id,
          headSha,
          diffDigest: headDiff.value,
        }),
      )
      expect(avail).not.toContain('review')
      expect(avail).not.toContain('verify')
    } finally {
      await rm(seeded.base, { recursive: true, force: true })
    }

    // 5. policyDigest 参与 workflowEvidenceTarget 摘要计算：策略变更后目标摘要绝不碰撞
    const pkg = fixtureTicketPackage()
    const verifyStageDef = pkg.stages[1]
    if (verifyStageDef === undefined) throw new Error('missing verify stage')
    const p1 = computeStagePolicyDigest({
      stageDefinition: verifyStageDef,
      autonomyPreset: 'conservative',
    })
    const p2 = computeStagePolicyDigest({
      stageDefinition: verifyStageDef,
      autonomyPreset: 'high_autonomy',
    })
    const t1 = workflowEvidenceTarget({
      stage: 'verify',
      nodeBinding: 'n1',
      stageDigest: 's1',
      inputCommit: commitSha,
      diffDigest: diffHex,
      branch: '',
      packageDigest: pkgDigest,
      policyDigest: p1,
    })
    const t2 = workflowEvidenceTarget({
      stage: 'verify',
      nodeBinding: 'n1',
      stageDigest: 's1',
      inputCommit: commitSha,
      diffDigest: diffHex,
      branch: '',
      packageDigest: pkgDigest,
      policyDigest: p2,
    })
    expect(t1).not.toBe(t2)

    // 6. action-gateway merge_pr 门禁拒绝跳过 verify 或绑约项目用 unconfigured verify 绕过
    const gateSeed = await seedRepoAndTicket({
      verificationContract: {
        version: '1',
        checks: [{ id: 'unit', kind: 'local', argv: ['true'], paths: ['.'] }],
      },
    })
    try {
      const headSha = await commitFile(gateSeed.root, 'mod.ts', 'export const m = 1\n')
      const t = await getManagedTicket(gateSeed.taskId)
      if (!t.ok) throw new Error(t.error.detail)
      const diff = await diffDigest(gateSeed.root, t.value.baseline_commit, headSha)
      if (!diff.ok) throw new Error(diff.error.detail)
      const nowIso = '2026-12-01T00:05:00.000Z'
      const recordedPolicy = await recordDelegationPolicy({
        schema_version: '1.0',
        id: randomUUID(),
        policy_id: 'merge-gate-sec',
        version: 1,
        project_id: gateSeed.repoId,
        approved_by_owner: 'owner-sec',
        approved_at: nowIso,
        valid_from: nowIso,
        rules: [
          {
            id: 'allow-merge',
            decision_kinds: ['approval'],
            actions: ['merge_pr'],
            resource_selectors: ['*'],
            environments: ['production'],
            reversibility: 'partially_reversible',
            impact_limits: {
              environments: ['production'],
              reversibilities: ['partially_reversible'],
              max_affected_resources: 4,
            },
            budget_limits: {},
            required_evidence: ['diff', 'review', 'checks'],
            required_checks: [],
            mode: 'delegated',
          },
        ],
        created_at: nowIso,
      })
      if (!recordedPolicy.ok) throw new Error(recordedPolicy.error.detail)
      const reviewRes = {
        schema_version: '1.0',
        stage: 'review',
        status: 'completed',
        review: { reviewed_commit: headSha, diff_digest: diff.value, findings: [] },
      }
      const reviewEv = {
        git: { diff_digest: diff.value, output_commit: headSha },
        review_gate: {
          independent_context_id: 'ctx-gw',
          reviewer_harness: 'claude-code',
          author_harness: 'codex',
          heterogeneous: true,
          reviewed_commit: headSha,
          diff_digest: diff.value,
          open_findings: 0,
        },
      }
      const revDigest = sha256CanonicalJson(reviewEv)
      const fakeVerifyRes = {
        schema_version: '1.0',
        stage: 'verify',
        status: 'completed',
        worktree_head: headSha,
        checks: [
          {
            command: 'true',
            exit_code: 0,
            passed: true,
            output_digest: sha256Text('ok'),
            output_excerpt: 'ok',
          },
        ],
      }
      const fakeVerifyEv = {
        git: { diff_digest: diff.value, output_commit: headSha },
        project_verification: { status: 'unconfigured' },
      }
      const checkDigest = '7'.repeat(64)
      const pushIntentId = randomUUID()
      const pushPermitId = randomUUID()
      const targetId = randomUUID()
      const policyRow = (
        await asRole('keel_control', (c) =>
          c.query<{ id: string }>(
            `SELECT id FROM managed_delegation_policy WHERE project_id=$1 LIMIT 1`,
            [gateSeed.repoId],
          ),
        )
      ).rows[0]
      if (policyRow === undefined) throw new Error('missing policy row')
      const policyId = policyRow.id
      await asOwner(async (c) => {
        await c.query(
          `INSERT INTO managed_ticket_stage(
             id,task_id,stage,attempt,status,package_digest,baseline_commit,
             input_commit,output_commit,input_digest,output_digest,evidence_digest,result,evidence
           ) VALUES
           ($1,$2,'verify',1,'SUCCEEDED',$3,$4,$5,$5,$6,$7,$8,$9::jsonb,$10::jsonb),
           ($11,$2,'review',2,'SUCCEEDED',$3,$4,$5,$5,$6,$12,$13,$14::jsonb,$15::jsonb)`,
          [
            randomUUID(),
            t.value.id,
            t.value.package_digest,
            t.value.baseline_commit,
            headSha,
            '8'.repeat(64),
            sha256CanonicalJson(fakeVerifyRes),
            sha256CanonicalJson(fakeVerifyEv),
            JSON.stringify(fakeVerifyRes),
            JSON.stringify(fakeVerifyEv),
            randomUUID(),
            sha256CanonicalJson(reviewRes),
            revDigest,
            JSON.stringify(reviewRes),
            JSON.stringify(reviewEv),
          ],
        )
        await c.query(
          `INSERT INTO managed_action_intent(
             id,task_id,project_id,repo_id,action,remote_url,base_branch,head_branch,
             head_sha,diff_digest,environment,reversibility,affected_resources,
             pr_title,pr_body,idempotency_key,created_at
           ) VALUES($1,$2,$3,$3,'push_and_pr',$4,'main','ai/ticket-test',$5,$6,'production','reversible',$7::jsonb,'t','b',$8,$9)`,
          [
            pushIntentId,
            t.value.id,
            gateSeed.repoId,
            `file://${gateSeed.root}`,
            headSha,
            diff.value,
            JSON.stringify([`file://${gateSeed.root}`]),
            `push-intent:${pushIntentId}`,
            nowIso,
          ],
        )
        await c.query(
          `INSERT INTO managed_execution_permit(
             id,action_intent_id,project_id,repo_id,action,authorization_kind,
             authorization_id,authorization_version,authorization_rule_id,authorization_digest,
             authorization_epoch,task_control_generation,budget,expected_sha,diff_digest,target_digest,
             required_checks,environment,idempotency_key,issued_at,expires_at
           ) VALUES($1,$2,$3,$3,'push_and_pr','delegation_policy',$4,1,'r1',$5,0,0,'{}'::jsonb,$6,$7,$8,'[]'::jsonb,'production',$9,$10,'2026-12-02T00:00:00.000Z')`,
          [
            pushPermitId,
            pushIntentId,
            gateSeed.repoId,
            policyId,
            '1'.repeat(64),
            headSha,
            diff.value,
            '2'.repeat(64),
            `permit:${pushPermitId}`,
            nowIso,
          ],
        )
        await c.query(
          `INSERT INTO managed_check_target(
             id,action_intent_id,permit_id,task_id,project_id,repo_id,remote_url,base_branch,
             head_branch,head_sha,diff_digest,authorization_id,authorization_version,
             pr_number,pr_url,required_checks,status,evidence_digest,created_at,deadline_at
           ) VALUES($1,$2,$3,$4,$5,$5,$6,'main','ai/ticket-test',$7,$8,$9,1,77,'https://example.test/pr/77','[]'::jsonb,'READY',$10,$11,$12)`,
          [
            targetId,
            pushIntentId,
            pushPermitId,
            t.value.id,
            gateSeed.repoId,
            `file://${gateSeed.root}`,
            headSha,
            diff.value,
            policyId,
            checkDigest,
            nowIso,
            '2026-12-02T00:00:00.000Z',
          ],
        )
        await c.query(`UPDATE managed_ticket_task SET status='PR_READY' WHERE id=$1`, [t.value.id])
      })
      await asRole('keel_control', (c) =>
        enqueueMergeActionIntent(c, {
          task_id: t.value.id,
          project_id: gateSeed.repoId,
          repo_id: gateSeed.repoId,
          remote_url: `file://${gateSeed.root}`,
          base_branch: 'main',
          head_branch: 'ai/ticket-test',
          head_sha: headSha,
          diff_digest: diff.value,
          environment: 'production',
          reversibility: 'partially_reversible',
          pr_number: 77,
          pr_title: 'Test bypass verify',
          pr_body: 'body',
          merge_method: 'squash',
          delete_branch: true,
          review_evidence_digest: revDigest,
          check_evidence_digest: checkDigest,
          affected_resources: [`file://${gateSeed.root}`, 'branch:ai/ticket-test', 'base:main'],
          created_at: nowIso,
        }),
      )
      const mergeCalled = vi.fn(async () => ok({ merged: true, sha: headSha, message: 'ok' }))
      const gwOut = await runActionGatewayOnce({
        push: new GitCliPushGateway(null),
        pullRequests: {
          createPullRequest: async () =>
            ok({
              number: 77,
              url: 'https://example.test/pr/77',
              created: false,
            }),
        },
        pullRequestMerge: { mergePullRequest: mergeCalled },
        now: () => nowIso,
      })
      expect(gwOut.ok).toBe(true)
      expect(gwOut.ok && gwOut.value?.status).not.toBe('SUCCEEDED')
      expect(gwOut.ok && gwOut.value?.error).toContain('verify 必须实际执行')
      expect(mergeCalled).not.toHaveBeenCalled()
    } finally {
      await rm(gateSeed.base, { recursive: true, force: true })
    }
  })
})
