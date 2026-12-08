/**
 * CLI 公共 Harness / 模型 / 凭据解析辅助模块。
 *
 * 由 `doctor`、`managed`、`poller`、`service` 等入口共用，避免依赖任何旧引擎驱动。
 */

import { err, makeError, ok, type Result } from '../contracts/errors.js'
import type { HarnessAdapter } from '../contracts/harness-adapter.js'
import { ClaudeCodeAdapter } from '../execution/adapters/claude-code.js'
import { CodexAdapter } from '../execution/adapters/codex.js'
import { OmpAdapter } from '../execution/adapters/omp.js'
import { PiAdapter } from '../execution/adapters/pi.js'
import {
  loadModelRoutingSettings,
  MODEL_HARNESSES,
  type ModelHarness,
  type ModelRoutingSettings,
} from '../execution/model-routing.js'
import { hostTokenEnvKey, resolveGitHubToken, type TokenResolver } from '../fact/github-auth.js'

export const HARNESS_IDS = MODEL_HARNESSES
export type HarnessId = ModelHarness

/**
 * 解析模型 id，**不**套缺省。CLI `--model` > env `KEEL_MODEL`；都没有 → `undefined`。
 * 空白 / 只写标志 → `CONFIG_INVALID`。
 */
export function resolveOptionalModel(
  cli: string | number | boolean | undefined,
  env: string | undefined,
): Result<string | undefined> {
  if (cli !== undefined) {
    const r = parseModelToken(cli, '--model')
    return r.ok ? ok(r.value) : r
  }
  if (env !== undefined) {
    const r = parseModelToken(env, 'KEEL_MODEL')
    return r.ok ? ok(r.value) : r
  }
  return ok(undefined)
}

/**
 * `--harness` > `KEEL_HARNESS` > 缺省 `omp`。
 * 非法 / 空白 / 只写标志 → `CONFIG_INVALID`，不静默回退 omp。
 */
export function resolveHarness(
  cli: string | number | boolean | undefined,
  env: string | undefined,
): Result<HarnessId> {
  if (cli !== undefined) return parseHarnessToken(cli, '--harness')
  if (env !== undefined) return parseHarnessToken(env, 'KEEL_HARNESS')
  return ok('omp')
}

function parseHarnessToken(
  raw: string | number | boolean,
  source: '--harness' | 'KEEL_HARNESS',
): Result<HarnessId> {
  if (typeof raw === 'boolean') {
    return err(
      makeError(
        'CONFIG_INVALID',
        `${source} 需要 ${HARNESS_IDS.join(' | ')}。只写标志没有值等同空白，` +
          '空白 harness 会静默回退缺省 omp，拒绝。',
      ),
    )
  }
  const trimmed = String(raw).trim()
  if (trimmed === '') {
    return err(
      makeError('CONFIG_INVALID', `${source} 为空。空白 harness 会静默回退缺省 omp，拒绝。`),
    )
  }
  const found = HARNESS_IDS.find((id) => trimmed === id)
  if (found === undefined) {
    return err(
      makeError(
        'CONFIG_INVALID',
        `${source} 只接受 ${HARNESS_IDS.join(' | ')},收到:${trimmed}。` +
          '拼错的取值不能静默退化成 omp。',
      ),
    )
  }
  return ok(found)
}

export function createHarnessAdapter(
  harness: HarnessId,
  model: string | undefined,
): HarnessAdapter {
  switch (harness) {
    case 'claude':
      return new ClaudeCodeAdapter(model === undefined ? {} : { model })
    case 'pi':
      return new PiAdapter(model === undefined ? {} : { model })
    case 'codex':
      return new CodexAdapter(model === undefined ? {} : { model })
    case 'omp':
      return new OmpAdapter(model === undefined ? {} : { model })
  }
}

function parseModelToken(
  raw: string | number | boolean,
  source: '--model' | 'KEEL_MODEL',
): Result<string> {
  if (typeof raw === 'boolean') {
    return err(
      makeError(
        'CONFIG_INVALID',
        `${source} 需要一个非空模型 id。只写标志没有值等同空白，空白值不等于未指定，拒绝。`,
      ),
    )
  }
  const trimmed = String(raw).trim()
  if (trimmed === '') {
    return err(makeError('CONFIG_INVALID', `${source} 为空。空白值不等于未指定，拒绝。`))
  }
  return ok(trimmed)
}

/** 各入口共用的凭据提示 —— 三类来源一次说清，不打印 token 本身。 */
export const GITHUB_AUTH_HINT =
  '需要 GitHub 凭据（KEEL_GITHUB_TOKEN / GITHUB_TOKEN / gh auth login）'

/**
 * 启动期 token 解析 —— 需要 GitHub 访问的入口在进入驱动前调用。
 *
 * 解析器缺省走 `resolveGitHubToken`（env → `gh auth token --hostname <host>`）。
 * 解析失败 / 空白 / resolver 抛错统一映射 `AUTH_FAILED`，文案给出可执行修复命令。
 */
export async function requireGitHubToken(
  host: string | undefined,
  tokenResolver?: TokenResolver,
): Promise<Result<string>> {
  const resolve = tokenResolver ?? resolveGitHubToken
  const targetHost = host ?? 'github.com'
  let token: string | undefined
  try {
    token = await resolve(targetHost)
  } catch {
    token = undefined
  }
  const trimmed = token?.trim() ?? ''
  if (trimmed === '') {
    const hostKey = hostTokenEnvKey(targetHost)
    const hint =
      targetHost === 'github.com'
        ? `修复方式:\`export KEEL_GITHUB_TOKEN="$(gh auth token --hostname ${targetHost})"\` ` +
          `或 \`gh auth login --hostname ${targetHost}\``
        : `修复方式:\`export ${hostKey}="$(gh auth token --hostname ${targetHost})"\`、` +
          `配置 \`KEEL_GITHUB_TOKENS\` / \`GH_ENTERPRISE_TOKEN\` 或 \`gh auth login --hostname ${targetHost}\``
    return err(makeError('AUTH_FAILED', `${GITHUB_AUTH_HINT}（host: ${targetHost}）。${hint}`))
  }
  return ok(trimmed)
}

/** 解析 `--wall-clock <秒>`，只接受正整数，非法值拒绝不回退。 */
export function parseWallClock(raw: unknown): Result<number | undefined> {
  if (raw === undefined) return ok(undefined)
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) return ok(raw)
  return err(
    makeError(
      'CONFIG_INVALID',
      `--wall-clock 只接受正整数秒（例如 600），收到:${stringifyArg(raw)}。`,
    ),
  )
}

function stringifyArg(raw: unknown): string {
  if (raw === true) return '（缺少秒数）'
  return `「${String(raw)}」`
}

/** 启动期校验模型路由环境变量。 */
export function readModelRoutingEnv(command: string): ModelRoutingSettings | undefined {
  const routing = loadModelRoutingSettings(process.env)
  if (!routing.ok) {
    console.error(`${command}: ${routing.error.detail}`)
    process.exitCode = 1
    return undefined
  }
  return routing.value
}
