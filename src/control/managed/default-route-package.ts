/**
 * 内置默认 managed route 包定位与三级优先级解析：
 *   repo.route_package_path > KEEL_JSTACK_ROUTE_PACKAGE > config/default-route-package.json
 *
 * 边界：本模块只负责定位、读取与校验默认包；显式配置的外部包若缺失或无效，
 * 调用方必须 fail-closed 报错，严禁静默回退到内置默认包。
 */

import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { err, makeError, type Result } from '../../contracts/errors.js'
import { type ValidatedRoutePackage, validateRoutePackage } from './route-protocol.js'

export const DEFAULT_ROUTE_PACKAGE_REL_PATH = 'config/default-route-package.json'

export type RoutePackageSourceKind = 'repo' | 'env' | 'builtin_default'

export interface EffectiveRoutePackageSource {
  readonly path: string
  readonly source: RoutePackageSourceKind
}

/** 定位内置默认 route 包绝对路径，同时兼容 src/（tsx/Vitest）与 dist/（编译后 CLI 与发行包）。 */
export function resolveDefaultRoutePackagePath(rootDir?: string): string {
  if (rootDir !== undefined) {
    return join(resolve(rootDir), DEFAULT_ROUTE_PACKAGE_REL_PATH)
  }
  return fileURLToPath(new URL('../../../config/default-route-package.json', import.meta.url))
}

/** 按 repo > env > builtin_default 优先级解析当前生效的 route 包路径与来源。 */
export function resolveEffectiveRoutePackageSource(
  repoRoutePackagePath: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
  rootDir?: string,
): EffectiveRoutePackageSource {
  const repoPath = repoRoutePackagePath?.trim()
  if (repoPath !== undefined && repoPath !== '') {
    return { path: repoPath, source: 'repo' }
  }
  const envPath = env.KEEL_JSTACK_ROUTE_PACKAGE?.trim()
  if (envPath !== undefined && envPath !== '') {
    return { path: envPath, source: 'env' }
  }
  return {
    path: resolveDefaultRoutePackagePath(rootDir),
    source: 'builtin_default',
  }
}

/** 同步读取并严格校验内置默认 route 包。 */
export function loadDefaultRoutePackage(rootDir?: string): Result<ValidatedRoutePackage> {
  const packagePath = resolveDefaultRoutePackagePath(rootDir)
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(packagePath, 'utf8'))
  } catch (error) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        `内置默认 route 包不可读取或不是合法 JSON（${packagePath}）：${error instanceof Error ? error.message : String(error)}`,
      ),
    )
  }
  return validateRoutePackage(raw)
}
