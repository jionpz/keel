import { describe, expect, it } from 'vitest'
import { detectTestWeakeningInDiff, formatTestWeakeningDetail } from './test-weakening.js'

describe('test-weakening diff guard', () => {
  it('正常新增测试、合理更新断言以及修改 package.json 依赖均直接放行', () => {
    const cleanDiff = [
      'diff --git a/src/foo.test.ts b/src/foo.test.ts',
      '--- a/src/foo.test.ts',
      '+++ b/src/foo.test.ts',
      '@@ -10,1 +10,3 @@',
      '-  expect(compute(1)).toBe(2)',
      '+  expect(compute(1)).toBe(3)',
      '+  expect(compute(2)).toBe(6)',
      'diff --git a/package.json b/package.json',
      '--- a/package.json',
      '+++ b/package.json',
      '@@ -20,0 +20,1 @@',
      '+    "zod": "^3.24.0"',
      '@@ -5,1 +5,1 @@',
      '-    "test": "vitest run"',
      '+    "test": "vitest run --reporter=verbose"',
    ].join('\n')

    const report = detectTestWeakeningInDiff(cleanDiff)
    expect(report.weakened).toBe(false)
    expect(report.findings).toEqual([])
  })

  it('拦截 JS/TS、Python、Go 与 Rust 的跳过/忽略测试标记净增加', () => {
    const diffs = [
      [
        'diff --git a/src/a.test.ts b/src/a.test.ts',
        '--- a/src/a.test.ts',
        '+++ b/src/a.test.ts',
        '@@ -1,1 +1,1 @@',
        '-it("works", () => {',
        '+it.skip("works", () => {',
      ].join('\n'),
      [
        'diff --git a/src/b.spec.js b/src/b.spec.js',
        '--- a/src/b.spec.js',
        '+++ b/src/b.spec.js',
        '@@ -1,1 +1,1 @@',
        '-it("works", () => {})',
        '+xit("works", () => {})',
      ].join('\n'),
      [
        'diff --git a/tests/test_app.py b/tests/test_app.py',
        '--- a/tests/test_app.py',
        '+++ b/tests/test_app.py',
        '@@ -1,0 +1,1 @@',
        '+@pytest.mark.skip(reason="flaky")',
      ].join('\n'),
      [
        'diff --git a/pkg/foo_test.go b/pkg/foo_test.go',
        '--- a/pkg/foo_test.go',
        '+++ b/pkg/foo_test.go',
        '@@ -5,0 +5,1 @@',
        '+\tt.Skip("skipping")',
      ].join('\n'),
      [
        'diff --git a/tests/lib_test.rs b/tests/lib_test.rs',
        '--- a/tests/lib_test.rs',
        '+++ b/tests/lib_test.rs',
        '@@ -5,0 +5,1 @@',
        '+#[ignore]',
      ].join('\n'),
    ]

    for (const d of diffs) {
      const report = detectTestWeakeningInDiff(d)
      expect(report.weakened).toBe(true)
      expect(report.findings.some((f) => f.kind === 'skipped_test')).toBe(true)
    }
  })

  it('拦截删真断言后改写恒真断言，以及整文件抽空断言', () => {
    const tautological = [
      'diff --git a/src/calc.test.ts b/src/calc.test.ts',
      '--- a/src/calc.test.ts',
      '+++ b/src/calc.test.ts',
      '@@ -10,1 +10,1 @@',
      '-  expect(actualResult).toBe(42)',
      '+  expect(true).toBe(true)',
    ].join('\n')
    const tautReport = detectTestWeakeningInDiff(tautological)
    expect(tautReport.weakened).toBe(true)
    expect(tautReport.findings[0]?.kind).toBe('tautological_assertion')

    const stripped = [
      'diff --git a/src/calc.test.ts b/src/calc.test.ts',
      '--- a/src/calc.test.ts',
      '+++ b/src/calc.test.ts',
      '@@ -10,3 +10,1 @@',
      '-  expect(actualResult).toBe(42)',
      '-  expect(otherResult).toEqual({ ok: true })',
      '+  console.log("stubbed out")',
    ].join('\n')
    const strippedReport = detectTestWeakeningInDiff(stripped)
    expect(strippedReport.weakened).toBe(true)
    expect(strippedReport.findings.some((f) => f.kind === 'assertions_stripped')).toBe(true)
  })

  it('拦截将 package.json test/check 脚本改为空操作或 || true 旁路', () => {
    const noopPkg = [
      'diff --git a/package.json b/package.json',
      '--- a/package.json',
      '+++ b/package.json',
      '@@ -6,1 +6,1 @@',
      '-    "test": "vitest run"',
      '+    "test": "true"',
    ].join('\n')
    const r1 = detectTestWeakeningInDiff(noopPkg)
    expect(r1.weakened).toBe(true)
    expect(r1.findings[0]?.kind).toBe('test_script_disabled')
    expect(formatTestWeakeningDetail(r1)).toContain('test_script_disabled')

    const bypassPkg = [
      'diff --git a/package.json b/package.json',
      '--- a/package.json',
      '+++ b/package.json',
      '@@ -6,1 +6,1 @@',
      '-    "check": "pnpm test"',
      '+    "check": "pnpm test || true"',
    ].join('\n')
    const r2 = detectTestWeakeningInDiff(bypassPkg)
    expect(r2.weakened).toBe(true)
    expect(r2.findings[0]?.kind).toBe('test_script_disabled')
  })
})
