/**
 * C4：managed 状态集合与转移表 ⟷ `docs/managed-state-machine.md` 双向一致性检查。
 *
 * 比对范围（与 `src/control/managed/state-machine.ts` 1-to-1 对齐）：
 *   1. Workflow 状态集（`MANAGED_WORKFLOW_STATUSES`）
 *   2. Ticket 状态集（`MANAGED_TICKET_STATUSES`）
 *   3. Workflow 转移表（`MW-001`..`MW-020`：`id / from / trigger / to / guardText`）
 *   4. Ticket 转移表（`MT-001`..`MT-030`：`id / from / trigger / to / guardText`）
 *
 * 只做双向比对，不从文档生成代码；空表、坏行、重复 ID 与缺行均失败。
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  MANAGED_TICKET_STATUSES,
  MANAGED_TICKET_TRANSITIONS,
  MANAGED_WORKFLOW_STATUSES,
  MANAGED_WORKFLOW_TRANSITIONS,
  type ManagedTicketTransitionRule,
  type ManagedWorkflowTransitionRule,
} from '../src/control/managed/state-machine.js'

const DEFAULT_DOC = 'docs/managed-state-machine.md'
const ESCAPED_PIPE = '\u0000'
const MW_ROW = /^\s*\|?\s*`?MW-[^|`]*`?\s*\|/
const MT_ROW = /^\s*\|?\s*`?MT-[^|`]*`?\s*\|/
const MW_ID = /^MW-\d{3}$/
const MT_ID = /^MT-\d{3}$/

type ProblemSource = 'workflow-doc' | 'workflow-code' | 'ticket-doc' | 'ticket-code'

export interface TransitionDocProblem {
  readonly source: ProblemSource
  readonly line: number | null
  readonly message: string
}

export interface TransitionCheckReport {
  readonly workflowDocCount: number
  readonly workflowCodeCount: number
  readonly ticketDocCount: number
  readonly ticketCodeCount: number
  readonly problems: readonly TransitionDocProblem[]
}

interface ParsedRule {
  readonly id: string
  readonly line: number
  readonly from: string
  readonly trigger: string
  readonly to: string
  readonly guardText: string
}

const stripCode = (value: string): string => value.replace(/`/g, '').trim()

function splitRow(line: string): string[] {
  return line
    .replace(/\\\|/g, ESCAPED_PIPE)
    .split('|')
    .map((cell) => cell.replaceAll(ESCAPED_PIPE, '\\|').trim())
    .filter((_, idx, arr) => !((idx === 0 || idx === arr.length - 1) && arr[idx]?.trim() === ''))
}

function parseTable(
  documentText: string,
  rowPattern: RegExp,
  idPattern: RegExp,
  source: ProblemSource,
): { rows: ParsedRule[]; problems: TransitionDocProblem[] } {
  const rows: ParsedRule[] = []
  const problems: TransitionDocProblem[] = []
  const seen = new Set<string>()
  const lines = documentText.split(/\r?\n/)

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i] ?? ''
    if (!rowPattern.test(rawLine)) continue
    const lineNo = i + 1
    const cells = splitRow(rawLine)
    if (cells.length < 5) {
      problems.push({ source, line: lineNo, message: `行格式不完整，期望 5 列：${rawLine.trim()}` })
      continue
    }
    const id = stripCode(cells[0] ?? '')
    const from = stripCode(cells[1] ?? '')
    const trigger = stripCode(cells[2] ?? '')
    const to = stripCode(cells[3] ?? '')
    const guardText = stripCode(cells[4] ?? '')

    if (!idPattern.test(id)) {
      problems.push({ source, line: lineNo, message: `非法转移 ID：${id}` })
      continue
    }
    if (seen.has(id)) {
      problems.push({ source, line: lineNo, message: `文档存在重复转移 ID：${id}` })
      continue
    }
    seen.add(id)
    rows.push({ id, line: lineNo, from, trigger, to, guardText })
  }
  return { rows, problems }
}

function parseStatusSetFromHostTable(
  documentText: string,
  hostName: string,
  source: ProblemSource,
): { statuses: string[]; problems: TransitionDocProblem[] } {
  const problems: TransitionDocProblem[] = []
  const escaped = hostName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const rowRe = new RegExp(`^\\s*\\|\\s*\`?${escaped}\`?\\s*\\|`)
  const lines = documentText.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (!rowRe.test(line)) continue
    const cells = splitRow(line)
    const rawList = cells[1] ?? ''
    const statuses = [...rawList.matchAll(/`([A-Z][A-Z0-9_]*)`/g)].map((m) => m[1] ?? '')
    if (statuses.length === 0) {
      problems.push({ source, line: i + 1, message: `${hostName} 状态清单为空` })
    }
    return { statuses, problems }
  }
  problems.push({ source, line: null, message: `缺少 ${hostName} 状态集合表行` })
  return { statuses: [], problems }
}

function compareStatusSets(
  label: string,
  docStatuses: readonly string[],
  codeStatuses: readonly string[],
  docSource: ProblemSource,
  codeSource: ProblemSource,
): TransitionDocProblem[] {
  const problems: TransitionDocProblem[] = []
  const docSet = new Set(docStatuses)
  const codeSet = new Set(codeStatuses)
  for (const s of codeSet) {
    if (!docSet.has(s)) {
      problems.push({ source: docSource, line: null, message: `${label} 文档缺少状态 ${s}` })
    }
  }
  for (const s of docSet) {
    if (!codeSet.has(s)) {
      problems.push({ source: codeSource, line: null, message: `${label} 代码缺少状态 ${s}` })
    }
  }
  return problems
}

function compareTransitions(
  label: string,
  docRows: readonly ParsedRule[],
  codeRules: readonly (ManagedWorkflowTransitionRule | ManagedTicketTransitionRule)[],
  docSource: ProblemSource,
  codeSource: ProblemSource,
): TransitionDocProblem[] {
  const problems: TransitionDocProblem[] = []
  if (docRows.length === 0) {
    problems.push({ source: docSource, line: null, message: `${label} 文档转移表为空` })
    return problems
  }
  if (codeRules.length === 0) {
    problems.push({ source: codeSource, line: null, message: `${label} 代码转移表为空` })
    return problems
  }

  const docById = new Map(docRows.map((r) => [r.id, r]))
  const codeById = new Map<string, ManagedWorkflowTransitionRule | ManagedTicketTransitionRule>()
  for (const rule of codeRules) {
    if (codeById.has(rule.id)) {
      problems.push({
        source: codeSource,
        line: null,
        message: `${label} 代码存在重复 ID：${rule.id}`,
      })
    }
    codeById.set(rule.id, rule)
  }

  for (const docRow of docRows) {
    const codeRule = codeById.get(docRow.id)
    if (codeRule === undefined) {
      problems.push({
        source: codeSource,
        line: docRow.line,
        message: `${label} 文档声明了 ${docRow.id}，但代码转移表缺失`,
      })
      continue
    }
    const codeGuard = codeRule.guardText ?? ''
    if (
      docRow.from !== codeRule.from ||
      docRow.trigger !== codeRule.trigger ||
      docRow.to !== codeRule.to ||
      docRow.guardText !== codeGuard
    ) {
      problems.push({
        source: docSource,
        line: docRow.line,
        message:
          `${label} ${docRow.id} 不一致：` +
          `文档=[${docRow.from} / ${docRow.trigger} / ${docRow.to} / ${docRow.guardText}] vs ` +
          `代码=[${codeRule.from} / ${codeRule.trigger} / ${codeRule.to} / ${codeGuard}]`,
      })
    }
  }

  for (const codeRule of codeRules) {
    if (!docById.has(codeRule.id)) {
      problems.push({
        source: docSource,
        line: null,
        message: `${label} 代码定义了 ${codeRule.id}，但文档转移表缺失`,
      })
    }
  }

  return problems
}

export function checkManagedTransitionDocs(documentText: string): TransitionCheckReport {
  const wfTable = parseTable(documentText, MW_ROW, MW_ID, 'workflow-doc')
  const tkTable = parseTable(documentText, MT_ROW, MT_ID, 'ticket-doc')
  const wfStatuses = parseStatusSetFromHostTable(documentText, 'managed_workflow', 'workflow-doc')
  const tkStatuses = parseStatusSetFromHostTable(documentText, 'managed_ticket_task', 'ticket-doc')

  return {
    workflowDocCount: wfTable.rows.length,
    workflowCodeCount: MANAGED_WORKFLOW_TRANSITIONS.length,
    ticketDocCount: tkTable.rows.length,
    ticketCodeCount: MANAGED_TICKET_TRANSITIONS.length,
    problems: [
      ...wfStatuses.problems,
      ...tkStatuses.problems,
      ...compareStatusSets(
        'Workflow',
        wfStatuses.statuses,
        MANAGED_WORKFLOW_STATUSES,
        'workflow-doc',
        'workflow-code',
      ),
      ...compareStatusSets(
        'Ticket',
        tkStatuses.statuses,
        MANAGED_TICKET_STATUSES,
        'ticket-doc',
        'ticket-code',
      ),
      ...wfTable.problems,
      ...tkTable.problems,
      ...compareTransitions(
        'Workflow',
        wfTable.rows,
        MANAGED_WORKFLOW_TRANSITIONS,
        'workflow-doc',
        'workflow-code',
      ),
      ...compareTransitions(
        'Ticket',
        tkTable.rows,
        MANAGED_TICKET_TRANSITIONS,
        'ticket-doc',
        'ticket-code',
      ),
    ],
  }
}

function main(docPath: string): void {
  let text: string
  try {
    text = readFileSync(docPath, 'utf8')
  } catch (error) {
    console.error(
      `✗ 无法读取 ${docPath}：${error instanceof Error ? error.message : String(error)}`,
    )
    process.exitCode = 1
    return
  }
  const report = checkManagedTransitionDocs(text)
  if (report.problems.length > 0) {
    const details = report.problems
      .map(
        ({ source, line, message }) =>
          `  ${line === null ? source : `${source}:${line}`}  ${message}`,
      )
      .join('\n')
    console.error(
      `✗ C4 managed 转移表比对失败（${report.problems.length} 项，文档 ${docPath}）\n${details}\n\n` +
        '改动任一侧后，另一侧必须同步：\n' +
        `  ${docPath}\n` +
        '  src/control/managed/state-machine.ts',
    )
    process.exitCode = 1
    return
  }
  console.log(
    `✓ C4 managed 转移表一致（Workflow ${report.workflowDocCount} 条、Ticket ${report.ticketDocCount} 条：id / from / trigger / to / guardText 及状态全集双向同步）`,
  )
}

const entryPath = process.argv[1]
if (entryPath !== undefined && pathToFileURL(resolve(entryPath)).href === import.meta.url) {
  main(process.argv[2] ?? DEFAULT_DOC)
}
