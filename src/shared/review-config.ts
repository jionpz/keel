import { err, makeError, ok, type Result } from '../contracts/errors.js'
import { DEFAULT_REVIEW_MAX_ROUNDS } from './ids.js'

/** 外部 PR 审核可信作者名单（逗号分隔；默认空，为空时整个功能关闭） */
export const REVIEW_TRUSTED_REVIEWERS_ENV = 'KEEL_REVIEW_TRUSTED_REVIEWERS'
/** 外部 PR 审核标记 HMAC-SHA256 共享密钥（默认空；配置后要求标记带合法 sig） */
export const REVIEW_HMAC_SECRET_ENV = 'KEEL_REVIEW_HMAC_SECRET'
/** 每个 PR 外部审核返工的最大轮数（默认 2） */
export const REVIEW_MAX_ROUNDS_ENV = 'KEEL_REVIEW_MAX_ROUNDS'

const GITHUB_LOGIN = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?(?:\[bot\])?$/i

export interface ReviewReworkConfig {
  /** 小写去重后的可信审核者名单；空数组表示关闭外部审核返工 */
  readonly trustedReviewers: readonly string[]
  /** 共享密钥；空字符串表示未配置（不校验 sig） */
  readonly hmacSecret: string
  /** 每个 PR 允许的最大返工轮数 */
  readonly maxRounds: number
  /** 调用方是否通过环境变量显式指定了 maxRounds */
  readonly explicitMaxRounds?: boolean
}

export const DEFAULT_REVIEW_REWORK_CONFIG: ReviewReworkConfig = {
  trustedReviewers: [],
  hmacSecret: '',
  maxRounds: DEFAULT_REVIEW_MAX_ROUNDS,
  explicitMaxRounds: false,
}

/** 只有配置了至少一名可信审核者时，才启用外部 PR 审核返工。 */
export function isReviewReworkEnabled(config: ReviewReworkConfig): boolean {
  return config.trustedReviewers.length > 0
}

/**
 * 解析外部 PR 审核返工的三个环境变量配置（纯函数：由调用方传入 env）。
 * 非法值在启动期明确失败，不静默回退默认值。
 */
export function parseReviewReworkConfig(
  env: Readonly<Record<string, string | undefined>>,
): Result<ReviewReworkConfig> {
  const rawReviewers = env[REVIEW_TRUSTED_REVIEWERS_ENV]
  const trustedReviewers: string[] = []
  if (rawReviewers !== undefined && rawReviewers.trim() !== '') {
    const seen = new Set<string>()
    for (const part of rawReviewers.split(',')) {
      const login = part.trim().toLowerCase()
      if (login === '' || !GITHUB_LOGIN.test(login)) {
        return err(
          makeError(
            'CONFIG_INVALID',
            `${REVIEW_TRUSTED_REVIEWERS_ENV} 包含无效的 GitHub 用户名「${part.trim()}」`,
          ),
        )
      }
      if (!seen.has(login)) {
        seen.add(login)
        trustedReviewers.push(login)
      }
    }
  }

  const rawSecret = env[REVIEW_HMAC_SECRET_ENV]
  if (rawSecret !== undefined && rawSecret.length > 0 && rawSecret.trim() === '') {
    return err(
      makeError(
        'CONFIG_INVALID',
        `${REVIEW_HMAC_SECRET_ENV} 不能只包含空白字符；留空或不设置表示不启用签名校验`,
      ),
    )
  }
  const hmacSecret = rawSecret ?? ''

  const rawMax = env[REVIEW_MAX_ROUNDS_ENV]
  let maxRounds = DEFAULT_REVIEW_MAX_ROUNDS
  if (rawMax !== undefined) {
    const trimmed = rawMax.trim()
    if (!/^\d+$/.test(trimmed)) {
      return err(
        makeError(
          'CONFIG_INVALID',
          `${REVIEW_MAX_ROUNDS_ENV}=${rawMax} 非法：只接受非负整数（默认 ${DEFAULT_REVIEW_MAX_ROUNDS}）`,
        ),
      )
    }
    maxRounds = Number(trimmed)
    if (!Number.isSafeInteger(maxRounds)) {
      return err(makeError('CONFIG_INVALID', `${REVIEW_MAX_ROUNDS_ENV}=${rawMax} 超出安全整数范围`))
    }
  }

  return ok({
    trustedReviewers,
    hmacSecret,
    maxRounds,
    explicitMaxRounds: rawMax !== undefined,
  })
}
