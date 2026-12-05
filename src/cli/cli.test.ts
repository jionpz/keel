/**
 * keel CLI 单测 —— argv 解析与命令分发。
 *
 * 只测纯函数层（parseArgs / resolveHarness / resolveOptionalModel）与帮助输出；
 * 不 spawn 进程、不连 DB。
 */

import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { parseArgs } from './argv.js'
import {
  createHarnessAdapter,
  HARNESS_IDS,
  resolveHarness,
  resolveOptionalModel,
} from './harness-options.js'
import { pollerMain } from './poller.js'
import { HELP, VERSION } from './run.js'
import { SERVICE_HELP } from './service.js'

describe('parseArgs(零依赖 argv 解析)', () => {
  it('位置参数 + 标志值', () => {
    const p = parseArgs(['task-1', '--max-steps', '40', '--ci', 'passed'])
    expect(p.positionals).toEqual(['task-1'])
    expect(p.flags['max-steps']).toBe(40)
    expect(p.flags.ci).toBe('passed')
  })

  it('布尔标志(无值)', () => {
    const p = parseArgs(['--interval', '5000'])
    expect(p.flags.interval).toBe(5000)
    const p2 = parseArgs(['--once'])
    expect(p2.flags.once).toBe(true)
  })

  it('--help 捕获', () => {
    const p = parseArgs(['--help'])
    expect(p.flags.help).toBe(true)
  })

  it('空白值保留为字符串，不被 Number() 归成 0', () => {
    expect(parseArgs(['--label', '   ']).flags.label).toBe('   ')
    expect(parseArgs(['--label', '0']).flags.label).toBe(0)
  })

  it('未知位置参数保留', () => {
    const p = parseArgs(['managed', 'abc', '--events'])
    expect(p.positionals).toEqual(['managed', 'abc'])
    expect(p.flags.events).toBe(true)
  })
})

describe('命令分发 · switch 分支与 HELP 清单不得漂移', () => {
  const source = readFileSync(new URL('./run.ts', import.meta.url), 'utf8')

  function dispatchedCommands(): string[] {
    return [...source.matchAll(/^\s*case '([^']+)':/gm)]
      .map((m) => m[1] as string)
      .filter((c) => !c.startsWith('-'))
      .sort()
  }

  function documentedCommands(): string[] {
    const block = source.match(/^当前工作流:\n([\s\S]*?)\n\n/m)
    expect(block?.[1]).toBeDefined()
    return [...(block?.[1] ?? '').matchAll(/^ {2}([a-z][a-z-]*)[ \t]/gm)]
      .map((match) => match[1] as string)
      .sort()
  }

  it('两份清单逐项一致', () => {
    const dispatched = dispatchedCommands()
    expect(dispatched.length).toBeGreaterThan(0)
    expect(documentedCommands()).toEqual(dispatched)
  })

  it('已移除 legacy-v01 独立命令', () => {
    const cmds = dispatchedCommands()
    for (const removed of [
      'run-task',
      'run-issue',
      'ingest-issue',
      'decide',
      'answer',
      'pause',
      'resume',
      'takeover',
      'timer-worker',
      'migrate-repo',
    ]) {
      expect(cmds).not.toContain(removed)
    }
  })

  it('poller / register-repo / serve / managed 已接线', () => {
    const cmds = dispatchedCommands()
    expect(cmds).toContain('register-repo')
    expect(cmds).toContain('poller')
    expect(cmds).toContain('serve')
    expect(cmds).toContain('managed')
  })

  it('register-repo 的 --local-path 与 --issue-label 出现在 HELP 中', () => {
    const register = source.split('\n').find((l) => l.trimStart().startsWith('register-repo '))
    expect(register, 'HELP 里找不到 register-repo 行').toBeDefined()
    expect(register).toContain('--local-path')
    expect(register).toContain('--issue-label')

    const poller = source.split('\n').find((l) => l.trimStart().startsWith('poller '))
    expect(poller, 'HELP 里找不到 poller 行').toBeDefined()
    expect(poller).toContain('--interval')
  })
})

describe('--harness 取值清单不得漂移', () => {
  function harnessFlagLists(src: string): string[] {
    return [...src.matchAll(/--harness ([a-z]+(?:\|[a-z]+)+)/g)].map((m) => m[1] as string)
  }

  it('每处帮助文本里的 --harness 清单都与 HARNESS_IDS 一致', () => {
    const expected = HARNESS_IDS.join('|')
    expect(HARNESS_IDS.length).toBeGreaterThan(1)
    for (const file of ['./run.ts', './poller.ts', './service.ts', './managed.ts']) {
      const lists = harnessFlagLists(readFileSync(new URL(file, import.meta.url), 'utf8'))
      expect(lists.length, `${file} 未列出 --harness 取值`).toBeGreaterThan(0)
      for (const list of lists) {
        expect(list, `${file} 的 --harness 清单漂移`).toBe(expected)
      }
    }
  })
})

describe('resolveHarness · CLI > env > 缺省 omp，非法拒绝', () => {
  it('都不给 → 缺省 omp', () => {
    const r = resolveHarness(undefined, undefined)
    expect(r.ok && r.value).toBe('omp')
  })

  it('--harness 取值原样(trim)', () => {
    const r = resolveHarness('  claude  ', 'omp')
    expect(r.ok && r.value).toBe('claude')
  })

  it('KEEL_HARNESS 在无 CLI 时生效', () => {
    const r = resolveHarness(undefined, '  claude  ')
    expect(r.ok && r.value).toBe('claude')
  })

  it('CLI 覆盖 env', () => {
    const r = resolveHarness('claude', 'omp')
    expect(r.ok && r.value).toBe('claude')
  })

  it('空白 CLI 拒绝，不回退 omp', () => {
    for (const cli of ['', '   ', true] as const) {
      const r = resolveHarness(cli, 'omp')
      expect(r.ok).toBe(false)
      if (r.ok) return
      expect(r.error.kind).toBe('CAPABILITY_UNSUPPORTED')
      expect(r.error.retryable).toBe(false)
    }
  })

  it('空白 KEEL_HARNESS 拒绝，不回退 omp', () => {
    const r = resolveHarness(undefined, '   ')
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.kind).toBe('CAPABILITY_UNSUPPORTED')
    expect(r.error.detail).toMatch(/KEEL_HARNESS/)
  })

  it('CLI 支持 codex', () => {
    const r = resolveHarness('codex', undefined)
    expect(r.ok && r.value).toBe('codex')
  })

  it('非法 id 拒绝，不回退 omp', () => {
    const r = resolveHarness('unknown-harness', undefined)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.kind).toBe('CAPABILITY_UNSUPPORTED')
    expect(r.error.detail).toMatch(/unknown-harness/)
  })

  it('parseArgs 的 --harness 无值(布尔 true)拒绝', () => {
    const p = parseArgs(['task-1', '--harness'])
    expect(p.flags.harness).toBe(true)
    const r = resolveHarness(p.flags.harness, undefined)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error.kind).toBe('CAPABILITY_UNSUPPORTED')
  })
})

describe('resolveOptionalModel · 都不给是 undefined，不套 omp 缺省', () => {
  it('都不给 → undefined（避免把一个 harness 的模型串给另一个）', () => {
    const r = resolveOptionalModel(undefined, undefined)
    expect(r.ok && r.value).toBeUndefined()
  })

  it('有 CLI 时原样 trim，不套缺省', () => {
    const r = resolveOptionalModel('  opus  ', undefined)
    expect(r.ok && r.value).toBe('opus')
  })
})

describe('createHarnessAdapter', () => {
  it('缺省 omp；claude 的 harness_id 是 claude', () => {
    expect(createHarnessAdapter('omp', undefined).describe().harness_id).toBe('omp')
    expect(createHarnessAdapter('claude', undefined).describe().harness_id).toBe('claude')
    expect(createHarnessAdapter('claude', undefined).describe().cost_basis).toBe('estimated')
  })
})

describe('CLI 版本与 package.json 对齐', () => {
  it('VERSION 等于 package.json 的 version', () => {
    const pkg = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { version: string }
    expect(VERSION).toBe(pkg.version)
  })
})

describe('managed 接入帮助文案与全局入口', () => {
  it('HELP 与 SERVICE_HELP 反映 managed 接入与 KEEL_JSTACK_ROUTE_PACKAGE', () => {
    expect(HELP).toContain('managed')
    expect(HELP).toContain('--route-package <file>')
    expect(SERVICE_HELP).toContain('KEEL_JSTACK_ROUTE_PACKAGE')
  })

  it('poller --help 说明 managed 接入、关闭对账、重驱动与 KEEL_JSTACK_ROUTE_PACKAGE', async () => {
    const lines: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((msg: unknown) => {
      lines.push(String(msg))
    })
    try {
      await pollerMain(['--help'])
    } finally {
      spy.mockRestore()
    }
    const output = lines.join('\n')
    expect(output).toContain('managed')
    expect(output).toContain('KEEL_JSTACK_ROUTE_PACKAGE')
    expect(output).toContain('PR_READY')
  })
})
