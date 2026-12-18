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
import { OpenCodeAdapter } from '../execution/adapters/opencode.js'
import { PiAdapter } from '../execution/adapters/pi.js'
import { MODEL_HARNESSES, type ModelHarness } from '../execution/model-routing.js'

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
    case 'opencode':
      return new OpenCodeAdapter(model === undefined ? {} : { model })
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
