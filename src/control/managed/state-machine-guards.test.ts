import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { checkPuritySource } from '../../../scripts/check-purity.js'
import { checkManagedTransitionDocs } from '../../../scripts/check-transition-table.js'
import { MANAGED_TICKET_TRANSITIONS, MANAGED_WORKFLOW_TRANSITIONS } from './state-machine.js'

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)))

describe('C3 纯度守卫（checkPuritySource）正反例回归', () => {
  it('现役 src/control/managed/state-machine.ts 零违规通过', () => {
    const source = readFileSync(resolve(REPO_ROOT, 'src/control/managed/state-machine.ts'), 'utf8')
    expect(checkPuritySource('src/control/managed/state-machine.ts', source)).toEqual([])
  })

  it('反例：检出 Date.now / new Date / Math.random / process.* / globalThis / dynamic import', () => {
    const impure = [
      'export function bad(x: number) {',
      '  const a = Date.now()',
      '  const b = new Date()',
      '  const c = Math.random()',
      '  const d = process.env.NODE_ENV',
      '  const e = globalThis',
      '  const f = import("node:fs")',
      '  return [x, a, b, c, d, e, f]',
      '}',
    ].join('\n')
    const violations = checkPuritySource('synthetic-impure.ts', impure)
    const labels = violations.map((v) => v.label)
    expect(labels).toContain('Date.now()')
    expect(labels).toContain('new Date()')
    expect(labels).toContain('Math.random()')
    expect(labels).toContain('process.*')
    expect(labels).toContain('globalThis')
    expect(labels).toContain('dynamic import()')
    expect(violations.find((v) => v.label === 'Date.now()')?.line).toBe(2)
  })

  it('注释中提及禁用全局名不会误报', () => {
    const commented = [
      '// 禁止调用 Date.now() 与 process.env',
      '/* 也不要使用 Math.random() 或 new Date() */',
      'export const pure = (a: number, b: number) => a + b',
    ].join('\n')
    expect(checkPuritySource('comment-only.ts', commented)).toEqual([])
  })
})

describe('C4 状态机转移表守卫（checkManagedTransitionDocs）正反例回归', () => {
  const realDoc = readFileSync(resolve(REPO_ROOT, 'docs/managed-state-machine.md'), 'utf8')

  it('现役 docs/managed-state-machine.md 与代码转移表完全一致', () => {
    const report = checkManagedTransitionDocs(realDoc)
    expect(report.problems).toEqual([])
    expect(report.workflowDocCount).toBe(MANAGED_WORKFLOW_TRANSITIONS.length)
    expect(report.ticketDocCount).toBe(MANAGED_TICKET_TRANSITIONS.length)
  })

  it('防假绿反例：空文档（解析到 0 行）必须报红', () => {
    const report = checkManagedTransitionDocs('')
    expect(report.workflowDocCount).toBe(0)
    expect(report.ticketDocCount).toBe(0)
    expect(report.problems.length).toBeGreaterThan(0)
  })

  it('反例：删掉一条 MW 规则、篡改一条 MT 目标态、或重复规则 ID 必须分别报红', () => {
    const missingMw = realDoc.replace(/^.*`MW-001`.*\r?\n/m, '')
    expect(
      checkManagedTransitionDocs(missingMw).problems.some((p) => p.message.includes('MW-001')),
    ).toBe(true)

    const mutatedMt = realDoc.replace(
      /(\|\s*`MT-001`\s*\|\s*`READY`\s*\|\s*`ClaimStage`\s*\|\s*)`RUNNING`/,
      '$1`DONE`',
    )
    expect(mutatedMt).not.toBe(realDoc)
    expect(
      checkManagedTransitionDocs(mutatedMt).problems.some((p) => p.message.includes('MT-001')),
    ).toBe(true)

    const mw001Line = realDoc.split(/\r?\n/).find((line) => line.includes('`MW-001`'))
    expect(mw001Line).toBeDefined()
    const dupMw = `${realDoc}\n${mw001Line ?? ''}\n`
    expect(
      checkManagedTransitionDocs(dupMw).problems.some(
        (p) => p.message.includes('重复') && p.message.includes('MW-001'),
      ),
    ).toBe(true)
  })

  it('反例：删掉宿主状态全集中的任一状态必须报红', () => {
    const missingStatus = realDoc.replace('`ROUTING`、`READY`', '`READY`')
    expect(missingStatus).not.toBe(realDoc)
    expect(
      checkManagedTransitionDocs(missingStatus).problems.some((p) => p.message.includes('ROUTING')),
    ).toBe(true)
  })
})
