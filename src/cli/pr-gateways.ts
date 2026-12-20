import { ok } from '../contracts/errors.js'
import type { PullRequestMergeGateway } from '../contracts/git-provider.js'
import type { PullRequestStateGateway } from '../contracts/pull-request-state.js'
import type { RequiredCheckGateway } from '../contracts/required-checks.js'
import { resolveGitHubToken, type TokenResolver } from '../fact/github-auth.js'
import { GitHubProvider } from '../fact/github-provider.js'
import { parseRemoteUrl } from '../fact/github-remote.js'

export interface ResolvedPrGateways {
  readonly mergeGateway?: PullRequestMergeGateway
  readonly pullRequestStates?: PullRequestStateGateway
  readonly requiredChecks?: RequiredCheckGateway
}

function buildGitHubPrGateways(provider: GitHubProvider): ResolvedPrGateways {
  return {
    mergeGateway: {
      mergePullRequest: (input) => provider.mergePullRequest(input),
      closePullRequest: async (input) =>
        input.remoteUrl.startsWith('file://') ? ok(false) : provider.closePullRequest(input),
    },
    pullRequestStates: {
      getPullRequest: async (input) =>
        input.remoteUrl.startsWith('file://')
          ? ok({
              number: input.number,
              url: '',
              state: 'open',
              merged: false,
              mergedAt: null,
              mergeSha: null,
              closedAt: null,
              headSha: null,
              mergeableState: null,
            })
          : provider.getPullRequest(input),
    },
    requiredChecks: {
      observeRequiredChecks: (input) => provider.observeRequiredChecks(input),
    },
  }
}

/** 按环境变量构造真 GitHub PR 网关（多主机按目标 host 严格隔离解析）。 */
export function githubPrGatewaysFromEnv(env: NodeJS.ProcessEnv = process.env): ResolvedPrGateways {
  const hasAnyToken =
    (env.KEEL_GITHUB_TOKEN ?? '').trim() !== '' ||
    (env.GITHUB_TOKEN ?? '').trim() !== '' ||
    (env.GH_ENTERPRISE_TOKEN ?? '').trim() !== '' ||
    (env.GITHUB_ENTERPRISE_TOKEN ?? '').trim() !== '' ||
    (env.KEEL_GITHUB_TOKENS ?? '').trim() !== '' ||
    Object.keys(env).some(
      (key) => key.startsWith('KEEL_GITHUB_TOKEN_') && (env[key] ?? '').trim() !== '',
    )
  if (!hasAnyToken) return {}
  return buildGitHubPrGateways(
    new GitHubProvider({
      tokenResolver: (host) => resolveGitHubToken(host, { env, runGh: async () => undefined }),
    }),
  )
}

/** 按目标仓库 host 复用项目统一 GitHub 凭据解析链（严禁把非 GitHub/未知 remote 回退到 github.com）。 */
export async function resolveGitHubPrGateways(
  remoteUrl?: string | null,
  opts: {
    readonly env?: NodeJS.ProcessEnv
    readonly resolveToken?: TokenResolver
  } = {},
): Promise<ResolvedPrGateways> {
  const cleanUrl = (remoteUrl ?? '').trim()
  if (cleanUrl.startsWith('file://')) {
    return buildGitHubPrGateways(new GitHubProvider({ token: null }))
  }
  let host = 'github.com'
  let tokenHostKey = 'github.com'
  if (cleanUrl !== '') {
    const parsed = parseRemoteUrl(cleanUrl)
    if (!parsed.ok) return {}
    host = parsed.value.host
    tokenHostKey =
      parsed.value.port !== undefined && parsed.value.authority !== undefined
        ? parsed.value.authority
        : parsed.value.host
  }
  const token = opts.resolveToken
    ? await opts.resolveToken(tokenHostKey)
    : await resolveGitHubToken(tokenHostKey, opts.env === undefined ? {} : { env: opts.env })
  if (token === undefined || token.trim() === '') return {}
  // 当使用自定义解析器时用 host-aware resolver，避免跨仓/系统自愈请求把源 host token 发给另一 host
  return buildGitHubPrGateways(
    new GitHubProvider({
      tokenResolver: async (targetHost) => {
        if (targetHost === host || targetHost === tokenHostKey) return token.trim()
        return opts.resolveToken
          ? opts.resolveToken(targetHost)
          : resolveGitHubToken(targetHost, opts.env === undefined ? {} : { env: opts.env })
      },
    }),
  )
}
