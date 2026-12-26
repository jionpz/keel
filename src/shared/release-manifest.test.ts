import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  analyzeMigrationFiles,
  buildReleaseManifest,
  computeDirectoryRuntimeDigest,
  evaluateCiGateForRelease,
  evaluateReleasePublishImmutability,
  sha256FileHex,
  validateReleaseManifest,
  verifyInstalledReleaseManifest,
} from './release-manifest.js'
import { readRuntimeIdentity, resetRuntimeIdentityCacheForTests } from './runtime-version.js'

const TSX_CLI = join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs')
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function seedPayloadDir(
  dir: string,
  opts: {
    readonly version?: string
    readonly tag?: string
    readonly commit?: string
    readonly cliCode?: string
  } = {},
): void {
  const version = opts.version ?? '0.9.0'
  const tag = opts.tag ?? `v${version}`
  const commit = opts.commit ?? 'a'.repeat(40)
  mkdirSync(join(dir, 'dist', 'cli'), { recursive: true })
  mkdirSync(join(dir, 'dist', 'console-web'), { recursive: true })
  mkdirSync(join(dir, 'migrations'), { recursive: true })
  mkdirSync(join(dir, 'config'), { recursive: true })

  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'keel', version, packageManager: 'pnpm@10.33.0' }),
  )
  writeFileSync(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
  writeFileSync(join(dir, 'SOURCE_COMMIT'), `${commit}\n`)
  writeFileSync(join(dir, 'VERSION'), `${tag}\n`)
  writeFileSync(join(dir, 'dist', 'cli', 'index.js'), opts.cliCode ?? 'console.log("ok")\n')
  writeFileSync(join(dir, 'dist', 'console-web', 'index.html'), '<html></html>\n')
  writeFileSync(join(dir, 'config', 'default-route-package.json'), '{"protocol_version":"2.0"}\n')
  writeFileSync(
    join(dir, 'migrations', '1000000000001_init.sql'),
    'CREATE TABLE IF NOT EXISTS demo (id uuid PRIMARY KEY);\n',
  )
}

afterEach(() => {
  resetRuntimeIdentityCacheForTests()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('release-manifest (#391)', () => {
  it('确定性计算安装目录 runtime_digest 并检测文件篡改', () => {
    const dirA = makeTempDir('keel-manifest-a-')
    const dirB = makeTempDir('keel-manifest-b-')
    seedPayloadDir(dirA)
    seedPayloadDir(dirB)

    const digestA = computeDirectoryRuntimeDigest(dirA)
    const digestB = computeDirectoryRuntimeDigest(dirB)
    expect(digestA).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(digestA).toBe(digestB)

    const built = buildReleaseManifest({
      stageDir: dirA,
      tag: 'v0.9.0',
      packageVersion: '0.9.0',
      releaseChannel: '0.x',
      sourceCommit: 'a'.repeat(40),
      sourceRepo: 'github.com/jionpz/keel',
      sourceBranch: 'main',
      includedMergeShas: ['a'.repeat(40), 'b'.repeat(40)],
      builtAt: '2026-12-08T00:00:00.000Z',
      nodeEngine: '>=24',
      packageManager: 'pnpm@10.33.0',
    })
    expect(built.ok).toBe(true)
    if (!built.ok) return

    expect(built.value.component_digests?.default_route_package_sha256).toMatch(
      /^sha256:[a-f0-9]{64}$/,
    )
    expect(built.value.component_digests?.lockfile_sha256).toMatch(/^sha256:[a-f0-9]{64}$/)

    // 兼容历史发布清单中的 jstack_tools_sha256 字段
    const lockfileSha = built.value.component_digests?.lockfile_sha256
    expect(lockfileSha).toMatch(/^sha256:[a-f0-9]{64}$/)
    const legacyManifest = {
      ...built.value,
      component_digests: {
        jstack_tools_sha256: `sha256:${'1'.repeat(64)}`,
        lockfile_sha256: lockfileSha,
      },
    }
    expect(validateReleaseManifest(legacyManifest).ok).toBe(true)

    writeFileSync(join(dirA, 'RELEASE_MANIFEST.json'), JSON.stringify(built.value, null, 2))
    expect(verifyInstalledReleaseManifest(dirA).status).toBe('verified')

    const id = readRuntimeIdentity({ rootDir: dirA, bypassCache: true })
    expect(id.manifestStatus).toBe('verified')
    expect(id.runtimeDigest).toBe(built.value.runtime_digest)
    expect(id.sourceCommit).toBe('a'.repeat(40))
    expect(id.includedMergeShas).toEqual(['a'.repeat(40), 'b'.repeat(40)])

    // 篡改运行时代码或版本标签后 fail-closed 拒绝
    writeFileSync(join(dirA, 'dist', 'cli', 'index.js'), 'console.log("tampered")\n')
    const tampered = verifyInstalledReleaseManifest(dirA)
    expect(tampered.status).toBe('tampered')

    const idTampered = readRuntimeIdentity({ rootDir: dirA, bypassCache: true })
    expect(idTampered.manifestStatus).toBe('tampered')
    expect(idTampered.runtimeDigest).toBeNull()
    expect(idTampered.sourceCommit).toBeNull()
  })

  it('识别迁移文件的仅增量安全性与破坏性 DDL', () => {
    const migDir = makeTempDir('keel-mig-analyze-')
    writeFileSync(
      join(migDir, '1000000000001_safe.sql'),
      '-- DROP TABLE comment_should_not_trigger;\nALTER TABLE demo ADD COLUMN IF NOT EXISTS note text;\n',
    )
    writeFileSync(
      join(migDir, '1000000000002_destructive.sql'),
      'ALTER TABLE demo DROP COLUMN note;\n',
    )

    const summary = analyzeMigrationFiles(migDir)
    expect(summary.count).toBe(2)
    expect(summary.latest_id).toBe('1000000000002_destructive.sql')
    expect(summary.files[0]?.additive_only).toBe(true)
    expect(summary.files[1]?.additive_only).toBe(false)
  })

  it('不可变发布校验拒绝同 tag 不同 digest、移动提交、缺清单覆盖与未授权 1.0', () => {
    const dir = makeTempDir('keel-publish-immut-')
    seedPayloadDir(dir, { version: '0.9.1', tag: 'v0.9.1', commit: '1'.repeat(40) })
    const archiveSha = '9'.repeat(64)
    const built = buildReleaseManifest({
      stageDir: dir,
      tag: 'v0.9.1',
      packageVersion: '0.9.1',
      releaseChannel: '0.x',
      sourceCommit: '1'.repeat(40),
      sourceRepo: 'github.com/jionpz/keel',
      sourceBranch: 'main',
      includedMergeShas: ['1'.repeat(40)],
      builtAt: '2026-12-08T00:00:00.000Z',
      nodeEngine: '>=24',
      packageManager: 'pnpm@10.33.0',
      archive: { filename: 'keel-v0.9.1.tar.gz', sha256: archiveSha, size_bytes: 1234 },
    })
    expect(built.ok).toBe(true)
    if (!built.ok) return

    // 1. 首次创建通过
    expect(
      evaluateReleasePublishImmutability({
        tag: 'v0.9.1',
        candidateManifest: built.value,
        candidateArchiveSha256: archiveSha,
        existingReleasePresent: false,
      }).action,
    ).toBe('create')

    // 2. 同 commit + 同 runtime_digest + 同 archive sha256 重试幂等
    expect(
      evaluateReleasePublishImmutability({
        tag: 'v0.9.1',
        candidateManifest: built.value,
        candidateArchiveSha256: archiveSha,
        existingReleasePresent: true,
        existingManifest: built.value,
        existingArchiveSha256: archiveSha,
      }).action,
    ).toBe('idempotent_noop')

    // 3. 同 tag 不同源提交拒绝
    expect(
      evaluateReleasePublishImmutability({
        tag: 'v0.9.1',
        candidateManifest: built.value,
        candidateArchiveSha256: archiveSha,
        existingReleasePresent: true,
        existingManifest: { ...built.value, source_commit: '2'.repeat(40) },
        existingArchiveSha256: archiveSha,
      }).action,
    ).toBe('reject')

    // 4. 同 tag 不同 runtime_digest 拒绝
    expect(
      evaluateReleasePublishImmutability({
        tag: 'v0.9.1',
        candidateManifest: built.value,
        candidateArchiveSha256: archiveSha,
        existingReleasePresent: true,
        existingManifest: { ...built.value, runtime_digest: `sha256:${'8'.repeat(64)}` },
        existingArchiveSha256: archiveSha,
      }).action,
    ).toBe('reject')

    // 5. 同 tag 已有 release 但缺历史 manifest 拒绝覆盖
    expect(
      evaluateReleasePublishImmutability({
        tag: 'v0.9.1',
        candidateManifest: built.value,
        candidateArchiveSha256: archiveSha,
        existingReleasePresent: true,
        existingManifest: undefined,
      }).action,
    ).toBe('reject')

    // 6. 未显式授权 1.0 拒绝
    const dirV1 = makeTempDir('keel-publish-v1-')
    seedPayloadDir(dirV1, { version: '1.0.0', tag: 'v1.0.0', commit: '1'.repeat(40) })
    const v1Manifest = buildReleaseManifest({
      stageDir: dirV1,
      tag: 'v1.0.0',
      packageVersion: '1.0.0',
      releaseChannel: 'stable',
      sourceCommit: '1'.repeat(40),
      sourceRepo: 'github.com/jionpz/keel',
      sourceBranch: 'main',
      includedMergeShas: ['1'.repeat(40)],
      builtAt: '2026-12-08T00:00:00.000Z',
      nodeEngine: '>=24',
      packageManager: 'pnpm@10.33.0',
      archive: { filename: 'keel-v1.0.0.tar.gz', sha256: archiveSha, size_bytes: 1234 },
    })
    expect(v1Manifest.ok).toBe(true)
    if (v1Manifest.ok) {
      expect(
        evaluateReleasePublishImmutability({
          tag: 'v1.0.0',
          candidateManifest: v1Manifest.value,
          candidateArchiveSha256: archiveSha,
          existingReleasePresent: false,
        }).action,
      ).toBe('reject')
    }
  })

  it('CI 发布预检精确验证目标 SHA，拒绝旧 SHA 绿灯、取消与缺失检查', () => {
    const sha = 'a'.repeat(40)
    const oldSha = 'b'.repeat(40)

    const passRes = evaluateCiGateForRelease({
      expectedSha: sha,
      headSha: sha,
      tag: 'v0.9.0',
      packageVersion: '0.9.0',
      onMainBranch: true,
      requiredChecks: ['check', 'git-234-regression', 'package'],
      checkRuns: [
        { name: 'check', head_sha: sha, status: 'completed', conclusion: 'success' },
        { name: 'git-234-regression', head_sha: sha, status: 'completed', conclusion: 'success' },
        { name: 'package', head_sha: sha, status: 'completed', conclusion: 'success' },
      ],
    })
    expect(passRes.passed).toBe(true)
    expect(passRes.blockers).toEqual([])

    const staleAndCancelled = evaluateCiGateForRelease({
      expectedSha: sha,
      headSha: sha,
      tag: 'v0.9.0',
      packageVersion: '0.9.0',
      onMainBranch: false,
      requiredChecks: ['check', 'git-234-regression', 'package'],
      checkRuns: [
        { name: 'check', head_sha: oldSha, status: 'completed', conclusion: 'success' },
        { name: 'git-234-regression', head_sha: sha, status: 'completed', conclusion: 'cancelled' },
      ],
    })
    expect(staleAndCancelled.passed).toBe(false)
    expect(staleAndCancelled.blockers.some((b) => b.includes('main'))).toBe(true)
    expect(staleAndCancelled.blockers.some((b) => b.includes('check'))).toBe(true)
    expect(staleAndCancelled.blockers.some((b) => b.includes('git-234-regression'))).toBe(true)
    expect(staleAndCancelled.blockers.some((b) => b.includes('package'))).toBe(true)
  })

  it('scripts/release-manifest.ts CLI 全流程可校验并生成外部清单文件', () => {
    const stage = makeTempDir('keel-cli-stage-')
    const out = makeTempDir('keel-cli-out-')
    seedPayloadDir(stage, { version: '0.9.0', tag: 'v0.9.0', commit: 'c'.repeat(40) })

    execFileSync(
      process.execPath,
      [
        TSX_CLI,
        'scripts/release-manifest.ts',
        'generate-stage',
        stage,
        '--tag',
        'v0.9.0',
        '--source-commit',
        'c'.repeat(40),
        '--source-repo',
        'github.com/jionpz/keel',
        '--source-branch',
        'main',
        '--channel',
        '0.x',
      ],
      { cwd: process.cwd(), stdio: 'pipe' },
    )

    const tarPath = join(out, 'keel-v0.9.0.tar.gz')
    execFileSync('tar', ['-C', stage, '-czf', tarPath, '.'], { stdio: 'pipe' })
    const tarSha = sha256FileHex(tarPath)
    writeFileSync(`${tarPath}.sha256`, `${tarSha}  keel-v0.9.0.tar.gz\n`)

    const extManifestPath = join(out, 'keel-v0.9.0.manifest.json')
    execFileSync(
      process.execPath,
      [
        TSX_CLI,
        'scripts/release-manifest.ts',
        'finalize-archive',
        stage,
        tarPath,
        extManifestPath,
        '--checks',
        'check,git-234-regression,package',
      ],
      { cwd: process.cwd(), stdio: 'pipe' },
    )

    const verifyJson = execFileSync(
      process.execPath,
      [
        TSX_CLI,
        'scripts/release-manifest.ts',
        'verify-install',
        stage,
        '--manifest',
        extManifestPath,
        '--archive-sha256',
        tarSha,
      ],
      { cwd: process.cwd(), encoding: 'utf8' },
    )
    expect(JSON.parse(verifyJson)).toMatchObject({
      status: 'verified',
      tag: 'v0.9.0',
      source_commit: 'c'.repeat(40),
    })
  }, 30_000)
})
