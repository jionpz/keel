import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MAX_AUTO_MERGE_FILES,
  DEFAULT_PROTECTED_PATHS,
  effectiveProtectedPaths,
  evaluateRedline,
  matchesProtectedPath,
  validateMaxAutoMergeFiles,
  validateMergeMethod,
  validateProtectedPaths,
} from './redline-policy.js'

describe('redline-policy', () => {
  it('默认路径基线在未配置（null/undefined）时生效，显式空数组清空路径红线', () => {
    expect(effectiveProtectedPaths(null)).toEqual(DEFAULT_PROTECTED_PATHS)
    expect(effectiveProtectedPaths(undefined)).toEqual(DEFAULT_PROTECTED_PATHS)
    expect(effectiveProtectedPaths([])).toEqual([])
    expect(effectiveProtectedPaths(['src/auth/**'])).toEqual(['src/auth/**'])
  })

  it('validateMergeMethod / validateMaxAutoMergeFiles 拒绝非法值', () => {
    expect(validateMergeMethod('squash')).toEqual({ ok: true, value: 'squash' })
    expect(validateMergeMethod('merge')).toEqual({ ok: true, value: 'merge' })
    expect(validateMergeMethod('rebase')).toEqual({ ok: true, value: 'rebase' })
    expect(validateMergeMethod('fast-forward').ok).toBe(false)

    expect(validateMaxAutoMergeFiles(0)).toEqual({ ok: true, value: 0 })
    expect(validateMaxAutoMergeFiles(30)).toEqual({ ok: true, value: 30 })
    expect(validateMaxAutoMergeFiles(1000)).toEqual({ ok: true, value: 1000 })
    expect(validateMaxAutoMergeFiles(-1).ok).toBe(false)
    expect(validateMaxAutoMergeFiles(1001).ok).toBe(false)
    expect(validateMaxAutoMergeFiles(1.5).ok).toBe(false)
    expect(validateMaxAutoMergeFiles('30').ok).toBe(false)
  })

  it('validateProtectedPaths 拒绝路径穿越、绝对路径、尾部斜杠并去重', () => {
    expect(validateProtectedPaths([])).toEqual({ ok: true, value: [] })
    expect(validateProtectedPaths(['migrations/**', 'docs/schemas/**', 'migrations/**'])).toEqual({
      ok: true,
      value: ['migrations/**', 'docs/schemas/**'],
    })

    expect(validateProtectedPaths(['/etc/passwd']).ok).toBe(false)
    expect(validateProtectedPaths(['../secrets/**']).ok).toBe(false)
    expect(validateProtectedPaths(['src/../auth/**']).ok).toBe(false)
    expect(validateProtectedPaths(['migrations/']).ok).toBe(false)
    expect(validateProtectedPaths(['a\\b']).ok).toBe(false)
    expect(validateProtectedPaths(['']).ok).toBe(false)
  })

  it('matchesProtectedPath 支持 **、*、? 与多层嵌套匹配', () => {
    expect(matchesProtectedPath('.github/workflows/ci.yml', '.github/workflows/**')).toBe(true)
    expect(
      matchesProtectedPath('.github/workflows/nested/deploy.yml', '.github/workflows/**'),
    ).toBe(true)
    expect(matchesProtectedPath('migrations/001_init.sql', 'migrations/**')).toBe(true)
    expect(matchesProtectedPath('docs/schemas/managed/action.json', 'docs/schemas/**')).toBe(true)
    expect(matchesProtectedPath('a/b/auth/c.ts', '**/auth/**')).toBe(true)
    expect(matchesProtectedPath('auth/login.ts', '**/auth/**')).toBe(true)
    expect(matchesProtectedPath('src/file-1.ts', 'src/file-?.ts')).toBe(true)
    expect(matchesProtectedPath('src/file-10.ts', 'src/file-?.ts')).toBe(false)
    expect(matchesProtectedPath('src/control/service.ts', 'migrations/**')).toBe(false)
    expect(matchesProtectedPath('../migrations/001.sql', 'migrations/**')).toBe(false)
  })

  it('evaluateRedline 正确判定默认红线、文件数超限与显式清空场景', () => {
    expect(
      evaluateRedline({
        changedFiles: ['src/index.ts', 'src/index.test.ts'],
        protectedPaths: null,
        maxAutoMergeFiles: DEFAULT_MAX_AUTO_MERGE_FILES,
      }),
    ).toEqual({ triggered: false, fileCount: 2 })

    const hitPath = evaluateRedline({
      changedFiles: ['src/index.ts', 'migrations/1000000000032_zero-touch.sql'],
      protectedPaths: null,
      maxAutoMergeFiles: DEFAULT_MAX_AUTO_MERGE_FILES,
    })
    expect(hitPath).toMatchObject({
      triggered: true,
      matchedFiles: ['migrations/1000000000032_zero-touch.sql'],
      fileCount: 2,
    })

    const manyFiles = Array.from({ length: 31 }, (_, idx) => `src/file-${idx}.ts`)
    const hitCount = evaluateRedline({
      changedFiles: manyFiles,
      protectedPaths: null,
      maxAutoMergeFiles: DEFAULT_MAX_AUTO_MERGE_FILES,
    })
    expect(hitCount).toMatchObject({
      triggered: true,
      matchedFiles: [],
      fileCount: 31,
    })

    // 显式清空受保护路径且文件数设为 0（不限）时，任何路径和规模都不触发红线
    expect(
      evaluateRedline({
        changedFiles: [...manyFiles, 'migrations/001.sql', '.github/workflows/ci.yml'],
        protectedPaths: [],
        maxAutoMergeFiles: 0,
      }),
    ).toEqual({ triggered: false, fileCount: 33 })
  })
})
