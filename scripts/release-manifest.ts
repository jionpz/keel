#!/usr/bin/env tsx
/**
 * 不可变发行/候选清单 CLI 工具（#391）：
 *   generate-stage <stageDir> ...
 *   finalize-archive <stageDir> <archivePath> <outManifestPath> ...
 *   verify-install <installDir> [--manifest <path>]
 *   verify-publish-immutability ...
 *   verify-ci-gate ...
 */

import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import type { ReleaseManifest } from '../src/generated/managed.js'
import {
  buildReleaseManifest,
  type CiCheckRunObservation,
  evaluateCiGateForRelease,
  evaluateReleasePublishImmutability,
  sha256FileHex,
  validateReleaseManifest,
  verifyInstalledReleaseManifest,
} from '../src/shared/release-manifest.js'

function fail(message: string): never {
  console.error(`release-manifest: ${message}`)
  process.exit(1)
}

function readJsonFile(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function readChecksumHex(path: string): string {
  const firstToken = readFileSync(path, 'utf8').trim().split(/\s+/)[0] ?? ''
  return firstToken.toLowerCase()
}

function cmdGenerateStage(argv: string[]): void {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      tag: { type: 'string' },
      'source-commit': { type: 'string' },
      'source-repo': { type: 'string' },
      'source-branch': { type: 'string' },
      channel: { type: 'string' },
      'built-at': { type: 'string' },
      'included-shas-file': { type: 'string' },
      'production-certified': { type: 'boolean', default: false },
    },
  })
  const stageDir = positionals[0]
  if (!stageDir) fail('用法: generate-stage <stageDir> --tag ... --source-commit ...')

  const absStage = resolve(stageDir)
  const tag = values.tag?.trim()
  const sourceCommit = values['source-commit']?.trim().toLowerCase()
  const sourceRepo = values['source-repo']?.trim() || 'github.com/jionpz/keel'
  const sourceBranch = values['source-branch']?.trim() || 'main'
  const channel = values.channel?.trim()
  if (!tag) fail('缺少 --tag')
  if (!sourceCommit || !/^[a-f0-9]{40}$/.test(sourceCommit))
    fail(`非法 --source-commit: ${sourceCommit}`)
  if (channel !== 'candidate' && channel !== '0.x' && channel !== 'stable') {
    fail(`非法 --channel: ${channel}`)
  }

  const pkgRaw = readJsonFile(join(absStage, 'package.json')) as {
    version?: string
    engines?: { node?: string }
    packageManager?: string
  }
  if (!pkgRaw.version) fail('stage/package.json 缺少 version')

  const shasFile = values['included-shas-file']
  const includedShas =
    shasFile && existsSync(shasFile)
      ? readFileSync(shasFile, 'utf8')
          .split(/\r?\n/)
          .map((s) => s.trim().toLowerCase())
          .filter((s) => /^[a-f0-9]{40}$/.test(s))
      : [sourceCommit]

  const built = buildReleaseManifest({
    stageDir: absStage,
    tag,
    packageVersion: pkgRaw.version,
    releaseChannel: channel,
    productionCertified: values['production-certified'] ?? false,
    sourceCommit,
    sourceRepo,
    sourceBranch,
    includedMergeShas: includedShas,
    builtAt: values['built-at']?.trim() || new Date().toISOString(),
    nodeEngine: pkgRaw.engines?.node ?? '>=24',
    packageManager: pkgRaw.packageManager ?? 'pnpm@10.33.0',
  })
  if (!built.ok) fail(built.error.detail)

  const outPath = join(absStage, 'RELEASE_MANIFEST.json')
  writeFileSync(outPath, `${JSON.stringify(built.value, null, 2)}\n`, 'utf8')
  console.log(
    `✓ generated stage RELEASE_MANIFEST.json (runtime_digest=${built.value.runtime_digest})`,
  )
}

function cmdFinalizeArchive(argv: string[]): void {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      'ci-run-id': { type: 'string' },
      'ci-run-url': { type: 'string' },
      checks: { type: 'string' },
    },
  })
  const [stageDir, archivePath, outManifestPath] = positionals
  if (!stageDir || !archivePath || !outManifestPath) {
    fail('用法: finalize-archive <stageDir> <archivePath> <outManifestPath>')
  }

  const stageManifestRaw = readJsonFile(join(resolve(stageDir), 'RELEASE_MANIFEST.json'))
  const validated = validateReleaseManifest(stageManifestRaw)
  if (!validated.ok) fail(`stage RELEASE_MANIFEST.json 无效: ${validated.error.detail}`)

  const absArchive = resolve(archivePath)
  const archiveSha = sha256FileHex(absArchive)
  const sizeBytes = statSync(absArchive).size

  const checksPassed = (values.checks ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)

  const merged: ReleaseManifest = {
    ...validated.value,
    archive: {
      filename: basename(absArchive),
      sha256: archiveSha,
      size_bytes: sizeBytes,
    },
    ...(checksPassed.length > 0
      ? {
          verification: {
            ...(values['ci-run-id'] ? { ci_workflow_run_id: values['ci-run-id'] } : {}),
            ...(values['ci-run-url'] ? { ci_workflow_run_url: values['ci-run-url'] } : {}),
            ci_head_sha: validated.value.source_commit,
            checks_passed: checksPassed,
          },
        }
      : {}),
  }

  const revalidated = validateReleaseManifest(merged)
  if (!revalidated.ok) fail(revalidated.error.detail)

  const absOut = resolve(outManifestPath)
  writeFileSync(absOut, `${JSON.stringify(revalidated.value, null, 2)}\n`, 'utf8')
  const manifestSha = sha256FileHex(absOut)
  writeFileSync(`${absOut}.sha256`, `${manifestSha}  ${basename(absOut)}\n`, 'utf8')
  console.log(`✓ finalized manifest: ${absOut} (archive_sha256=${archiveSha})`)
}

function cmdVerifyInstall(argv: string[]): void {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      manifest: { type: 'string' },
      'archive-sha256': { type: 'string' },
    },
  })
  const installDir = positionals[0]
  if (!installDir) fail('用法: verify-install <installDir> [--manifest <externalManifestPath>]')

  let externalManifest: ReleaseManifest | undefined
  if (values.manifest) {
    const parsed = validateReleaseManifest(readJsonFile(values.manifest))
    if (!parsed.ok) fail(`外部 manifest 无效: ${parsed.error.detail}`)
    externalManifest = parsed.value
    if (
      values['archive-sha256'] &&
      externalManifest.archive?.sha256 !== values['archive-sha256'].toLowerCase()
    ) {
      fail('外部 manifest archive.sha256 与实际安装包 SHA-256 不一致')
    }
  }

  const res = verifyInstalledReleaseManifest(resolve(installDir), externalManifest)
  if (res.status !== 'verified') {
    fail(res.status === 'missing' ? '缺少 RELEASE_MANIFEST.json' : res.reason)
  }
  console.log(
    JSON.stringify(
      {
        status: 'verified',
        tag: res.manifest.tag,
        package_version: res.manifest.package_version,
        source_commit: res.manifest.source_commit,
        runtime_digest: res.manifest.runtime_digest,
      },
      null,
      2,
    ),
  )
}

function cmdVerifyPublishImmutability(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      tag: { type: 'string' },
      'candidate-manifest': { type: 'string' },
      'candidate-checksum': { type: 'string' },
      'existing-present': { type: 'string', default: 'false' },
      'existing-manifest': { type: 'string' },
      'existing-checksum': { type: 'string' },
      'allow-major-v1': { type: 'string', default: 'false' },
    },
  })
  if (!values.tag || !values['candidate-manifest'] || !values['candidate-checksum']) {
    fail('缺少必需参数 --tag / --candidate-manifest / --candidate-checksum')
  }

  const candidateManifest = readJsonFile(values['candidate-manifest'])
  const candidateArchiveSha256 = readChecksumHex(values['candidate-checksum'])
  const existingPresent = values['existing-present'] === 'true'
  const existingManifest =
    existingPresent && values['existing-manifest'] && existsSync(values['existing-manifest'])
      ? readJsonFile(values['existing-manifest'])
      : undefined
  const existingArchiveSha256 =
    existingPresent && values['existing-checksum'] && existsSync(values['existing-checksum'])
      ? readChecksumHex(values['existing-checksum'])
      : null

  const decision = evaluateReleasePublishImmutability({
    tag: values.tag,
    candidateManifest,
    candidateArchiveSha256,
    existingReleasePresent: existingPresent,
    existingManifest,
    existingArchiveSha256,
    allowMajorV1: values['allow-major-v1'] === 'true',
  })

  console.log(JSON.stringify(decision, null, 2))
  if (decision.action === 'reject') process.exit(1)
}

function cmdVerifyCiGate(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      sha: { type: 'string' },
      'head-sha': { type: 'string' },
      tag: { type: 'string' },
      'pkg-version': { type: 'string' },
      'on-main': { type: 'string', default: 'true' },
      'checks-json': { type: 'string' },
      'required-checks': { type: 'string', default: 'check,git-234-regression,package' },
      'allow-non-main': { type: 'string', default: 'false' },
      'allow-major-v1': { type: 'string', default: 'false' },
    },
  })
  if (!values.sha || !values.tag || !values['pkg-version'] || !values['checks-json']) {
    fail('缺少必需参数 --sha / --tag / --pkg-version / --checks-json')
  }

  const rawJson = readJsonFile(values['checks-json']) as
    | CiCheckRunObservation[]
    | { check_runs?: CiCheckRunObservation[] }
  const checkRuns = Array.isArray(rawJson) ? rawJson : (rawJson.check_runs ?? [])
  const requiredChecks = values['required-checks']
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)

  const res = evaluateCiGateForRelease({
    expectedSha: values.sha,
    headSha: values['head-sha'] ?? values.sha,
    tag: values.tag,
    packageVersion: values['pkg-version'],
    onMainBranch: values['on-main'] === 'true',
    requiredChecks,
    checkRuns,
    allowNonMain: values['allow-non-main'] === 'true',
    allowMajorV1: values['allow-major-v1'] === 'true',
  })

  console.log(JSON.stringify(res, null, 2))
  if (!res.passed) process.exit(1)
}

const [subcommand, ...rest] = process.argv.slice(2)
switch (subcommand) {
  case 'generate-stage':
    cmdGenerateStage(rest)
    break
  case 'finalize-archive':
    cmdFinalizeArchive(rest)
    break
  case 'verify-install':
    cmdVerifyInstall(rest)
    break
  case 'verify-publish-immutability':
    cmdVerifyPublishImmutability(rest)
    break
  case 'verify-ci-gate':
    cmdVerifyCiGate(rest)
    break
  default:
    fail(
      `未知子命令: ${subcommand ?? '(none)'}（支持 generate-stage / finalize-archive / verify-install / verify-publish-immutability / verify-ci-gate）`,
    )
}
