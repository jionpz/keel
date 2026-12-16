/**
 * #589 从执行分支反查台账。符号命中只说明找到了位置，不证明曾触发、必要或安全。
 * 这是静态线索清单，不对动态 SQL、跨过程传播、运行时权限或覆盖完整度作推断。
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { STOP_RULE_CATALOG, type StopRuleEntry } from '../src/control/managed/stop-rule-catalog.js'
import { sha256CanonicalJson, sha256Text } from '../src/shared/canonical-json.js'
import { locateUpNamedChecks, sqlIdentityTokens } from './sql-stop-checks.js'
import { STOP_BRANCHES, type StopBranchRegistration } from './stop-rule-branch-map.js'
import {
  STOP_REVIEW_SOURCE,
  STOP_RULE_MANUAL_PENDING,
  STOP_RULE_REVIEW,
  type StaticStopRuleAssessment,
  type StaticStopRuleGroup,
} from './stop-rule-branch-review.js'
import {
  STOP_RULE_PRODUCERS,
  type StopProducerGuard,
  type StopProducerSqlGuard,
  type StopProducerTsTerm,
  stopRuleFixtureArgv,
} from './stop-rule-producers.js'

const stopStates = new Set([
  'FAILED',
  'BLOCKED',
  'UNCERTAIN',
  'PAUSED',
  'WAITING_HUMAN',
  'SYSTEMIC_ISOLATED',
])

interface Branch {
  readonly branch_id: string
  readonly consumer_id: string
  readonly line: number
  readonly signal: string
  readonly anchor: string
}

// 结构化 token 不包含空白、注释、行号。同一个符号里不同守卫是不同分支。
function syntax(node: ts.Node, tree: ts.SourceFile): readonly string[] {
  const children = node.getChildren(tree).filter((child) => !ts.isJSDoc(child))
  return children.length === 0
    ? [node.getText(tree)]
    : children.flatMap((child) => syntax(child, tree))
}

function branchContext(node: ts.Node, tree: ts.SourceFile) {
  const guards: Array<readonly [string, readonly string[]]> = []
  const scopes: string[] = []
  let anchor = node
  for (let child = node, parent = node.parent; parent; child = parent, parent = parent.parent) {
    if (
      anchor === node &&
      (ts.isReturnStatement(parent) ||
        ts.isExpressionStatement(parent) ||
        ts.isVariableStatement(parent))
    )
      anchor = parent
    if (ts.isIfStatement(parent)) {
      guards.push([
        child === parent.thenStatement ? 'then' : child === parent.elseStatement ? 'else' : 'if',
        syntax(parent.expression, tree),
      ])
    }
    if (ts.isConditionalExpression(parent)) {
      guards.push([
        child === parent.whenTrue ? 'yes' : child === parent.whenFalse ? 'no' : 'test',
        syntax(parent.condition, tree),
      ])
    }
    if (ts.isCaseClause(parent)) guards.push(['case', syntax(parent.expression, tree)])
    if (ts.isDefaultClause(parent)) guards.push(['default', []])
    if (ts.isCatchClause(parent)) guards.push(['catch', []])
    if (ts.isWhileStatement(parent) || ts.isDoStatement(parent))
      guards.push(['loop', syntax(parent.expression, tree)])
    if (ts.isForOfStatement(parent) || ts.isForInStatement(parent))
      guards.push(['iteration', syntax(parent.expression, tree)])
    if (ts.isForStatement(parent) && parent.condition)
      guards.push(['for', syntax(parent.condition, tree)])
    if (
      (ts.isClassLike(parent) ||
        ts.isFunctionDeclaration(parent) ||
        ts.isMethodDeclaration(parent)) &&
      parent.name !== undefined
    )
      scopes.push(parent.name.getText(tree))
    if (
      ts.isVariableDeclaration(parent) &&
      (ts.isArrowFunction(child) || ts.isFunctionExpression(child))
    )
      scopes.push(parent.name.getText(tree))
  }
  return { anchor, guards, scopes }
}

function branchIdentity(consumer: string, signal: string, scope: unknown, code: unknown): string {
  return `branch-v1:${sha256CanonicalJson({ consumer, signal, scope, code })}`
}

interface GuardSite {
  readonly line: number
  readonly condition: string
}

function findGuardIdentity(node: ts.IfStatement, tree: ts.SourceFile, consumer: string): string {
  const { guards, scopes } = branchContext(node, tree)
  return `guard-v1:${sha256CanonicalJson({
    consumer,
    scope: { guards, scopes },
    guard: syntax(node.expression, tree),
    guarded_effect: syntax(node.thenStatement, tree),
  })}`
}

function findPureReturnIdentity(
  node: ts.ReturnStatement,
  tree: ts.SourceFile,
  consumer: string,
): string | null {
  if (
    node.expression === undefined ||
    !ts.isBlock(node.parent) ||
    node.parent.statements.length !== 1 ||
    !ts.isFunctionDeclaration(node.parent.parent)
  )
    return null
  const { guards, scopes } = branchContext(node, tree)
  return `guard-return-v1:${sha256CanonicalJson({
    consumer,
    scope: { guards, scopes },
    expression: syntax(node.expression, tree),
  })}`
}

function uniqueExpression(
  roots: readonly ts.Expression[],
  tree: ts.SourceFile,
  tokens: readonly string[],
): boolean {
  let matches = 0
  const visit = (node: ts.Node) => {
    const candidate = syntax(node, tree)
    if (
      candidate.length === tokens.length &&
      candidate.every((token, index) => token === tokens[index])
    ) {
      matches += 1
    }
    node.forEachChild(visit)
  }
  for (const root of roots) visit(root)
  return matches === 1
}

function boundGuardConst(node: ts.IfStatement, name: string): ts.Expression | null {
  if (!ts.isBlock(node.parent)) return null
  const bindings: ts.VariableDeclaration[] = []
  for (const statement of node.parent.statements) {
    if (statement === node) break
    if (!ts.isVariableStatement(statement)) continue
    if ((statement.declarationList.flags & ts.NodeFlags.Const) === 0) continue
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === name)
        bindings.push(declaration)
    }
  }
  return bindings.length === 1 ? (bindings[0]?.initializer ?? null) : null
}

function findTsTermIdentity(
  node: ts.IfStatement,
  tree: ts.SourceFile,
  consumer: string,
  { term, local_const: name }: StopProducerTsTerm,
): string | null {
  const parsed = ts.createSourceFile('guard-term.ts', term, ts.ScriptTarget.Latest, true)
  const [statement] = parsed.statements
  if (
    statement === undefined ||
    parsed.statements.length !== 1 ||
    !ts.isExpressionStatement(statement)
  )
    return null
  const tokens = syntax(statement.expression, parsed)
  const roots = [node.expression]
  let localConst: { readonly name: string; readonly initializer: readonly string[] } | undefined
  if (name !== undefined) {
    const variable = ts.createSourceFile('guard-const.ts', name, ts.ScriptTarget.Latest, true)
    const [key] = variable.statements
    if (
      key === undefined ||
      !ts.isExpressionStatement(key) ||
      !ts.isIdentifier(key.expression) ||
      !uniqueExpression(roots, tree, syntax(key.expression, variable))
    )
      return null
    const initializer = boundGuardConst(node, name)
    if (initializer === null) return null
    roots.push(initializer)
    localConst = { name, initializer: syntax(initializer, tree) }
  }
  if (!uniqueExpression(roots, tree, tokens)) return null
  const { guards, scopes } = branchContext(node, tree)
  return `guard-term-v1:${sha256CanonicalJson({
    consumer,
    scope: { guards, scopes },
    condition: syntax(node.expression, tree),
    guarded_effect: syntax(node.thenStatement, tree),
    term: tokens,
    ...(localConst === undefined ? {} : { local_const: localConst }),
  })}`
}

function findSqlGuardIdentity(
  guard: StopProducerSqlGuard,
  sql: string,
  scope: unknown,
): string | null {
  const statement = sqlIdentityTokens(sql)
  const term = sqlIdentityTokens(guard.term)
  if (term.length === 0) return null
  const matches = statement.filter((_token, index) =>
    term.every((token, offset) => statement[index + offset] === token),
  )
  if (matches.length !== 1) return null
  // 不靠字符串包含关系认定来源：完整带上下文的语句、参数绑定及片段必须同时匹配。
  return `sql-guard-v1:${sha256CanonicalJson({
    consumer: `${guard.file}#${guard.symbol}`,
    kind: guard.kind,
    term,
    statement,
    scope,
  })}`
}

function inspectProducers(files: ReadonlyMap<string, string>, sites: Map<string, GuardSite[]>) {
  return STOP_RULE_PRODUCERS.map(({ guards, fixtures, ...producer }) => {
    const bindings = guards.map((guard) => {
      const matches = sites.get(guard.guard_id) ?? []
      const site = matches[0]
      const status = !files.has(guard.file)
        ? 'not_scanned'
        : site === undefined
          ? 'missing_or_changed'
          : matches.length > 1
            ? 'ambiguous_site'
            : 'matched'
      return { ...guard, status, site: status === 'matched' ? site : null }
    })
    const binding = bindings.some(
      ({ status }) => status === 'missing_or_changed' || status === 'ambiguous_site',
    )
      ? 'stale'
      : bindings.some(({ status }) => status === 'not_scanned')
        ? 'partial_scan'
        : 'matched'
    return {
      ...producer,
      binding,
      bindings,
      fixtures: fixtures.map((fixture) => ({
        coverage: fixture.coverage,
        argv: stopRuleFixtureArgv(fixture),
      })),
      evidence: 'unobserved' as const,
    }
  })
}

function normalizeAssessment(
  assessment: StaticStopRuleAssessment,
  matchedProducers: ReadonlySet<string>,
): StaticStopRuleAssessment {
  if (assessment.classification === 'pending') return assessment
  const components = new Set(assessment.producer_ids ?? [])
  const compositeBound =
    components.size > 1 && [...components].every((id) => matchedProducers.has(id))
  if (
    (assessment.classification !== 'composite' || compositeBound) &&
    assessment.confidence === 'static_traced' &&
    assessment.rule_id !== null &&
    assessment.source_refs.length > 0 &&
    assessment.owner_ticket !== null &&
    assessment.rationale.trim().length > 0 &&
    !(assessment.classification === 'soft' && assessment.wake.kind === 'unknown')
  )
    return assessment
  return {
    ...assessment,
    candidate_kind: assessment.classification,
    classification: 'pending',
    confidence: 'partially_traced',
  }
}

export function auditStopRuleConsumers(
  files: ReadonlyMap<string, string>,
  catalog: readonly StopRuleEntry[] = STOP_RULE_CATALOG,
  registrations: readonly StopBranchRegistration[] = STOP_BRANCHES,
  reviews: readonly StaticStopRuleGroup[] = STOP_RULE_REVIEW,
) {
  const declarations = new Map<string, number>()
  const references = new Map<string, number>()
  const branches: Branch[] = []
  const guardSites = new Map<string, GuardSite[]>()
  const guardConsumers = new Map<string, StopProducerGuard[]>()
  for (const { guards } of STOP_RULE_PRODUCERS) {
    for (const guard of guards) {
      const key = `${guard.file}#${guard.symbol}`
      const list = guardConsumers.get(key) ?? []
      if (!list.some(({ guard_id }) => guard_id === guard.guard_id)) list.push(guard)
      guardConsumers.set(key, list)
    }
  }
  const recordGuard = (id: string, site: GuardSite) => {
    guardSites.set(id, [...(guardSites.get(id) ?? []), site])
  }
  for (const [file, text] of [...files].sort(([left], [right]) =>
    left.localeCompare(right, 'en'),
  )) {
    if (file.endsWith('.sql')) {
      // 只定位 Up Migration 中显式增加的具名 CHECK；不假定已部署或一定仍有效。
      for (const { name, line, predicate } of locateUpNamedChecks(text)) {
        const key = `${file}#${name}`
        const signal = 'sql:check_constraint'
        declarations.set(key, line)
        for (const guard of guardConsumers.get(key) ?? []) {
          if (guard.kind !== 'sql_check_term') continue
          const id = findSqlGuardIdentity(guard, predicate, 'migration-up')
          if (id !== null) recordGuard(id, { line, condition: guard.term })
        }
        branches.push({
          branch_id: branchIdentity(key, signal, 'migration-up', predicate),
          consumer_id: key,
          line,
          signal,
          anchor: predicate,
        })
      }
      continue
    }
    const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
    const line = (node: ts.Node) => tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1
    function walk(node: ts.Node, parent: string) {
      let symbol = parent
      if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name) {
        symbol = node.name.getText(tree)
      } else if (
        ts.isVariableDeclaration(node) &&
        node.initializer &&
        (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
      ) {
        symbol = node.name.getText(tree)
      }
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
        declarations.set(`${file}#${node.name.text}`, line(node))
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const callee = `${file}#${node.expression.text}`
        if (!references.has(callee)) references.set(callee, line(node))
      }
      const key = `${file}#${symbol}`
      if (symbol !== parent) declarations.set(key, line(node))
      const matchingGuards = guardConsumers.get(key)
      if (matchingGuards?.some(({ kind }) => kind === 'ts_return') && ts.isReturnStatement(node)) {
        const id = findPureReturnIdentity(node, tree, key)
        if (id !== null)
          recordGuard(id, { line: line(node), condition: node.expression?.getText(tree) ?? '' })
      }
      if (matchingGuards?.some(({ kind }) => kind === 'ts_if') && ts.isIfStatement(node)) {
        recordGuard(findGuardIdentity(node, tree, key), {
          line: line(node),
          condition: node.expression.getText(tree).replace(/\s+/g, ' '),
        })
      }
      if (matchingGuards !== undefined && ts.isIfStatement(node)) {
        const terms = new Map(
          matchingGuards.flatMap((entry) =>
            entry.kind === 'ts_if_term'
              ? [[JSON.stringify([entry.term, entry.local_const]), entry] as const]
              : [],
          ),
        )
        for (const guard of terms.values()) {
          const id = findTsTermIdentity(node, tree, key, guard)
          if (id !== null) recordGuard(id, { line: line(node), condition: guard.term })
        }
      }
      if (
        matchingGuards !== undefined &&
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'query'
      ) {
        const query = node.arguments[0]
        if (query !== undefined && ts.isStringLiteralLike(query)) {
          const { guards, scopes } = branchContext(node, tree)
          const args = node.arguments.slice(1).map((arg) => syntax(arg, tree))
          for (const guard of matchingGuards) {
            if (guard.kind !== 'ts_query_term') continue
            const id = findSqlGuardIdentity(guard, query.text, { guards, scopes, args })
            if (id !== null) recordGuard(id, { line: line(node), condition: guard.term })
          }
        }
      }
      const signal = (value: string) => {
        const { anchor, guards, scopes } = branchContext(node, tree)
        branches.push({
          branch_id: branchIdentity(
            key,
            value,
            { guards, scopes },
            {
              sink: syntax(node, tree),
              statement: syntax(anchor, tree),
            },
          ),
          consumer_id: key,
          line: line(node),
          signal: value,
          anchor: anchor.getText(tree).replace(/\s+/g, ' ').slice(0, 210),
        })
      }
      if (ts.isPropertyAssignment(node) && ts.isStringLiteral(node.initializer)) {
        const value = node.initializer.text
        const name = node.name.getText(tree).replace(/['"]/g, '')
        if (name === 'status' && stopStates.has(value)) signal(`status:${value}`)
        if (name === 'event' && value === 'issue_blocked') signal('ingress:issue_blocked')
      }
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'pauseActionTaskIfInGatewayInTx'
      ) {
        signal('call:pause_gateway_task')
      }
      if (
        ts.isCallExpression(node) &&
        /^assertManaged\w*StatusTransition$/.test(node.expression.getText(tree))
      ) {
        const target = node.arguments[1]
        if (target && ts.isStringLiteral(target) && stopStates.has(target.text))
          signal(`transition:${target.text}`)
      }
      if (
        ts.isStringLiteralLike(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)
      ) {
        const status = /\bSET\s+status\s*=\s*'([A-Z_]+)'/i.exec(node.text)?.[1]
        if (status && stopStates.has(status)) signal(`sql:${status}`)
        if (
          /FROM\s+managed_action_outbox\s+WHERE\s+status='UNCERTAIN'[\s\S]+LIMIT/i.test(node.text)
        ) {
          signal('sql:uncertain_window')
        }
        if (
          /FROM\s+managed_ticket_task\s+\w+[\s\S]+\bWHERE\b[\s\S]+status\s*=\s*'PR_READY'[\s\S]+\bLIMIT\b/i.test(
            node.text,
          )
        ) {
          signal('sql:ready_merge_window')
        }
      }
      ts.forEachChild(node, (child) => walk(child, symbol))
    }
    walk(tree, '<module>')
  }
  const consumers = catalog.flatMap((rule) =>
    rule.consumers.map((consumer) => {
      const key = `${consumer.file}#${consumer.symbol}`
      return {
        rule_id: rule.id,
        consumer_id: key,
        kind: consumer.kind,
        line: declarations.get(key) ?? references.get(key) ?? null,
        location: declarations.has(key)
          ? 'declaration'
          : references.has(key)
            ? 'call'
            : 'unresolved',
        evidence: rule.status === 'display_only_excluded' ? 'not_applicable' : 'unobserved',
      }
    }),
  )
  const counts = new Map<string, number>()
  const byBranch = new Map<string, StopBranchRegistration[]>()
  const rulesByConsumer = new Map<string, string[]>()
  for (const item of consumers)
    rulesByConsumer.set(item.consumer_id, [
      ...(rulesByConsumer.get(item.consumer_id) ?? []),
      item.rule_id,
    ])
  for (const branch of branches)
    counts.set(branch.branch_id, (counts.get(branch.branch_id) ?? 0) + 1)
  for (const entry of registrations)
    byBranch.set(entry.branch_id, [...(byBranch.get(entry.branch_id) ?? []), entry])
  const reviewsByBranch = new Map<string, StaticStopRuleAssessment[]>()
  for (const { branch_ids, ...assessment } of reviews) {
    for (const id of branch_ids)
      reviewsByBranch.set(id, [...(reviewsByBranch.get(id) ?? []), assessment])
  }
  const producers = inspectProducers(files, guardSites)
  const matchedProducers = new Set(
    producers.filter(({ binding }) => binding === 'matched').map(({ producer_id }) => producer_id),
  )
  const annotated = branches.map((branch) => {
    const entries = byBranch.get(branch.branch_id)
    const review = reviewsByBranch.get(branch.branch_id)
    const duplicate =
      counts.get(branch.branch_id) !== 1
        ? 'ambiguous_site'
        : (entries?.length ?? 0) > 1
          ? 'ambiguous_registration'
          : (review?.length ?? 0) > 1
            ? 'ambiguous_review'
            : null
    const registration = duplicate === null ? entries?.[0] : undefined
    const assessment: StaticStopRuleAssessment =
      duplicate === null && review?.[0] !== undefined
        ? normalizeAssessment(review[0], matchedProducers)
        : {
            classification: 'pending',
            owner_ticket: null,
            rule_id: null,
            rationale: '尚无按该分支核对的条件、结果与消费者证据。',
            wake: { kind: 'unknown', detail: '未追到可依赖的唤醒条件。' },
            source_refs: [`${branch.consumer_id.split('#')[0]}:${branch.line}`],
            confidence: 'unreviewed',
          }
    // R2 登记和 R3 分支归类是两条轴；静态归类从不证明实际执行。
    const reviewed = assessment.classification !== 'pending'
    const disposition = reviewed
      ? assessment.classification === 'exempt'
        ? 'exempt'
        : 'mapped'
      : (registration?.disposition ?? 'unknown')
    return {
      ...branch,
      catalogue_rules: rulesByConsumer.get(branch.consumer_id) ?? [],
      disposition,
      evidence: disposition === 'exempt' ? 'not_applicable' : 'unobserved',
      registration: registration ?? null,
      assessment: {
        ...assessment,
        ...(assessment.fixture ? { fixture_argv: stopRuleFixtureArgv(assessment.fixture) } : {}),
      },
      reason:
        duplicate ??
        (disposition === 'unknown'
          ? review === undefined
            ? 'no_branch_registration'
            : 'review_pending'
          : null),
    }
  })
  const stale = registrations.filter((entry) => !counts.has(entry.branch_id))
  const staleReviews = [...reviewsByBranch.keys()].filter((id) => !counts.has(id))
  const pending = annotated.filter((branch) => branch.assessment.classification === 'pending')
  const unregistered = annotated.filter((branch) => branch.disposition === 'unknown')
  const unresolved = consumers.filter((item) => item.line === null)
  return {
    scope: 'static_candidates_only',
    review_source: STOP_REVIEW_SOURCE,
    producers,
    invalid_producers: producers
      .filter(({ binding }) => binding !== 'matched')
      .map(({ producer_id }) => producer_id),
    manual_pending: STOP_RULE_MANUAL_PENDING.filter((gap) =>
      gap.source_refs.some((ref) => files.has(ref.slice(0, ref.lastIndexOf(':')))),
    ).map((gap) => ({
      ...gap,
      ...(gap.fixture ? { fixture_argv: stopRuleFixtureArgv(gap.fixture) } : {}),
      evidence: 'unobserved' as const,
    })),
    classification_counts: {
      hard: annotated.filter((branch) => branch.assessment.classification === 'hard').length,
      soft: annotated.filter((branch) => branch.assessment.classification === 'soft').length,
      result: annotated.filter((branch) => branch.assessment.classification === 'result').length,
      composite: annotated.filter((branch) => branch.assessment.classification === 'composite')
        .length,
      exempt: annotated.filter((branch) => branch.assessment.classification === 'exempt').length,
      pending: pending.length,
    },
    stale_reviews: staleReviews,
    rules: catalog.length,
    consumers,
    unresolved,
    stale_registrations: stale,
    branches: annotated,
    mapped: annotated.filter((branch) => branch.disposition === 'mapped').length,
    exempt: annotated.filter((branch) => branch.disposition === 'exempt').length,
    unregistered,
    unregistered_symbols: new Set(unregistered.map((branch) => branch.consumer_id)).size,
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = new Map<string, string>()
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
  for (const path of paths.split('\0')) {
    if ((path.endsWith('.ts') && !path.endsWith('.test.ts')) || path.endsWith('.sql'))
      files.set(path, readFileSync(path, 'utf8'))
  }
  const report = auditStopRuleConsumers(files)
  console.log(
    JSON.stringify(
      {
        base_commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        scanned_files: files.size,
        source_digest: `sha256:${sha256CanonicalJson([...files].map(([file, text]) => [file, sha256Text(text)]))}`,
        ...report,
      },
      null,
      2,
    ),
  )
  if (
    process.argv.includes('--strict') &&
    (report.unregistered.length ||
      report.unresolved.length ||
      report.stale_registrations.length ||
      report.stale_reviews.length ||
      report.invalid_producers.length ||
      report.manual_pending.length ||
      report.classification_counts.pending)
  ) {
    process.exitCode = 1
  }
}
