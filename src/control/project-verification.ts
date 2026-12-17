import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { err, makeError, ok, type Result } from '../contracts/errors.js'
import type {
  ProjectCheckResult,
  ProjectVerificationBinding,
  ProjectVerificationRunner,
} from '../contracts/project-verification.js'
import type { ContextSection } from '../contracts/types.js'
import { isControlPlaneSecretKey } from '../execution/host-env.js'
import {
  projectCheckEnvironmentFingerprint,
  runProjectChecks,
} from '../execution/project-verification.js'
import { asRole } from '../fact/db.js'
import {
  collectConfiguredGitHubSecrets,
  gitAuthSecrets,
  redactSecrets,
} from '../fact/github-auth.js'
import type { RepoVerificationContract } from '../generated/managed.js'
import { sha256Text } from '../shared/canonical-json.js'
import { formatFaultCapsuleExcerpt, sliceUtf8Head } from '../shared/fault-capsule.js'
import { applicableProjectRules, parseRepoVerification } from '../shared/project-verification.js'
import {
  committedAgentRules,
  createTicketRepository,
  validateProjectCheckCandidate,
} from './managed/ticket-workspace.js'

export async function readRepoVerification(
  repoId: string,
): Promise<Result<RepoVerificationContract | null>> {
  const row = (
    await asRole('keel_control', (client) =>
      client.query<{ verification_contract: unknown }>(
        'SELECT verification_contract FROM repo WHERE id=$1',
        [repoId],
      ),
    )
  ).rows[0]
  if (row === undefined) return err(makeError('NOT_FOUND', '找不到 repo'))
  return row.verification_contract === null
    ? ok(null)
    : parseRepoVerification(row.verification_contract)
}

export async function bindProjectVerification(
  workspace: string,
  baseline: string,
  contract: RepoVerificationContract | null,
): Promise<Result<ProjectVerificationBinding>> {
  const rules = await committedAgentRules(workspace, baseline)
  if (!rules.ok) return rules
  return ok({
    baseline,
    contract,
    rules: rules.value.map((rule) => ({ ...rule, digest: sha256Text(rule.content) })),
  })
}

export function projectRuleSections(
  binding: ProjectVerificationBinding,
  scope: readonly string[],
): readonly ContextSection[] {
  return applicableProjectRules(binding.rules, scope).map((rule, index) => ({
    id: `project_rule_${index}`,
    content: JSON.stringify({
      path: rule.path,
      digest: rule.digest,
      content: rule.content,
    }),
    source_ref: `git:${binding.baseline}:${rule.path}`,
    source_kind: 'artifact',
    priority: 'required',
    tokens: Math.ceil(rule.content.length / 4),
  }))
}

export async function verifyProjectCommit(
  input: Parameters<ProjectVerificationRunner>[0] & { readonly commit: string },
  runner: ProjectVerificationRunner = runProjectChecks,
): Promise<
  Result<{
    readonly checks: readonly ProjectCheckResult[]
    readonly environmentFingerprint: string | null
  }>
> {
  if (input.checks.length === 0) return ok({ checks: [], environmentFingerprint: null })
  const root = await mkdtemp('/tmp/keel-project-check-source-')
  const secrets = new Set<string>(collectConfiguredGitHubSecrets(process.env))
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || value.trim() === '') continue
    if (isControlPlaneSecretKey(key) || key === 'KEEL_DATABASE_URL' || key === 'DATABASE_URL')
      secrets.add(value.trim())
    if (['KEEL_GITHUB_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN', 'GH_ENTERPRISE_TOKEN'].includes(key)) {
      for (const secret of gitAuthSecrets(value.trim())) secrets.add(secret)
    }
  }
  const redactions = [...secrets].sort((left, right) => right.length - left.length)
  try {
    const workspace = join(root, 'source')
    await createTicketRepository(
      input.workspace,
      workspace,
      'ai/project-verification',
      input.commit,
    )
    const environmentFingerprint = projectCheckEnvironmentFingerprint(input.checks)
    const validateCandidate = async (): Promise<Result<null>> => {
      const candidate = await validateProjectCheckCandidate(workspace, input.commit)
      if (!candidate.ok) return candidate
      return environmentFingerprint === projectCheckEnvironmentFingerprint(input.checks)
        ? ok(null)
        : err(makeError('STALE_EVIDENCE', '本地检查期间宿主验证环境变化，不采纳本次结果'))
    }
    const before = await validateCandidate()
    if (!before.ok) return before
    const checked = await runner({ ...input, workspace, validateCandidate })
    if (!checked.ok)
      return err(makeError(checked.error.kind, redactSecrets(checked.error.detail, redactions)))
    const after = await validateCandidate()
    if (!after.ok) return after
    return ok({
      environmentFingerprint,
      checks: checked.value.map((check) => {
        const faultExcerpt =
          check.exit_code !== 0 && check.fault_capsule !== undefined
            ? formatFaultCapsuleExcerpt(check.fault_capsule, 12000)
            : ''
        return {
          id: check.id,
          argv: check.argv,
          exit_code: check.exit_code,
          output_excerpt: sliceUtf8Head(
            redactSecrets(faultExcerpt || check.output_excerpt, redactions),
            16000,
          ),
        }
      }),
    })
  } catch (error) {
    return err(
      makeError(
        'WORKSPACE_ERROR',
        redactSecrets(
          `无法验证提交 ${input.commit}：${error instanceof Error ? error.message : String(error)}`,
          redactions,
        ),
      ),
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
