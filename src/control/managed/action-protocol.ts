import type { ValidateFunction } from 'ajv'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type { ManagedActionIntent, ManagedExecutionPermit } from '../../generated/managed.js'
import { MANAGED_SCHEMAS } from '../../generated/managed.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'

const ajv = new Ajv2020({ allErrors: true })
const validators = {
  intent: ajv.compile<ManagedActionIntent>(MANAGED_SCHEMAS.action_intent),
  permit: ajv.compile<ManagedExecutionPermit>(MANAGED_SCHEMAS.execution_permit),
}

function validated<T>(validate: ValidateFunction<T>, value: unknown): Result<T> {
  return validate(value)
    ? ok(value as T)
    : err(makeError('SCHEMA_VIOLATION', ajv.errorsText(validate.errors ?? undefined)))
}

export function validateActionIntent(value: unknown): Result<ManagedActionIntent> {
  return validated(validators.intent, value)
}

export function validateExecutionPermit(value: unknown): Result<ManagedExecutionPermit> {
  return validated(validators.permit, value)
}

export function actionTargetDigest(
  intent: Pick<
    ManagedActionIntent,
    | 'remote_url'
    | 'base_branch'
    | 'head_branch'
    | 'pr_title'
    | 'pr_body'
    | 'environment'
    | 'reversibility'
    | 'affected_resources'
    | 'project_required_checks'
  > &
    Partial<
      Pick<
        ManagedActionIntent,
        | 'action'
        | 'base_sha'
        | 'integration_tree_sha'
        | 'pr_number'
        | 'merge_method'
        | 'delete_branch'
        | 'review_evidence_digest'
        | 'check_evidence_digest'
      >
    >,
): string {
  return sha256CanonicalJson({
    ...(intent.action === 'merge_pr' ? { action: 'merge_pr' } : {}),
    remote_url: intent.remote_url,
    base_branch: intent.base_branch,
    head_branch: intent.head_branch,
    ...(intent.base_sha === undefined ? {} : { base_sha: intent.base_sha }),
    ...(intent.integration_tree_sha === undefined
      ? {}
      : { integration_tree_sha: intent.integration_tree_sha }),
    pr_title: intent.pr_title,
    pr_body: intent.pr_body,
    environment: intent.environment,
    reversibility: intent.reversibility,
    affected_resources: [...intent.affected_resources].sort(),
    ...(intent.project_required_checks === undefined
      ? {}
      : { project_required_checks: [...intent.project_required_checks].sort() }),
    ...(intent.pr_number === undefined ? {} : { pr_number: intent.pr_number }),
    ...(intent.merge_method === undefined ? {} : { merge_method: intent.merge_method }),
    ...(intent.delete_branch === undefined ? {} : { delete_branch: intent.delete_branch }),
    ...(intent.review_evidence_digest === undefined
      ? {}
      : { review_evidence_digest: intent.review_evidence_digest }),
    ...(intent.check_evidence_digest === undefined
      ? {}
      : { check_evidence_digest: intent.check_evidence_digest }),
  })
}

export function actionAuthorizationDigest(input: {
  readonly project_id: string
  readonly action: string
  readonly environment: string
  readonly reversibility: string
  readonly affected_resources: readonly string[]
  readonly policy_id: string
  readonly policy_version: number
  readonly rule_id: string
  readonly required_checks: readonly string[]
  readonly budget: Readonly<Record<string, number>>
}): string {
  return sha256CanonicalJson({
    project_id: input.project_id,
    action: input.action,
    environment: input.environment,
    reversibility: input.reversibility,
    affected_resources: [...input.affected_resources].sort(),
    policy_id: input.policy_id,
    policy_version: input.policy_version,
    rule_id: input.rule_id,
    required_checks: [...input.required_checks].sort(),
    budget: input.budget,
  })
}
