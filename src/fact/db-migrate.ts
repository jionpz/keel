/**
 * 受控 PostgreSQL 迁移执行器（#421）。
 *
 * - 只读取 `KEEL_DATABASE_URL`，彻底忽略环境中的通用 `DATABASE_URL`；
 * - 调用 `node-pg-migrate` 前在同一目标连接完成只读 `assertKeelDatabaseIdentity` 预检；
 * - 仅在子进程环境中将已验证的 `KEEL_DATABASE_URL` 注入为 `DATABASE_URL` 传给 `node-pg-migrate`。
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Client } from 'pg'
import { redactError } from '../shared/redact.js'
import {
  assertKeelDatabaseIdentity,
  type KeelDatabaseIdentityReport,
  resolveKeelDatabaseUrl,
} from './db-identity.js'

const execFileAsync = promisify(execFile)

export interface RunControlledMigrationsInput {
  readonly args?: readonly string[]
  readonly cwd?: string
  readonly env?: NodeJS.ProcessEnv
  readonly allowEmptyInit?: boolean
  readonly expectedFingerprint?: string
  readonly captureOutput?: boolean
}

export interface RunControlledMigrationsResult {
  readonly identity: KeelDatabaseIdentityReport
  readonly stdout: string
  readonly stderr: string
}

function defaultPackageRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
}

export function parseMigrationCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): {
  readonly forwardArgs: readonly string[]
  readonly allowEmptyInit: boolean
  readonly expectedFingerprint?: string
  readonly help: boolean
} {
  const forwardArgs: string[] = []
  let allowEmptyInit = env.KEEL_DB_INIT_ALLOW_EMPTY?.trim() === '1'
  let expectedFingerprint: string | undefined
  let help = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === undefined) continue
    if (arg === '--allow-empty-init') {
      allowEmptyInit = true
      continue
    }
    if (arg === '--expect-db-identity') {
      const val = argv[i + 1]
      if (val === undefined || val.trim() === '') {
        throw new Error('--expect-db-identity 缺少参数值')
      }
      expectedFingerprint = val.trim()
      i += 1
      continue
    }
    if (arg.startsWith('--expect-db-identity=')) {
      const val = arg.slice('--expect-db-identity='.length).trim()
      if (val === '') {
        throw new Error('--expect-db-identity 缺少参数值')
      }
      expectedFingerprint = val
      continue
    }
    if (arg === '--help' || arg === '-h') {
      help = true
    }
    forwardArgs.push(arg)
  }

  return {
    forwardArgs: forwardArgs.length === 0 ? ['up'] : forwardArgs,
    allowEmptyInit,
    ...(expectedFingerprint === undefined ? {} : { expectedFingerprint }),
    help,
  }
}

export async function runControlledMigrations(
  input: RunControlledMigrationsInput = {},
): Promise<RunControlledMigrationsResult> {
  const env = input.env ?? process.env
  const rootDir = resolve(input.cwd ?? defaultPackageRoot())
  const migrateBin = join(rootDir, 'node_modules', '.bin', 'node-pg-migrate')
  if (!existsSync(migrateBin)) {
    throw new Error(`缺少迁移工具: ${migrateBin}`)
  }

  const dbUrl = resolveKeelDatabaseUrl(env)
  const rawArgs = input.args ?? ['up']
  const parsed = parseMigrationCliArgs(rawArgs, env)
  const allowEmptyInit = input.allowEmptyInit === true || parsed.allowEmptyInit
  const expectedFingerprint = input.expectedFingerprint ?? parsed.expectedFingerprint
  const migrationCommand = parsed.forwardArgs.find((entry) => !entry.startsWith('-')) ?? 'up'

  const client = new Client({ connectionString: dbUrl })
  let identity: KeelDatabaseIdentityReport
  try {
    await client.connect()
    identity = await assertKeelDatabaseIdentity(client, {
      mode: 'migrate',
      allowEmptyInit,
      migrationCommand,
      ...(expectedFingerprint === undefined ? {} : { expectedFingerprint }),
    })
  } catch (error) {
    throw new Error(redactError(error))
  } finally {
    await client.end().catch(() => undefined)
  }

  // 子进程只接收经过确认的 KEEL_DATABASE_URL 派生出的 DATABASE_URL。
  const childEnv: NodeJS.ProcessEnv = {
    ...env,
    KEEL_DATABASE_URL: dbUrl,
    DATABASE_URL: dbUrl,
  }
  try {
    const res = await execFileAsync(migrateBin, [...parsed.forwardArgs], {
      cwd: rootDir,
      env: childEnv,
      encoding: 'utf8',
    })
    return {
      identity,
      stdout: res.stdout,
      stderr: res.stderr,
    }
  } catch (error) {
    const execErr = error as { stdout?: string; stderr?: string }
    const stderr = typeof execErr.stderr === 'string' ? redactError(execErr.stderr) : ''
    const detail = redactError(error)
    throw new Error(stderr !== '' ? `${detail}\n${stderr}` : detail)
  }
}
