import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { auditStopRuleConsumers } from '../../scripts/audit-stop-rule-consumers.js'
import { STOP_RULE_PRODUCERS } from '../../scripts/stop-rule-producers.js'

const CHECK_FILE = 'src/control/managed/check-rework.ts'
const SQL_FILES = [
  [
    'migrations/1000000000050_widen-slice-attempt-checks.sql',
    'managed_ticket_task_max_attempts_check',
  ],
  [
    'migrations/1000000000051_widen-workflow-node-ticket-size.sql',
    'managed_workflow_node_ticket_size_check',
  ],
] as const

const PERMIT_CHECK_MIGRATION = 'migrations/1000000000015_required-checks.sql'
const CHECK_STORE_SOURCE = 'src/control/managed/check-store.ts'
const CHECK_AUTHORIZATION_SOURCE = 'src/control/managed/action-authorization.ts'
const CHECK_SOURCES = [
  PERMIT_CHECK_MIGRATION,
  CHECK_STORE_SOURCE,
  CHECK_AUTHORIZATION_SOURCE,
  'src/control/managed/check-rework.ts',
  'src/control/managed/supervisor-deterministic.ts',
  'src/control/managed/liveness-policy.ts',
] as const

it('#589 从实际执行入口反查同一已登记函数，新 PAUSED 分支仍必须报漏', () => {
  const original = readFileSync(CHECK_FILE, 'utf8')
  const files = (content: string) => new Map([[CHECK_FILE, content]])
  const baseline = auditStopRuleConsumers(files(original))
  expect(baseline.consumers).toContainEqual(
    expect.objectContaining({
      rule_id: 'SR-010',
      consumer_id: `${CHECK_FILE}#recoverFailedPrChecks`,
      line: expect.any(Number),
      evidence: 'unobserved',
    }),
  )
  const signal = 'status:PAUSED'
  const mapped = baseline.branches.find(
    (branch) =>
      branch.consumer_id === `${CHECK_FILE}#recoverFailedPrChecks` && branch.signal === signal,
  )
  expect(mapped).toMatchObject({ disposition: 'mapped', evidence: 'unobserved' })
  expect(baseline.unregistered).not.toContainEqual(
    expect.objectContaining({ branch_id: mapped?.branch_id }),
  )

  const pivot = '  const explicitCiLimit = options.ciReworkLimit'
  expect(original).toContain(pivot)
  const inserted = original.replace(
    pivot,
    `  // return {status:'BLOCKED'} 仅注释，不能成为证据
  if (options.taskId === 'injected-ablation-probe') {
    return ok({ taskId: options.taskId, status: 'PAUSED', stage: 'land' })
  }
${pivot}`,
  )
  const mutated = auditStopRuleConsumers(files(inserted))
  expect(mutated.mapped).toBe(baseline.mapped)
  expect(mutated.unregistered.length).toBe(baseline.unregistered.length + 1)
  expect(mutated.unregistered).toContainEqual(
    expect.objectContaining({
      consumer_id: `${CHECK_FILE}#recoverFailedPrChecks`,
      catalogue_rules: ['SR-010'],
      signal,
      disposition: 'unknown',
      reason: 'no_branch_registration',
      evidence: 'unobserved',
    }),
  )
  expect(mutated.unregistered).not.toContainEqual(
    expect.objectContaining({ signal: 'status:BLOCKED' }),
  )

  // 换行或注释不应使已有定位失效；新增未登记函数必须被找到。
  const other = auditStopRuleConsumers(
    files(`// 文件头\n${original}\nfunction notRegistered() { return {status: 'PAUSED'} }\n`),
  )
  expect(other.branches.find((branch) => branch.branch_id === mapped?.branch_id)?.disposition).toBe(
    'mapped',
  )
  expect(other.unregistered).toContainEqual(
    expect.objectContaining({ consumer_id: `${CHECK_FILE}#notRegistered`, signal }),
  )
})

it('#589 完全重复的守卫和停止语句不自动共享一份登记', () => {
  const file = 'src/control/managed/synthetic.ts'
  const stmt = "if (x < 0) return { status:'PAUSED' }"
  const input = (body: string) => new Map([[file, `function f(x) { ${body} }`]])
  const original = auditStopRuleConsumers(input(stmt), [], [])
  const branch = original.branches[0]
  if (!branch) throw new Error('missing synthetic branch')
  const registration = {
    branch_id: branch.branch_id,
    disposition: 'mapped',
    rationale: '合成样本',
  } as const
  const duplicated = auditStopRuleConsumers(input(`${stmt}\n${stmt}`), [], [registration])
  expect(duplicated.mapped).toBe(0)
  expect(duplicated.unregistered).toHaveLength(2)
  expect(duplicated.unregistered.every(({ reason }) => reason === 'ambiguous_site')).toBe(true)
  const removed = auditStopRuleConsumers(input(''), [], [registration])
  expect(removed.stale_registrations).toEqual([registration])
})

it('#589 当前的约束定义定位到 0050/0051 Up，不算已在 PostgreSQL 观测；读投影单独排除', () => {
  const history = new Map(SQL_FILES.map(([file]) => [file, readFileSync(file, 'utf8')]))
  const readonlyFile = 'src/control/managed/autonomy-evaluation-audit.ts'
  const report = auditStopRuleConsumers(
    new Map([...history, [readonlyFile, readFileSync(readonlyFile, 'utf8')]]),
  )
  for (const [file, symbol] of SQL_FILES) {
    expect(report.branches).toContainEqual(
      expect.objectContaining({
        consumer_id: `${file}#${symbol}`,
        signal: 'sql:check_constraint',
        disposition: 'mapped',
        evidence: 'unobserved',
      }),
    )
    expect(
      report.branches.filter((branch) => branch.consumer_id === `${file}#${symbol}`),
    ).toHaveLength(1)
  }
  expect(report.exempt).toBe(2)
  expect(
    report.branches
      .filter((branch) => branch.disposition === 'exempt')
      .every((branch) => branch.evidence === 'not_applicable'),
  ).toBe(true)
})

it('#589 实际暂停调用与合并查询进入分支清单；同 SQL 消费函数改选窗不继承登记', () => {
  const store = 'src/control/managed/action-store.ts'
  const merge = 'src/control/managed/merge-controller.ts'
  const sql = readFileSync(merge, 'utf8')
  const files = new Map([
    [store, readFileSync(store, 'utf8')],
    [merge, sql],
  ])
  const baseline = auditStopRuleConsumers(files)
  const pause = baseline.branches.find(
    (branch) =>
      branch.consumer_id === `${store}#settleActionFailure` &&
      branch.signal === 'call:pause_gateway_task',
  )
  const ready = baseline.branches.find(
    (branch) =>
      branch.consumer_id === `${merge}#listReadyMergeCandidates` &&
      branch.signal === 'sql:ready_merge_window',
  )
  expect(pause?.disposition).toBe('mapped')
  expect(ready?.disposition).toBe('mapped')
  files.set(
    merge,
    sql.replace('AND t.pending_decision_id IS NULL', 'AND t.pending_decision_id IS NOT NULL'),
  )
  const mutated = auditStopRuleConsumers(files)
  expect(mutated.stale_registrations).toContainEqual(
    expect.objectContaining({ branch_id: ready?.branch_id }),
  )
  expect(mutated.unregistered).toContainEqual(
    expect.objectContaining({
      consumer_id: `${merge}#listReadyMergeCandidates`,
      signal: 'sql:ready_merge_window',
    }),
  )
})

it('#589 分支静态分类、责任和唤醒证据不会写成运行通过；歧义仍 pending', () => {
  const file = 'src/control/managed/synthetic.ts'
  const source = "function f(reason) { if (reason) return { status:'PAUSED' } }"
  const files = new Map([[file, source]])
  const branch = auditStopRuleConsumers(files, [], [], []).branches[0]
  if (!branch) throw new Error('missing synthetic branch')
  const approved = {
    branch_ids: [branch.branch_id],
    classification: 'soft',
    owner_ticket: 594,
    rule_id: 'BASE-SYNTHETIC',
    rationale: '仅测试数据，条件触发等待。',
    wake: { kind: 'linked', detail: '合成消费者匹配解除条件。' },
    confidence: 'static_traced',
    source_refs: [`${file}:1`],
  } as const
  const result = auditStopRuleConsumers(files, [], [], [approved])
  expect(result.branches[0]).toMatchObject({
    assessment: { classification: 'soft', owner_ticket: 594, confidence: 'static_traced' },
    disposition: 'mapped',
    evidence: 'unobserved',
  })
  const unknownWake = auditStopRuleConsumers(
    files,
    [],
    [],
    [{ ...approved, wake: { kind: 'unknown', detail: '尚未查到唤醒' } }],
  )
  expect(unknownWake.unregistered[0]).toMatchObject({
    assessment: { classification: 'pending', candidate_kind: 'soft' },
    reason: 'review_pending',
    evidence: 'unobserved',
  })
  expect(unknownWake.classification_counts).toMatchObject({ soft: 0, pending: 1 })
  const conflicting = auditStopRuleConsumers(
    files,
    [],
    [],
    [approved, { ...approved, classification: 'hard' }],
  )
  expect(conflicting.unregistered[0]).toMatchObject({
    reason: 'ambiguous_review',
    assessment: { classification: 'pending' },
  })
  expect(auditStopRuleConsumers(new Map(), [], [], [approved]).stale_reviews).toEqual([
    branch.branch_id,
  ])
})

it('#589 适配器与根 cooldown 回执不是独立门；非字面缺口仍为 pending', () => {
  const paths = [
    'src/cli/service.ts',
    'src/execution/adapters/claude-code.ts',
    'src/execution/adapters/codex.ts',
    'src/execution/adapters/pi.ts',
    'src/control/managed/workflow-root-verification.ts',
    'src/control/managed/head-drift.ts',
  ]
  const report = auditStopRuleConsumers(
    new Map(paths.map((file) => [file, readFileSync(file, 'utf8')])),
  )
  const receipts = report.branches.filter((b) =>
    paths.slice(0, 4).includes(b.consumer_id.split('#')[0] ?? ''),
  )
  expect(receipts).toHaveLength(5)
  expect(
    receipts.every((b) => b.assessment.classification === 'result' && b.evidence === 'unobserved'),
  ).toBe(true)
  expect(report.branches).toContainEqual(
    expect.objectContaining({
      assessment: expect.objectContaining({
        rule_id: 'BASE-ROOT-COOLDOWN',
        classification: 'result',
      }),
      evidence: 'unobserved',
    }),
  )
  expect(report.manual_pending).not.toContainEqual(
    expect.objectContaining({
      id: 'root-diagnosis-no-durable-cooldown',
    }),
  )
  expect(report.manual_pending).not.toContainEqual(
    expect.objectContaining({
      id: 'head-drift-cooldown-no-reobserve',
    }),
  )
})

it('#589 同一 WAITING_HUMAN 不混计内部租约、问人登记和投影回执', () => {
  const paths = [
    'src/control/managed/tianwen-supervisor.ts',
    'src/control/managed/decision-store.ts',
    'src/control/managed/supervisor-human-reeval.ts',
  ]
  const report = auditStopRuleConsumers(
    new Map(paths.map((file) => [file, readFileSync(file, 'utf8')])),
  )
  expect(report.branches).toContainEqual(
    expect.objectContaining({
      consumer_id: expect.stringContaining('decision-store.ts#'),
      assessment: expect.objectContaining({
        rule_id: 'BASE-DECISION-OUTREACH',
        classification: 'soft',
        wake: expect.objectContaining({ kind: 'linked' }),
      }),
      evidence: 'unobserved',
    }),
  )
  expect(report.branches).toContainEqual(
    expect.objectContaining({
      consumer_id: expect.stringContaining('supervisor-human-reeval.ts#'),
      assessment: expect.objectContaining({
        rule_id: 'BASE-DECISION-OUTREACH',
        classification: 'result',
      }),
      evidence: 'unobserved',
    }),
  )
  expect(report.branches).toContainEqual(
    expect.objectContaining({
      consumer_id: expect.stringContaining('tianwen-supervisor.ts#'),
      assessment: expect.objectContaining({
        rule_id: 'BASE-SUPERVISOR-CLAIM',
        classification: 'result',
        wake: expect.objectContaining({ kind: 'not_applicable' }),
      }),
      evidence: 'unobserved',
    }),
  )
  expect(report.manual_pending).not.toContainEqual(
    expect.objectContaining({
      id: 'supervisor-preparation-returned-error',
    }),
  )
})

it('#589 separates named CHECK clauses from adjacent FKs, comments and quoted text', () => {
  const file = 'migrations/1000000999999_audit-fixture.sql'
  const original = String.raw`-- Up Migration
DO $block$
BEGIN
-- Down Migration
  RAISE NOTICE 'ADD CONSTRAINT fake_inside_body CHECK (false)';
END
$block$;
/* outer /* nested */ ADD CONSTRAINT fake_inside_comment CHECK (false) */
ALTER TABLE audit_fixture
  ADD CONSTRAINT "first""check" CHECK (coalesce(v, 'a  b)') NOT IN ($q$q);$q$, e'\')')),
  ADD CONSTRAINT another_fk FOREIGN KEY (id) REFERENCES ref(id),
  ADD CONSTRAINT second_check CHECK ((id > 0) AND length(note) < 9);
-- Down Migration
ALTER TABLE audit_fixture ADD CONSTRAINT fake_down CHECK (true);
`
  const audit = (content: string) => auditStopRuleConsumers(new Map([[file, content]]), [], [], [])
  const [first, second, ...unexpected] = audit(original).branches
  expect(unexpected).toEqual([])
  expect(first?.consumer_id).toBe(`${file}#first"check`)
  expect(first?.anchor).toContain("'a  b)'")
  expect(first?.anchor).not.toContain('another_fk')
  expect(second?.consumer_id).toBe(`${file}#second_check`)
  expect(second?.anchor).toBe('CHECK ((id > 0) AND length(note) < 9)')
  const onlySecondChanges = audit(original.replace('length(note) < 9', 'length(note) < 8')).branches
  expect(onlySecondChanges[0]?.branch_id).toBe(first?.branch_id)
  expect(onlySecondChanges[1]?.branch_id).not.toBe(second?.branch_id)
  expect(audit(original.replace('a  b)', 'a b)')).branches[0]?.branch_id).not.toBe(first?.branch_id)
})

it('#589 sees all ten separate CHECK contracts in the existing compound Up ALTERs', () => {
  const files = [
    'migrations/1000000000019_authorization-lifecycle.sql',
    'migrations/1000000000023_repo-commit-policy.sql',
    'migrations/1000000000037_merge-commit-templates.sql',
  ]
  const report = auditStopRuleConsumers(
    new Map(files.map((file) => [file, readFileSync(file, 'utf8')])),
  )
  const known = report.branches.map((anchor) => anchor.consumer_id.split('#')[1]).sort()
  expect(known).toEqual(
    [
      'managed_action_intent_decision_shape',
      'managed_execution_permit_budget_shape',
      'managed_execution_permit_decision_shape',
      'repo_commit_author_valid',
      'repo_commit_check_valid',
      'repo_commit_scopes_valid',
      'repo_commit_template_valid',
      'repo_commit_types_valid',
      'repo_merge_commit_body_template_valid',
      'repo_merge_commit_title_template_valid',
    ].sort(),
  )
  const replacements = report.review_source.sql_split_replacements
  expect(replacements).toHaveLength(4)
  expect(replacements.flatMap(({ new_branch_ids }) => new_branch_ids).sort()).toEqual(
    report.branches.map(({ branch_id }) => branch_id).sort(),
  )
  expect(report.branches.every((anchor) => anchor.evidence === 'unobserved')).toBe(true)
})

it('#592 只把当前到期选窗归为软等待，到期边界变化必须重新核对', () => {
  const file = 'src/control/managed/action-store.ts'
  const sql = readFileSync(file, 'utf8')
  const findWindow = (source: string) =>
    auditStopRuleConsumers(new Map([[file, source]])).branches.filter(
      ({ consumer_id, signal }) =>
        consumer_id === `${file}#listUncertainActions` && signal === 'sql:uncertain_window',
    )
  expect(findWindow(sql)).toEqual([
    expect.objectContaining({
      disposition: 'mapped',
      evidence: 'unobserved',
      assessment: expect.objectContaining({
        classification: 'soft',
        rule_id: 'BASE-OUTBOX-01',
        owner_ticket: 592,
        wake: expect.objectContaining({ kind: 'linked' }),
      }),
    }),
  ])
  const due = "status='UNCERTAIN' AND (next_attempt_at IS NULL OR next_attempt_at <= $1)"
  expect(sql).toContain(due)
  expect(findWindow(sql.replace(due, due.replace('<=', '<')))).toEqual([
    expect.objectContaining({
      disposition: 'unknown',
      evidence: 'unobserved',
      assessment: expect.objectContaining({ classification: 'pending' }),
    }),
  ])
})

// 此用例对真实源码做三次完整扫描；给并行 CI 的负载波动留出余量，不改变断言。
it('#589 治理生产者守卫独立绑定；同一降级的状态转移和落库不是两条规则', () => {
  const redline = 'src/shared/redline-policy.ts'
  const merge = 'src/control/managed/merge-controller.ts'
  const gateway = 'src/control/managed/action-gateway.ts'
  const provider = 'src/fact/github-provider.ts'
  const files = new Map(
    [
      redline,
      merge,
      gateway,
      provider,
      'src/control/managed/ticket-store.ts',
      'src/control/managed/runtime-upgrade-executor.ts',
      'migrations/1000000000023_repo-commit-policy.sql',
      ...CHECK_SOURCES,
      ...STOP_RULE_PRODUCERS.flatMap(({ guards }) => guards.map(({ file }) => file)),
    ].map((file) => [file, readFileSync(file, 'utf8')]),
  )
  const baseline = auditStopRuleConsumers(files)
  expect(baseline.invalid_producers).toEqual([])
  const producerIds = baseline.producers
    .map(({ producer_id }) => producer_id)
    .filter((id) => id.startsWith('GOV-'))
  expect(producerIds).toEqual([
    'GOV-PROTECTED-PATH',
    'GOV-MAX-AUTOMERGE-FILES',
    'GOV-INDEPENDENT-REVIEW',
    'GOV-ELEVATED-CAPABILITY',
    'GOV-ELEVATED-EVIDENCE',
    'GOV-COMMIT-TEMPLATE-REPAIR',
  ])
  expect(
    baseline.producers.find(({ producer_id }) => producer_id === 'PROVIDER-REDIRECT-AUTHORITY'),
  ).toMatchObject({
    classification: 'hard',
    owner_ticket: 591,
    binding: 'matched',
    evidence: 'unobserved',
  })
  expect(baseline.manual_pending.some(({ id }) => id === 'provider-origin-and-bound-write')).toBe(
    false,
  )
  const ids = baseline.producers
    .filter(({ producer_id }) => producer_id.startsWith('GOV-'))
    .flatMap(({ bindings }) => bindings.map(({ guard_id }) => guard_id))
  expect(new Set(ids).size).toBe(ids.length)
  const bindingSets = baseline.producers.map(({ bindings }) =>
    JSON.stringify(bindings.map(({ guard_id }) => guard_id).sort()),
  )
  expect(new Set(bindingSets).size).toBe(bindingSets.length)
  for (const producer of baseline.producers) {
    expect(producer).toMatchObject({ binding: 'matched', evidence: 'unobserved' })
    for (const { argv } of producer.fixtures) {
      expect(argv.slice(0, 8)).toEqual([
        'pnpm',
        'run',
        'check:isolated',
        '--',
        'pnpm',
        'exec',
        'vitest',
        'run',
      ])
      const [, , , , , , , , fixtureFile, filterFlag, selector] = argv
      expect(filterFlag).toBe('-t')
      if (!fixtureFile || !selector) throw new Error('缺少隔离夹具入口')
      expect(readFileSync(fixtureFile, 'utf8')).toContain(selector)
    }
  }
  const receiptRows = baseline.branches.filter(
    ({ assessment }) => assessment.rule_id === 'BASE-MERGE-GOVERNANCE-RECEIPT',
  )
  expect(receiptRows.map(({ signal }) => signal).sort()).toEqual([
    'sql:WAITING_HUMAN',
    'transition:WAITING_HUMAN',
  ])
  for (const row of receiptRows) {
    expect(row).toMatchObject({
      assessment: { classification: 'result', producer_ids: producerIds },
      evidence: 'unobserved',
    })
  }

  const original = files.get(redline)
  if (original === undefined) throw new Error('缺少红线来源')
  const pivot = 'if (matchedFiles.length > 0) {'
  expect(original).toContain(pivot)
  files.set(redline, `// 只改行号不会作废守卫\n${original}`)
  expect(auditStopRuleConsumers(files).invalid_producers).toEqual([])

  files.set(redline, original.replace(pivot, 'if (matchedFiles.length > 1) {'))
  const changed = auditStopRuleConsumers(files)
  expect(changed.invalid_producers).toEqual(['GOV-PROTECTED-PATH'])
  expect(
    changed.producers.find(({ producer_id }) => producer_id === 'GOV-PROTECTED-PATH'),
  ).toMatchObject({
    binding: 'stale',
    bindings: [{ status: 'missing_or_changed', site: null }],
    evidence: 'unobserved',
  })
  // 持久结果没有改动，结果映射不能让变化过的条件变成已核实。
  expect(
    changed.branches.filter(
      ({ assessment }) => assessment.rule_id === 'BASE-MERGE-GOVERNANCE-RECEIPT',
    ),
  ).toEqual(receiptRows)
}, 15_000)

it('#589 独立重放入口已可用，仍不把技术停止和当前权限当成已处理', () => {
  const files = [
    'migrations/1000000000015_required-checks.sql',
    'src/control/managed/head-drift.ts',
    'src/control/managed/supervisor-deterministic.ts',
    'src/control/managed/tianwen-supervisor.ts',
    'src/control/managed/workflow-archive.ts',
  ]
  const report = auditStopRuleConsumers(
    new Map(files.map((file) => [file, readFileSync(file, 'utf8')])),
  )
  const branch = (prefix: string) =>
    report.branches.find(({ branch_id }) => branch_id.startsWith(`branch-v1:${prefix}`))
  for (const prefix of ['199b517a', '9265b3c8']) {
    expect(branch(prefix)).toMatchObject({
      assessment: { classification: 'soft', owner_ticket: 592, wake: { kind: 'linked' } },
      evidence: 'unobserved',
    })
  }
  expect(branch('6567fc1a')).toMatchObject({ assessment: { classification: 'result' } })
  expect(branch('a5537736')).toMatchObject({ assessment: { classification: 'result' } })
  expect(branch('515119ad')).toMatchObject({
    assessment: { classification: 'pending', fixture_argv: expect.any(Array) },
    evidence: 'unobserved',
  })
  expect(
    report.manual_pending.find((gap) => gap.id === 'head-drift-cooldown-no-reobserve'),
  ).toBeUndefined()
  expect(
    report.manual_pending.find((gap) => gap.id === 'archive-moved-head-reverify'),
  ).toBeUndefined()
  expect(
    report.manual_pending.find((gap) => gap.id === 'supervisor-preparation-returned-error'),
  ).toBeUndefined()
})

it('#589 CI 代次、委托与许可形状独立绑定；改写 SQL 或参数不能继承登记', () => {
  const files = new Map(CHECK_SOURCES.map((file) => [file, readFileSync(file, 'utf8')]))
  const baseline = auditStopRuleConsumers(files)
  const invalidChecks = (report: typeof baseline) =>
    report.invalid_producers.filter((id) => id.startsWith('CHECK-')).sort()
  const find = (report: typeof baseline, prefix: string) =>
    report.branches.find(({ branch_id }) => branch_id.startsWith(`branch-v1:${prefix}`))
  expect(invalidChecks(baseline)).toEqual([])
  const checkRules = baseline.producers.filter(({ producer_id }) =>
    producer_id.startsWith('CHECK-'),
  )
  expect(checkRules.map(({ producer_id }) => producer_id)).toEqual([
    'CHECK-SUPERVISOR-TIMEOUT-WINDOW',
    'CHECK-RECOVERY-CURRENT-PERMIT',
    'CHECK-RECOVERY-ACTIVE-POLICY',
    'CHECK-REOBSERVE-ALLOWANCE',
    'CHECK-PERMIT-ARRAY-SHAPE',
    'CHECK-PERMIT-AGGREGATE-CAP',
    'CHECK-MISSING-LINK-GRACE',
  ])
  expect(checkRules.every(({ evidence }) => evidence === 'unobserved')).toBe(true)
  for (const prefix of ['e525f200', '8a1da23f', '47cff5a2', 'f5572c16', '840d48e7']) {
    expect(find(baseline, prefix)).toMatchObject({
      assessment: { classification: 'result', producer_ids: expect.any(Array) },
      evidence: 'unobserved',
    })
  }
  const composite = find(baseline, '515119ad')
  expect(composite).toMatchObject({ assessment: { classification: 'composite' } })
  expect(
    baseline.manual_pending.find((gap) => gap.id === 'supervisor-check-timeout-current-binding'),
  ).toBeUndefined()
  expect(
    baseline.manual_pending.find((gap) => gap.id === 'check-reobserve-outreach-necessity'),
  ).toBeUndefined()

  const checkStore = files.get(CHECK_STORE_SOURCE)
  const migration = files.get(PERMIT_CHECK_MIGRATION)
  const auth = files.get(CHECK_AUTHORIZATION_SOURCE)
  if (checkStore === undefined || migration === undefined || auth === undefined)
    throw new Error('缺少应审计的授权来源')
  const changed = (file: (typeof CHECK_SOURCES)[number], content: string) =>
    auditStopRuleConsumers(new Map(files).set(file, content))
  const matchedTerm = 'p.task_control_generation=$3'
  expect(checkStore).toContain(matchedTerm)
  expect(
    invalidChecks(
      changed(
        CHECK_STORE_SOURCE,
        checkStore.replace(matchedTerm, 'p.task_control_generation = $3'),
      ),
    ),
  ).toEqual([])
  const wrongGeneration = checkStore.replace(matchedTerm, 'p.task_control_generation=$4')
  const wrongArguments = checkStore.replace(
    '[target.permit_id, now, controlGeneration, target.remote_url, target.base_branch]',
    '[target.permit_id, now, controlGeneration + 1, target.remote_url, target.base_branch]',
  )
  expect(wrongArguments).not.toBe(checkStore)
  for (const mutated of [wrongGeneration, wrongArguments]) {
    expect(invalidChecks(changed(CHECK_STORE_SOURCE, mutated))).toEqual([
      'CHECK-RECOVERY-ACTIVE-POLICY',
      'CHECK-RECOVERY-CURRENT-PERMIT',
    ])
  }

  const modifiedSql = changed(
    PERMIT_CHECK_MIGRATION,
    migration.replace(
      'jsonb_array_length(required_checks) <= 16',
      'jsonb_array_length(required_checks) <= 17',
    ),
  )
  expect(invalidChecks(modifiedSql)).toEqual([
    'CHECK-PERMIT-AGGREGATE-CAP',
    'CHECK-PERMIT-ARRAY-SHAPE',
  ])
  expect(modifiedSql.stale_reviews).toContain(composite?.branch_id)
  const modifiedTs = changed(
    CHECK_AUTHORIZATION_SOURCE,
    auth.replace('requiredChecks.length > 16', 'requiredChecks.length > 17'),
  )
  expect(invalidChecks(modifiedTs)).toEqual(['CHECK-PERMIT-AGGREGATE-CAP'])
  // SQL 发出的信号仍在，但失去一侧绑定时不能让整个合取沿用原判定。
  expect(find(modifiedTs, '515119ad')).toMatchObject({ assessment: { classification: 'pending' } })
})

it('#589 检查缺链与孤立请求分别绑定可执行夹具，不以状态回执证明可唤醒', () => {
  const policy = 'src/control/managed/liveness-policy.ts'
  const supervisor = 'src/control/managed/supervisor-deterministic.ts'
  const dependency = 'src/control/managed/liveness.test.ts'
  const originals = new Map([
    [policy, readFileSync(policy, 'utf8')],
    [supervisor, readFileSync(supervisor, 'utf8')],
  ])
  const compare = auditStopRuleConsumers(originals)
  const cases = [
    ['CHECK-MISSING-LINK-GRACE', 'BASE-MISSING-CHECK-TARGET', '缺少检查目标的宽限期'],
    ['DECISION-ORPHAN-NO-RUNNER', 'BASE-ORPHAN-DECISION', '孤立决策指针不冒充有效人审'],
  ] as const
  for (const [producerId, ruleId, selector] of cases) {
    expect(compare.producers).toContainEqual(
      expect.objectContaining({
        producer_id: producerId,
        binding: 'matched',
        evidence: 'unobserved',
        fixtures: [
          expect.objectContaining({
            argv: [
              'pnpm',
              'run',
              'check:isolated',
              '--',
              'pnpm',
              'exec',
              'vitest',
              'run',
              dependency,
              '-t',
              selector,
            ],
          }),
        ],
      }),
    )
    const reports = compare.branches.filter(
      (row) =>
        row.assessment.classification === 'result' &&
        row.assessment.producer_ids?.includes(producerId),
    )
    expect(reports).toHaveLength(2)
    expect(reports.every((row) => row.evidence === 'unobserved')).toBe(true)
    expect(compare.manual_pending).not.toContainEqual(expect.objectContaining({ rule_id: ruleId }))
  }
  const liveness = originals.get(policy) ?? ''
  const deterministic = originals.get(supervisor) ?? ''
  const perturbed = auditStopRuleConsumers(
    new Map([
      [
        policy,
        liveness.replace(
          'const missingDeadlineMs = updatedMs + thresholds.checkMissingTargetGraceMs\n        if (nowMs >= missingDeadlineMs)',
          'const missingDeadlineMs = updatedMs + thresholds.checkMissingTargetGraceMs\n        if (nowMs > missingDeadlineMs)',
        ),
      ],
      [
        supervisor,
        deterministic.replace(
          "candidate.anomaly === 'orphaned_waiting_human' && deps.decide === undefined",
          "candidate.anomaly === 'orphaned_waiting_human' && deps.decide !== undefined",
        ),
      ],
    ]),
  )
  expect(perturbed.invalid_producers).toEqual(
    expect.arrayContaining(cases.map(([producerId]) => producerId)),
  )
})

it('#589 复用请求的回写结果不等同新决策，版本投递缺口仍独立待验', () => {
  const files = [
    'src/control/managed/pr-review-poller.ts',
    'src/control/managed/spec-supplement-sync.ts',
    'src/control/issue-writeback.ts',
  ] as const
  const report = auditStopRuleConsumers(
    new Map(files.map((file) => [file, readFileSync(file, 'utf8')])),
  )
  for (const prefix of ['8bde150a', '3d3eea3a', 'f05ee70a', '5dc71b7a']) {
    const row = report.branches.find(({ branch_id }) => branch_id.startsWith(`branch-v1:${prefix}`))
    expect(row).toMatchObject({
      assessment: { classification: 'result', fixture_argv: expect.any(Array) },
      evidence: 'unobserved',
    })
  }
  for (const prefix of ['2542102d', 'cb60ee08', '0bb2', 'ad8c']) {
    const row = report.branches.find(({ branch_id }) => branch_id.startsWith(`branch-v1:${prefix}`))
    expect(row).toMatchObject({
      assessment: { classification: 'result', producer_ids: expect.any(Array) },
      evidence: 'unobserved',
    })
  }
  // 部分扫描能识别状态结果，但缺少真实根生产者，不能让严格检查通过。
  expect(report.invalid_producers).toEqual(
    expect.arrayContaining(['POST-PR-OWNER-BUDGET', 'POST-PR-WITHDRAWN-AUTHORITY']),
  )
  expect(report.manual_pending).not.toContainEqual(
    expect.objectContaining({ id: 'owner-notice-exact-revision-at-drain' }),
  )
  expect(report.manual_pending.some(({ owner_ticket }) => owner_ticket === 593)).toBe(false)
})

it('#589 网关失败、孤立补投影、未读回执不是动作成功', () => {
  const sourcePaths = [
    'src/control/managed/action-gateway.ts',
    'src/control/managed/supervisor-deterministic.ts',
    'src/control/managed/liveness-policy.ts',
  ] as const
  const sources = new Map(sourcePaths.map((path) => [path, readFileSync(path, 'utf8')]))
  const report = auditStopRuleConsumers(sources)
  const gatewayRules = report.producers.filter(({ producer_id }) =>
    ['GATEWAY-FAILED-SAME-HEAD-FALLBACK', 'GATEWAY-ORPHAN-NO-INFLIGHT'].includes(producer_id),
  )
  expect(
    gatewayRules.map(({ producer_id, binding, evidence }) => [producer_id, binding, evidence]),
  ).toEqual([
    ['GATEWAY-FAILED-SAME-HEAD-FALLBACK', 'matched', 'unobserved'],
    ['GATEWAY-ORPHAN-NO-INFLIGHT', 'matched', 'unobserved'],
  ])
  for (const [id, expected] of [
    ['4d5f5d9a', 'GATEWAY-FAILED-SAME-HEAD-FALLBACK'],
    ['b399d011', 'GATEWAY-ORPHAN-NO-INFLIGHT'],
    ['988ab55d', 'GATEWAY-ORPHAN-NO-INFLIGHT'],
  ]) {
    const row = report.branches.find(({ branch_id }) => branch_id.startsWith(`branch-v1:${id}`))
    expect(row).toMatchObject({
      assessment: {
        classification: 'result',
        producer_ids: [expected],
        fixture_argv: expect.any(Array),
      },
      evidence: 'unobserved',
    })
  }
  expect(report.manual_pending).not.toContainEqual(
    expect.objectContaining({
      id: 'uncertain-supervisor-receipt-identity',
    }),
  )
  const gateway = sourcePaths[0]
  const original = sources.get(gateway) ?? ''
  const mutated = original.replace(
    "if (row === undefined || (row.status !== 'WAITING_GATEWAY' && row.status !== 'MERGING')) return",
    "if (row === undefined || row.status !== 'WAITING_GATEWAY') return",
  )
  expect(mutated).not.toBe(original)
  const variant = auditStopRuleConsumers(new Map(sources).set(gateway, mutated))
  expect(variant.invalid_producers).toContain('GATEWAY-FAILED-SAME-HEAD-FALLBACK')
})

it('#589 监督切片、现行根上限、进展窗口和旧回调栅栏分别失效', () => {
  const binding = 'src/control/managed/ticket-store.ts'
  const sources = new Map(
    [
      binding,
      'src/control/managed/supervisor-deterministic.ts',
      'src/control/managed/liveness-policy.ts',
    ].map((path) => [path, readFileSync(path, 'utf8')]),
  )
  const report = auditStopRuleConsumers(sources)
  const ids = [
    'SUPERVISOR-SLICE-POSTURE',
    'SUPERVISOR-CURRENT-EXPLICIT-ATTEMPT-CAP',
    'SUPERVISOR-MEANINGFUL-PROGRESS-WINDOW',
    'TICKET-WRITE-CURRENT-LEASE-AND-GENERATION',
  ]
  for (const id of ids) {
    expect(report.producers).toContainEqual(
      expect.objectContaining({ producer_id: id, binding: 'matched', evidence: 'unobserved' }),
    )
  }
  for (const id of ['5058abdd', 'f938ec0d', '0489ade4', 'f4faccc0', '1b55ab5f', 'fc27f458']) {
    const row = report.branches.find(({ branch_id }) => branch_id.startsWith(`branch-v1:${id}`))
    expect(row).toMatchObject({
      assessment: { classification: 'result', producer_ids: expect.any(Array) },
      evidence: 'unobserved',
    })
  }
  const raw = sources.get(binding) ?? ''
  const pivot = 'AND control_generation=$3 AND lease_until > clock_timestamp()'
  expect(raw).toContain(pivot)
  const changed = auditStopRuleConsumers(
    new Map(sources).set(
      binding,
      raw.replace(pivot, 'AND control_generation=$3 AND lease_until >= clock_timestamp()'),
    ),
  )
  expect(changed.invalid_producers).toContain('TICKET-WRITE-CURRENT-LEASE-AND-GENERATION')
  expect(changed.invalid_producers).not.toContain('SUPERVISOR-MEANINGFUL-PROGRESS-WINDOW')
})

it('#589 同一离场检查式仍区分无路径条件和计时上限，超时不能证明升级静止', () => {
  const supervisor = 'src/control/managed/supervisor-deterministic.ts'
  const upgrade = 'src/control/managed/runtime-upgrade-executor.ts'
  const files = new Map([supervisor, upgrade].map((file) => [file, readFileSync(file, 'utf8')]))
  const baseline = auditStopRuleConsumers(files)
  const [a, b] = ['NONBUSINESS-RECORDED-NO-PATH', 'NONBUSINESS-DUE-RETRY-CAP'].map((id) => {
    const rule = baseline.producers.find((p) => p.producer_id === id)
    expect(rule).toMatchObject({ binding: 'matched', evidence: 'unobserved' })
    return rule?.bindings[0]
  })
  expect(a?.guard_id).not.toBe(b?.guard_id)
  expect(a?.site?.line).toBe(b?.site?.line)
  const both = files.get(supervisor) ?? ''
  const original = "nonExit.attribution === 'no_feasible_path' ||"
  expect(both).toContain(original)
  const withAnd = auditStopRuleConsumers(
    new Map(files).set(
      supervisor,
      both.replace(original, "nonExit.attribution === 'no_feasible_path' &&"),
    ),
  )
  expect(withAnd.invalid_producers).toEqual(
    expect.arrayContaining(['NONBUSINESS-RECORDED-NO-PATH', 'NONBUSINESS-DUE-RETRY-CAP']),
  )
  expect(withAnd.invalid_producers).not.toContain('UPGRADE-CURRENT-SERVICE-QUIESCENCE')
  const duplicate = auditStopRuleConsumers(
    new Map(files).set(supervisor, both.replace(original, `${original} ${original}`)),
  )
  expect(duplicate.invalid_producers).toContain('NONBUSINESS-RECORDED-NO-PATH')
  for (const id of ['829be192', 'cc957754']) {
    const row = baseline.branches.find(({ branch_id }) => branch_id.startsWith(`branch-v1:${id}`))
    expect(row).toMatchObject({
      assessment: { classification: 'result', producer_ids: expect.any(Array) },
      evidence: 'unobserved',
    })
  }
})

it('#589 两个提交配置 CHECK 的形状与数目必须分别现行匹配', () => {
  const migration = 'migrations/1000000000023_repo-commit-policy.sql'
  const sql = readFileSync(migration, 'utf8')
  const audit = (value: string) => auditStopRuleConsumers(new Map([[migration, value]]))
  const baseline = audit(sql)
  const relevant = baseline.producers.filter(({ producer_id }) =>
    producer_id.startsWith('COMMIT-INPUT-'),
  )
  expect(relevant).toHaveLength(5)
  expect(
    relevant.every(({ binding, evidence }) => binding === 'matched' && evidence === 'unobserved'),
  ).toBe(true)
  for (const [prefix, number] of [
    ['a97a8dde', 2],
    ['211233cc', 3],
  ] as const) {
    const row = baseline.branches.find(({ branch_id }) =>
      branch_id.startsWith(`branch-v1:${prefix}`),
    )
    expect(row?.assessment.classification).toBe('composite')
    expect(row?.assessment.producer_ids).toHaveLength(number)
    expect(row?.evidence).toBe('unobserved')
  }
  expect(sql).toContain('length(commit_author) <= 320')
  const changed = audit(sql.replace('length(commit_author) <= 320', 'length(commit_author) <= 321'))
  const changedIds = new Set(changed.invalid_producers)
  expect(changedIds.has('COMMIT-INPUT-AUTHOR-LENGTH')).toBe(true)
  expect(changedIds.has('COMMIT-INPUT-AUTHOR-SHAPE')).toBe(true)
  expect(changedIds.has('COMMIT-INPUT-TEMPLATE-LENGTH')).toBe(false)
})

it('#589 外审与补充请求只能绑定现行的本地限制和根权限生产者', () => {
  const review = 'src/control/managed/pr-review-poller.ts'
  const supplement = 'src/control/managed/spec-supplement-sync.ts'
  const root = 'src/control/managed/rework-progress.ts'
  const sources = new Map(
    [review, supplement, root].map((file) => [file, readFileSync(file, 'utf8')]),
  )
  const base = auditStopRuleConsumers(sources)
  const reviewIds = [
    'PR-REVIEW-CONFIGURED-ROUNDS',
    'PR-REVIEW-LOCAL-ATTEMPTS',
    'PR-REVIEW-NO-NEW-PROGRESS',
  ]
  const supplementIds = ['SPEC-SUPPLEMENT-CONFIGURED-ROUNDS', 'SPEC-SUPPLEMENT-LOCAL-ATTEMPTS']
  const rootIds = ['POST-PR-OWNER-BUDGET', 'POST-PR-WITHDRAWN-AUTHORITY']
  for (const id of [...reviewIds, ...supplementIds, ...rootIds]) {
    expect(base.producers.find(({ producer_id }) => producer_id === id)).toMatchObject({
      binding: 'matched',
      evidence: 'unobserved',
    })
  }
  for (const [prefix, length] of [
    ['2542102d', 5],
    ['cb60ee08', 5],
    ['0bb2cafc', 4],
    ['ad8c3e44', 4],
  ] as const) {
    const branch = base.branches.find(({ branch_id }) =>
      branch_id.startsWith(`branch-v1:${prefix}`),
    )
    expect(branch?.assessment.classification).toBe('result')
    expect(branch?.assessment.producer_ids).toHaveLength(length)
    expect(branch?.evidence).toBe('unobserved')
  }
  const change = (file: string, before: string, after: string) => {
    const original = sources.get(file)
    if (original === undefined || !original.includes(before)) throw new Error('缺少变异锚点')
    return auditStopRuleConsumers(new Map(sources).set(file, original.replace(before, after)))
  }
  // 同一个 if 和结果仍在时，改变实际绑定定义也必须令分类失效。
  for (const report of [
    change(
      review,
      'currentRound < deps.reviewRework.maxRounds',
      'currentRound <= deps.reviewRework.maxRounds',
    ),
    change(review, 'const canRework =', 'let canRework ='),
  ]) {
    expect(report.invalid_producers).toEqual(expect.arrayContaining([...reviewIds, ...rootIds]))
    expect(report.invalid_producers).not.toContain('SPEC-SUPPLEMENT-LOCAL-ATTEMPTS')
    expect(
      report.branches.find(({ branch_id }) => branch_id.startsWith('branch-v1:2542102d'))
        ?.assessment.classification,
    ).toBe('result')
  }
  const changedSupplement = change(
    supplement,
    'currentRound >= input.maxRounds',
    'currentRound > input.maxRounds',
  )
  expect(changedSupplement.invalid_producers).toContain('SPEC-SUPPLEMENT-CONFIGURED-ROUNDS')
  expect(changedSupplement.invalid_producers).not.toContain('SPEC-SUPPLEMENT-LOCAL-ATTEMPTS')
  expect(
    changedSupplement.branches.find(({ branch_id }) => branch_id.startsWith('branch-v1:0bb2cafc'))
      ?.assessment.classification,
  ).toBe('result')
  const changedRoot = change(
    root,
    'evaluateOwnerBudgetGate(caps, usage, input.now)',
    'evaluateOwnerBudgetGate(caps, usage)',
  )
  expect(changedRoot.invalid_producers).toContain('POST-PR-OWNER-BUDGET')
  expect(changedRoot.invalid_producers).not.toContain('POST-PR-WITHDRAWN-AUTHORITY')
})

it('#589 CI 轮次、切片、无路暂停与真实撤权不能共用一个条件', () => {
  const ci = 'src/control/managed/check-rework.ts'
  const root = 'src/control/managed/rework-progress.ts'
  const text = readFileSync(ci, 'utf8')
  const rootText = readFileSync(root, 'utf8')
  const audit = (current: string) =>
    auditStopRuleConsumers(
      new Map([
        [ci, current],
        [root, rootText],
      ]),
    )
  const base = audit(text)
  const required = [
    'CI-CONFIGURED-REWORK-ROUNDS',
    'CI-LOCAL-REWORK-SLICE',
    'CI-MECHANICAL-SYNC-NOT-CODE-REWORK',
    'CI-PRESET-PAUSE-VS-REQUEST',
    'CI-REWORK-NO-NEW-PROGRESS',
    'CI-ROOT-OWNER-CAP',
    'CI-REWORK-WITHDRAWN-AUTHORITY',
  ]
  for (const id of required) {
    expect(base.producers.find(({ producer_id }) => producer_id === id)).toMatchObject({
      binding: 'matched',
      evidence: 'unobserved',
    })
  }
  for (const [prefix, length] of [
    ['69e900ee', 7],
    ['cf7fbb3b', 7],
    ['64e4831d', 4],
    ['14b95cb7', 4],
  ] as const) {
    const row = base.branches.find(({ branch_id }) => branch_id.startsWith(`branch-v1:${prefix}`))
    expect(row?.assessment.classification).toBe('result')
    expect(row?.assessment.producer_ids).toHaveLength(length)
    expect(row?.evidence).toBe('unobserved')
  }
  const old = '(ciReworkCount < limit || pureMechanicalSync)'
  expect(text).toContain(old)
  const changed = audit(text.replace(old, '(ciReworkCount < limit && pureMechanicalSync)'))
  expect(changed.invalid_producers).toEqual(
    expect.arrayContaining(['CI-CONFIGURED-REWORK-ROUNDS', 'CI-MECHANICAL-SYNC-NOT-CODE-REWORK']),
  )
  expect(changed.invalid_producers).not.toContain('CI-PRESET-PAUSE-VS-REQUEST')
  expect(
    changed.branches.find(({ branch_id }) => branch_id.startsWith('branch-v1:64e4831d'))?.assessment
      .classification,
  ).toBe('result')
})

it('#589 通用暂停与决议落库仍须核对不同的现行生产者', () => {
  const rt = 'src/control/managed/ticket-runtime.ts'
  const gates = 'src/control/managed/ticket-gates.ts'
  const source = new Map([rt, gates].map((file) => [file, readFileSync(file, 'utf8')]))
  const base = auditStopRuleConsumers(source)
  for (const [prefix, producer] of [
    ['8c178e83', 'TICKET-ACTUAL-TOOL-PROFILE'],
    ['51715066', 'TICKET-CURRENT-VERIFY-PROOF'],
    ['e9ade257', 'STAGE-TECHNICAL-BLOCKED-VS-PREFERENCE'],
    ['4e540555', 'STAGE-REAL-MUST-STOP'],
  ] as const) {
    const row = base.branches.find(({ branch_id }) => branch_id.startsWith(`branch-v1:${prefix}`))
    expect(row?.assessment.classification).toBe('result')
    expect(row?.assessment.producer_ids).toContain(producer)
    expect(row?.evidence).toBe('unobserved')
    expect(base.producers.find(({ producer_id }) => producer_id === producer)).toMatchObject({
      binding: 'matched',
      evidence: 'unobserved',
    })
  }
  const original = source.get(rt) ?? ''
  const guard = 'verified.input_commit !== inputCommit'
  expect(original).toContain(guard)
  const changed = auditStopRuleConsumers(
    new Map(source).set(rt, original.replace(guard, 'verified.output_commit !== inputCommit')),
  )
  expect(changed.invalid_producers).toContain('TICKET-CURRENT-VERIFY-PROOF')
  expect(changed.invalid_producers).not.toContain('TICKET-ACTUAL-TOOL-PROFILE')
  expect(changed.invalid_producers).not.toContain('STAGE-REAL-MUST-STOP')
})

it('#589 漂移冷却与监督继承停止不能替代真实根权限门禁', () => {
  const supervisor = 'src/control/managed/tianwen-supervisor.ts'
  const adaptive = 'src/control/managed/adaptive-rescue-policy.ts'
  const drift = 'src/control/managed/head-drift.ts'
  const files = new Map([supervisor, adaptive, drift].map((f) => [f, readFileSync(f, 'utf8')]))
  const base = auditStopRuleConsumers(files)
  for (const [prefix, producers] of [
    ['13d32828', 3],
    ['735c9f70', 3],
    ['3d807872', 5],
    ['cbc105c4', 5],
  ] as const) {
    const row = base.branches.find(({ branch_id }) => branch_id.startsWith(`branch-v1:${prefix}`))
    expect(row?.assessment.classification).toBe('result')
    expect(row?.assessment.producer_ids).toHaveLength(producers)
    expect(row?.evidence).toBe('unobserved')
  }
  const old = 'effectiveRescuesUsed >= hardCaps.explicitMaxAttempts'
  const value = files.get(adaptive) ?? ''
  expect(value).toContain(old)
  const degraded = auditStopRuleConsumers(
    new Map(files).set(
      adaptive,
      value.replace(old, 'effectiveRescuesUsed > hardCaps.explicitMaxAttempts'),
    ),
  )
  expect(degraded.invalid_producers).toContain('SUPERVISOR-INHERITED-ATTEMPT-GATE')
  expect(degraded.invalid_producers).not.toContain('SUPERVISOR-CURRENT-ROOT-GATE')
  expect(degraded.invalid_producers).not.toContain('DRIFT-OWNER-ROOT-BUDGET-FLOW')
  const dvalue = files.get(drift) ?? ''
  const dirty = '!worktree.value.clean'
  expect(dvalue).toContain(dirty)
  const changedDirty = auditStopRuleConsumers(
    new Map(files).set(drift, dvalue.replace(dirty, 'worktree.value.clean')),
  )
  expect(changedDirty.invalid_producers).toContain('DRIFT-LOCAL-WORKTREE-PRESERVATION')
  expect(changedDirty.invalid_producers).not.toContain('DRIFT-AUTHORITY-CURRENT')
})

it('#589 共同网关暂停仍需单独固定权限、阶段事实与结果分类', () => {
  const gw = 'src/control/managed/action-gateway.ts'
  const store = 'src/control/managed/action-store.ts'
  const sources = new Map([gw, store].map((file) => [file, readFileSync(file, 'utf8')]))
  const baseline = auditStopRuleConsumers(sources)
  for (const prefix of ['5da9423c', 'f457190d', 'ae9a2074', '9cc5597c']) {
    const row = baseline.branches.find(({ branch_id }) =>
      branch_id.startsWith(`branch-v1:${prefix}`),
    )
    expect(row?.assessment.classification).toBe('result')
    expect(row?.assessment.producer_ids).toHaveLength(7)
    expect(row?.evidence).toBe('unobserved')
  }
  expect(
    baseline.producers.find(
      ({ producer_id }) => producer_id === 'GATEWAY-DEFINITE-OUTCOME-CLASSIFIER',
    ),
  ).toMatchObject({
    binding: 'matched',
    evidence: 'unobserved',
    bindings: expect.arrayContaining([
      expect.objectContaining({ kind: 'ts_return', status: 'matched' }),
    ]),
  })
  const original = sources.get(gw) ?? ''
  const values = "'CONFLICT', 'SCHEMA_VIOLATION', 'NOT_FOUND'"
  expect(original).toContain(values)
  // 单独改写纯错误类判定不应影响现行许可守卫，也不应继承旧规则身份。
  const changed = auditStopRuleConsumers(
    new Map(sources).set(gw, original.replace(values, "'CONFLICT', 'SCHEMA_VIOLATION'")),
  )
  expect(changed.invalid_producers).toContain('GATEWAY-DEFINITE-OUTCOME-CLASSIFIER')
  expect(changed.invalid_producers).not.toContain('GATEWAY-PRECHECK-AUTHENTIC-PERMIT')
  const livePermit = '!(await executionPermitAvailable(permit.id, permitClock()))'
  expect(original).toContain(livePermit)
  const changedPermit = auditStopRuleConsumers(
    new Map(sources).set(
      gw,
      original.replace(livePermit, '!(await executionPermitAvailable(permit.id, task.updated_at))'),
    ),
  )
  expect(changedPermit.invalid_producers).toContain('GATEWAY-PRECHECK-AUTHENTIC-PERMIT')
  expect(changedPermit.invalid_producers).not.toContain('GATEWAY-DEFINITE-OUTCOME-CLASSIFIER')
  expect(changedPermit.invalid_producers).not.toContain('GATEWAY-PAUSE-ONLY-EXACT-CURRENT-STATE')
  const state = sources.get(store) ?? ''
  const phase = "row.status !== 'WAITING_GATEWAY' && row.status !== 'MERGING'"
  expect(state).toContain(phase)
  const invalidState = auditStopRuleConsumers(
    new Map(sources).set(store, state.replace(phase, "row.status !== 'WAITING_GATEWAY'")),
  )
  expect(invalidState.invalid_producers).toContain('GATEWAY-PAUSE-ONLY-EXACT-CURRENT-STATE')
  expect(invalidState.invalid_producers).not.toContain('GATEWAY-DEFINITE-OUTCOME-CLASSIFIER')
})

it('#590 原生合并队列与基线同步停机间隙已完成静态台账核销', () => {
  const mergeController = 'src/control/managed/merge-controller.ts'
  const mergeStore = 'src/control/managed/action-merge-store.ts'
  const gateway = 'src/control/managed/action-gateway.ts'
  const redline = 'src/shared/redline-policy.ts'
  const scanned = [mergeController, mergeStore, gateway, redline]
  const scannedSet = new Set(scanned)
  const sources = new Map(scanned.map((file) => [file, readFileSync(file, 'utf8')]))
  const report = auditStopRuleConsumers(sources)
  expect(report.unregistered).toEqual([])
  expect(report.classification_counts.pending).toBe(0)
  for (const idPrefix of [
    'e23eb066',
    '29646561',
    '0f100403',
    '0d07a1bb',
    '82bafa10',
    'b5bde3b4',
    '67ebc2ea',
    'a0a99c4f',
  ]) {
    const row = report.branches.find(({ branch_id }) =>
      branch_id.startsWith(`branch-v1:${idPrefix}`),
    )
    expect(row).toMatchObject({
      disposition: 'mapped',
      assessment: { owner_ticket: 590, confidence: 'static_traced' },
      evidence: 'unobserved',
    })
  }
  expect(report.stale_reviews.some((id) => id.startsWith('branch-v1:809f5b62'))).toBe(false)
  for (const producer of report.producers.filter((item) =>
    item.bindings.every((binding) => scannedSet.has(binding.file)),
  )) {
    expect(producer.binding).toBe('matched')
  }
  expect(report.manual_pending.map(({ id }) => id)).not.toContain(
    'native-merge-capability-vs-dispatch',
  )
  expect(report.manual_pending.map(({ id }) => id)).not.toContain('merge-sync-paused-new-base-wake')
  expect(report.manual_pending.some(({ owner_ticket }) => owner_ticket === 590)).toBe(false)
})

// 此用例全量扫描所有非测试源码与迁移文件；给并行 CI 负载波动留出余量，不改变断言。
it('#594 全量非测试源码满足严格停机台账审计（0 未登记 / 0 过期 / 0 pending）', () => {
  const paths = execFileSync(
    'git',
    [
      'ls-files',
      '--cached',
      '--others',
      '--exclude-standard',
      '-z',
      '--',
      'src/control',
      'src/ingress',
      'src/cli',
      'src/fact',
      'src/execution',
      'src/shared',
      'web/src/utils/decisionGate.ts',
      'migrations',
    ],
    { encoding: 'utf8' },
  )
    .split('\0')
    .filter((p) => (p.endsWith('.ts') && !p.endsWith('.test.ts')) || p.endsWith('.sql'))
  const report = auditStopRuleConsumers(
    new Map(paths.map((file) => [file, readFileSync(file, 'utf8')])),
  )
  expect(report.unregistered).toEqual([])
  expect(report.unresolved).toEqual([])
  expect(report.stale_registrations).toEqual([])
  expect(report.stale_reviews).toEqual([])
  expect(report.invalid_producers).toEqual([])
  expect(report.manual_pending).toEqual([])
  expect(report.classification_counts.pending).toBe(0)
}, 20_000)
