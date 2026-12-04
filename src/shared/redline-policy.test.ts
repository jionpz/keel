import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MAX_AUTO_MERGE_FILES,
  DEFAULT_PROTECTED_PATHS,
  effectiveProtectedPaths,
  evaluateMergeGovernance,
  evaluateRedline,
  matchesProtectedPath,
  validateElevatedPaths,
  validateElevatedReviewMode,
  validateElevatedReviewPasses,
  validateElevatedReviewPolicy,
  validateElevatedReviewProfile,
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

  it('validateElevatedReviewPolicy 校验开关、路径、profile 与 passes 合法性', () => {
    expect(validateElevatedReviewMode('off').ok).toBe(true)
    expect(validateElevatedReviewMode('on').ok).toBe(true)
    expect(validateElevatedReviewMode('strict').ok).toBe(false)

    expect(validateElevatedPaths(['src/auth/**']).ok).toBe(true)
    expect(validateElevatedPaths(['/abs/**']).ok).toBe(false)

    expect(validateElevatedReviewProfile('strong-reviewer_v2').ok).toBe(true)
    expect(validateElevatedReviewProfile('').ok).toBe(false)
    expect(validateElevatedReviewProfile('-bad').ok).toBe(false)

    expect(validateElevatedReviewPasses(1).ok).toBe(true)
    expect(validateElevatedReviewPasses(5).ok).toBe(true)
    expect(validateElevatedReviewPasses(0).ok).toBe(false)
    expect(validateElevatedReviewPasses(6).ok).toBe(false)

    expect(
      validateElevatedReviewPolicy({
        mode: 'off',
        paths: null,
        profile: null,
        passes: 1,
      }).ok,
    ).toBe(true)
    expect(
      validateElevatedReviewPolicy({
        mode: 'on',
        paths: [],
        profile: 'strong-reviewer',
        passes: 1,
      }).ok,
    ).toBe(false)
    expect(
      validateElevatedReviewPolicy({
        mode: 'on',
        paths: ['src/auth/**'],
        profile: null,
        passes: 1,
      }).ok,
    ).toBe(false)
    expect(
      validateElevatedReviewPolicy({
        mode: 'on',
        paths: ['src/auth/**'],
        profile: 'strong-reviewer',
        passes: 2,
      }),
    ).toEqual({
      ok: true,
      value: {
        mode: 'on',
        paths: ['src/auth/**'],
        profile: 'strong-reviewer',
        passes: 2,
      },
    })
  })

  it('evaluateMergeGovernance 遵循 红线 > 加审 > 普通 优先级且 off 时不触发加审', () => {
    const elevated = {
      mode: 'on' as const,
      paths: ['src/auth/**', 'src/config/**'],
      profile: 'strong-reviewer',
      passes: 2,
    }
    // 命中红线与加审路径 -> 红线优先
    expect(
      evaluateMergeGovernance({
        changedFiles: ['migrations/001.sql', 'src/auth/login.ts'],
        redline: { protectedPaths: null, maxAutoMergeFiles: 30 },
        elevated,
      }),
    ).toMatchObject({ tier: 'redline', fileCount: 2 })

    // 未命中红线但命中加审路径 -> 加审
    expect(
      evaluateMergeGovernance({
        changedFiles: ['src/auth/login.ts', 'src/readme.md'],
        redline: { protectedPaths: null, maxAutoMergeFiles: 30 },
        elevated,
      }),
    ).toEqual({
      tier: 'elevated',
      matchedFiles: ['src/auth/login.ts'],
      profile: 'strong-reviewer',
      passes: 2,
      fileCount: 2,
    })

    // elevated_review=off 时命中路径按普通处理
    expect(
      evaluateMergeGovernance({
        changedFiles: ['src/auth/login.ts'],
        redline: { protectedPaths: null, maxAutoMergeFiles: 30 },
        elevated: { ...elevated, mode: 'off' },
      }),
    ).toEqual({ tier: 'normal', fileCount: 1 })
  })
})
