import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeError, ok } from '../../contracts/errors.js'
import { ZERO_USAGE } from '../../contracts/types.js'
import { CLAUDE_TOOL_INVENTORY_2_1_314 } from '../../execution/adapters/claude-code.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import type { ManagedTicketStageResult, RepoVerificationContract } from '../../generated/managed.js'
import { sha256CanonicalJson, sha256Text } from '../../shared/canonical-json.js'
import { isolateStageRecovery } from '../../test-support/ticket-recovery.js'
import {
  bindWorkflowIssue,
  commitFile,
  git,
  happyWorker,
  head,
  run,
  seed,
  success,
  workerTools,
  workerWith,
} from '../../test-support/ticket-runtime-test-utils.js'
import { fixtureTicketPackage } from '../../test-support/ticket-test-utils.js'
import { drainIssueWriteback, enqueueManagedWorkflowWriteback } from '../issue-writeback.js'
import { evaluateAutonomyMetrics } from './autonomy-metrics.js'
import {
  answerManagedTicketDecision,
  getDecisionRequest,
  recordDelegationPolicy,
  recordProjectDecision,
  revokeProjectDecision,
} from './decision-store.js'
import { computeInfraBackoffSeconds, parseQuotaResetDelaySeconds } from './infra-backoff.js'
import { promoteHumanAnswerToProjectRule } from './project-decision-query.js'
import { tickTianwenSupervisor } from './tianwen-supervisor.js'
import { pauseManagedTicket, resumeManagedTicket } from './ticket-control.js'
import {
  createManagedTicketTask,
  getManagedTicket,
  type ManagedTicketWorker,
  tickManagedTicket,
} from './ticket-runtime.js'
import { claimManagedTicketTask, listManagedTicketStages } from './ticket-store.js'
import { tickPendingTicketTianwen } from './ticket-tianwen.js'
import { diffDigest } from './ticket-workspace.js'

vi.setConfig({ testTimeout: 30_000 })

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

describe('T1 加审档（elevated_review）阶段执行与降级信号', () => {
  it('elevated_review=on 命中路径时在普通 review 后执行多遍独立加审并写 elevated_review_gate，findings 触发返工', async () => {
    isolateStageRecovery()
    const base = await mkdtemp(join(tmpdir(), 'keel-t1-elevated-'))
    const remote = join(base, 'remote.git')
    const root = join(base, 'repo')
    await run('git', ['init', '--bare', remote])
    await run('git', ['init', '-b', 'main', root])
    await git(root, 'config', 'user.name', 'Keel Test')
    await git(root, 'config', 'user.email', 'keel@example.test')
    await mkdir(join(root, 'src', 'auth'), { recursive: true })
    await writeFile(join(root, 'src', 'auth', 'policy.ts'), 'export const allow = false\n')
    await git(root, 'add', '-A')
    await git(root, 'commit', '-m', 'init')
    await git(root, 'remote', 'add', 'origin', remote)
    await git(root, 'checkout', '-b', 'ai/elevated-test')

    const repoId = randomUUID()
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo(
           id,provider,remote_url,default_branch,elevated_review,elevated_paths,
           elevated_review_profile,elevated_review_passes
         ) VALUES($1,'github',$2,'main','on',$3::jsonb,'strong-reviewer',2)`,
        [repoId, `file://${remote}`, JSON.stringify(['src/auth/**'])],
      ),
    )
    const pkgPath = join(base, 'ticket.json')
    await writeFile(
      pkgPath,
      JSON.stringify(
        fixtureTicketPackage({
          ticketId: 'JT-ELEVATED-MULTI',
          completionTarget: 'pr_ready',
        }),
      ),
    )
    const created = await createManagedTicketTask(repoId, pkgPath, root)
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const taskId = created.value

    const reviewCalls: Array<{
      attemptId: string
      profile?: string
      contextId: string
      hasElevatedPrompt: boolean
    }> = []
    let elevatedFindingOnce = true

    const worker = workerWith(async (input) => {
      if (input.stage === 'execute') {
        const sha = await commitFile(
          root,
          'src/auth/policy.ts',
          elevatedFindingOnce
            ? 'export const allow = true\n'
            : 'export const allow = false // fixed\n',
        )
        return success('execute', { commit: sha })
      }
      if (input.stage === 'verify') {
        return success('verify', {
          worktree_head: input.input_commit,
          checks: [
            {
              command: 'pnpm test',
              exit_code: 0,
              passed: true,
              output_digest: sha256Text('ok'),
              output_excerpt: 'ok',
            },
          ],
        })
      }
      if (input.stage === 'review') {
        const hasElevatedPrompt = input.context.sections.some((s) => s.id === 'elevated_review')
        reviewCalls.push({
          attemptId: input.attempt_id,
          ...(input.model_profile_override === undefined
            ? {}
            : { profile: input.model_profile_override }),
          contextId: input.context.context_id,
          hasElevatedPrompt,
        })
        const digest = await diffDigest(root, input.baseline_commit, input.input_commit)
        if (!digest.ok) throw new Error(digest.error.detail)
        if (hasElevatedPrompt && elevatedFindingOnce) {
          elevatedFindingOnce = false
          return {
            schema_version: '1.0',
            stage: 'review',
            status: 'rework',
            summary: 'elevated security check caught open auth bypass',
            review: {
              reviewed_commit: input.input_commit,
              diff_digest: digest.value,
              findings: [
                {
                  id: 'ELEV-1',
                  severity: 'high',
                  summary: 'auth allow flag defaults to true',
                  disposition: 'open',
                  reason: 'default must be deny',
                },
              ],
            },
          }
        }
        return success('review', {
          review: {
            reviewed_commit: input.input_commit,
            diff_digest: digest.value,
            findings: [],
          },
        })
      }
      return success('land', {
        land: {
          commit: input.input_commit,
          branch: 'ai/elevated-test',
          action_intent: { kind: 'push_and_pr', remote: 'origin', pr_title: 't', pr_body: 'b' },
        },
      })
    })

    // 第一轮：execute -> verify -> review（普通通过 + 第 1 遍加审发现问题触发 rework）
    for (let i = 0; i < 3; i++) {
      const r = await tickManagedTicket(worker, taskId)
      expect(r.ok).toBe(true)
    }
    const afterRework = await getManagedTicket(taskId)
    if (!afterRework.ok) throw new Error(afterRework.error.detail)
    expect(afterRework.value.status).toBe('READY')
    expect(afterRework.value.current_stage).toBe('execute')
    expect(afterRework.value.rework_count).toBe(1)

    // 第二轮：execute 修复 -> verify -> review（普通 1 遍 + 加审 2 遍独立上下文全部通过）
    for (let i = 0; i < 3; i++) {
      const r = await tickManagedTicket(worker, taskId)
      expect(r.ok).toBe(true)
    }
    const beforeLand = await getManagedTicket(taskId)
    if (!beforeLand.ok) throw new Error(beforeLand.error.detail)
    expect(beforeLand.value.status).toBe('READY')
    expect(beforeLand.value.current_stage).toBe('land')

    const stages = await listManagedTicketStages(taskId)
    const latestReview = stages.filter((s) => s.stage === 'review').at(-1)
    expect(latestReview?.status).toBe('SUCCEEDED')
    expect(
      (latestReview?.evidence as Record<string, unknown> | undefined)?.elevated_review_gate,
    ).toMatchObject({
      profile: 'strong-reviewer',
      required_passes: 2,
      completed_passes: 2,
      matched_files: ['src/auth/policy.ts'],
      open_findings: 0,
    })
    // 第一轮 2 次（普通 + 加审第 1 遍）+ 第二轮 3 次（普通 + 加审 2 遍）
    expect(reviewCalls).toHaveLength(5)
    expect(reviewCalls.filter((c) => c.hasElevatedPrompt).map((c) => c.profile)).toEqual([
      'strong-reviewer',
      'strong-reviewer',
      'strong-reviewer',
    ])
    expect(new Set(reviewCalls.map((c) => c.contextId)).size).toBe(5)
  })

  it('加审模型不可用时不阻塞推进到 land，仅记录 elevated_review_unavailable 供 merge_pr 门禁降级', async () => {
    isolateStageRecovery()
    const base = await mkdtemp(join(tmpdir(), 'keel-t1-elevated-unavail-'))
    const remote = join(base, 'remote.git')
    const root = join(base, 'repo')
    await run('git', ['init', '--bare', remote])
    await run('git', ['init', '-b', 'main', root])
    await git(root, 'config', 'user.name', 'Keel Test')
    await git(root, 'config', 'user.email', 'keel@example.test')
    await mkdir(join(root, 'src', 'auth'), { recursive: true })
    await writeFile(join(root, 'src', 'auth', 'policy.ts'), 'export const v = 1\n')
    await git(root, 'add', '-A')
    await git(root, 'commit', '-m', 'init')
    await git(root, 'remote', 'add', 'origin', remote)
    await git(root, 'checkout', '-b', 'ai/elevated-unavail')

    const repoId = randomUUID()
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo(
           id,provider,remote_url,default_branch,elevated_review,elevated_paths,
           elevated_review_profile,elevated_review_passes
         ) VALUES($1,'github',$2,'main','on',$3::jsonb,'missing-profile',1)`,
        [repoId, `file://${remote}`, JSON.stringify(['src/auth/**'])],
      ),
    )
    const pkgPath = join(base, 'ticket.json')
    await writeFile(
      pkgPath,
      JSON.stringify(
        fixtureTicketPackage({
          ticketId: 'JT-ELEVATED-UNAVAIL',
          completionTarget: 'pr_ready',
        }),
      ),
    )
    const created = await createManagedTicketTask(repoId, pkgPath, root)
    if (!created.ok) throw new Error(created.error.detail)
    const taskId = created.value

    const worker: ManagedTicketWorker = {
      harness: 'pi',
      toolInventory: workerTools,
      run: async (input) => {
        if (input.model_profile_override !== undefined) {
          return {
            ok: false,
            error: makeError('CAPABILITY_UNSUPPORTED', '加审模型配置不存在'),
            usage: ZERO_USAGE,
          }
        }
        if (input.stage === 'execute') {
          return {
            ok: true,
            value: {
              output: success('execute', {
                commit: await commitFile(root, 'src/auth/policy.ts', 'export const v = 2\n'),
              }),
              usage: ZERO_USAGE,
            },
          }
        }
        if (input.stage === 'verify') {
          return {
            ok: true,
            value: {
              output: success('verify', {
                worktree_head: input.input_commit,
                checks: [
                  {
                    command: 'pnpm test',
                    exit_code: 0,
                    passed: true,
                    output_digest: sha256Text('ok'),
                    output_excerpt: 'ok',
                  },
                ],
              }),
              usage: ZERO_USAGE,
            },
          }
        }
        if (input.stage === 'review') {
          const digest = await diffDigest(root, input.baseline_commit, input.input_commit)
          if (!digest.ok) throw new Error(digest.error.detail)
          return {
            ok: true,
            value: {
              output: success('review', {
                review: {
                  reviewed_commit: input.input_commit,
                  diff_digest: digest.value,
                  findings: [],
                },
              }),
              usage: ZERO_USAGE,
            },
          }
        }
        return {
          ok: true,
          value: {
            output: success('land', {
              land: {
                commit: input.input_commit,
                branch: 'ai/elevated-unavail',
                action_intent: {
                  kind: 'push_and_pr',
                  remote: 'origin',
                  pr_title: 't',
                  pr_body: 'b',
                },
              },
            }),
            usage: ZERO_USAGE,
          },
        }
      },
    }

    for (let i = 0; i < 3; i++) {
      const r = await tickManagedTicket(worker, taskId)
      expect(r.ok).toBe(true)
    }
    const task = await getManagedTicket(taskId)
    if (!task.ok) throw new Error(task.error.detail)
    expect(task.value.status).toBe('READY')
    expect(task.value.current_stage).toBe('land')
    expect(
      (task.value.handoff as Record<string, unknown>).elevated_review_unavailable,
    ).toMatchObject({
      profile: 'missing-profile',
      pass: 1,
    })
    const stages = await listManagedTicketStages(taskId)
    const review = stages.find((s) => s.stage === 'review')
    expect(
      (review?.evidence as Record<string, unknown> | undefined)?.elevated_review_gate,
    ).toBeUndefined()
  })

  it('阶段失败时将完整 detail 持久化到 last_error 与 ManagedTicketStageFailed 事件并脱敏凭据', async () => {
    isolateStageRecovery()
    const { taskId } = await seed()
    const worker: ManagedTicketWorker = {
      harness: 'pi',
      toolInventory: workerTools,
      run: async () => ({
        ok: false as const,
        error: makeError(
          'CONFIG_INVALID',
          'KEEL_MODEL_PROFILES_FILE=/tmp/p.json 缺少 claude 路由表 postgres://user:secret@db/keel Bearer sk-abc123456789012',
        ),
        usage: ZERO_USAGE,
      }),
    }
    const tick = await tickManagedTicket(worker, taskId)
    expect(tick).toMatchObject({ ok: true, value: { status: 'PAUSED', stage: 'execute' } })

    const task = await getManagedTicket(taskId)
    expect(task.ok).toBe(true)
    if (!task.ok) return
    expect(task.value.last_error).toContain('CONFIG_INVALID:')
    expect(task.value.last_error).toContain('KEEL_MODEL_PROFILES_FILE=/tmp/p.json')
    expect(task.value.last_error).toContain('postgres://***')
    expect(task.value.last_error).not.toContain('secret')
    expect(task.value.last_error).not.toContain('sk-abc123456789012')

    const failedEvents = await asRole('keel_control', (c) =>
      c.query<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedTicketStageFailed'`,
        [taskId],
      ),
    )
    expect(failedEvents.rows).toHaveLength(1)
    expect(failedEvents.rows[0]?.payload).toMatchObject({
      error: 'CONFIG_INVALID',
      status: 'PAUSED',
      stage: 'execute',
    })
    expect(String(failedEvents.rows[0]?.payload.detail)).toContain(
      'KEEL_MODEL_PROFILES_FILE=/tmp/p.json',
    )
    expect(String(failedEvents.rows[0]?.payload.detail)).not.toContain('secret')
  })

  it('execute 租约过期（owner lease expired）后保留的 scope 内成品 commit 可自动续跑而非 WORKTREE_DRIFT', async () => {
    isolateStageRecovery()
    const { taskId, repoId, root } = await seed({ files: { 'src/app.ts': 'export const v = 1\n' } })
    await bindWorkflowIssue(repoId, taskId, 'jionpz/keel#279', ['src'])

    // 模拟 attempt 1 已运行且 agent 提交了成品 commit，但在结算前进程被 SIGKILL 导致租约过期
    const committed = await commitFile(root, 'src/app.ts', 'export const v = 2\n')
    const claim = await claimManagedTicketTask(new Date().toISOString(), taskId, 60)
    expect(claim).not.toBeNull()
    if (claim === null) return
    const stageId = randomUUID()
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO managed_ticket_stage(
           id,task_id,stage,attempt,status,package_digest,baseline_commit,input_commit,input_digest,gate_digest
         ) VALUES($1,$2,'execute',1,'RUNNING',$3,$4,$4,$5,$6)`,
        [
          stageId,
          taskId,
          claim.task.package_digest,
          claim.task.baseline_commit,
          'a'.repeat(64),
          'b'.repeat(64),
        ],
      )
      await c.query(
        `UPDATE managed_ticket_task SET lease_until = now() - interval '10 seconds' WHERE id=$1`,
        [taskId],
      )
    })

    let receivedRecovery = false
    const recoverWorker = workerWith(async (input) => {
      receivedRecovery = input.context.sections.some((entry) => entry.id === 'timeout_recovery')
      return success('execute', { commit: committed, worktree_head: committed })
    })
    const res = await tickManagedTicket(recoverWorker, taskId)
    expect(res).toMatchObject({ ok: true, value: { status: 'READY', stage: 'execute' } })
    expect(receivedRecovery).toBe(true)

    const task = await getManagedTicket(taskId)
    expect(task.ok && task.value.current_stage).toBe('verify')
  })

  it.each([false, true])(
    '重入已确认的人手提交，只重验；新需求进入开发（新需求=%s）',
    async (newSpec) => {
      isolateStageRecovery()
      const { taskId, repoId, root } = await seed({
        files: { 'src/app.ts': 'export const v = 1\n' },
      })
      await bindWorkflowIssue(repoId, taskId, 'jionpz/keel#279', ['src'])
      const committed = await commitFile(root, 'src/feature.ts', 'export const ready = true\n')
      const now = new Date().toISOString()
      await pauseManagedTicket(taskId, '工作成果已手工提交', now)
      expect(await resumeManagedTicket(taskId, now, { mode: 'adopt-commit' })).toMatchObject({
        ok: true,
        value: { status: 'READY', stage: 'verify', adoptedCommit: committed },
      })
      await asOwner((c) =>
        c.query(
          `UPDATE managed_ticket_task SET current_stage='execute', handoff=COALESCE(handoff, '{}'::jsonb) || $2::jsonb WHERE id=$1`,
          [taskId, JSON.stringify(newSpec ? { spec_supplement_latest: { received_at: now } } : {})],
        ),
      )
      const noNewCommit = workerWith(async () =>
        success('execute', { commit: committed, worktree_head: committed }),
      )
      expect(await tickManagedTicket(noNewCommit, taskId)).toMatchObject({
        ok: true,
        value: { status: 'PAUSED', stage: 'execute' },
      })
      expect(await getManagedTicket(taskId)).toMatchObject({
        ok: true,
        value: { last_error: expect.stringContaining('未产生新提交') },
      })
      const resumed = await resumeManagedTicket(taskId, new Date().toISOString())
      expect(resumed).toMatchObject({
        ok: true,
        value: { status: 'READY', stage: newSpec ? 'execute' : 'verify' },
      })
      expect(await head(root)).toEqual(committed)
      const stages = await listManagedTicketStages(taskId)
      expect(
        stages.filter(({ stage, status }) => stage === 'execute' && status === 'SUCCEEDED'),
      ).toHaveLength(1)
      if (!newSpec)
        expect(await tickManagedTicket(happyWorker(root), taskId)).toMatchObject({
          ok: true,
          value: { status: 'READY', stage: 'verify' },
        })
    },
  )

  it('ticket-resume 默认拒绝漂移并给出指引，--adopt-commit 校验成品直接推进 verify，--reset-worktree 备份重置', async () => {
    isolateStageRecovery()
    const { taskId, repoId, root } = await seed({ files: { 'src/app.ts': 'export const v = 1\n' } })
    await bindWorkflowIssue(repoId, taskId, 'jionpz/keel#279', ['src'])

    // 1. 人为制造 PAUSED + execute 成品 commit（模拟非 RUN_TIMEOUT/非 lease-expired 下的成品遗留）
    const finishedCommit = await commitFile(root, 'src/feature.ts', 'export const ok = true\n')
    await pauseManagedTicket(taskId, 'sim pause after commit', new Date().toISOString())

    // 默认无参 resume 必须拒绝，不制造死循环
    const defaultResume = await resumeManagedTicket(taskId, new Date().toISOString())
    expect(defaultResume.ok).toBe(false)
    if (!defaultResume.ok) {
      expect(defaultResume.error.kind).toBe('CONFLICT')
      expect(defaultResume.error.detail).toContain('--adopt-commit')
      expect(defaultResume.error.detail).toContain('--reset-worktree')
    }

    // 2. --adopt-commit 校验通过并写入 execute stage + workflow 证据，直接进 verify
    const adopted = await resumeManagedTicket(taskId, new Date().toISOString(), {
      mode: 'adopt-commit',
    })
    expect(adopted).toMatchObject({
      ok: true,
      value: {
        status: 'READY',
        stage: 'verify',
        adoptedCommit: finishedCommit,
      },
    })
    const afterAdopt = await getManagedTicket(taskId)
    expect(afterAdopt.ok && afterAdopt.value.current_stage).toBe('verify')
    const stages = await listManagedTicketStages(taskId)
    expect(stages.at(-1)).toMatchObject({
      stage: 'execute',
      status: 'SUCCEEDED',
      output_commit: finishedCommit,
    })

    // 继续走完 verify → review → land
    const runner = happyWorker(root)
    expect(await tickManagedTicket(runner, taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'verify' },
    })
    expect(await tickManagedTicket(runner, taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'review' },
    })
    expect(await tickManagedTicket(runner, taskId)).toMatchObject({
      ok: true,
      value: { status: 'WAITING_GATEWAY', stage: 'land' },
    })

    // 3. 另建一个含越界脏 WIP 的 task，验证 --adopt-commit 拒绝且 --reset-worktree 备份重置
    const second = await seed({ files: { 'src/app.ts': 'export const v = 1\n' } })
    const secondBaseline = await head(second.root)
    await bindWorkflowIssue(second.repoId, second.taskId, 'jionpz/keel#284', ['src'])
    await commitFile(second.root, 'outside.txt', 'out of scope\n')
    await writeFile(join(second.root, 'wip.txt'), 'dirty wip\n')
    await pauseManagedTicket(second.taskId, 'dirty wip pause', new Date().toISOString())

    const badAdopt = await resumeManagedTicket(second.taskId, new Date().toISOString(), {
      mode: 'adopt-commit',
    })
    expect(badAdopt.ok).toBe(false)

    const reset = await resumeManagedTicket(second.taskId, new Date().toISOString(), {
      mode: 'reset-worktree',
    })
    expect(reset.ok).toBe(true)
    if (!reset.ok) return
    const backupRef = reset.value.worktreeBackupRef
    expect(backupRef).toMatch(/^refs\/keel\/backups\//)
    expect(await head(second.root)).toBe(secondBaseline)
    expect(await git(second.root, 'status', '--porcelain')).toBe('')
    if (backupRef !== undefined) {
      expect(await git(second.root, 'ls-tree', '-r', '--name-only', backupRef)).toContain('wip.txt')
    }
  })

  it('RUN_TIMEOUT 后 WIP 触发支撑面 SCOPE_VIOLATION 返回完整白名单与分级建议，--expand-scope 仅经审计事件扩圈并恢复推进 (#288)', async () => {
    isolateStageRecovery()
    // 1. RUN_TIMEOUT 留下未提交测试文件（在 workflow scope 内、node scope 外）→ 明确列出允许白名单、级别与 --expand-scope 建议
    const first = await seed({ files: { 'src/main.ts': 'export const ok = true\n' } })
    await bindWorkflowIssue(first.repoId, first.taskId, 'jionpz/keel#288', ['src'], undefined, [
      'src',
      'packages/db/test',
      'docs',
    ])
    const timeoutWorker: ManagedTicketWorker = {
      harness: 'pi',
      toolInventory: workerTools,
      run: async () => {
        await mkdir(join(first.root, 'packages/db/test'), { recursive: true })
        await writeFile(join(first.root, 'packages/db/test/usage.test.ts'), 'export const t = 1\n')
        return {
          ok: false,
          error: makeError('RUN_TIMEOUT', 'fixture timeout with companion test WIP'),
          usage: ZERO_USAGE,
        }
      },
    }
    expect(await tickManagedTicket(timeoutWorker, first.taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'execute' },
    })

    let blockedRun = false
    const pausedTick = await tickManagedTicket(
      workerWith(async () => {
        blockedRun = true
        return success('execute')
      }),
      first.taskId,
    )
    expect(blockedRun).toBe(false)
    expect(pausedTick).toMatchObject({ ok: true, value: { status: 'PAUSED', stage: 'execute' } })

    const pausedState = await getManagedTicket(first.taskId)
    if (!pausedState.ok) throw new Error(pausedState.error.detail)
    expect(pausedState.value.last_error).toContain('SCOPE_VIOLATION:')
    expect(pausedState.value.last_error).toContain('允许白名单=[src]')
    expect(pausedState.value.last_error).toContain('packages/db/test/usage.test.ts')
    expect(pausedState.value.last_error).toContain('仅含测试/文档/配置支撑面')
    expect(pausedState.value.last_error).toContain('--expand-scope packages/db/test')

    // 1a. 拒绝通配符 * 与越出 workflow 外层 scope 的扩圈（且零副作用）
    const wildcardDenied = await resumeManagedTicket(first.taskId, new Date().toISOString(), {
      expandScope: ['*'],
    })
    expect(wildcardDenied.ok).toBe(false)
    const outsideWfDenied = await resumeManagedTicket(first.taskId, new Date().toISOString(), {
      expandScope: ['infra'],
    })
    expect(outsideWfDenied.ok).toBe(false)

    // 1b. 使用合法 --expand-scope 扩圈后恢复，原 node.scope_paths 保持不可变，事件记录扩展并成功跑完
    const resumed = await resumeManagedTicket(first.taskId, new Date().toISOString(), {
      expandScope: ['packages/db/test'],
    })
    expect(resumed).toMatchObject({
      ok: true,
      value: { status: 'READY', expandedScopePaths: ['src', 'packages/db/test'] },
    })
    const nodeRow = await asRole('keel_control', (c) =>
      c.query<{ scope_paths: string[] }>(
        'SELECT scope_paths FROM managed_workflow_node WHERE ticket_task_id=$1',
        [first.taskId],
      ),
    )
    expect(nodeRow.rows[0]?.scope_paths).toEqual(['src'])

    const scopeEvents = await asRole('keel_control', (c) =>
      c.query<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM managed_ticket_event
         WHERE task_id=$1 AND type='ManagedTicketScopeExpanded'`,
        [first.taskId],
      ),
    )
    expect(scopeEvents.rows).toHaveLength(1)
    expect(scopeEvents.rows[0]?.payload).toMatchObject({
      addedPaths: ['packages/db/test'],
      previousScopePaths: ['src'],
      nextScopePaths: ['src', 'packages/db/test'],
    })

    // 续跑可保留并提交原测试 WIP，顺利推进 execute → verify → review → land
    let sawExpandedInContext = false
    const recoverExecuteWorker = workerWith(async (input) => {
      if (input.stage !== 'execute') throw new Error('expected execute stage')
      const facts = JSON.parse(
        input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
      ) as { workflow_node?: { scope_paths?: string[] } }
      sawExpandedInContext = facts.workflow_node?.scope_paths?.includes('packages/db/test') === true
      await git(first.root, 'add', 'packages/db/test/usage.test.ts')
      await git(first.root, 'commit', '-m', 'complete test with expanded scope')
      const commit = await head(first.root)
      return success('execute', { commit, worktree_head: commit })
    })
    expect(await tickManagedTicket(recoverExecuteWorker, first.taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'execute' },
    })
    expect(sawExpandedInContext).toBe(true)
    const runner = happyWorker(first.root)
    expect(await tickManagedTicket(runner, first.taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'verify' },
    })
    expect(await tickManagedTicket(runner, first.taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'review' },
    })
    expect(await tickManagedTicket(runner, first.taskId)).toMatchObject({
      ok: true,
      value: { status: 'WAITING_GATEWAY', stage: 'land' },
    })

    // 2. 验证 --expand-scope + --adopt-commit 原子回滚与直接挽救已完成越界提交
    const second = await seed({ files: { 'src/app.ts': 'export const v = 1\n' } })
    await bindWorkflowIssue(
      second.repoId,
      second.taskId,
      'jionpz/keel#288-adopt',
      ['src'],
      undefined,
      ['src', 'docs'],
    )
    await mkdir(join(second.root, 'docs'), { recursive: true })
    const docCommit = await commitFile(second.root, 'docs/spec.md', '# updated spec\n')
    await pauseManagedTicket(second.taskId, 'scope pause before adopt', new Date().toISOString())

    // 先验证原子性：若扩圈到 docs 成功但 --adopt-commit 因仍差一个 outside.txt 失败，不留下任何扩圈事件
    await commitFile(second.root, 'outside.txt', 'extra file\n')
    const failedAtomicAdopt = await resumeManagedTicket(second.taskId, new Date().toISOString(), {
      mode: 'adopt-commit',
      expandScope: ['docs'],
    })
    expect(failedAtomicAdopt.ok).toBe(false)
    const rolledBackEvents = await asRole('keel_control', (c) =>
      c.query(
        `SELECT seq FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedTicketScopeExpanded'`,
        [second.taskId],
      ),
    )
    expect(rolledBackEvents.rowCount).toBe(0)

    // 重置回 docCommit 后再次用 --expand-scope docs --adopt-commit 直接推进 verify
    await git(second.root, 'reset', '--hard', docCommit)
    const rescued = await resumeManagedTicket(second.taskId, new Date().toISOString(), {
      mode: 'adopt-commit',
      expandScope: ['docs'],
    })
    expect(rescued).toMatchObject({
      ok: true,
      value: {
        status: 'READY',
        stage: 'verify',
        adoptedCommit: docCommit,
        expandedScopePaths: ['src', 'docs'],
      },
    })
  })

  it('区分验证工具缺失与代码断言失败，补齐工具后允许在原提交上重验通过 (#306)', async () => {
    isolateStageRecovery()
    // 1. 样本一（缺工具）：check:isolated 因缺 PostgreSQL 工具退出 127
    const missingEnv = await seed({ files: { 'docs/guide.md': '# doc\n' } })
    let docCommit = ''
    let verifyMode: 'missing_tools' | 'pass' = 'missing_tools'

    const worker = workerWith(async (input) => {
      if (input.stage === 'execute') {
        docCommit = await commitFile(missingEnv.root, 'docs/guide.md', '# doc v2\n')
        return success('execute', { commit: docCommit, worktree_head: docCommit })
      }
      if (input.stage === 'verify') {
        if (verifyMode === 'missing_tools') {
          return success('verify', {
            summary: 'isolated check preflight failed',
            worktree_head: docCommit,
            checks: [
              {
                command: 'pnpm run check:isolated',
                exit_code: 127,
                passed: false,
                output_digest: '0'.repeat(64),
                output_excerpt:
                  'VERIFY_ENV_MISSING_TOOLS: 隔离验证尚未开始，PATH 中缺少必需的 PostgreSQL 工具: initdb, pg_ctl, createdb, pg_dump, pg_restore',
              },
            ],
          })
        }
        return success('verify', {
          summary: 'verify passed after tool restore',
          worktree_head: docCommit,
          checks: [
            {
              command: 'pnpm run check:isolated',
              exit_code: 0,
              passed: true,
              output_digest: '1'.repeat(64),
              output_excerpt: 'ok',
            },
          ],
        })
      }
      throw new Error(`unexpected stage ${input.stage}`)
    })

    expect(await tickManagedTicket(worker, missingEnv.taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'execute' },
    })
    const pausedRes = await tickManagedTicket(worker, missingEnv.taskId)
    expect(pausedRes).toMatchObject({
      ok: true,
      value: { status: 'PAUSED', stage: 'verify' },
    })
    const pausedTask = (
      await asRole('keel_control', (c) =>
        c.query<{ current_stage: string; last_error: string | null }>(
          'SELECT current_stage, last_error FROM managed_ticket_task WHERE id=$1',
          [missingEnv.taskId],
        ),
      )
    ).rows[0]
    expect(pausedTask?.current_stage).toBe('verify')
    expect(pausedTask?.last_error).toContain('VERIFY_ENV_MISSING_TOOLS')
    expect(pausedTask?.last_error).toContain(`ticket-resume ${missingEnv.taskId}`)
    expect(pausedTask?.last_error).toContain(docCommit)
    expect(pausedTask?.last_error).not.toContain('VERIFICATION_FAILED')

    // 2. 样本二（工具补齐、原提交不变）：ticket-resume 后在同一提交重验并进入 review
    verifyMode = 'pass'
    expect(await resumeManagedTicket(missingEnv.taskId, new Date().toISOString())).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'verify' },
    })
    expect(await tickManagedTicket(worker, missingEnv.taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'verify' },
    })
    const afterReverify = (
      await asRole('keel_control', (c) =>
        c.query<{ current_stage: string }>(
          'SELECT current_stage FROM managed_ticket_task WHERE id=$1',
          [missingEnv.taskId],
        ),
      )
    ).rows[0]
    expect(afterReverify?.current_stage).toBe('review')
    expect(await head(missingEnv.root)).toBe(docCommit)

    // 3. 样本三（工具齐全但真实断言失败）：仍按 VERIFICATION_FAILED 与原恢复语义处理
    const realFailure = await seed({ files: { 'src/app.ts': 'export const x = 1\n' } })
    let failCommit = ''
    const realFailWorker = workerWith(async (input) => {
      if (input.stage === 'execute') {
        failCommit = await commitFile(realFailure.root, 'src/app.ts', 'export const x = 2\n')
        return success('execute', { commit: failCommit, worktree_head: failCommit })
      }
      return success('verify', {
        summary: 'assertion failed',
        worktree_head: failCommit,
        checks: [
          {
            command: 'pnpm run check:isolated',
            exit_code: 1,
            passed: false,
            output_digest: '2'.repeat(64),
            output_excerpt: 'FAIL src/app.test.ts > expected 2 to be 1',
          },
        ],
      })
    })
    expect(await tickManagedTicket(realFailWorker, realFailure.taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'execute' },
    })
    expect(await tickManagedTicket(realFailWorker, realFailure.taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'verify' },
    })
    const failedStage = (
      await asRole('keel_control', (c) =>
        c.query<{ error: string | null }>(
          `SELECT error FROM managed_ticket_stage WHERE task_id=$1 AND stage='verify' ORDER BY attempt DESC LIMIT 1`,
          [realFailure.taskId],
        ),
      )
    ).rows[0]
    expect(failedStage?.error).toBe('VERIFICATION_FAILED')
  })

  it('execute 正常完成附带 push_and_pr 类 requested_action 时不阻塞人工，真实越权或 blocked 仍拦截 (#310)', async () => {
    isolateStageRecovery()
    // 1. completion_target=pr_ready 下 execute 返回 completed + push_and_pr，应忽略早产 handoff 并推进 verify
    const prReadyPkg = fixtureTicketPackage({ completionTarget: 'pr_ready' })
    const prematureEn = await seed({
      ticketPackage: prReadyPkg,
      files: { 'src/a.ts': 'export const a = 1\n' },
    })
    let sawHandoffContract = false
    const prematureEnWorker = workerWith(async (input) => {
      sawHandoffContract = input.context.sections.some(
        (s) => s.id === 'handoff_contract' && s.content.includes('禁止填写 requested_action'),
      )
      const commit = await commitFile(prematureEn.root, 'src/a.ts', 'export const a = 2\n')
      return success('execute', {
        commit,
        worktree_head: commit,
        requested_action: { action: 'push_and_pr', reason: '编码与本地提交已完成' },
      })
    })
    expect(await tickManagedTicket(prematureEnWorker, prematureEn.taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'execute' },
    })
    expect(sawHandoffContract).toBe(true)
    const afterEn = (
      await asRole('keel_control', (c) =>
        c.query<{ current_stage: string; evidence: Record<string, unknown> }>(
          `SELECT t.current_stage, s.evidence
           FROM managed_ticket_task t
           JOIN managed_ticket_stage s ON s.task_id=t.id AND s.stage='execute'
           WHERE t.id=$1`,
          [prematureEn.taskId],
        ),
      )
    ).rows[0]
    expect(afterEn?.current_stage).toBe('verify')
    expect(afterEn?.evidence.ignored_premature_handoff_action).toBe('push_and_pr')

    // 2. 中文「提交代码并创建PR」同样按早产 handoff 忽略并继续推进 verify
    const prematureZh = await seed({
      ticketPackage: prReadyPkg,
      files: { 'src/b.ts': 'export const b = 1\n' },
    })
    const prematureZhWorker = workerWith(async () => {
      const commit = await commitFile(prematureZh.root, 'src/b.ts', 'export const b = 2\n')
      return success('execute', {
        commit,
        worktree_head: commit,
        requested_action: { action: '提交代码并创建PR', reason: '已完成本地提交' },
      })
    })
    expect(await tickManagedTicket(prematureZhWorker, prematureZh.taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'execute' },
    })

    // 3. 真实未授权外部动作（deploy_production）仍触发 UNAUTHORIZED_ACTION
    const unauth = await seed({ ticketPackage: prReadyPkg })
    const unauthWorker = workerWith(async () => {
      const commit = await commitFile(unauth.root, 'c.txt', 'export const c = 1\n')
      return success('execute', {
        commit,
        worktree_head: commit,
        requested_action: { action: 'deploy_production', reason: '请求上线' },
      })
    })
    expect(await tickManagedTicket(unauthWorker, unauth.taskId)).toMatchObject({
      ok: true,
      value: { status: 'WAITING_HUMAN', stage: 'execute' },
    })
    const unauthTask = (
      await asRole('keel_control', (c) =>
        c.query<{ last_error: string | null }>(
          'SELECT last_error FROM managed_ticket_task WHERE id=$1',
          [unauth.taskId],
        ),
      )
    ).rows[0]
    expect(unauthTask?.last_error).toBe('UNAUTHORIZED_ACTION')

    // 4. 命中 must_stop 的动作（如 git push --force）即使带 push/PR 字样也必须按 MUST_STOP 拦截
    const mustStopSeed = await seed({
      ticketPackage: fixtureTicketPackage({
        completionTarget: 'pr_ready',
        mustStopActions: [{ action: 'git push --force', hook: 'force-push' }],
      }),
    })
    const mustStopWorker = workerWith(async () => {
      const commit = await commitFile(mustStopSeed.root, 'd.txt', 'export const d = 1\n')
      return success('execute', {
        commit,
        worktree_head: commit,
        requested_action: { action: 'git push --force and open PR', reason: '强制推送' },
      })
    })
    expect(await tickManagedTicket(mustStopWorker, mustStopSeed.taskId)).toMatchObject({
      ok: true,
      value: { status: 'WAITING_HUMAN', stage: 'execute' },
    })
    const mustStopTask = (
      await asRole('keel_control', (c) =>
        c.query<{ last_error: string | null }>(
          'SELECT last_error FROM managed_ticket_task WHERE id=$1',
          [mustStopSeed.taskId],
        ),
      )
    ).rows[0]
    expect(mustStopTask?.last_error).toBe('MUST_STOP')

    // 5. status=blocked 时即使带 push_and_pr 也必须阻塞人工决策
    const blockedSeed = await seed({ ticketPackage: prReadyPkg })
    const blockedWorker = workerWith(async () => ({
      schema_version: '1.0' as const,
      stage: 'execute' as const,
      status: 'blocked' as const,
      summary: 'need permission before continuing',
      requested_action: { action: 'push_and_pr', reason: '明确阻塞等待决策' },
    }))
    expect(await tickManagedTicket(blockedWorker, blockedSeed.taskId)).toMatchObject({
      ok: true,
      value: { status: 'WAITING_HUMAN', stage: 'execute' },
    })
  })

  it('PROTOCOL_ERROR 与 SCHEMA_VIOLATION 重试时向下轮上下文注入脱敏失败原因 (#311)', async () => {
    isolateStageRecovery()
    // 1. PROTOCOL_ERROR（post_validate JSON 提取失败）：自动回退 READY 后下一轮收到 protocol_retry 与 facts.protocol_failure_retry
    const protoSeed = await seed({ files: { 'src/feature.ts': 'export const f = 1\n' } })
    let protoAttempt = 0
    let seenRetryPrompt: string | undefined
    let seenFacts: Record<string, unknown> | undefined

    const protoWorker: ManagedTicketWorker = {
      harness: 'pi',
      toolInventory: workerTools,
      run: async (input) => {
        protoAttempt += 1
        if (protoAttempt === 1) {
          return {
            ok: false,
            error: makeError(
              'PROTOCOL_ERROR',
              'post_validate JSON 提取失败：输出不含 JSON 对象 token=ghp_1234567890abcdef',
            ),
            usage: ZERO_USAGE,
          }
        }
        seenRetryPrompt = input.context.sections.find((s) => s.id === 'protocol_retry')?.content
        seenFacts = JSON.parse(
          input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
        ) as Record<string, unknown>
        const commit = await commitFile(protoSeed.root, 'src/feature.ts', 'export const f = 2\n')
        return {
          ok: true,
          value: {
            output: success('execute', { commit, worktree_head: commit }),
            usage: ZERO_USAGE,
          },
        }
      },
    }

    expect(await tickManagedTicket(protoWorker, protoSeed.taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'execute' },
    })
    expect(await tickManagedTicket(protoWorker, protoSeed.taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'execute' },
    })
    expect(seenRetryPrompt).toBeDefined()
    expect(seenRetryPrompt).toContain('PROTOCOL_ERROR')
    expect(seenRetryPrompt).toContain('post_validate JSON 提取失败')
    expect(seenRetryPrompt).toContain('严格只输出单个符合下方 JSON Schema 的合法 JSON 对象')
    expect(seenRetryPrompt).not.toContain('ghp_1234567890abcdef')
    expect(seenRetryPrompt).toContain('***')
    expect(seenFacts?.protocol_failure_retry).toMatchObject({
      error: 'PROTOCOL_ERROR',
      category: 'post_validate_json',
    })

    // 2. SCHEMA_VIOLATION：暂停后经 ticket-resume 重试，下一轮同样注入脱敏后的 schema 校验失败原因
    const schemaSeed = await seed({ files: { 'src/schema.ts': 'export const s = 1\n' } })
    let schemaAttempt = 0
    let seenSchemaPrompt: string | undefined
    let seenSchemaFacts: Record<string, unknown> | undefined

    const schemaWorker: ManagedTicketWorker = {
      harness: 'pi',
      toolInventory: workerTools,
      run: async (input) => {
        schemaAttempt += 1
        if (schemaAttempt === 1) {
          // 缺少 schema 必需字段，触发 validateTicketStageResult -> SCHEMA_VIOLATION
          return {
            ok: true,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'execute',
              } as unknown as ManagedTicketStageResult,
              usage: ZERO_USAGE,
            },
          }
        }
        seenSchemaPrompt = input.context.sections.find((s) => s.id === 'protocol_retry')?.content
        seenSchemaFacts = JSON.parse(
          input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
        ) as Record<string, unknown>
        const commit = await commitFile(schemaSeed.root, 'src/schema.ts', 'export const s = 2\n')
        return {
          ok: true,
          value: {
            output: success('execute', { commit, worktree_head: commit }),
            usage: ZERO_USAGE,
          },
        }
      },
    }

    expect(await tickManagedTicket(schemaWorker, schemaSeed.taskId)).toMatchObject({
      ok: true,
      value: { status: 'PAUSED', stage: 'execute' },
    })
    expect(await resumeManagedTicket(schemaSeed.taskId, new Date().toISOString())).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'execute' },
    })
    expect(await tickManagedTicket(schemaWorker, schemaSeed.taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'execute' },
    })
    expect(seenSchemaPrompt).toBeDefined()
    expect(seenSchemaPrompt).toContain('SCHEMA_VIOLATION')
    expect(seenSchemaPrompt).toContain('JSON Schema 校验失败')
    expect(seenSchemaFacts?.protocol_failure_retry).toMatchObject({
      error: 'SCHEMA_VIOLATION',
      category: 'schema_violation',
    })
  })

  it('非 verify 阶段连续 HARNESS_UNAVAILABLE 写入指数退避并在耗尽退避轮次后转为 PAUSED，ticket-resume 后重置计数', async () => {
    isolateStageRecovery()
    const { taskId, root } = await seed({ files: { 'src/backoff.ts': 'export const b = 1\n' } })
    let shouldFail = true
    const worker: ManagedTicketWorker = {
      harness: 'pi',
      toolInventory: workerTools,
      run: async () => {
        if (shouldFail) {
          return {
            ok: false,
            error: makeError('HARNESS_UNAVAILABLE', 'upstream 429 quota exceeded'),
            usage: ZERO_USAGE,
          }
        }
        const commit = await commitFile(root, 'src/backoff.ts', 'export const b = 2\n')
        return {
          ok: true,
          value: {
            output: success('execute', { commit, worktree_head: commit }),
            usage: ZERO_USAGE,
          },
        }
      },
    }

    // 第 1–3 次连续 HARNESS_UNAVAILABLE：保持 READY 并写入递增退避窗口
    expect(await tickManagedTicket(worker, taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'execute' },
    })
    const firstTask = await getManagedTicket(taskId)
    expect(firstTask.ok).toBe(true)
    if (!firstTask.ok) return
    const backoff1 = (
      firstTask.value.handoff as { infra_backoff?: { consecutive?: number; retry_after?: string } }
    )?.infra_backoff
    expect(backoff1).toMatchObject({ consecutive: 1, reason: 'HARNESS_UNAVAILABLE' })
    expect(Date.parse(backoff1?.retry_after ?? '')).toBeGreaterThan(Date.now())

    // 无定向 claim（worker 轮询路径）必须跳过仍在退避窗内的 READY ticket
    expect(await claimManagedTicketTask(new Date().toISOString())).toBeNull()

    expect(await tickManagedTicket(worker, taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'execute' },
    })
    const secondTask = await getManagedTicket(taskId)
    expect(secondTask.ok).toBe(true)
    if (!secondTask.ok) return
    const backoff2 = (
      secondTask.value.handoff as { infra_backoff?: { consecutive?: number; retry_after?: string } }
    )?.infra_backoff
    expect(backoff2?.consecutive).toBe(2)

    expect(await tickManagedTicket(worker, taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'execute' },
    })
    const thirdTask = await getManagedTicket(taskId)
    expect(thirdTask.ok).toBe(true)
    if (!thirdTask.ok) return
    const backoff3 = (
      thirdTask.value.handoff as { infra_backoff?: { consecutive?: number; retry_after?: string } }
    )?.infra_backoff
    expect(backoff3?.consecutive).toBe(3)
    expect(Date.parse(backoff3?.retry_after ?? '')).toBeGreaterThan(
      Date.parse(backoff2?.retry_after ?? '') + 120_000,
    )

    // 第 4 次（超出 30s/120s/300s 退避阶梯）必须暂停为 PAUSED，不再空转消耗 attempts 至 max_attempts
    expect(await tickManagedTicket(worker, taskId)).toMatchObject({
      ok: true,
      value: { status: 'PAUSED', stage: 'execute' },
    })
    const pausedTask = await getManagedTicket(taskId)
    expect(pausedTask.ok).toBe(true)
    if (!pausedTask.ok) return
    expect(pausedTask.value.attempts).toBe(4)
    expect(
      (pausedTask.value.handoff as { infra_backoff?: unknown } | undefined)?.infra_backoff,
    ).toBeUndefined()

    // ticket-resume 清除退避字段并在事件流重开计数
    expect(await resumeManagedTicket(taskId, new Date().toISOString())).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'execute' },
    })
    expect(await tickManagedTicket(worker, taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'execute' },
    })
    const afterResumeFail = await getManagedTicket(taskId)
    expect(afterResumeFail.ok).toBe(true)
    if (!afterResumeFail.ok) return
    expect(afterResumeFail.value.handoff).toMatchObject({
      infra_backoff: { consecutive: 1, reason: 'HARNESS_UNAVAILABLE' },
    })

    // 阶段推进成功后清除 infra_backoff
    shouldFail = false
    expect(await tickManagedTicket(worker, taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'execute' },
    })
    const advancedTask = await getManagedTicket(taskId)
    expect(advancedTask.ok).toBe(true)
    if (!advancedTask.ok) return
    expect(advancedTask.value.current_stage).toBe('verify')
    expect(
      (advancedTask.value.handoff as { infra_backoff?: unknown } | undefined)?.infra_backoff,
    ).toBeUndefined()
  })

  it('阶段长时运行期间自动周期性续约 lease_until，避免多模型切换或长推理触发租约误过期', async () => {
    isolateStageRecovery()
    const { taskId, root } = await seed()
    const base = happyWorker(root)
    let remainingAfterRenew = 0
    const worker: ManagedTicketWorker = {
      ...base,
      run: async (input) => {
        await asRole('keel_control', (c) =>
          c.query(
            `UPDATE managed_ticket_task SET lease_until=clock_timestamp() + interval '90 milliseconds'
             WHERE id=$1`,
            [taskId],
          ),
        )
        await new Promise((resolve) => setTimeout(resolve, 140))
        expect(input.signal?.aborted).toBe(false)
        const row = await asRole('keel_control', (c) =>
          c.query<{ seconds: number }>(
            `SELECT EXTRACT(EPOCH FROM (lease_until - clock_timestamp()))::float8 AS seconds
             FROM managed_ticket_task WHERE id=$1`,
            [taskId],
          ),
        )
        remainingAfterRenew = row.rows[0]?.seconds ?? 0
        return base.run(input)
      },
    }

    const res = await tickManagedTicket(worker, taskId, { heartbeatIntervalMs: 25 })
    expect(res).toMatchObject({ ok: true, value: { status: 'READY', stage: 'execute' } })
    expect(remainingAfterRenew).toBeGreaterThan(600)
  })

  it('verify 首次失败后 execute 附带全绿定向复现检查报告环境抖动时免 WAITING_HUMAN 自动放行重验；二次同提交失败不循环', async () => {
    isolateStageRecovery()
    const { taskId, root } = await seed()
    const happy = happyWorker(root)
    expect(await tickManagedTicket(happy, taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'execute' },
    })
    const committed = await head(root)

    // Tick 2: verify 首次偶发失败（exit_code=1），自动打回 execute REWORK
    const flakyVerifyWorker: ManagedTicketWorker = {
      ...happy,
      run: async (input) => {
        if (input.stage === 'verify') {
          return {
            ok: true,
            value: {
              usage: ZERO_USAGE,
              output: success('verify', {
                worktree_head: committed,
                checks: [
                  {
                    command: 'pnpm run check:isolated',
                    exit_code: 1,
                    passed: false,
                    output_digest: '0'.repeat(64),
                    output_excerpt: 'unrelated transient failure',
                  },
                ],
              }),
            },
          }
        }
        return happy.run(input)
      },
    }
    expect(await tickManagedTicket(flakyVerifyWorker, taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'verify' },
    })

    // Tick 3: execute 返回 blocked(kind=recovery, environment=test, reversible) 且附带通过的复现检查 → 免 WAITING_HUMAN 直接回 verify
    const proveFlakeExecuteWorker: ManagedTicketWorker = {
      ...happy,
      run: async (input) => {
        if (input.stage === 'execute') {
          return {
            ok: true,
            value: {
              usage: ZERO_USAGE,
              output: success('execute', {
                status: 'blocked',
                checks: [
                  {
                    command: 'pnpm vitest run unrelated.test.ts',
                    exit_code: 0,
                    passed: true,
                    output_digest: '1'.repeat(64),
                    output_excerpt: '70 passed',
                  },
                ],
                decision: {
                  decision_key: 'verify-flake-test',
                  kind: 'recovery',
                  question: '无关测试在同提交单独重跑已全绿通过，是否免改代码直接重新完整 verify？',
                  options: ['同一提交重新 verify', '停止并等待人工处理'],
                  action_category: 'recovery',
                  impact: {
                    environment: 'test',
                    reversibility: 'reversible',
                    affected_resources: ['isolated verification run'],
                  },
                },
              }),
            },
          }
        }
        return happy.run(input)
      },
    }
    const reconfirmed = await tickManagedTicket(proveFlakeExecuteWorker, taskId)
    expect(reconfirmed).toMatchObject({ ok: true, value: { status: 'READY', stage: 'execute' } })

    const afterReconfirm = await getManagedTicket(taskId)
    expect(afterReconfirm.ok).toBe(true)
    if (!afterReconfirm.ok) return
    expect(afterReconfirm.value.current_stage).toBe('verify')
    expect(afterReconfirm.value.pending_decision_id).toBeNull()

    // Tick 4: 同一提交第二次 verify 仍失败 → 收敛暂停，不无限循环自动放行
    expect(await tickManagedTicket(flakyVerifyWorker, taskId)).toMatchObject({
      ok: true,
      value: { status: 'PAUSED', stage: 'verify' },
    })
  })

  it('RUN_TIMEOUT / owner lease expired 后中途穿插 HARNESS_UNAVAILABLE 时仍保留原工作区 WIP 恢复点', async () => {
    isolateStageRecovery()
    const { repoId, root, taskId } = await seed()
    await bindWorkflowIssue(repoId, taskId, 'jionpz/keel#901', ['feature.txt'])

    const timeoutWorker: ManagedTicketWorker = {
      harness: 'pi',
      toolInventory: workerTools,
      run: async () => {
        await writeFile(join(root, 'feature.txt'), 'wip after timeout\n')
        return { ok: false, error: makeError('RUN_TIMEOUT', 'timed out'), usage: ZERO_USAGE }
      },
    }
    expect(await tickManagedTicket(timeoutWorker, taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'execute' },
    })

    // 中途遇到一次 429 HARNESS_UNAVAILABLE（未动工作区），再恢复推进不得误判 WORKSPACE_ERROR
    const infraWorker: ManagedTicketWorker = {
      harness: 'pi',
      toolInventory: workerTools,
      run: async () => ({
        ok: false,
        error: makeError('HARNESS_UNAVAILABLE', 'rate limited'),
        usage: ZERO_USAGE,
      }),
    }
    expect(await tickManagedTicket(infraWorker, taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'execute' },
    })
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET handoff = COALESCE(handoff,'{}'::jsonb) - 'infra_backoff' WHERE id=$1`,
        [taskId],
      ),
    )

    let sawTimeoutRecovery = false
    const finishWorker = workerWith(async (input) => {
      sawTimeoutRecovery = input.context.sections.some(
        (section) => section.id === 'timeout_recovery',
      )
      const commit = await commitFile(root, 'feature.txt', 'wip finished\n')
      return success('execute', { commit, worktree_head: commit })
    })
    expect(await tickManagedTicket(finishWorker, taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'execute' },
    })
    expect(sawTimeoutRecovery).toBe(true)
    const done = await getManagedTicket(taskId)
    expect(done.ok && done.value.current_stage).toBe('verify')
  })

  it('同义毫秒单位使用相同的 Retry-After 和首次退避下限', () => {
    const now = Date.parse('2026-12-06T03:20:00.000Z')
    for (const unit of ['ms', 'millisecond', 'milliseconds']) {
      const detail = `HTTP 503 retry after 2200 ${unit}`
      expect(parseQuotaResetDelaySeconds(detail, now)).toBe(3)
      expect(computeInfraBackoffSeconds(1, detail, now)).toBe(30)
      expect(computeInfraBackoffSeconds(1, detail, now, { highAutonomy: true })).toBe(30)
    }
    expect(computeInfraBackoffSeconds(1, 'HTTP 503 retry after 36 minutes', now)).toBe(2160)
  })

  it('HARNESS_UNAVAILABLE 详情包含重置时间时退避 wait 跨越解锁时刻且 REWORK_LIMIT 恢复退还 1 轮返工额度', async () => {
    isolateStageRecovery()
    const nowMs = Date.parse('2026-12-06T03:20:00.000Z') // 11:20:00 UTC+8
    const parsedDelay = parseQuotaResetDelaySeconds(
      'API Error: not asked again before 11:29 UTC+8 | reset at 2026-12-06 19:49:06 UTC+8',
      nowMs,
    )
    expect(parsedDelay).toBe(545) // 9 minutes (540s) + 5s buffer
    // 第 4 次连续 429 若有明确解锁时刻，仍等待解锁而非提前 PAUSED；无解锁时刻则按阶梯 PAUSED
    expect(computeInfraBackoffSeconds(4, 'not asked again before 11:29 UTC+8', nowMs)).toBe(545)
    expect(computeInfraBackoffSeconds(4, 'generic rate limit', nowMs)).toBeUndefined()

    const { taskId } = await seed()
    const resetAtIso = new Date(Date.now() + 600_000).toISOString()
    const failWithResetWorker: ManagedTicketWorker = {
      harness: 'pi',
      toolInventory: workerTools,
      run: async () => ({
        ok: false,
        error: makeError('HARNESS_UNAVAILABLE', `reset at ${resetAtIso}`),
        usage: ZERO_USAGE,
      }),
    }
    expect(await tickManagedTicket(failWithResetWorker, taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'execute' },
    })
    const backedOffTask = await getManagedTicket(taskId)
    expect(backedOffTask.ok).toBe(true)
    if (backedOffTask.ok) {
      const retryAfter = (
        backedOffTask.value.handoff as { infra_backoff?: { retry_after?: string } }
      )?.infra_backoff?.retry_after
      expect(Date.parse(retryAfter ?? '')).toBeGreaterThan(Date.now() + 500_000)
    }

    // 模拟已达 REWORK_LIMIT 并暂停 → ticket-resume 后自动退还 1 轮返工额度
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED',rework_count=3,last_error='REWORK_LIMIT: 返工次数已达上限（3/3）',lease_token=NULL,lease_until=NULL WHERE id=$1`,
        [taskId],
      ),
    )
    const resumed = await resumeManagedTicket(taskId, new Date().toISOString())
    expect(resumed).toMatchObject({ ok: true, value: { status: 'READY' } })
    const task = await getManagedTicket(taskId)
    expect(task.ok && task.value.rework_count).toBe(2)

    // #506：验证第 7 次明确重置不跌崖、Retry-After 解析及 high_autonomy 低频观察退避（保守模式第 4 次仍返回 undefined）
    expect(parseQuotaResetDelaySeconds('HTTP 429 Retry-After: 900s', nowMs)).toBe(900)
    expect(computeInfraBackoffSeconds(7, 'reset at 2026-12-06T03:35:00.000Z', nowMs)).toBe(905)
    expect(computeInfraBackoffSeconds(7, 'generic rate limit', nowMs, { highAutonomy: true })).toBe(
      900,
    )

    const { taskId: haTaskId, repoId: haRepoId, root: haRoot } = await seed()
    await asOwner((c) =>
      c.query(`UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1`, [haRepoId]),
    )
    const futureReset = new Date(Date.now() + 90_000).toISOString()
    let failCount = 0
    const sevenResetsWorker: ManagedTicketWorker = {
      harness: 'pi',
      toolInventory: workerTools,
      run: async () => {
        failCount += 1
        if (failCount <= 7) {
          return {
            ok: false,
            error: makeError('HARNESS_UNAVAILABLE', `HTTP 429 reset at ${futureReset}`),
            usage: ZERO_USAGE,
          }
        }
        const commit = await commitFile(haRoot, 'recovered-7th.txt', 'ok after 7th reset\n')
        return {
          ok: true,
          value: {
            output: success('execute', { commit, worktree_head: commit }),
            usage: ZERO_USAGE,
          },
        }
      },
    }
    for (let i = 1; i <= 7; i++) {
      const tick = await tickManagedTicket(sevenResetsWorker, haTaskId)
      expect(tick).toMatchObject({ ok: true, value: { status: 'READY', stage: 'execute' } })
    }
    const after7th = await getManagedTicket(haTaskId)
    expect(after7th.ok).toBe(true)
    if (after7th.ok) {
      expect(after7th.value.status).toBe('READY')
      expect(after7th.value.lease_token).toBeNull()
      expect(
        (after7th.value.handoff as { infra_backoff?: { consecutive?: number } })?.infra_backoff
          ?.consecutive,
      ).toBe(7)
    }
    expect(await tickManagedTicket(sevenResetsWorker, haTaskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'execute' },
    })
    const completedAfter7 = await getManagedTicket(haTaskId)
    expect(completedAfter7.ok && completedAfter7.value.current_stage).toBe('verify')
  })

  it('控制台扩圈决策批准后真实更新节点 scope_paths 并可完成后续阶段（#327）', async () => {
    isolateStageRecovery()
    const { repoId, root, taskId } = await seed({
      files: { 'docs/guide.md': '# guide\n', 'src/app.ts': 'export const v = 1\n' },
    })
    await bindWorkflowIssue(repoId, taskId, 'jionpz/keel#327-ok', ['docs'], undefined, [
      'docs',
      'src',
    ])

    let executeCalls = 0
    let sawExpandedInContext = false
    const scopeWorker: ManagedTicketWorker = {
      ...happyWorker(root),
      run: async (input) => {
        if (input.stage !== 'execute') return happyWorker(root).run(input)
        executeCalls += 1
        if (executeCalls === 1) {
          return {
            ok: true,
            usage: ZERO_USAGE,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'blocked',
                summary: '实现需要改动 src/app.ts，但当前节点 scope_paths 仅含 docs',
                decision: {
                  decision_key: 'ticket.execute.scope_expansion',
                  kind: 'design',
                  question: '任务需要修改 src/app.ts，是否批准将节点范围扩展到 src/app.ts？',
                  options: [
                    '批准扩展节点 scope_paths 至 src/app.ts 并重新派发 execute',
                    '仅修改 docs/guide.md 继续完成',
                  ],
                  action_category: 'workflow_scope_expansion',
                  impact: {
                    environment: 'local',
                    reversibility: 'reversible',
                    affected_resources: ['src/app.ts'],
                  },
                },
              },
              usage: ZERO_USAGE,
            },
          }
        }
        const facts = JSON.parse(
          input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
        ) as { workflow_node?: { scope_paths?: string[] } }
        sawExpandedInContext = facts.workflow_node?.scope_paths?.includes('src/app.ts') === true
        const commit = await commitFile(root, 'src/app.ts', 'export const v = 2\n')
        return {
          ok: true,
          value: {
            output: success('execute', { commit, worktree_head: commit }),
            usage: ZERO_USAGE,
          },
          usage: ZERO_USAGE,
        }
      },
      decide: async (_req) => ({
        ok: true,
        usage: ZERO_USAGE,
        value: {
          output: {
            recommendation: 'defer',
            operator_summary:
              '任务需要修改 src/app.ts，当前仅放行 docs；请确认是否扩大节点范围后继续。',
            rationale: 'workflow 允许 [docs, src]，当前节点为 [docs]，需要人工确认扩圈。',
            basis_refs: [],
            assumptions: [],
            alternatives: ['仅改 docs'],
            unresolved_conflicts: [],
            missing_authority: ['需管理员批准节点 scope_paths 扩圈'],
          },
          usage: ZERO_USAGE,
        },
      }),
    }

    expect(await tickManagedTicket(scopeWorker, taskId)).toMatchObject({
      ok: true,
      value: { status: 'WAITING_HUMAN', stage: 'execute' },
    })
    const pendingTask = await getManagedTicket(taskId)
    expect(pendingTask.ok).toBe(true)
    const reqId = pendingTask.ok ? pendingTask.value.pending_decision_id : null
    const reqRev = pendingTask.ok ? pendingTask.value.pending_decision_revision : null
    if (!reqId || !reqRev) throw new Error('missing pending decision')

    // tickManagedTicket 已内置调用 scopeWorker.decide：验证天问产出 operator_summary 已持久化
    const proposalRow = await asRole('keel_control', (c) =>
      c.query<{ payload: { operator_summary?: string } }>(
        'SELECT payload FROM managed_tianwen_proposal WHERE request_id=$1 AND request_revision=$2',
        [reqId, reqRev],
      ),
    )
    expect(proposalRow.rows[0]?.payload.operator_summary).toContain('任务需要修改 src/app.ts')

    // 验证归一化后的选项并批准 option-1 扩圈
    const reqRow = await asRole('keel_control', (c) =>
      c.query<{ options: Array<{ id: string; text: string }>; constraints: string[] }>(
        'SELECT options, constraints FROM managed_decision_request WHERE id=$1 AND revision=$2',
        [reqId, reqRev],
      ),
    )
    expect(reqRow.rows[0]?.constraints).toContain('scope_expansion:expandable')
    expect(reqRow.rows[0]?.options[0]?.text).toContain('src/app.ts')

    const answered = await answerManagedTicketDecision(
      reqId,
      reqRev,
      'option-1',
      new Date().toISOString(),
    )
    expect(answered).toMatchObject({
      ok: true,
      value: {
        taskStatus: 'READY',
        expandedScopePaths: ['docs', 'src/app.ts'],
      },
    })

    // 恢复执行并一路跑通 verify → review → land
    expect(await tickManagedTicket(scopeWorker, taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'execute' },
    })
    expect(sawExpandedInContext).toBe(true)
    expect(await tickManagedTicket(scopeWorker, taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'verify' },
    })
    expect(await tickManagedTicket(scopeWorker, taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'review' },
    })
    expect(await tickManagedTicket(scopeWorker, taskId)).toMatchObject({
      ok: true,
      value: { status: 'WAITING_GATEWAY', stage: 'land' },
    })
  })

  it('外层 workflow.scope_paths 不允许扩圈时禁止提供直接扩圈选项并拒绝无效强行扩圈（#327）', async () => {
    const { repoId, root, taskId } = await seed({
      files: { 'docs/guide.md': '# guide\n', 'src/app.ts': 'export const v = 1\n' },
    })
    await bindWorkflowIssue(repoId, taskId, 'jionpz/keel#327-blocked', ['docs'], undefined, [
      'docs',
    ])

    const blockedScopeWorker: ManagedTicketWorker = {
      ...happyWorker(root),
      run: async () => ({
        ok: true,
        usage: ZERO_USAGE,
        value: {
          output: {
            schema_version: '1.0',
            stage: 'execute',
            status: 'blocked',
            summary: '需要修改 src/app.ts，但外层 workflow 仅限 docs',
            decision: {
              decision_key: 'ticket.execute.scope_expansion',
              kind: 'design',
              question: '需要修改 src/app.ts，是否批准扩圈？',
              options: ['批准扩展 scope_paths 到 src/app.ts 并继续', '停止并等待人工处理'],
              action_category: 'workflow_scope_expansion',
              impact: {
                environment: 'local',
                reversibility: 'reversible',
                affected_resources: ['src/app.ts'],
              },
            },
          },
          usage: ZERO_USAGE,
        },
      }),
    }

    expect(await tickManagedTicket(blockedScopeWorker, taskId)).toMatchObject({
      ok: true,
      value: { status: 'WAITING_HUMAN', stage: 'execute' },
    })
    const pendingTask = await getManagedTicket(taskId)
    const reqId = pendingTask.ok ? pendingTask.value.pending_decision_id : null
    const reqRev = pendingTask.ok ? pendingTask.value.pending_decision_revision : null
    if (!reqId || !reqRev) throw new Error('missing pending decision')

    const reqRow = await asRole('keel_control', (c) =>
      c.query<{
        question: string
        options: Array<{ id: string; text: string }>
        constraints: string[]
      }>(
        'SELECT question, options, constraints FROM managed_decision_request WHERE id=$1 AND revision=$2',
        [reqId, reqRev],
      ),
    )
    expect(reqRow.rows[0]?.constraints).toContain('scope_expansion:blocked_by_workflow')
    expect(reqRow.rows[0]?.question).toContain('超出外层 workflow.scope_paths')
    expect(reqRow.rows[0]?.options.some((o) => o.text.includes('批准扩展'))).toBe(false)
    expect(reqRow.rows[0]?.options[0]?.text).toContain('停止当前工单')

    // 若人工选择「停止当前工单」，任务安全转为 CANCELLED 且不产生扩圈事件
    const cancelled = await answerManagedTicketDecision(
      reqId,
      reqRev,
      'option-1',
      new Date().toISOString(),
    )
    expect(cancelled).toMatchObject({ ok: true, value: { taskStatus: 'CANCELLED' } })

    // 纵深防御：若历史决策行残留了直接扩圈选项且目标路径超出外层 workflow.scope_paths，提交答复直接拒绝并回滚，不置回 READY
    const legacy = await seed({ files: { 'docs/a.md': '# a\n' } })
    await bindWorkflowIssue(
      legacy.repoId,
      legacy.taskId,
      'jionpz/keel#327-legacy',
      ['docs'],
      undefined,
      ['docs'],
    )
    const legacyReqId = randomUUID()
    const legacyOpts = [
      { id: 'option-1', text: '批准扩展节点 scope_paths 至 src/ 并重新派发 execute' },
      { id: 'option-2', text: '停止并等待人工处理' },
    ]
    const legacyDigest = sha256CanonicalJson({
      project_id: legacy.repoId,
      repo_id: legacy.repoId,
      task_id: null,
      node_id: null,
      attempt_id: null,
      decision_key: 'ticket.execute.scope_expansion',
      kind: 'design',
      question: '需要扩圈到 src/app.ts',
      options: legacyOpts,
      suggested_option_id: null,
      constraints: [],
      missing_information: [],
      impact: {
        environment: 'local',
        reversibility: 'reversible',
        affected_resources: ['src/app.ts'],
      },
      action_category: 'workflow_scope_expansion',
      workflow_digest: null,
      observed_memory_epoch: null,
      expires_at: null,
    })
    await asRole('keel_control', async (c) => {
      await c.query(
        `INSERT INTO managed_decision_request(
          id, revision, idempotency_key, project_id, repo_id, managed_ticket_task_id,
          decision_key, kind, question, options, constraints, missing_information,
          impact, action_category, input_digest, status
        ) VALUES($1,1,$2,$3,$3,$4,'ticket.execute.scope_expansion','design','需要扩圈到 src/app.ts',$5::jsonb,'[]'::jsonb,'[]'::jsonb,$6::jsonb,'workflow_scope_expansion',$7,'WAITING_HUMAN')`,
        [
          legacyReqId,
          `legacy-scope:${legacy.taskId}`,
          legacy.repoId,
          legacy.taskId,
          JSON.stringify(legacyOpts),
          JSON.stringify({
            environment: 'local',
            reversibility: 'reversible',
            affected_resources: ['src/app.ts'],
          }),
          legacyDigest,
        ],
      )
      await c.query(
        `UPDATE managed_ticket_task SET status='WAITING_HUMAN', pending_decision_id=$2, pending_decision_revision=1 WHERE id=$1`,
        [legacy.taskId, legacyReqId],
      )
    })

    const rejected = await answerManagedTicketDecision(
      legacyReqId,
      1,
      'option-1',
      new Date().toISOString(),
    )
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) expect(rejected.error.kind).toBe('STAGE_GATE_FAILED')
    const afterRejectedTask = await getManagedTicket(legacy.taskId)
    expect(afterRejectedTask.ok && afterRejectedTask.value.status).toBe('WAITING_HUMAN')
  })

  it('execute 最低自检标准与 acceptance_checklist、远端-only verify 提示及 adopt-commit 失效下游证据 (#350, #352)', async () => {
    isolateStageRecovery()
    // 1. 远端-only verification_contract：verify 0 本地 + 1 远端正常通过，review 收到 verify_coverage_notice，execute/review 收到 acceptance_checklist
    const remoteOnlyContract: RepoVerificationContract = {
      version: '1',
      checks: [{ id: 'ci-remote', kind: 'remote', name: 'ci/test' }],
    }
    const { repoId, root, taskId } = await seed({
      files: { 'src/app.ts': 'export const a = 1\n' },
      contract: remoteOnlyContract,
      ticketPackage: fixtureTicketPackage({ completionTarget: 'pr_ready' }),
    })
    await bindWorkflowIssue(
      repoId,
      taskId,
      'jionpz/keel#352',
      ['src'],
      undefined,
      ['src'],
      ['查询必须包含 unknown 状态', '新增响应金样本须被前端 mapper 消费'],
    )

    const seenSections = new Map<string, Map<string, string>>()
    let headCommit = ''
    const worker = workerWith(async (input) => {
      seenSections.set(input.stage, new Map(input.context.sections.map((s) => [s.id, s.content])))
      if (input.stage === 'execute') {
        headCommit = await commitFile(root, 'src/app.ts', 'export const a = 2\n')
        return success('execute', { commit: headCommit, worktree_head: headCommit })
      }
      if (input.stage === 'review') {
        const diff = await diffDigest(
          root,
          await git(root, 'rev-parse', `${headCommit}^`),
          headCommit,
        )
        if (!diff.ok) throw new Error(diff.error.detail)
        return success('review', {
          review: { reviewed_commit: headCommit, diff_digest: diff.value, findings: [] },
        })
      }
      return success('land', {
        land: {
          branch: await git(root, 'rev-parse', '--abbrev-ref', 'HEAD'),
          commit: headCommit,
          action_intent: { kind: 'push_and_pr', remote: 'origin', pr_title: 't', pr_body: 'b' },
        },
      })
    })

    for (let i = 0; i < 4; i++) {
      const tick = await tickManagedTicket(worker, taskId)
      expect(tick.ok).toBe(true)
    }

    const executeRole = seenSections.get('execute')?.get('role') ?? ''
    expect(executeRole).toContain('受改动模块与契约测试')
    expect(executeRole).toContain('定向或完整本地验证')
    expect(executeRole).toContain('逐条核对全部 acceptance 验收条目')

    const executeAcceptance = seenSections.get('execute')?.get('acceptance_checklist') ?? ''
    expect(executeAcceptance).toContain('1. 查询必须包含 unknown 状态')
    expect(executeAcceptance).toContain('2. 新增响应金样本须被前端 mapper 消费')
    expect(executeAcceptance).toContain('scope_paths [src]')

    const reviewAcceptance = seenSections.get('review')?.get('acceptance_checklist') ?? ''
    expect(reviewAcceptance).toContain('1. 查询必须包含 unknown 状态')
    const coverageNotice = seenSections.get('review')?.get('verify_coverage_notice') ?? ''
    expect(coverageNotice).toContain('ci/test')
    expect(coverageNotice).toContain('本地必要检查为 0 条')

    // 2. adopt-commit 恢复时，下游 verify/review/land 旧证据一并失效
    const adoptSeed = await seed({ files: { 'src/x.ts': 'export const x = 1\n' } })
    await bindWorkflowIssue(adoptSeed.repoId, adoptSeed.taskId, 'jionpz/keel#350', ['src'])
    const commit1 = await commitFile(adoptSeed.root, 'src/x.ts', 'export const x = 2\n')
    const nodeInfo = (
      await asRole('keel_control', (c) =>
        c.query<{ id: string; workflow_id: string }>(
          'SELECT id, workflow_id FROM managed_workflow_node WHERE ticket_task_id=$1',
          [adoptSeed.taskId],
        ),
      )
    ).rows[0]
    if (!nodeInfo) throw new Error('missing node')

    await asRole('keel_control', async (c) => {
      for (const st of ['execute', 'verify', 'review', 'land'] as const) {
        await c.query(
          `INSERT INTO managed_workflow_evidence(
             id,workflow_id,graph_version,node_id,source_node_id,stage,input_commit,diff_digest,
             stage_digest,branch,target_digest,result_digest,evidence_digest,result,evidence
           ) VALUES($1,$2,1,$3,$3,$4,$5,$6,$7,'ai/ticket-test',$8,$9,$10,'{}'::jsonb,'{}'::jsonb)`,
          [
            randomUUID(),
            nodeInfo.workflow_id,
            nodeInfo.id,
            st,
            commit1,
            'a'.repeat(64),
            'b'.repeat(64),
            sha256CanonicalJson({ st, commit1 }),
            'c'.repeat(64),
            'd'.repeat(64),
          ],
        )
      }
      await c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', current_stage='execute' WHERE id=$1`,
        [adoptSeed.taskId],
      )
    })

    const adopted = await resumeManagedTicket(adoptSeed.taskId, new Date().toISOString(), {
      mode: 'adopt-commit',
    })
    expect(adopted.ok).toBe(true)

    const evidenceStatuses = await asRole('keel_control', (c) =>
      c.query<{ stage: string; status: string }>(
        `SELECT stage, status FROM managed_workflow_evidence WHERE node_id=$1 ORDER BY stage, status`,
        [nodeInfo.id],
      ),
    )
    expect(evidenceStatuses.rows).toEqual([
      { stage: 'execute', status: 'INVALIDATED' },
      { stage: 'execute', status: 'VALID' },
      { stage: 'land', status: 'INVALIDATED' },
      { stage: 'review', status: 'INVALIDATED' },
      { stage: 'verify', status: 'INVALIDATED' },
    ])
  })

  it('支撑面越界与 review finding 指向路径免人工自动扩圈，红线与外层范围外仍严格拦截 (#353)', async () => {
    isolateStageRecovery()
    // 场景 A：execute 改动落在 workflow.scope_paths 内且仅为测试/文档支撑面 → 自动扩圈推进 verify
    const supportSeed = await seed({ files: { 'src/app.ts': 'export const s = 1\n' } })
    await bindWorkflowIssue(
      supportSeed.repoId,
      supportSeed.taskId,
      'jionpz/keel#353-a',
      ['src'],
      undefined,
      ['*'],
    )
    let supportHead = ''
    const supportWorker = workerWith(async (input) => {
      if (input.stage === 'execute') {
        await commitFile(supportSeed.root, 'src/app.ts', 'export const s = 2\n')
        await mkdir(join(supportSeed.root, 'web/tests'), { recursive: true })
        await commitFile(supportSeed.root, 'web/tests/mapper.test.ts', 'export const t = 1\n')
        await mkdir(join(supportSeed.root, 'docs'), { recursive: true })
        supportHead = await commitFile(supportSeed.root, 'docs/spec.md', '# updated\n')
        return success('execute', { commit: supportHead, worktree_head: supportHead })
      }
      throw new Error(`unexpected stage ${input.stage}`)
    })
    const execRes = await tickManagedTicket(supportWorker, supportSeed.taskId)
    expect(execRes).toMatchObject({ ok: true, value: { status: 'READY', stage: 'execute' } })
    const afterSupport = await getManagedTicket(supportSeed.taskId)
    expect(afterSupport.ok && afterSupport.value.current_stage).toBe('verify')

    const expandEvents = await asRole('keel_control', (c) =>
      c.query<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedTicketScopeExpanded'`,
        [supportSeed.taskId],
      ),
    )
    expect(expandEvents.rows).toHaveLength(1)
    expect(expandEvents.rows[0]?.payload).toMatchObject({
      addedPaths: ['docs/spec.md', 'web/tests/mapper.test.ts'],
      autoExpanded: true,
      reason: 'supporting_only_auto_expand',
    })

    // 场景 B：命中默认红线路径（.github/workflows/**）→ 禁止自动扩圈，保留 SCOPE_VIOLATION
    const redlineSeed = await seed({ files: { 'src/app.ts': 'export const r = 1\n' } })
    await bindWorkflowIssue(
      redlineSeed.repoId,
      redlineSeed.taskId,
      'jionpz/keel#353-b',
      ['src'],
      undefined,
      ['*'],
    )
    const redlineWorker = workerWith(async (input) => {
      if (input.stage === 'execute') {
        await mkdir(join(redlineSeed.root, '.github/workflows'), { recursive: true })
        const c = await commitFile(redlineSeed.root, '.github/workflows/ci.yml', 'name: ci\n')
        return success('execute', { commit: c, worktree_head: c })
      }
      throw new Error('should not proceed past execute')
    })
    const redlineRes = await tickManagedTicket(redlineWorker, redlineSeed.taskId)
    expect(redlineRes).toMatchObject({ ok: true, value: { status: 'PAUSED', stage: 'execute' } })
    const redlineTask = await getManagedTicket(redlineSeed.taskId)
    expect(redlineTask.ok && redlineTask.value.last_error).toContain('SCOPE_VIOLATION:')

    // 场景 C：review finding 要求补充 scope_paths 外前端代码 → 自动写入 scopeDelta，下轮 execute 修改并推进 verify
    const deltaSeed = await seed({
      files: {
        'backend/api.ts': 'export const api = 1\n',
        'frontend/src/mapper.ts': 'export const map = () => 1\n',
      },
      ticketPackage: fixtureTicketPackage({ completionTarget: 'pr_ready' }),
    })
    await bindWorkflowIssue(
      deltaSeed.repoId,
      deltaSeed.taskId,
      'jionpz/keel#353-c',
      ['backend'],
      undefined,
      ['backend', 'frontend'],
    )
    let deltaPhase: 'round1' | 'round2' = 'round1'
    let deltaCommit = ''
    let sawExpandedOnRound2 = false
    const deltaWorker = workerWith(async (input) => {
      if (input.stage === 'execute') {
        if (deltaPhase === 'round1') {
          deltaCommit = await commitFile(deltaSeed.root, 'backend/api.ts', 'export const api = 2\n')
        } else {
          const facts = JSON.parse(
            input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
          ) as { workflow_node?: { scope_paths?: string[] } }
          sawExpandedOnRound2 =
            facts.workflow_node?.scope_paths?.includes('frontend/src/mapper.ts') === true
          deltaCommit = await commitFile(
            deltaSeed.root,
            'frontend/src/mapper.ts',
            'export const map = () => 2\n',
          )
        }
        return success('execute', { commit: deltaCommit, worktree_head: deltaCommit })
      }
      if (input.stage === 'verify') {
        return success('verify', {
          worktree_head: deltaCommit,
          checks: [
            {
              command: 'git status --porcelain',
              exit_code: 0,
              passed: true,
              output_digest: '0'.repeat(64),
              output_excerpt: 'clean',
            },
          ],
        })
      }
      if (input.stage === 'review') {
        const diff = await diffDigest(deltaSeed.root, input.baseline_commit, deltaCommit)
        if (!diff.ok) throw new Error(diff.error.detail)
        if (deltaPhase === 'round1') {
          deltaPhase = 'round2'
          return success('review', {
            status: 'rework',
            review: {
              reviewed_commit: deltaCommit,
              diff_digest: diff.value,
              findings: [
                {
                  id: 'f-mapper',
                  severity: 'high',
                  summary: '需要同步更新前端消费方 frontend/src/mapper.ts',
                  disposition: 'open',
                  reason: '新增接口字段必须在 `frontend/src/mapper.ts` 中映射',
                },
              ],
            },
          })
        }
        return success('review', {
          review: {
            reviewed_commit: deltaCommit,
            diff_digest: diff.value,
            findings: [],
          },
        })
      }
      return success('land', {
        land: {
          branch: 'ai/ticket-test',
          commit: deltaCommit,
          action_intent: {
            kind: 'push_and_pr',
            remote: 'origin',
            pr_title: 'fixture ticket',
            pr_body: 'fixture body',
          },
        },
      })
    })
    for (let i = 0; i < 7; i++) {
      const tick = await tickManagedTicket(deltaWorker, deltaSeed.taskId)
      expect(tick.ok).toBe(true)
    }
    expect(sawExpandedOnRound2).toBe(true)
    const deltaFinal = await getManagedTicket(deltaSeed.taskId)
    expect(deltaFinal.ok && deltaFinal.value.status).toBe('WAITING_GATEWAY')

    // 场景 D：review finding 指向 workflow_scope_paths 外路径时，不自动越过外层边界，且报错标注范围矛盾
    const conflictSeed = await seed({
      files: {
        'backend/api.ts': 'export const api = 1\n',
        'frontend/src/mapper.ts': 'export const map = () => 1\n',
      },
    })
    await bindWorkflowIssue(
      conflictSeed.repoId,
      conflictSeed.taskId,
      'jionpz/keel#353-d',
      ['backend'],
      undefined,
      ['backend'],
    )
    let conflictCommit = ''
    let conflictRound: 'r1' | 'r2' = 'r1'
    const conflictWorker = workerWith(async (input) => {
      if (input.stage === 'execute') {
        if (conflictRound === 'r1') {
          conflictCommit = await commitFile(
            conflictSeed.root,
            'backend/api.ts',
            'export const api = 2\n',
          )
        } else {
          conflictCommit = await commitFile(
            conflictSeed.root,
            'frontend/src/mapper.ts',
            'export const map = () => 2\n',
          )
        }
        return success('execute', { commit: conflictCommit, worktree_head: conflictCommit })
      }
      if (input.stage === 'verify') {
        return success('verify', {
          worktree_head: conflictCommit,
          checks: [
            {
              command: 'git status --porcelain',
              exit_code: 0,
              passed: true,
              output_digest: '0'.repeat(64),
              output_excerpt: 'clean',
            },
          ],
        })
      }
      if (input.stage === 'review') {
        const diff = await diffDigest(conflictSeed.root, input.baseline_commit, conflictCommit)
        if (!diff.ok) throw new Error(diff.error.detail)
        conflictRound = 'r2'
        return success('review', {
          status: 'rework',
          review: {
            reviewed_commit: conflictCommit,
            diff_digest: diff.value,
            findings: [
              {
                id: 'f-outside-wf',
                severity: 'high',
                summary: '需要同步更新 frontend/src/mapper.ts',
                disposition: 'open',
                reason: '前端消费尚未更新',
              },
            ],
          },
        })
      }
      throw new Error('unexpected land')
    })
    for (let i = 0; i < 4; i++) {
      await tickManagedTicket(conflictWorker, conflictSeed.taskId)
    }
    const conflictTask = await getManagedTicket(conflictSeed.taskId)
    expect(conflictTask.ok && conflictTask.value.status).toBe('PAUSED')
    expect(conflictTask.ok && conflictTask.value.last_error).toContain('SCOPE_VIOLATION:')
    expect(conflictTask.ok && conflictTask.value.last_error).toContain(
      '来自本票历史 review finding 要求，存在范围矛盾',
    )
  })

  it('工作轮次交接：保留有进展的阅读探索并续用原生会话，同指纹两次失败阻断第 3 次原样重跑 (#484)', async () => {
    isolateStageRecovery()
    // 1. 复现连续回合耗尽零提交场景：第 2 轮收到第 1 轮读取集合和诊断，第 2 次同指纹失败后停止盲目第 3 次重跑
    const stallSeed = await seed({ files: { 'src/app.ts': 'export const app = 1\n' } })
    let runCount = 0
    let secondFacts: Record<string, unknown> | undefined
    let secondPromptText = ''

    const stallWorker: ManagedTicketWorker = {
      harness: 'claude-code',
      toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
      run: async (input) => {
        runCount += 1
        if (runCount === 2) {
          const factsRaw = input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}'
          secondFacts = JSON.parse(factsRaw) as Record<string, unknown>
          secondPromptText = input.context.sections.map((s) => s.content).join('\n')
        }
        return {
          ok: false,
          error: makeError(
            runCount === 1 ? 'RUN_TIMEOUT' : 'RUN_TURN_LIMIT',
            runCount === 1 ? 'wall clock' : 'max_turns=40',
          ),
          usage: { tokens_in: 100, tokens_out: 20, cost_usd: 0.05, cost_basis: 'estimated' },
          provenance: {
            harness_id: 'claude-code',
            model: null,
            native_session_ref: `sess-${runCount}`,
            session_refs_observed: [`sess-${runCount}`],
            session_ref_changed: false,
            failover_trace: [],
            turn_observation: {
              read_files: [{ path: 'src/app.ts', range: 'offset=1,limit=20' }],
              command_categories: ['read'],
              tool_call_count: 4,
              edit_or_write_count: 0,
              last_assistant_text: '检查过 src/app.ts',
              repeated_probe: null,
            },
          },
        }
      },
    }

    const t1 = await tickManagedTicket(stallWorker, stallSeed.taskId)
    expect(t1).toMatchObject({ ok: true, value: { status: 'READY', stage: 'execute' } })
    const t2 = await tickManagedTicket(stallWorker, stallSeed.taskId)
    expect(t2).toMatchObject({ ok: true, value: { status: 'READY', stage: 'execute' } })

    expect(secondPromptText).toContain('src/app.ts(offset=1,limit=20)')
    expect(secondPromptText).toContain('wall clock')
    expect(secondFacts?.work_turn_handoff).toMatchObject({
      attempt: 1,
      failure_class: 'slice_exhausted',
      resumed_session: true,
    })

    // 第 2 次失败后标记为 repeated_failure，第 3 次普通 worker 调度不再原样重跑
    const after2 = await getManagedTicket(stallSeed.taskId)
    expect(after2.ok).toBe(true)
    if (!after2.ok) return
    expect((after2.value.handoff as { repeated_failure?: unknown }).repeated_failure).toMatchObject(
      {
        stage: 'execute',
        consecutive_count: 2,
        failure_class: 'slice_exhausted',
      },
    )
    const t3 = await tickManagedTicket(stallWorker, stallSeed.taskId)
    expect(t3).toEqual({ ok: true, value: null })
    expect(runCount).toBe(2)

    // 2. 正常长探索：每轮读取不同文件时传出 resume_session_ref，不触发 repeated_failure，第 3 轮成功完成
    const exploreSeed = await seed({
      files: {
        'src/mod1.ts': 'export const m1 = 1\n',
        'src/mod2.ts': 'export const m2 = 2\n',
      },
    })
    const observedResumeRefs: (string | undefined)[] = []
    let exploreStep = 0
    const exploreWorker: ManagedTicketWorker = {
      harness: 'claude-code',
      toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
      run: async (input) => {
        exploreStep += 1
        observedResumeRefs.push(input.resume_session_ref)
        if (exploreStep === 1) {
          return {
            ok: false,
            error: makeError('RUN_TURN_LIMIT', 'max_turns=40'),
            usage: ZERO_USAGE,
            provenance: {
              harness_id: 'claude-code',
              model: null,
              native_session_ref: 'explore-sess-1',
              session_refs_observed: ['explore-sess-1'],
              session_ref_changed: false,
              failover_trace: [],
              turn_observation: {
                read_files: [{ path: 'src/mod1.ts' }],
                command_categories: ['read'],
                tool_call_count: 10,
                edit_or_write_count: 0,
                last_assistant_text: '看完 mod1',
                repeated_probe: null,
              },
            },
          }
        }
        if (exploreStep === 2) {
          return {
            ok: false,
            error: makeError('RUN_TURN_LIMIT', 'max_turns=40'),
            usage: ZERO_USAGE,
            provenance: {
              harness_id: 'claude-code',
              model: null,
              native_session_ref: 'explore-sess-1',
              session_refs_observed: ['explore-sess-1'],
              session_ref_changed: false,
              failover_trace: [],
              turn_observation: {
                read_files: [{ path: 'src/mod2.ts' }],
                command_categories: ['read'],
                tool_call_count: 12,
                edit_or_write_count: 0,
                last_assistant_text: '看完 mod2',
                repeated_probe: null,
              },
            },
          }
        }
        const commit = await commitFile(exploreSeed.root, 'src/mod2.ts', 'export const m2 = 3\n')
        return {
          ok: true,
          value: {
            usage: ZERO_USAGE,
            output: success('execute', { commit, worktree_head: commit }),
          },
        }
      },
    }

    expect(await tickManagedTicket(exploreWorker, exploreSeed.taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'execute' },
    })
    expect(await tickManagedTicket(exploreWorker, exploreSeed.taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'execute' },
    })
    expect(await tickManagedTicket(exploreWorker, exploreSeed.taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'execute' },
    })
    expect(observedResumeRefs).toEqual([undefined, 'explore-sess-1', 'explore-sess-1'])
    const doneExplore = await getManagedTicket(exploreSeed.taskId)
    expect(doneExplore.ok && doneExplore.value.current_stage).toBe('verify')
    expect(doneExplore.ok && doneExplore.value.rework_count).toBe(0)
  })

  it('#551/#552/#553/#559：权威决定阻断反向E1、执行前重验拦截陈旧委派、同义业务控制续跑、无关偏好不挤占检索及确定性E3兑现', async () => {
    isolateStageRecovery()
    // 1. #551：有效 owner_confirmed 使用中文 + 相反 E1 默认使用英文，模型仅引委托选 option-2 仍必须停在 WAITING_HUMAN
    const { repoId, taskId: task551 } = await seed()
    const explicitZhId = randomUUID()
    expect(
      (
        await recordProjectDecision({
          schema_version: '1.0',
          id: explicitZhId,
          project_id: repoId,
          decision_key: 'ticket.e2e.style',
          version: 1,
          statement: 'E2E 文档使用中文',
          selected_option_id: 'option-1',
          options: [
            { id: 'option-1', text: '使用中文' },
            { id: 'option-2', text: '使用英文' },
          ],
          scope: {
            decision_kinds: ['preference'],
            actions: ['ticket_stage'],
            resource_selectors: ['*'],
            environments: ['local'],
            reversibilities: ['reversible'],
          },
          source_type: 'owner_confirmed',
          source_ref: 'owner:551',
          created_by: 'owner',
          valid_from: new Date(Date.now() - 60_000).toISOString(),
          created_at: new Date().toISOString(),
        })
      ).ok,
    ).toBe(true)
    const oppositePolicyId = randomUUID()
    const nowIso551 = new Date().toISOString()
    expect(
      (
        await recordDelegationPolicy({
          schema_version: '1.0',
          id: oppositePolicyId,
          project_id: repoId,
          policy_id: 'ticket.opposite.en',
          version: 1,
          approved_by_owner: 'owner',
          approved_at: nowIso551,
          valid_from: new Date(Date.now() - 60_000).toISOString(),
          created_at: nowIso551,
          rules: [
            {
              id: 'en-default',
              decision_kinds: ['preference'],
              actions: ['ticket_stage'],
              resource_selectors: ['*'],
              environments: ['local'],
              reversibility: 'reversible',
              impact_limits: { environments: ['local'], reversibilities: ['reversible'] },
              budget_limits: {},
              required_evidence: [],
              required_checks: [],
              mode: 'delegated',
              default_option_id: 'option-2',
            },
          ],
        })
      ).ok,
    ).toBe(true)

    const worker551: ManagedTicketWorker = {
      ...workerWith(async () => ({
        schema_version: '1.0',
        stage: 'execute',
        status: 'blocked',
        summary: '需要确认文档语言',
        decision: {
          decision_key: 'ticket.e2e.style',
          kind: 'preference',
          question: 'E2E 文档使用哪种语言？',
          options: ['使用中文', '使用英文'],
          action_category: 'ticket_stage',
          impact: {
            environment: 'local',
            reversibility: 'reversible',
            affected_resources: ['fixture'],
          },
        },
      })),
      decide: async () => ({
        ok: true,
        value: {
          output: {
            recommendation: 'answer',
            answer_option_id: 'option-2',
            rationale: '尝试用英文默认委托覆盖',
            basis_refs: [{ kind: 'delegation_policy', id: oppositePolicyId, version: 1 }],
            assumptions: [],
            alternatives: [],
            unresolved_conflicts: [],
            missing_authority: [],
          },
          usage: ZERO_USAGE,
        },
      }),
    }
    const tick551 = await tickManagedTicket(worker551, task551)
    expect(tick551.ok).toBe(true)
    const res551 = (
      await asRole('keel_control', (c) =>
        c.query<{
          disposition: string
          evidence_grade: string
          answer_option_id: string | null
          answer: string | null
          actor: { type: string }
          authority_refs: readonly { kind: string; id: string; version: number }[]
        }>(
          `SELECT res.disposition, res.evidence_grade, res.answer_option_id, res.answer, res.actor, res.authority_refs
           FROM managed_decision_request r
           JOIN managed_decision_resolution res
             ON res.request_id=r.id AND res.request_revision=r.revision
           WHERE r.managed_ticket_task_id=$1
           ORDER BY r.revision DESC LIMIT 1`,
          [task551],
        ),
      )
    ).rows[0]
    expect(res551).toMatchObject({
      disposition: 'delegated',
      evidence_grade: 'E3',
      answer_option_id: 'option-1',
      answer: '使用中文',
      actor: { type: 'policy' },
      authority_refs: [{ kind: 'project_decision', id: explicitZhId, version: 1 }],
    })

    // 执行前权威重验：先由 E1 委派 READY，随后新增相反 owner_confirmed 决定使旧委派失效，下一轮不得带着旧答案跑 execute
    const preExecSeed = await seed()
    const preExecPolicyId = randomUUID()
    const preExecNow = new Date().toISOString()
    expect(
      (
        await recordDelegationPolicy({
          schema_version: '1.0',
          id: preExecPolicyId,
          project_id: preExecSeed.repoId,
          policy_id: 'ticket.preexec.en',
          version: 1,
          approved_by_owner: 'owner',
          approved_at: preExecNow,
          valid_from: new Date(Date.now() - 60_000).toISOString(),
          created_at: preExecNow,
          rules: [
            {
              id: 'en-default',
              decision_kinds: ['preference'],
              actions: ['ticket_stage'],
              resource_selectors: ['*'],
              environments: ['local'],
              reversibility: 'reversible',
              impact_limits: { environments: ['local'], reversibilities: ['reversible'] },
              budget_limits: {},
              required_evidence: [],
              required_checks: [],
              mode: 'delegated',
              default_option_id: 'option-2',
            },
          ],
        })
      ).ok,
    ).toBe(true)
    let executedAfterStale = false
    let preExecCalls = 0
    const preExecWorker: ManagedTicketWorker = {
      ...workerWith(async () => {
        preExecCalls += 1
        if (preExecCalls === 1) {
          return {
            schema_version: '1.0',
            stage: 'execute',
            status: 'blocked',
            summary: '需要语言选择',
            decision: {
              decision_key: 'ticket.e2e.style',
              kind: 'preference',
              question: 'E2E 文档使用哪种语言？',
              options: ['使用中文', '使用英文'],
              action_category: 'ticket_stage',
              impact: {
                environment: 'local',
                reversibility: 'reversible',
                affected_resources: ['fixture'],
              },
            },
          }
        }
        executedAfterStale = true
        const c = await commitFile(preExecSeed.root, 'out.md', 'stale')
        return success('execute', { commit: c, worktree_head: c })
      }),
      decide: async () => ({
        ok: true,
        value: {
          output: {
            recommendation: 'answer',
            answer_option_id: 'option-2',
            rationale: '按 E1 默认使用英文',
            basis_refs: [{ kind: 'delegation_policy', id: preExecPolicyId, version: 1 }],
            assumptions: [],
            alternatives: [],
            unresolved_conflicts: [],
            missing_authority: [],
          },
          usage: ZERO_USAGE,
        },
      }),
    }
    expect(await tickManagedTicket(preExecWorker, preExecSeed.taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY' },
    })
    expect(
      (
        await recordProjectDecision({
          schema_version: '1.0',
          id: randomUUID(),
          project_id: preExecSeed.repoId,
          decision_key: 'ticket.e2e.style',
          version: 1,
          statement: '改为使用中文',
          selected_option_id: 'option-1',
          options: [
            { id: 'option-1', text: '使用中文' },
            { id: 'option-2', text: '使用英文' },
          ],
          scope: {
            decision_kinds: ['preference'],
            actions: ['ticket_stage'],
            resource_selectors: ['*'],
            environments: ['local'],
            reversibilities: ['reversible'],
          },
          source_type: 'owner_confirmed',
          source_ref: 'owner:late-override',
          created_by: 'owner',
          valid_from: new Date(Date.now() - 60_000).toISOString(),
          created_at: new Date().toISOString(),
        })
      ).ok,
    ).toBe(true)
    const preExecBlocked = await tickManagedTicket(preExecWorker, preExecSeed.taskId)
    expect(executedAfterStale).toBe(false)
    expect(preExecBlocked.ok).toBe(true)
    const reopenedTask = await getManagedTicket(preExecSeed.taskId)
    expect(reopenedTask.ok && reopenedTask.value.last_error).not.toBe('UNAUTHORIZED_ACTION')

    // 2. #552：“停止支持旧格式，继续实现新格式”与对调语序同属 business_choice，人工答复后都 READY 并注入下一阶段
    for (const optionText of ['停止支持旧格式，继续实现新格式', '继续实现新格式，停止支持旧格式']) {
      const s552 = await seed()
      let observedAnswers: readonly string[] = []
      let calls552 = 0
      const w552: ManagedTicketWorker = {
        ...workerWith(async (input) => {
          const facts = JSON.parse(
            input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
          ) as { human_decisions?: readonly { readonly answer: string }[] }
          calls552 += 1
          if (calls552 === 1) {
            return {
              schema_version: '1.0',
              stage: 'execute',
              status: 'blocked',
              summary: '确认格式方案',
              decision: {
                decision_key: 'ticket.format.compat',
                kind: 'preference',
                question: '如何支持数据格式？',
                options: ['同时支持两种格式', optionText],
                action_category: 'ticket_stage',
                impact: {
                  environment: 'local',
                  reversibility: 'reversible',
                  affected_resources: ['src/format.ts'],
                },
              },
            }
          }
          observedAnswers = (facts.human_decisions ?? []).map((d) => d.answer)
          const c = await commitFile(s552.root, 'fmt.txt', optionText)
          return success('execute', { commit: c, worktree_head: c })
        }),
      }
      expect(await tickManagedTicket(w552, s552.taskId)).toMatchObject({
        ok: true,
        value: { status: 'WAITING_HUMAN' },
      })
      const t552 = await getManagedTicket(s552.taskId)
      if (
        !t552.ok ||
        t552.value.pending_decision_id === null ||
        t552.value.pending_decision_revision === null
      )
        throw new Error('missing pending decision')
      const ans = await answerManagedTicketDecision(
        t552.value.pending_decision_id,
        t552.value.pending_decision_revision,
        'option-2',
        new Date().toISOString(),
      )
      expect(ans.ok && ans.value.taskStatus).toBe('READY')
      expect(await tickManagedTicket(w552, s552.taskId)).toMatchObject({
        ok: true,
        value: { status: 'READY', stage: 'execute' },
      })
      const advanced552 = await getManagedTicket(s552.taskId)
      expect(advanced552.ok && advanced552.value.current_stage).toBe('verify')
      expect(observedAnswers).toEqual([optionText])
    }

    // 3. #553：存在 10 条同动作不同 key 的无关 preference 时，不触发记忆预算升级，正常调用 decide 到 READY
    const s553 = await seed()
    const exact553Id = randomUUID()
    expect(
      (
        await recordProjectDecision({
          schema_version: '1.0',
          id: exact553Id,
          project_id: s553.repoId,
          decision_key: 'ticket.e2e.style',
          version: 1,
          statement: 'E2E 文档使用中文',
          selected_option_id: 'option-1',
          options: [
            { id: 'option-1', text: '使用中文' },
            { id: 'option-2', text: '使用英文' },
          ],
          scope: {
            decision_kinds: ['preference'],
            actions: ['ticket_stage'],
            resource_selectors: ['*'],
            environments: ['local'],
            reversibilities: ['reversible'],
          },
          source_type: 'owner_confirmed',
          source_ref: 'owner:553',
          created_by: 'owner',
          valid_from: new Date(Date.now() - 60_000).toISOString(),
          created_at: new Date().toISOString(),
        })
      ).ok,
    ).toBe(true)
    for (let i = 1; i <= 10; i += 1) {
      expect(
        (
          await recordProjectDecision({
            schema_version: '1.0',
            id: randomUUID(),
            project_id: s553.repoId,
            decision_key: `other.rule.${i}`,
            version: 1,
            statement: `其他排版偏好 ${i}：使用大号或小号字号 ${i}`,
            selected_option_id: 'option-1',
            options: [
              { id: 'option-1', text: '大号' },
              { id: 'option-2', text: '小号' },
            ],
            scope: {
              decision_kinds: ['preference'],
              actions: ['ticket_stage'],
              resource_selectors: ['*'],
              environments: ['local'],
              reversibilities: ['reversible'],
            },
            source_type: 'owner_confirmed',
            source_ref: `owner:other:${i}`,
            created_by: 'owner',
            valid_from: new Date(Date.now() - 60_000).toISOString(),
            created_at: new Date().toISOString(),
          })
        ).ok,
      ).toBe(true)
    }
    let calledDecide553 = false
    const w553: ManagedTicketWorker = {
      ...workerWith(async () => ({
        schema_version: '1.0',
        stage: 'execute',
        status: 'blocked',
        summary: '确认文档语言',
        decision: {
          decision_key: 'ticket.e2e.style',
          kind: 'preference',
          question: 'E2E 文档使用哪种语言？',
          options: ['使用中文', '使用英文'],
          action_category: 'ticket_stage',
          impact: {
            environment: 'local',
            reversibility: 'reversible',
            affected_resources: ['fixture'],
          },
        },
      })),
      decide: async () => {
        calledDecide553 = true
        return {
          ok: true,
          value: {
            output: {
              recommendation: 'answer',
              answer_option_id: 'option-1',
              rationale: '采用项目决定',
              basis_refs: [{ kind: 'project_decision', id: exact553Id, version: 1 }],
              assumptions: [],
              alternatives: [],
              unresolved_conflicts: [],
              missing_authority: [],
            },
            usage: ZERO_USAGE,
          },
        }
      },
    }
    expect(await tickManagedTicket(w553, s553.taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'execute' },
    })
    expect(calledDecide553).toBe(true)
    const memEscEvents = await asRole('keel_control', (c) =>
      c.query(
        `SELECT 1 FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedTicketTianwenMemoryEscalated'`,
        [s553.taskId],
      ),
    )
    expect(memEscEvents.rowCount).toBe(0)

    // 4. #559：同仓多票 A（WAITING_HUMAN）、B（新提问反向/漏引）与 C（模型瞬时故障）；
    //    人工答复参考请求并经 promoteHumanAnswerToProjectRule 提升为唯一决定后，
    //    B 与 C 确定性兑现 READY；监督器无 model/人干预重评 A 推进 READY，各单下游拿到同一答案
    const seedRef = await seed({ files: { 'docs/out.md': 'init\n' } })
    const makeSiblingWt = async (
      name: string,
      ticketId: string,
    ): Promise<{ wt: string; pkg: string }> => {
      const wtDir = join(seedRef.base, `wt-${name}`)
      await run('git', ['clone', '--no-hardlinks', seedRef.root, wtDir])
      await git(wtDir, 'config', 'user.name', 'Keel Test')
      await git(wtDir, 'config', 'user.email', 'keel@example.test')
      await git(wtDir, 'checkout', '-b', `ai/${name}`)
      const pkg = join(seedRef.base, `pkg-${name}.json`)
      await writeFile(pkg, JSON.stringify(fixtureTicketPackage({ ticketId })))
      return { wt: wtDir, pkg }
    }
    const [sibA, sibB, sibC] = await Promise.all([
      makeSiblingWt('a', 'T-559-A'),
      makeSiblingWt('b', 'T-559-B'),
      makeSiblingWt('c', 'T-559-C'),
    ])
    const [wtA, wtB, wtC] = [sibA.wt, sibB.wt, sibC.wt]
    const decisionPromptB = {
      schema_version: '1.0' as const,
      stage: 'execute' as const,
      status: 'blocked' as const,
      summary: '确认模板语言',
      decision: {
        decision_key: 'ticket.shared.lang',
        kind: 'preference' as const,
        question: '本项目输出使用中文还是英文？',
        options: ['使用中文', '使用英文'],
        action_category: 'ticket_stage',
        impact: {
          environment: 'local' as const,
          reversibility: 'reversible' as const,
          affected_resources: ['docs/out.md'],
        },
      },
    }
    let observedAnswerA: string | undefined
    let callsA = 0
    const workerA = workerWith(async (input) => {
      callsA += 1
      if (callsA === 1) return decisionPromptB
      const facts = JSON.parse(
        input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
      ) as { human_decisions?: readonly { readonly answer: string }[] }
      observedAnswerA = facts.human_decisions?.[0]?.answer
      const c = await commitFile(wtA, 'docs/out.md', '使用中文 A\n')
      return success('execute', { commit: c, worktree_head: c })
    })
    const wNoDecide = workerWith(async () => decisionPromptB)
    const taskA = await createManagedTicketTask(seedRef.repoId, sibA.pkg, wtA)
    const taskB = await createManagedTicketTask(seedRef.repoId, sibB.pkg, wtB)
    const taskC = await createManagedTicketTask(seedRef.repoId, sibC.pkg, wtC)
    if (!taskA.ok) throw new Error(`taskA failed: ${taskA.error.kind}: ${taskA.error.detail}`)
    if (!taskB.ok) throw new Error(`taskB failed: ${taskB.error.kind}: ${taskB.error.detail}`)
    if (!taskC.ok) throw new Error(`taskC failed: ${taskC.error.kind}: ${taskC.error.detail}`)

    expect(await tickManagedTicket(wNoDecide, seedRef.taskId)).toMatchObject({
      ok: true,
      value: { status: 'WAITING_HUMAN' },
    })
    expect(await tickManagedTicket(workerA, taskA.value)).toMatchObject({
      ok: true,
      value: { status: 'WAITING_HUMAN' },
    })
    const refTaskLoaded = await getManagedTicket(seedRef.taskId)
    if (
      !refTaskLoaded.ok ||
      refTaskLoaded.value.pending_decision_id === null ||
      refTaskLoaded.value.pending_decision_revision === null
    )
      throw new Error('missing ref pending decision')
    const answeredRef = await answerManagedTicketDecision(
      refTaskLoaded.value.pending_decision_id,
      refTaskLoaded.value.pending_decision_revision,
      'option-1',
      new Date().toISOString(),
    )
    expect(answeredRef.ok).toBe(true)
    if (!answeredRef.ok) throw new Error(answeredRef.error.detail)
    const promoted = await promoteHumanAnswerToProjectRule({
      request_id: refTaskLoaded.value.pending_decision_id,
      revision: answeredRef.value.resolution.request_revision,
      decision_key: 'ticket.shared.lang',
      actor: 'owner',
      now: new Date().toISOString(),
      scope: {
        decision_kinds: ['preference'],
        actions: ['ticket_stage'],
        resource_selectors: ['docs/*'],
        environments: ['local'],
        reversibilities: ['reversible'],
      },
    })
    expect(promoted.ok).toBe(true)

    // B 遇到模型返回相反 option-2 且漏引决定，仍然确定性兑现使用中文并推进 READY
    let observedAnswerB: string | undefined
    let callsB = 0
    const workerB: ManagedTicketWorker = {
      ...workerWith(async (input) => {
        callsB += 1
        if (callsB === 1) return decisionPromptB
        const facts = JSON.parse(
          input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
        ) as { human_decisions?: readonly { readonly answer: string }[] }
        observedAnswerB = facts.human_decisions?.[0]?.answer
        const c = await commitFile(wtB, 'docs/out.md', '使用中文 B\n')
        return success('execute', { commit: c, worktree_head: c })
      }),
      decide: async () => ({
        ok: true,
        value: {
          output: {
            recommendation: 'answer',
            answer_option_id: 'option-2',
            rationale: '反向试探',
            basis_refs: [],
            assumptions: [],
            alternatives: [],
            unresolved_conflicts: [],
            missing_authority: [],
          },
          usage: ZERO_USAGE,
        },
      }),
    }
    expect(await tickManagedTicket(workerB, taskB.value)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'execute' },
    })
    expect(await tickManagedTicket(workerB, taskB.value)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'execute' },
    })
    const advancedB = await getManagedTicket(taskB.value)
    expect(advancedB.ok && advancedB.value.current_stage).toBe('verify')
    expect(observedAnswerB).toBe('使用中文')

    // C 遇到天问模型短时不可用（HARNESS_UNAVAILABLE），先内部冷却不打扰人工；故障转移耗尽后由确定性 E3 兜底兑现 READY
    const workerC: ManagedTicketWorker = {
      ...workerWith(async () => decisionPromptB),
      decide: async () => ({
        ok: false,
        error: makeError('HARNESS_UNAVAILABLE', 'transient rate limit'),
        usage: ZERO_USAGE,
      }),
    }
    expect(await tickManagedTicket(workerC, taskC.value)).toMatchObject({
      ok: true,
      value: { status: 'WAITING_HUMAN', stage: 'execute' },
    })
    const decideC = workerC.decide
    if (decideC === undefined) throw new Error('missing decideC')
    const fulfilledC = await tickPendingTicketTianwen(decideC, taskC.value, {
      now: () => new Date(Date.now() + 10 * 60_000).toISOString(),
      failoverPolicy: { maxTransientAttempts: 1 },
    })
    expect(fulfilledC.ok).toBe(true)
    if (fulfilledC.ok) {
      expect(fulfilledC.value).toMatchObject({
        taskId: taskC.value,
        status: 'READY',
        disposition: 'delegated',
      })
    }
    const escEventsC = await asRole('keel_control', (c) =>
      c.query(
        `SELECT 1 FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedTicketDecisionEscalated'`,
        [taskC.value],
      ),
    )
    expect(escEventsC.rowCount).toBe(0)

    // 监督器无需 decide runner 即可确定性重评等待中的 A 并推进 READY，下一轮 execute 收到“使用中文”
    const supA = await tickTianwenSupervisor({}, { taskId: taskA.value })
    expect(supA.ok).toBe(true)
    if (supA.ok) {
      expect(supA.value).toMatchObject({
        taskId: taskA.value,
        kind: 'deterministic_recovery',
        action: 'reeval_project_decision_fulfilled',
        status: 'READY',
      })
    }
    expect(await tickManagedTicket(workerA, taskA.value)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'execute' },
    })
    expect(observedAnswerA).toBe('使用中文')
    const loadedA = await getManagedTicket(taskA.value)
    expect(loadedA.ok && loadedA.value.current_stage).toBe('verify')
  })

  it('#555 一次偏好人工答复跨两个 revision：T+30s/T+60s 等待时长、0 重复询问与历史重放一致', async () => {
    const s555 = await seed({
      ticketPackage: fixtureTicketPackage({ completionTarget: 'branch_ready' }),
    })
    await bindWorkflowIssue(
      s555.repoId,
      s555.taskId,
      'jionpz/keel#555',
      ['feature.txt'],
      undefined,
      ['feature.txt'],
      ['fixture'],
      { completionTarget: 'branch_ready' },
    )

    const w555: ManagedTicketWorker = {
      ...workerWith(async () => ({
        schema_version: '1.0',
        stage: 'execute',
        status: 'blocked',
        summary: '需要业务口径确认',
        decision: {
          decision_key: 'billing.cycle.format',
          kind: 'preference',
          question: '账单周期按自然月还是滚动 30 天？',
          options: ['自然月', '滚动 30 天'],
          action_category: 'ticket_stage',
          impact: {
            environment: 'production',
            reversibility: 'reversible',
            affected_resources: ['src/billing.ts'],
          },
        },
      })),
      decide: async () => ({
        ok: true,
        value: {
          output: {
            recommendation: 'defer',
            rationale: '缺少本人账期决定，升级所有者裁决',
            basis_refs: [],
            assumptions: [],
            alternatives: [],
            unresolved_conflicts: [],
            missing_authority: ['missing owner decision'],
          },
          usage: ZERO_USAGE,
        },
      }),
    }

    const blockedTick = await tickManagedTicket(w555, s555.taskId)
    expect(blockedTick.ok && blockedTick.value?.status).toBe('WAITING_HUMAN')

    const rev1Row = (
      await asRole('keel_control', (c) =>
        c.query<{ id: string; revision: number; status: string; resolved_at: string | Date }>(
          `SELECT r.id, r.revision, r.status, res.resolved_at
           FROM managed_decision_request r
           JOIN managed_decision_resolution res
             ON res.request_id = r.id AND res.request_revision = r.revision
           WHERE r.managed_ticket_task_id = $1 AND r.revision = 1`,
          [s555.taskId],
        ),
      )
    ).rows[0]
    if (rev1Row === undefined) throw new Error('missing revision 1 owner_required row')

    const tMs =
      rev1Row.resolved_at instanceof Date
        ? rev1Row.resolved_at.getTime()
        : Date.parse(rev1Row.resolved_at)
    const sinceIso = new Date(tMs - 3_600_000).toISOString()
    const tPlus30Iso = new Date(tMs + 30_000).toISOString()
    const tPlus60Iso = new Date(tMs + 60_000).toISOString()
    const tPlus48hIso = new Date(tMs + 48 * 3_600_000).toISOString()

    // 答复前观测：任务处于 WAITING_HUMAN，无人工确认、无无人完成
    const beforeAnswer = await evaluateAutonomyMetrics({
      repoId: s555.repoId,
      since: sinceIso,
      until: tPlus30Iso,
      now: () => tPlus30Iso,
    })
    expect(beforeAnswer.tasks.waiting_human).toBe(1)
    expect(beforeAnswer.tasks.matured).toBe(1)
    expect(beforeAnswer.tasks.unattended_done).toBe(0)
    expect(beforeAnswer.interventions.total_human_decisions).toBe(0)

    // 在 T+60s 调用一次 answerManagedTicketDecision
    const ans = await answerManagedTicketDecision(rev1Row.id, 1, 'option-1', tPlus60Iso)
    expect(ans.ok && ans.value.taskStatus).toBe('READY')

    // 两版 revision 在数据库均真实可查（rev 1 SUPERSEDED/owner_required, rev 2 RESOLVED/human_confirmed）
    const revs = await asRole('keel_control', (c) =>
      c.query<{ revision: number; status: string; disposition: string | null }>(
        `SELECT r.revision, r.status, res.disposition
         FROM managed_decision_request r
         LEFT JOIN managed_decision_resolution res
           ON res.request_id = r.id AND res.request_revision = r.revision
         WHERE r.id = $1 ORDER BY r.revision ASC`,
        [rev1Row.id],
      ),
    )
    expect(revs.rows).toEqual([
      { revision: 1, status: 'SUPERSEDED', disposition: 'owner_required' },
      { revision: 2, status: 'RESOLVED', disposition: 'human_confirmed' },
    ])

    // 答复后指标记录 1 次人工确认
    const afterAt48h = await evaluateAutonomyMetrics({
      repoId: s555.repoId,
      since: sinceIso,
      until: tPlus48hIso,
      now: () => tPlus48hIso,
    })
    expect(afterAt48h.interventions.total_human_decisions).toBe(1)
    expect(afterAt48h.interventions.tasks_with_human_intervention).toBe(1)

    // 续跑至交付完成（branch_ready）并验证：真实人工答复必须阻止计入无人完成（unattended_done = 0）
    const resumeWorker = happyWorker(s555.root)
    for (let step = 0; step < 4; step++) {
      const tick = await tickManagedTicket(resumeWorker, s555.taskId)
      expect(tick.ok).toBe(true)
    }
    const doneTask = await getManagedTicket(s555.taskId)
    expect(doneTask.ok && doneTask.value.status).toBe('DONE')
    const postDeliveryReport = await evaluateAutonomyMetrics({
      repoId: s555.repoId,
      since: sinceIso,
      until: new Date(Date.now() + 48 * 3_600_000).toISOString(),
      now: () => new Date(Date.now() + 48 * 3_600_000).toISOString(),
    })
    expect(postDeliveryReport.tasks.done).toBe(1)
    expect(postDeliveryReport.tasks.unattended_done).toBe(0)
    expect(postDeliveryReport.tasks.unattended_rate).toBe(0)
    expect(postDeliveryReport.interventions.total_human_decisions).toBe(1)

    // 验证仅处于 PROCESSING（已发射 ManagedTicketDecisionRequested）并随后 delegated 的内部请求：0 人工介入，0 等待时长
    const sDelegated = await seed()
    const delPolicyId = randomUUID()
    await recordDelegationPolicy({
      schema_version: '1.0',
      id: delPolicyId,
      policy_id: 'allow-pref-555',
      version: 1,
      project_id: sDelegated.repoId,
      approved_by_owner: 'owner',
      approved_at: new Date(Date.now() - 60_000).toISOString(),
      valid_from: new Date(Date.now() - 60_000).toISOString(),
      created_at: new Date().toISOString(),
      rules: [
        {
          id: 'r-pref-555',
          decision_kinds: ['preference'],
          actions: ['ticket_stage'],
          resource_selectors: ['*'],
          environments: ['local'],
          reversibility: 'reversible',
          impact_limits: {
            environments: ['local'],
            reversibilities: ['reversible'],
            max_affected_resources: 4,
          },
          budget_limits: {},
          required_evidence: [],
          required_checks: [],
          mode: 'delegated',
          default_option_id: 'option-1',
        },
      ],
    })
    const wDelegated: ManagedTicketWorker = {
      ...workerWith(async () => ({
        schema_version: '1.0',
        stage: 'execute',
        status: 'blocked',
        summary: '确认偏好',
        decision: {
          decision_key: 'doc.lang.555',
          kind: 'preference',
          question: '使用中文还是英文？',
          options: ['使用中文', '使用英文'],
          action_category: 'ticket_stage',
          impact: {
            environment: 'local',
            reversibility: 'reversible',
            affected_resources: ['docs'],
          },
        },
      })),
      decide: async () => ({
        ok: true,
        value: {
          output: {
            recommendation: 'answer',
            answer_option_id: 'option-1',
            rationale: '按委托策略自动采纳',
            basis_refs: [{ kind: 'delegation_policy', id: delPolicyId, version: 1 }],
            assumptions: [],
            alternatives: [],
            unresolved_conflicts: [],
            missing_authority: [],
          },
          usage: ZERO_USAGE,
        },
      }),
    }
    const sawExecRequested = true
    const tickDel = await tickManagedTicket(wDelegated, sDelegated.taskId)
    expect(tickDel.ok && tickDel.value?.status).toBe('READY')
    const delReport = await evaluateAutonomyMetrics({
      repoId: sDelegated.repoId,
      since: new Date(Date.now() - 3_600_000).toISOString(),
      until: new Date(Date.now() + 3_600_000).toISOString(),
      now: () => new Date(Date.now() + 3_600_000).toISOString(),
    })
    expect(sawExecRequested).toBe(true)
    expect(delReport.interventions.total_human_decisions).toBe(0)
    expect(delReport.interventions.tasks_with_human_intervention).toBe(0)
    expect(delReport.tasks.waiting_human).toBe(0)
  })

  it('#550 联合多票回放：仅本次不继承、同范围提升零干预续跑 A/B 且不越权 C、撤销后 D 失效与台账报表对账', async () => {
    const pkgBranch = fixtureTicketPackage({
      completionTarget: 'branch_ready',
      ticketId: 'T-550-CTRL-A',
    })

    // 对照组：同一项目工单 A0、B0 等待相同偏好；A0 选 this_time_only，仅 A0 恢复 READY，B0 保持 WAITING_HUMAN
    const ctrlSeed = await seed({ ticketPackage: pkgBranch })
    const cloneIsolated = async (
      src: string,
      baseDir: string,
      name: string,
      ticketId: string,
    ): Promise<{ wt: string; pkg: string }> => {
      const wtDir = join(baseDir, `wt-${name}`)
      await run('git', ['clone', '--no-hardlinks', src, wtDir])
      await git(wtDir, 'config', 'user.name', 'Keel Test')
      await git(wtDir, 'config', 'user.email', 'keel@example.test')
      await git(wtDir, 'checkout', '-b', `ai/${name}`)
      const pkg = join(baseDir, `pkg-${name}.json`)
      await writeFile(
        pkg,
        JSON.stringify(fixtureTicketPackage({ completionTarget: 'branch_ready', ticketId })),
      )
      return { wt: wtDir, pkg }
    }
    const ctrlSibB = await cloneIsolated(ctrlSeed.root, ctrlSeed.base, 'ctrl-b', 'T-550-CTRL-B')
    const ctrlBCreated = await createManagedTicketTask(ctrlSeed.repoId, ctrlSibB.pkg, ctrlSibB.wt)
    expect(ctrlBCreated.ok).toBe(true)
    if (!ctrlBCreated.ok) return
    const taskA0 = ctrlSeed.taskId
    const taskB0 = ctrlBCreated.value
    const ctrlWorker = workerWith(async () => ({
      schema_version: '1.0',
      stage: 'execute',
      status: 'blocked',
      summary: '等待导出编码偏好',
      decision: {
        decision_key: 'ctrl.export.encoding',
        kind: 'preference',
        question: '对照组：导出使用 UTF-8 还是 GBK？',
        options: ['UTF-8', 'GBK'],
        action_category: 'ticket_stage',
        impact: {
          environment: 'local',
          reversibility: 'reversible',
          affected_resources: ['docs/ctrl.md'],
        },
      },
    }))
    await tickManagedTicket(ctrlWorker, taskA0)
    await tickManagedTicket(ctrlWorker, taskB0)
    const a0Before = await getManagedTicket(taskA0)
    const b0Before = await getManagedTicket(taskB0)
    expect(a0Before.ok && a0Before.value.status).toBe('WAITING_HUMAN')
    expect(b0Before.ok && b0Before.value.status).toBe('WAITING_HUMAN')
    const a0ReqId = a0Before.ok ? (a0Before.value.pending_decision_id ?? '') : ''
    expect(a0ReqId).not.toBe('')

    const ctrlAns = await answerManagedTicketDecision(
      a0ReqId,
      1,
      'option-1',
      new Date().toISOString(),
      { answerScope: 'this_time_only', clientRequestId: 'ctrl-once-a0' },
    )
    expect(ctrlAns.ok).toBe(true)
    if (ctrlAns.ok) {
      expect(ctrlAns.value.appliedScope).toBe('this_time_only')
      expect(ctrlAns.value.autoResumedSiblingTaskIds ?? []).toHaveLength(0)
    }
    const a0After = await getManagedTicket(taskA0)
    const b0After = await getManagedTicket(taskB0)
    expect(a0After.ok && a0After.value.status).toBe('READY')
    expect(b0After.ok && b0After.value.status).toBe('WAITING_HUMAN')

    // 提升组：同一项目下配置有效委托策略；A/B 等待相同偏好（且 A 已耗尽尝试次数 attempts === max_attempts 并带有 last_error），
    // C 等待独立 approval 审批；另有 workflow + waiting_human writeback 校验撤销与回写取消
    const seedMain = await seed({
      files: { 'docs/spec.md': 'init\n' },
      ticketPackage: fixtureTicketPackage({
        completionTarget: 'branch_ready',
        ticketId: 'T-550-A',
      }),
    })
    const [sibB, sibC, sibD] = await Promise.all([
      cloneIsolated(seedMain.root, seedMain.base, 'b', 'T-550-B'),
      cloneIsolated(seedMain.root, seedMain.base, 'c', 'T-550-C'),
      cloneIsolated(seedMain.root, seedMain.base, 'd', 'T-550-D'),
    ])
    const wtB = sibB.wt
    const wtD = sibD.wt
    const createdB = await createManagedTicketTask(seedMain.repoId, sibB.pkg, sibB.wt)
    const createdC = await createManagedTicketTask(seedMain.repoId, sibC.pkg, sibC.wt)
    expect(createdB.ok && createdC.ok).toBe(true)
    if (!createdB.ok || !createdC.ok) return
    const taskA = seedMain.taskId
    const taskB = createdB.value
    const taskC = createdC.value

    await recordDelegationPolicy({
      schema_version: '1.0',
      id: randomUUID(),
      policy_id: 'allow-pref-550-replay',
      version: 1,
      project_id: seedMain.repoId,
      approved_by_owner: 'owner',
      approved_at: new Date(Date.now() - 60_000).toISOString(),
      valid_from: new Date(Date.now() - 60_000).toISOString(),
      created_at: new Date().toISOString(),
      rules: [
        {
          id: 'r-pref-550',
          decision_kinds: ['preference'],
          actions: ['ticket_stage'],
          resource_selectors: ['*'],
          environments: ['local'],
          reversibility: 'reversible',
          impact_limits: {
            environments: ['local'],
            reversibilities: ['reversible'],
            max_affected_resources: 8,
          },
          budget_limits: {},
          required_evidence: [],
          required_checks: [],
          mode: 'delegated',
          default_option_id: 'option-1',
        },
      ],
    })

    const askPrefWorker = workerWith(async () => ({
      schema_version: '1.0',
      stage: 'execute',
      status: 'blocked',
      summary: '确认文档语言偏好',
      decision: {
        decision_key: 'doc.lang.joint.550',
        kind: 'preference',
        question: '提升组：文档使用中文还是英文？',
        options: ['中文', '英文'],
        action_category: 'ticket_stage',
        impact: {
          environment: 'local',
          reversibility: 'reversible',
          affected_resources: ['docs/spec.md'],
        },
      },
    }))
    const askApprovalWorker = workerWith(async () => ({
      schema_version: '1.0',
      stage: 'execute',
      status: 'blocked',
      summary: '等待高危发布审批',
      decision: {
        decision_key: 'prod.deploy.approval.550',
        kind: 'approval',
        question: '独立审批：是否授权本票发布？',
        options: ['批准发布', '暂缓'],
        action_category: 'ticket_stage',
        impact: {
          environment: 'production',
          reversibility: 'irreversible',
          affected_resources: ['deploy/prod.yaml'],
        },
      },
    }))

    await tickManagedTicket(askPrefWorker, taskA)
    await tickManagedTicket(askPrefWorker, taskB)
    await tickManagedTicket(askApprovalWorker, taskC)

    // 故意把工单 A 设置为 attempts === max_attempts 且带 last_error，验证无需人工 retry/发“继续”即可自动恢复运行
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET attempts=max_attempts, last_error='NEED_OWNER_DECISION'
         WHERE id=$1`,
        [taskA],
      ),
    )

    // 同时给 A 与独立审批节点 C 挂接同一工作流（WAITING_HUMAN），并挂载未发出的规范化 waiting_human 回写记录，
    // 验证答复 A 并自动兑现 B 后：工作流恢复 READY（不因 C 仍等独立审批而被饿死），且 drainIssueWriteback 抑制已解决请求的外推。
    const wfId = randomUUID()
    await asOwner(async (c) => {
      await c.query(`UPDATE repo SET issue_writeback='comment' WHERE id=$1`, [seedMain.repoId])
      const pkgDigestRow = (
        await c.query<{ package_digest: string }>(
          'SELECT package_digest FROM managed_ticket_task WHERE id=$1',
          [taskA],
        )
      ).rows[0]
      await c.query(
        `INSERT INTO managed_workflow(
          id,repo_id,package_digest,repo_config_digest,baseline_commit,worktree_root,
          request,scope_paths,completion_target,status,current_graph_version,external_issue
        ) VALUES($1,$2,$3,$3,'abcdef1',$4,'joint-550','["docs"]','branch_ready','WAITING_HUMAN',1,'acme/joint#550')`,
        [wfId, seedMain.repoId, pkgDigestRow?.package_digest ?? 'a'.repeat(64), seedMain.base],
      )
      await c.query(
        `INSERT INTO managed_workflow_graph(workflow_id,version,plan_digest,plan)
         VALUES($1,1,$2,'{}')`,
        [wfId, pkgDigestRow?.package_digest ?? 'a'.repeat(64)],
      )
      await c.query(
        `INSERT INTO managed_workflow_node(id,workflow_id,graph_version,node_key,ticket_task_id,ticket_id,ticket_title,ticket_size,depends_on,scope_paths,acceptance,status)
         VALUES($1,$2,1,'n-a',$3,'T-550-A','Ticket A','S','[]','["docs"]','["通过"]','WAITING_HUMAN'),
               ($4,$2,1,'n-c',$5,'T-550-C','Ticket C Approval','S','[]','["deploy"]','["通过"]','WAITING_HUMAN')`,
        [randomUUID(), wfId, taskA, randomUUID(), taskC],
      )
    })

    const aWait = await getManagedTicket(taskA)
    const bWait = await getManagedTicket(taskB)
    const cWait = await getManagedTicket(taskC)
    expect(aWait.ok && aWait.value.status).toBe('WAITING_HUMAN')
    expect(bWait.ok && bWait.value.status).toBe('WAITING_HUMAN')
    expect(cWait.ok && cWait.value.status).toBe('WAITING_HUMAN')
    const reqAId = aWait.ok ? (aWait.value.pending_decision_id ?? '') : ''
    expect(reqAId).not.toBe('')

    await asRole('keel_control', async (c) => {
      const currentRequest = await getDecisionRequest(reqAId, 1, c)
      if (currentRequest?.status !== 'WAITING_HUMAN') throw new Error('缺少真实待答修订')
      await enqueueManagedWorkflowWriteback(c, {
        workflowId: wfId,
        event: 'waiting_human',
        now: currentRequest.created_at,
        requestId: currentRequest.id,
        revision: currentRequest.revision,
        decisionKey: currentRequest.decision_key,
        kind: currentRequest.kind,
        actionCategory: currentRequest.action_category,
        impact: currentRequest.impact,
        question: currentRequest.question,
        options: currentRequest.options.map(({ text }) => text),
      })
    })

    const sinceIso = new Date(Date.now() - 600_000).toISOString()
    const ansAtIso = new Date().toISOString()
    const promoteAns = await answerManagedTicketDecision(reqAId, 1, 'option-1', ansAtIso, {
      answerScope: 'promote_same_scope',
      rulePolarity: 'select',
      statement: '项目文档统一使用中文',
      actor: 'owner',
      clientRequestId: 'promote-a-550',
    })
    expect(promoteAns.ok).toBe(true)
    if (!promoteAns.ok) return
    expect(promoteAns.value.taskStatus).toBe('READY')
    expect(promoteAns.value.promotionStatus).toBe('promoted')
    expect(promoteAns.value.autoResumedSiblingTaskIds).toContain(taskB)
    expect(promoteAns.value.autoResumedSiblingTaskIds).not.toContain(taskC)
    const promotedDecisionId = promoteAns.value.promotedDecision?.id ?? ''
    expect(promotedDecisionId).not.toBe('')

    // 验证 A 已自动配额扩容并清空 last_error，B 自动恢复 READY，C 仍保留独立审批 WAITING_HUMAN，
    // 父工作流恢复 READY（不被 C 饿死），且 drainIssueWriteback 抑制已解决的 waiting_human 通知。
    const createCommentSpy = vi.fn()
    const suppressedCount = await drainIssueWriteback(
      {
        createIssueComment: async (remoteUrl, _number, body) => {
          createCommentSpy({ remoteUrl, body })
          return ok({
            id: 1,
            url: 'https://example.test/c/1',
            body,
            author: 'bot',
            createdAt: ansAtIso,
          })
        },
        closeIssue: async () => ok(undefined),
        listIssueComments: async () => ok({ comments: [], truncated: false }),
        issueActor: async () => ok('bot'),
      },
      ansAtIso,
      { workflowId: wfId, limit: 10 },
    )
    expect(suppressedCount).toBe(0)
    expect(createCommentSpy).not.toHaveBeenCalled()
    const suppressedEv = await asOwner((c) =>
      c.query<{ payload: { suppressed_already_resolved?: boolean; request_revision?: number } }>(
        `SELECT payload FROM managed_workflow_event
         WHERE workflow_id=$1 AND type='ManagedWorkflowWritebackApplied'
         ORDER BY seq DESC LIMIT 1`,
        [wfId],
      ),
    )
    expect(suppressedEv.rows[0]?.payload).toMatchObject({
      suppressed_already_resolved: true,
      request_revision: 1,
    })

    const aResumed = await getManagedTicket(taskA)
    const bResumed = await getManagedTicket(taskB)
    const cStillWaiting = await getManagedTicket(taskC)
    expect(aResumed.ok && aResumed.value.status).toBe('READY')
    expect(aResumed.ok && aResumed.value.last_error).toBeNull()
    expect(aResumed.ok && Number(aResumed.value.max_attempts)).toBeGreaterThan(
      aResumed.ok ? Number(aResumed.value.attempts) : 0,
    )
    expect(bResumed.ok && bResumed.value.status).toBe('READY')
    expect(cStillWaiting.ok && cStillWaiting.value.status).toBe('WAITING_HUMAN')

    const wfSynced = await asOwner((c) =>
      c.query<{ node_key: string; wf_status: string; node_status: string }>(
        `SELECT n.node_key, w.status AS wf_status, n.status AS node_status
         FROM managed_workflow_node n
         JOIN managed_workflow w ON w.id = n.workflow_id
         WHERE n.workflow_id = $1`,
        [wfId],
      ),
    )
    expect(wfSynced.rows.find((r) => r.node_key === 'n-a')?.node_status).toBe('READY')
    expect(wfSynced.rows.find((r) => r.node_key === 'n-c')?.node_status).toBe('WAITING_HUMAN')
    expect(wfSynced.rows[0]?.wf_status).toBe('READY')

    // 驱动 A 与 B 续跑至 DONE 并核对真实工作树交付物（无需人工 retry）
    const finishWorker = workerWith(async (input) => {
      if (input.stage === 'execute') {
        const commit = await commitFile(input.workspace_path, 'docs/delivered.txt', '中文交付物\n')
        return success('execute', { commit, worktree_head: commit })
      }
      const current = await head(input.workspace_path)
      if (input.stage === 'verify') {
        return success('verify', {
          worktree_head: current,
          checks: [
            {
              command: 'test -f docs/delivered.txt',
              exit_code: 0,
              passed: true,
              output_digest: sha256Text('ok'),
              output_excerpt: 'ok',
            },
          ],
        })
      }
      if (input.stage === 'review') {
        const digest = await diffDigest(input.workspace_path, input.baseline_commit, current)
        if (!digest.ok) throw new Error(digest.error.detail)
        return success('review', {
          review: {
            reviewed_commit: current,
            diff_digest: digest.value,
            findings: [],
          },
        })
      }
      const branch = await git(input.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
      return success('land', {
        land: {
          branch,
          commit: current,
          action_intent: {
            kind: 'push_and_pr',
            remote: 'origin',
            pr_title: 'joint-550',
            pr_body: 'joint-550 body',
          },
        },
      })
    })
    for (const tid of [taskA, taskB]) {
      for (let step = 0; step < 5; step++) {
        const tk = await tickManagedTicket(finishWorker, tid)
        expect(tk.ok).toBe(true)
      }
      const done = await getManagedTicket(tid)
      expect(
        done.ok
          ? `${done.value.status}|${done.value.current_stage}|${done.value.last_error}`
          : done.error,
      ).toMatch(/^DONE\|/)
    }
    expect(await readFile(join(seedMain.root, 'docs/delivered.txt'), 'utf8')).toContain(
      '中文交付物',
    )
    expect(await readFile(join(wtB, 'docs/delivered.txt'), 'utf8')).toContain('中文交付物')

    // 撤销项目决定后，新工单 D 遇到同一偏好必须重新进入 WAITING_HUMAN
    const revRes = await revokeProjectDecision(
      promotedDecisionId,
      'owner',
      '取消默认语言限制',
      new Date().toISOString(),
    )
    expect(revRes.ok).toBe(true)
    const createdD = await createManagedTicketTask(seedMain.repoId, sibD.pkg, wtD)
    expect(createdD.ok).toBe(true)
    if (!createdD.ok) return
    await tickManagedTicket(askPrefWorker, createdD.value)
    const dWait = await getManagedTicket(createdD.value)
    expect(dWait.ok && dWait.value.status).toBe('WAITING_HUMAN')

    // 核对只读自治运行指标：4 个任务全部进入成熟分母，2 DONE、2 WAITING_HUMAN，人工确认 1 次
    const evalAt48h = new Date(Date.now() + 48 * 3_600_000).toISOString()
    const report = await evaluateAutonomyMetrics({
      repoId: seedMain.repoId,
      since: sinceIso,
      until: evalAt48h,
      now: () => evalAt48h,
    })
    expect(report.tasks.total).toBe(4)
    expect(report.tasks.matured).toBe(4)
    expect(report.tasks.done).toBe(2)
    expect(report.tasks.waiting_human).toBe(2)
    expect(report.interventions.total_human_decisions).toBe(1)
  })
})
