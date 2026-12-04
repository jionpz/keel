import { ok } from '../contracts/errors.js'
import type { PullRequestMergeGateway } from '../contracts/git-provider.js'
import type { PullRequestStateGateway } from '../contracts/pull-request-state.js'
import { resolveGitHubToken, type TokenResolver } from '../fact/github-auth.js'
import { GitHubProvider } from '../fact/github-provider.js'
import { parseRemoteUrl } from '../fact/github-remote.js'

export interface ResolvedPrGateways {
  readonly mergeGateway?: PullRequestMergeGateway
  readonly pullRequestStates?: PullRequestStateGateway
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
  }
}

/** 按环境变量构造真 GitHub PR 网关（保留同步签名以兼容既有调用）。 */
export function githubPrGatewaysFromEnv(env: NodeJS.ProcessEnv = process.env): ResolvedPrGateways {
  const token = (env.KEEL_GITHUB_TOKEN ?? '').trim() || (env.GITHUB_TOKEN ?? '').trim()
  if (token === '') return {}
  return buildGitHubPrGateways(new GitHubProvider({ token }))
}

/** 按目标仓库 host 复用项目统一 GitHub 凭据解析链（KEEL_GITHUB_TOKEN > GITHUB_TOKEN > gh auth token）。 */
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
  const parsed = cleanUrl !== '' ? parseRemoteUrl(cleanUrl) : undefined
  const host = parsed?.ok ? parsed.value.host : 'github.com'
  const token = opts.resolveToken
    ? await opts.resolveToken(host)
    : await resolveGitHubToken(host, opts.env === undefined ? {} : { env: opts.env })
  if (token === undefined || token.trim() === '') return {}
  return buildGitHubPrGateways(new GitHubProvider({ token: token.trim() }))
}
