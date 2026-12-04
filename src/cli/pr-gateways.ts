import { ok } from '../contracts/errors.js'
import type { PullRequestMergeGateway } from '../contracts/git-provider.js'
import type { PullRequestStateGateway } from '../contracts/pull-request-state.js'
import { GitHubProvider } from '../fact/github-provider.js'

/** 按环境变量构造真 GitHub PR 网关，同时对本地 file:// 仓库安全退避。 */
export function githubPrGatewaysFromEnv(env: NodeJS.ProcessEnv = process.env): {
  readonly mergeGateway?: PullRequestMergeGateway
  readonly pullRequestStates?: PullRequestStateGateway
} {
  if ((env.GITHUB_TOKEN ?? '').trim() === '') return {}
  const provider = new GitHubProvider()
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
