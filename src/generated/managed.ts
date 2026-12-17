/**
 * ⚠️ 本文件由 scripts/generate-types.ts 自动生成 —— 请勿手改。
 *
 * 事实来源：docs/schemas/managed/*.schema.json
 * 重新生成：pnpm run generate
 *
 * 手改本文件会立刻产生第二个事实来源，schema 从此不可信。
 * CI 会通过 `pnpm run check:generated` 检测手改（ADR-0002 L2/L4）。
 */

export const JSTACK_SOURCE = {"version":"3.1.0","commit":"9e750ebdaf65b86b2b92ace4d25ba45b7c0cbb40"} as const
export const JSTACK_TOOL_POLICY_DIGEST = "1fd645a306edf49aeab4fa9aa205600cf173e406a65dc575b067e90bedf84119" as const
export const JSTACK_MANAGED_VERIFY_POLICY = {"allow_deterministic_project_contract":true,"required_reports_by_size":{"XS":1,"S":1,"M":1,"L":2,"XL":2}} as const
export interface ManagedActionIntent {
/**
 * @minItems 1
 */
project_required_checks?: string[]
schema_version: "1.0"
id: string
project_id: string
repo_id: string
task_id: string
action: ("push_and_pr" | "merge_pr")
pr_number?: number
merge_method?: ("squash" | "merge" | "rebase")
delete_branch?: boolean
review_evidence_digest?: string
check_evidence_digest?: string
remote_url: string
base_branch: string
head_branch: string
head_sha: string
base_sha?: string
integration_tree_sha?: string
diff_digest: string
environment: ("local" | "test" | "staging" | "production")
reversibility: ("reversible" | "partially_reversible" | "irreversible")
/**
 * @minItems 1
 * @maxItems 500
 */
affected_resources: string[]
pr_title: string
pr_body: string
decision?: {
request_id: string
request_revision: number
resolution_id: string
digest: string
}
idempotency_key: string
created_at: string
}

export interface DecisionRequest {
schema_version: "1.0"
id: string
revision: number
idempotency_key: string
project_id: string
repo_id: string
managed_ticket_task_id?: string
task_id?: string
node_id?: string
attempt_id?: string
decision_key: string
kind: ("clarification" | "preference" | "design" | "approval" | "recovery" | "budget")
question: string
/**
 * @minItems 2
 * @maxItems 16
 */
options: {
id: string
text: string
control_effect?: ("business_choice" | "approve_once" | "stop_and_wait")
}[]
suggested_option_id?: string
/**
 * @maxItems 32
 */
constraints: string[]
/**
 * @maxItems 32
 */
missing_information: string[]
impact: {
environment: ("local" | "test" | "staging" | "production")
reversibility: ("reversible" | "partially_reversible" | "irreversible")
/**
 * @minItems 1
 * @maxItems 500
 */
affected_resources: string[]
}
action_category: string
workflow_digest?: string
observed_memory_epoch?: number
input_digest: string
status: ("OPEN" | "PROCESSING" | "WAITING_HUMAN" | "RESOLVED" | "CANCELLED" | "SUPERSEDED")
expires_at?: string
created_at: string
}

export interface DecisionResolution {
schema_version: "1.0"
id: string
request_id: string
request_revision: number
input_digest: string
disposition: ("delegated" | "human_confirmed" | "owner_required" | "denied")
answer_option_id?: string
answer?: string
rationale: string
evidence_grade: ("E0" | "E1" | "E2" | "E3")
/**
 * @maxItems 64
 */
basis_refs: {
kind: ("project_decision" | "delegation_policy")
id: string
version: number
}[]
actor: {
type: ("tianwen" | "human" | "policy")
authenticated_id: string
}
/**
 * @maxItems 64
 */
authority_refs: {
kind: ("project_decision" | "delegation_policy")
id: string
version: number
}[]
/**
 * @maxItems 64
 */
validity_conditions: string[]
memory_epoch?: number
delegation_policy_id?: string
delegation_policy_version?: number
context_digest: string
resolved_at: string
}

export interface DelegationPolicyVersion {
schema_version: "1.0"
id: string
policy_id: string
version: number
project_id: string
approved_by_owner: string
approved_at: string
valid_from: string
valid_until?: string
/**
 * @minItems 1
 * @maxItems 64
 */
rules: {
id: string
/**
 * @minItems 1
 */
decision_kinds: ("*" | "clarification" | "preference" | "design" | "approval" | "recovery" | "budget")[]
/**
 * @minItems 1
 */
actions: string[]
/**
 * @minItems 1
 */
resource_selectors: string[]
/**
 * @minItems 1
 */
environments: ("*" | "local" | "test" | "staging" | "production")[]
reversibility: ("reversible" | "partially_reversible" | "irreversible")
impact_limits: {
/**
 * @minItems 1
 */
environments: ("local" | "test" | "staging" | "production")[]
/**
 * @minItems 1
 */
reversibilities: ("reversible" | "partially_reversible" | "irreversible")[]
max_affected_resources?: number
}
budget_limits: {
max_cost_usd?: number
max_tokens?: number
max_attempts?: number
}
/**
 * @maxItems 16
 */
required_evidence: string[]
/**
 * @maxItems 16
 */
required_checks: string[]
mode: ("delegated" | "owner_required" | "deny")
default_option_id?: string
}[]
supersedes_id?: string
superseded_by?: string
revoked_at?: string
revoked_by?: string
revocation_reason?: string
created_at: string
}

export interface ManagedExecutionPermit {
schema_version: "1.0"
id: string
action_intent_id: string
project_id: string
repo_id: string
action: ("push_and_pr" | "merge_pr")
authorization: {
kind: "delegation_policy"
id: string
version: number
rule_id: string
digest: string
}
authorization_epoch: number
task_control_generation: number
budget: {
max_attempts?: number
max_cost_usd?: number
max_tokens?: number
}
decision?: {
request_id: string
request_revision: number
resolution_id: string
digest: string
}
expected_sha: string
diff_digest: string
target_digest: string
required_checks: string[]
environment: ("local" | "test" | "staging" | "production")
fencing_token: number
idempotency_key: string
issued_at: string
expires_at: string
status: ("VALID" | "CONSUMED" | "REVOKED" | "EXPIRED")
}

export interface ProjectDecision {
schema_version: "1.0"
id: string
project_id: string
decision_key: string
version: number
statement: string
selected_option_id: string
/**
 * @minItems 1
 * @maxItems 12
 */
options: {
id: string
text: string
control_effect?: ("business_choice" | "approve_once" | "stop_and_wait")
}[]
scope: {
/**
 * @minItems 1
 */
decision_kinds: ("*" | "clarification" | "preference" | "design" | "approval" | "recovery" | "budget")[]
/**
 * @minItems 1
 */
actions: string[]
/**
 * @minItems 1
 */
resource_selectors: string[]
/**
 * @minItems 1
 */
environments: ("*" | "local" | "test" | "staging" | "production")[]
/**
 * @minItems 1
 */
reversibilities: ("*" | "reversible" | "partially_reversible" | "irreversible")[]
polarity?: ("select" | "exclude")
}
source_type: ("owner_confirmed" | "imported_candidate" | "policy_default")
source_ref: string
created_by: string
valid_from: string
valid_until?: string
supersedes_id?: string
superseded_by?: string
revoked_at?: string
revoked_by?: string
revocation_reason?: string
created_at: string
}

export interface ReleaseManifest {
schema_version: "1.0"
format: "keel-release-manifest/v1"
tag: string
package_version: string
release_channel: ("candidate" | "0.x" | "stable")
production_certified: boolean
source_commit: string
source_repo: string
source_branch: string
included_merge_shas: string[]
built_at: string
node_engine: string
package_manager: string
runtime_digest: string
archive?: {
filename: string
sha256: string
size_bytes: number
}
verification?: {
ci_workflow_run_id?: (string | null)
ci_workflow_run_url?: (string | null)
ci_head_sha: string
checks_passed: string[]
}
migrations?: {
latest_id: (string | null)
count: number
digest: string
files: {
id: string
sha256: string
additive_only: boolean
}[]
}
component_digests?: {
jstack_tools_sha256: string
lockfile_sha256: string
}
}

/**
 * 仓库管理员可选的提交规范；不是 Artifact 或固定工作流包。缺省字段不改变旧提交行为。
 */
export interface RepoCommitPolicy {
commit_author?: string
commit_message_template?: string
commit_message_check?: string
/**
 * @minItems 1
 */
commit_types?: string[]
/**
 * @minItems 1
 */
commit_scopes?: string[]
merge_commit_title_template?: string
merge_commit_title_max_length?: number
merge_commit_body_template?: string
}

export type CheckId = string
/**
 * @minItems 1
 */
export type CheckPaths = string[]

export interface RepoVerificationContract {
version: "1"
/**
 * @minItems 1
 */
checks: ({
id: CheckId
paths?: CheckPaths
kind: "local"
/**
 * @minItems 1
 */
argv: string[]
} | {
id: CheckId
paths?: CheckPaths
kind: "remote"
name: string
})[]
}

export interface JstackRoutePackage {
protocol_version: "2.0"
execution_model: "autonomous_cycle"
planning_contract?: ("strict" | "advisory")
/**
 * @minItems 1
 */
direct_single_ticket_sizes: ("XS" | "S" | "M" | "L" | "XL")[]
obligations: {
/**
 * @minItems 4
 * @maxItems 4
 */
recommended_order: ("execute" | "verify" | "review" | "land")[]
author_turn: {
stage: "execute"
provider: string
tool_profile: string
/**
 * @minItems 1
 */
composable_capabilities: string[]
settlement: "clean_worktree_commit_in_scope"
receipt_policy: ("strict" | "optional_on_clean_commit")
}
/**
 * @minItems 2
 * @maxItems 2
 */
independent_gates: {
stage: ("verify" | "review")
/**
 * @minItems 1
 */
after: ("execute" | "verify" | "review")[]
provider: string
tool_profile: string
gate: string
fresh_context: true
author_self_report_excluded: true
allow_deterministic_project_contract?: boolean
required_reports_by_size?: {
[k: string]: number
}
parallel_with?: ("verify" | "review")[]
}[]
delivery_settlement: {
stage: "land"
/**
 * @minItems 2
 */
after: ("verify" | "review")[]
provider: string
tool_profile: string
mode: "deterministic_control"
completion_target: ("branch_ready" | "pr_ready" | "merged")
}
}
stage_tiers?: {
[k: string]: {
work: string
gate: (string | null)
}
}
workflow_id: "jstack"
mode: "route"
source_commit: string
completion_target: ("branch_ready" | "pr_ready" | "merged")
/**
 * @minItems 5
 * @maxItems 5
 */
route_rules: {
size: ("XS" | "S" | "M" | "L" | "XL")
/**
 * @minItems 4
 * @maxItems 4
 */
stage_path: ("execute" | "verify" | "review" | "land")[]
min_tickets: number
max_tickets: number
description: string
}[]
/**
 * @minItems 4
 * @maxItems 4
 */
stage_templates: {
stage: ("execute" | "verify" | "review" | "land")
provider: string
provider_path: string
gate: string
tool_profile: string
instructions: string
content_digest: string
}[]
instructions: {
route: string
stages: string
plan: string
must_stop: string
}
tool_policy: {
protocol_version: "1.0"
source_commit: string
stages: {
[k: string]: string
}
profiles: {
[k: string]: {

}
}
harnesses: {
[k: string]: {

}
}
content_digest: string
}
must_stop: {
content: string
actions: {
action: string
hook: string
}[]
content_digest: string
}
archive_gate: string
/**
 * @minItems 5
 */
sources: {
path: string
sha256: string
bytes: number
}[]
content_digest: string
}

export interface JstackRoutePlan {
schema_version: "1.0"
route_size: ("XS" | "S" | "M" | "L" | "XL")
summary: string
/**
 * @minItems 1
 * @maxItems 20
 */
tickets: {
key: string
ticket_id: string
external_issue?: string
title: string
description?: string
size: ("XS" | "S" | "M" | "L" | "XL")
/**
 * @maxItems 20
 */
depends_on: string[]
/**
 * @minItems 1
 * @maxItems 50
 */
scope_paths: string[]
/**
 * @minItems 1
 * @maxItems 200
 */
acceptance: string[]
}[]
}

export interface RuntimeUpgradePolicy {
schema_version: "1.0"
policy_id: string
enabled: boolean
/**
 * @minItems 1
 */
allowed_components: ("keel" | "jstack" | "jspace")[]
/**
 * @minItems 1
 */
allowed_install_roots: string[]
/**
 * @minItems 1
 */
allowed_release_channels: ("candidate" | "0.x")[]
/**
 * @minItems 1
 */
trusted_release_sources: {
component: ("keel" | "jstack" | "jspace")
repo_authority: string
manifest_base_url?: string
local_release_dirs?: string[]
}[]
drain_timeout_seconds: number
health_timeout_seconds: number
max_attempts_per_incident: number
cooldown_seconds: number
rollback_required: boolean
allow_irreversible_migrations: false
owner_contact?: string
}

export interface TianwenDecision {
recommendation: ("answer" | "approve" | "reject" | "defer")
answer_option_id?: string
operator_summary?: string
rationale: string
/**
 * @maxItems 64
 */
basis_refs: {
kind: ("project_decision" | "delegation_policy")
id: string
version: number
}[]
/**
 * @maxItems 64
 */
assumptions: string[]
/**
 * @maxItems 32
 */
alternatives: string[]
/**
 * @maxItems 32
 */
unresolved_conflicts: string[]
/**
 * @maxItems 32
 */
missing_authority: string[]
/**
 * @maxItems 64
 */
observed_fact_refs?: string[]
validation_plan?: string
rollback_plan?: string
supervision_plan?: {
fault_class: ("stalled_execution" | "repeated_ci_failure" | "worktree_anomaly" | "model_or_harness_fault" | "scope_or_plan_adjustment" | "systemic_keel_defect" | "business_or_redline_stop")
root_cause_code: string
diagnosis: string
recommended_action: ("reobserve_checks" | "reverify" | "rework" | "adopt_commit" | "reset_worktree" | "expand_scope" | "switch_diagnostic_profile" | "targeted_investigate" | "cooldown_reschedule" | "coordinate_dependency" | "revise_plan_split" | "isolate_cancel" | "terminate_failed" | "escalate_human")
guidance?: string
diagnostic_profile?: string
/**
 * @maxItems 32
 */
expand_scope_paths?: string[]
expected_effect: string
rescue_budget: {
max_rescue_attempts: number
max_extra_stage_attempts?: number
}
investigation_focus?: string
strategy_rationale?: string
cooldown_ms?: number
dependency_wait?: {
target_task_id: string
reason?: string
max_wait_ms?: number
}
replan_spec?: {
reason: string
preserve_acceptance_mode?: "cover_all_parent_acceptance"
/**
 * @minItems 1
 * @maxItems 6
 */
sub_tickets: {
key: string
title: string
description?: string
size?: ("XS" | "S" | "M")
/**
 * @minItems 1
 * @maxItems 32
 */
scope_paths: string[]
/**
 * @minItems 1
 * @maxItems 20
 */
acceptance: string[]
/**
 * @maxItems 12
 */
depends_on: string[]
}[]
}
rollback_method: string
systemic?: boolean
compatible_fix_hint?: string
fault_attribution?: ("business_project" | "keel" | "jstack" | "jspace" | "external_dependency" | "unknown")
component_version?: string
fix_probe_hint?: string
owner_escalation?: {
kind: ("business_tradeoff" | "authorization_or_budget" | "credential_or_login")
question: string
/**
 * @minItems 2
 * @maxItems 4
 */
options: string[]
why_owner_needed: string
}
}
}

export interface TianwenProposal {
schema_version: "1.0"
request_id: string
request_revision: number
input_digest: string
recommendation: ("answer" | "approve" | "reject" | "defer")
answer_option_id?: string
operator_summary?: string
rationale: string
claimed_evidence_grade: ("E0" | "E1" | "E2" | "E3")
/**
 * @maxItems 64
 */
basis_refs: {
kind: ("project_decision" | "delegation_policy")
id: string
version: number
}[]
/**
 * @maxItems 64
 */
observed_fact_refs: string[]
/**
 * @maxItems 64
 */
assumptions: string[]
/**
 * @maxItems 32
 */
alternatives: string[]
/**
 * @maxItems 32
 */
unresolved_conflicts: string[]
/**
 * @maxItems 32
 */
missing_authority: string[]
validation_plan?: string
rollback_plan?: string
model_profile_version?: string
supervision_plan?: {
fault_class: ("stalled_execution" | "repeated_ci_failure" | "worktree_anomaly" | "model_or_harness_fault" | "scope_or_plan_adjustment" | "systemic_keel_defect" | "business_or_redline_stop")
root_cause_code: string
diagnosis: string
recommended_action: ("reobserve_checks" | "reverify" | "rework" | "adopt_commit" | "reset_worktree" | "expand_scope" | "switch_diagnostic_profile" | "targeted_investigate" | "cooldown_reschedule" | "coordinate_dependency" | "revise_plan_split" | "isolate_cancel" | "terminate_failed" | "escalate_human")
guidance?: string
diagnostic_profile?: string
/**
 * @maxItems 32
 */
expand_scope_paths?: string[]
expected_effect: string
rescue_budget: {
max_rescue_attempts: number
max_extra_stage_attempts?: number
}
investigation_focus?: string
strategy_rationale?: string
cooldown_ms?: number
dependency_wait?: {
target_task_id: string
reason?: string
max_wait_ms?: number
}
replan_spec?: {
reason: string
preserve_acceptance_mode?: "cover_all_parent_acceptance"
/**
 * @minItems 1
 * @maxItems 6
 */
sub_tickets: {
key: string
title: string
description?: string
size?: ("XS" | "S" | "M")
/**
 * @minItems 1
 * @maxItems 32
 */
scope_paths: string[]
/**
 * @minItems 1
 * @maxItems 20
 */
acceptance: string[]
/**
 * @maxItems 12
 */
depends_on: string[]
}[]
}
rollback_method: string
systemic?: boolean
compatible_fix_hint?: string
fault_attribution?: ("business_project" | "keel" | "jstack" | "jspace" | "external_dependency" | "unknown")
component_version?: string
fix_probe_hint?: string
owner_escalation?: {
kind: ("business_tradeoff" | "authorization_or_budget" | "credential_or_login")
question: string
/**
 * @minItems 2
 * @maxItems 4
 */
options: string[]
why_owner_needed: string
}
}
}

export interface JstackTicketPackage {
protocol_version: "2.0"
execution_model: "autonomous_cycle"
planning_contract?: ("strict" | "advisory")
obligations: {
/**
 * @minItems 4
 * @maxItems 4
 */
recommended_order: ("execute" | "verify" | "review" | "land")[]
author_turn: {
stage: "execute"
provider: string
tool_profile: string
/**
 * @minItems 1
 */
composable_capabilities: string[]
settlement: "clean_worktree_commit_in_scope"
receipt_policy: ("strict" | "optional_on_clean_commit")
}
/**
 * @minItems 2
 * @maxItems 2
 */
independent_gates: {
stage: ("verify" | "review")
/**
 * @minItems 1
 */
after: ("execute" | "verify" | "review")[]
provider: string
tool_profile: string
gate: string
fresh_context: true
author_self_report_excluded: true
allow_deterministic_project_contract?: boolean
required_reports_by_size?: {
[k: string]: number
}
parallel_with?: ("verify" | "review")[]
}[]
delivery_settlement: {
stage: "land"
/**
 * @minItems 2
 */
after: ("verify" | "review")[]
provider: string
tool_profile: string
mode: "deterministic_control"
completion_target: ("branch_ready" | "pr_ready" | "merged")
}
}
stage_tiers?: {
[k: string]: {
work: string
gate: (string | null)
}
}
workflow_id: "jstack"
mode: "ticket"
project_verification_digest?: string
source_commit: string
ticket: {
id: string
title: string
description?: string
}
route: {
size: ("XS" | "S" | "M" | "L" | "XL")
/**
 * @minItems 4
 * @maxItems 4
 */
stages: ("execute" | "verify" | "review" | "land")[]
}
/**
 * @minItems 4
 * @maxItems 4
 */
stages: {
stage: ("execute" | "verify" | "review" | "land")
provider: string
provider_path: string
gate: string
tool_profile: string
instructions: string
content_digest: string
}[]
instructions: {
route: string
stages: string
must_stop: string
}
tool_policy: {
protocol_version: "1.0"
source_commit: string
stages: {
[k: string]: string
}
profiles: {
[k: string]: {

}
}
harnesses: {
[k: string]: {

}
}
content_digest: string
}
must_stop: {
content: string
actions: {
action: string
hook: string
}[]
content_digest: string
}
completion_target: ("branch_ready" | "pr_ready" | "merged")
/**
 * @minItems 4
 */
sources: {
path: string
sha256: string
bytes: number
}[]
content_digest: string
}

export interface ManagedTicketStageResult {
schema_version: "1.0"
stage: ("execute" | "verify" | "review" | "land")
status: ("completed" | "rework" | "blocked" | "must_stop")
summary: string
/**
 * 执行者对阶段意图的一句话说明；只写做了什么、为什么这样做、给下一阶段留了什么，不写可由 Control 派生的事实
 */
claim?: string
commit?: string
worktree_head?: string
checks?: {
command: string
exit_code: number
passed: boolean
output_digest: string
output_excerpt: string
}[]
/**
 * @maxItems 256
 */
obligation_verifications?: {
obligation_id: string
status: ("satisfied" | "unsatisfied")
basis: string
/**
 * @maxItems 32
 */
check_commands?: string[]
}[]
review?: {
reviewed_commit: string
diff_digest: string
findings: {
id: string
severity: ("low" | "medium" | "high" | "critical")
summary: string
disposition: ("dismissed" | "open")
reason: string
}[]
}
land?: {
branch: string
commit: string
action_intent: {
kind: "push_and_pr"
remote: string
pr_title: string
pr_body: string
}
}
/**
 * 仅在阶段因未授权外部动作而 blocked 或 must_stop 时填写；非 land 阶段正常完成（status=completed）时禁止填写；push_and_pr 仅在 land 阶段通过 land.action_intent 表达
 */
requested_action?: {
action: string
reason: string
}
decision?: {
decision_key: string
kind: ("clarification" | "preference" | "design" | "approval" | "recovery" | "budget")
question: string
/**
 * @minItems 2
 * @maxItems 12
 */
options: string[]
action_category: string
impact: {
environment: ("local" | "test" | "staging" | "production")
reversibility: ("reversible" | "partially_reversible" | "irreversible")
/**
 * @minItems 1
 * @maxItems 500
 */
affected_resources: string[]
}
}
}

export const MANAGED_SCHEMAS = {"action_intent": {"$schema":"https://json-schema.org/draft/2020-12/schema","title":"ManagedActionIntent","type":"object","additionalProperties":false,"required":["schema_version","id","project_id","repo_id","task_id","action","remote_url","base_branch","head_branch","head_sha","diff_digest","environment","reversibility","affected_resources","pr_title","pr_body","idempotency_key","created_at"],"properties":{"project_required_checks":{"type":"array","minItems":1,"uniqueItems":true,"items":{"type":"string","minLength":1,"maxLength":200}},"schema_version":{"const":"1.0"},"id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"project_id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"repo_id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"task_id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"action":{"enum":["push_and_pr","merge_pr"]},"pr_number":{"type":"integer","minimum":1},"merge_method":{"enum":["squash","merge","rebase"]},"delete_branch":{"type":"boolean"},"review_evidence_digest":{"type":"string","pattern":"^[a-f0-9]{64}$"},"check_evidence_digest":{"type":"string","pattern":"^[a-f0-9]{64}$"},"remote_url":{"type":"string","minLength":1,"maxLength":2048},"base_branch":{"type":"string","minLength":1,"maxLength":300},"head_branch":{"type":"string","pattern":"^ai/[A-Za-z0-9._/-]+$","maxLength":300},"head_sha":{"type":"string","pattern":"^[a-f0-9]{40}$"},"base_sha":{"type":"string","pattern":"^[a-f0-9]{40}$"},"integration_tree_sha":{"type":"string","pattern":"^[a-f0-9]{40}$"},"diff_digest":{"type":"string","pattern":"^[a-f0-9]{64}$"},"environment":{"enum":["local","test","staging","production"]},"reversibility":{"enum":["reversible","partially_reversible","irreversible"]},"affected_resources":{"type":"array","minItems":1,"maxItems":500,"uniqueItems":true,"items":{"type":"string","minLength":1,"maxLength":512}},"pr_title":{"type":"string","minLength":1,"maxLength":1000},"pr_body":{"type":"string","minLength":1,"maxLength":16000},"decision":{"type":"object","additionalProperties":false,"required":["request_id","request_revision","resolution_id","digest"],"properties":{"request_id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"request_revision":{"type":"integer","minimum":1},"resolution_id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"digest":{"type":"string","pattern":"^[a-f0-9]{64}$"}}},"idempotency_key":{"type":"string","minLength":1,"maxLength":256},"created_at":{"type":"string","minLength":1,"maxLength":64}}},
"decision_request": {"$schema":"https://json-schema.org/draft/2020-12/schema","title":"DecisionRequest","type":"object","additionalProperties":false,"required":["schema_version","id","revision","idempotency_key","project_id","repo_id","decision_key","kind","question","options","constraints","missing_information","impact","action_category","input_digest","status","created_at"],"properties":{"schema_version":{"const":"1.0"},"id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"revision":{"type":"integer","minimum":1},"idempotency_key":{"type":"string","minLength":1,"maxLength":300},"project_id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"repo_id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"managed_ticket_task_id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"task_id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"node_id":{"type":"string","minLength":1,"maxLength":300},"attempt_id":{"type":"string","minLength":1,"maxLength":300},"decision_key":{"type":"string","pattern":"^[a-z0-9][a-z0-9._-]{0,127}$"},"kind":{"enum":["clarification","preference","design","approval","recovery","budget"]},"question":{"type":"string","minLength":1,"maxLength":16000},"options":{"type":"array","minItems":2,"maxItems":16,"items":{"type":"object","additionalProperties":false,"required":["id","text"],"properties":{"id":{"type":"string","minLength":1,"maxLength":100},"text":{"type":"string","minLength":1,"maxLength":4000},"control_effect":{"enum":["business_choice","approve_once","stop_and_wait"]}}}},"suggested_option_id":{"type":"string","minLength":1,"maxLength":100},"constraints":{"type":"array","maxItems":32,"items":{"type":"string","minLength":1,"maxLength":2000}},"missing_information":{"type":"array","maxItems":32,"items":{"type":"string","minLength":1,"maxLength":2000}},"impact":{"type":"object","additionalProperties":false,"required":["environment","reversibility","affected_resources"],"properties":{"environment":{"enum":["local","test","staging","production"]},"reversibility":{"enum":["reversible","partially_reversible","irreversible"]},"affected_resources":{"type":"array","minItems":1,"maxItems":500,"uniqueItems":true,"items":{"type":"string","minLength":1,"maxLength":512}}}},"action_category":{"type":"string","minLength":1,"maxLength":128},"workflow_digest":{"type":"string","pattern":"^[a-f0-9]{64}$"},"observed_memory_epoch":{"type":"integer","minimum":0},"input_digest":{"type":"string","pattern":"^[a-f0-9]{64}$"},"status":{"enum":["OPEN","PROCESSING","WAITING_HUMAN","RESOLVED","CANCELLED","SUPERSEDED"]},"expires_at":{"type":"string","minLength":1,"maxLength":64},"created_at":{"type":"string","minLength":1,"maxLength":64}}},
"decision_resolution": {"$schema":"https://json-schema.org/draft/2020-12/schema","title":"DecisionResolution","type":"object","additionalProperties":false,"required":["schema_version","id","request_id","request_revision","input_digest","disposition","rationale","evidence_grade","basis_refs","actor","authority_refs","validity_conditions","context_digest","resolved_at"],"properties":{"schema_version":{"const":"1.0"},"id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"request_id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"request_revision":{"type":"integer","minimum":1},"input_digest":{"type":"string","pattern":"^[a-f0-9]{64}$"},"disposition":{"enum":["delegated","human_confirmed","owner_required","denied"]},"answer_option_id":{"type":"string","minLength":1,"maxLength":100},"answer":{"type":"string","minLength":1,"maxLength":4000},"rationale":{"type":"string","minLength":1,"maxLength":16000},"evidence_grade":{"enum":["E0","E1","E2","E3"]},"basis_refs":{"type":"array","maxItems":64,"items":{"type":"object","additionalProperties":false,"required":["kind","id","version"],"properties":{"kind":{"enum":["project_decision","delegation_policy"]},"id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"version":{"type":"integer","minimum":1}}}},"actor":{"type":"object","additionalProperties":false,"required":["type","authenticated_id"],"properties":{"type":{"enum":["tianwen","human","policy"]},"authenticated_id":{"type":"string","minLength":1,"maxLength":300}}},"authority_refs":{"type":"array","maxItems":64,"items":{"type":"object","additionalProperties":false,"required":["kind","id","version"],"properties":{"kind":{"enum":["project_decision","delegation_policy"]},"id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"version":{"type":"integer","minimum":1}}}},"validity_conditions":{"type":"array","maxItems":64,"items":{"type":"string","minLength":1,"maxLength":2000}},"memory_epoch":{"type":"integer","minimum":0},"delegation_policy_id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"delegation_policy_version":{"type":"integer","minimum":1},"context_digest":{"type":"string","pattern":"^[a-f0-9]{64}$"},"resolved_at":{"type":"string","minLength":1,"maxLength":64}}},
"delegation_policy": {"$schema":"https://json-schema.org/draft/2020-12/schema","title":"DelegationPolicyVersion","type":"object","additionalProperties":false,"required":["schema_version","id","policy_id","version","project_id","approved_by_owner","approved_at","valid_from","rules","created_at"],"properties":{"schema_version":{"const":"1.0"},"id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"policy_id":{"type":"string","pattern":"^[a-z0-9][a-z0-9._-]{0,127}$"},"version":{"type":"integer","minimum":1},"project_id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"approved_by_owner":{"type":"string","minLength":1,"maxLength":200},"approved_at":{"type":"string","minLength":1,"maxLength":64},"valid_from":{"type":"string","minLength":1,"maxLength":64},"valid_until":{"type":"string","minLength":1,"maxLength":64},"rules":{"type":"array","minItems":1,"maxItems":64,"items":{"type":"object","additionalProperties":false,"required":["id","decision_kinds","actions","resource_selectors","environments","reversibility","impact_limits","budget_limits","required_evidence","required_checks","mode"],"properties":{"id":{"type":"string","pattern":"^[a-z0-9][a-z0-9._-]{0,127}$"},"decision_kinds":{"type":"array","minItems":1,"uniqueItems":true,"items":{"enum":["*","clarification","preference","design","approval","recovery","budget"]}},"actions":{"type":"array","minItems":1,"uniqueItems":true,"items":{"type":"string","minLength":1,"maxLength":128}},"resource_selectors":{"type":"array","minItems":1,"uniqueItems":true,"items":{"type":"string","minLength":1,"maxLength":512}},"environments":{"type":"array","minItems":1,"uniqueItems":true,"items":{"enum":["*","local","test","staging","production"]}},"reversibility":{"enum":["reversible","partially_reversible","irreversible"]},"impact_limits":{"type":"object","additionalProperties":false,"required":["environments","reversibilities"],"properties":{"environments":{"type":"array","minItems":1,"uniqueItems":true,"items":{"enum":["local","test","staging","production"]}},"reversibilities":{"type":"array","minItems":1,"uniqueItems":true,"items":{"enum":["reversible","partially_reversible","irreversible"]}},"max_affected_resources":{"type":"integer","minimum":1,"maximum":10000}}},"budget_limits":{"type":"object","additionalProperties":false,"properties":{"max_cost_usd":{"type":"number","minimum":0},"max_tokens":{"type":"integer","minimum":0},"max_attempts":{"type":"integer","minimum":1}}},"required_evidence":{"type":"array","maxItems":16,"uniqueItems":true,"items":{"type":"string","minLength":1,"maxLength":200}},"required_checks":{"type":"array","maxItems":16,"uniqueItems":true,"items":{"type":"string","minLength":1,"maxLength":200}},"mode":{"enum":["delegated","owner_required","deny"]},"default_option_id":{"type":"string","minLength":1,"maxLength":100}}}},"supersedes_id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"superseded_by":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"revoked_at":{"type":"string","minLength":1,"maxLength":64},"revoked_by":{"type":"string","minLength":1,"maxLength":200},"revocation_reason":{"type":"string","minLength":1,"maxLength":2000},"created_at":{"type":"string","minLength":1,"maxLength":64}}},
"execution_permit": {"$schema":"https://json-schema.org/draft/2020-12/schema","title":"ManagedExecutionPermit","type":"object","additionalProperties":false,"required":["schema_version","id","action_intent_id","project_id","repo_id","action","authorization","authorization_epoch","task_control_generation","budget","expected_sha","diff_digest","target_digest","required_checks","environment","fencing_token","idempotency_key","issued_at","expires_at","status"],"properties":{"schema_version":{"const":"1.0"},"id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"action_intent_id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"project_id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"repo_id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"action":{"enum":["push_and_pr","merge_pr"]},"authorization":{"type":"object","additionalProperties":false,"required":["kind","id","version","rule_id","digest"],"properties":{"kind":{"const":"delegation_policy"},"id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"version":{"type":"integer","minimum":1},"rule_id":{"type":"string","minLength":1,"maxLength":128},"digest":{"type":"string","pattern":"^[a-f0-9]{64}$"}}},"authorization_epoch":{"type":"integer","minimum":0},"task_control_generation":{"type":"integer","minimum":0},"budget":{"type":"object","additionalProperties":false,"properties":{"max_attempts":{"type":"integer","minimum":1},"max_cost_usd":{"type":"number","minimum":0},"max_tokens":{"type":"integer","minimum":0}}},"decision":{"type":"object","additionalProperties":false,"required":["request_id","request_revision","resolution_id","digest"],"properties":{"request_id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"request_revision":{"type":"integer","minimum":1},"resolution_id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"digest":{"type":"string","pattern":"^[a-f0-9]{64}$"}}},"expected_sha":{"type":"string","pattern":"^[a-f0-9]{40}$"},"diff_digest":{"type":"string","pattern":"^[a-f0-9]{64}$"},"target_digest":{"type":"string","pattern":"^[a-f0-9]{64}$"},"required_checks":{"type":"array","uniqueItems":true,"items":{"type":"string","minLength":1,"maxLength":200}},"environment":{"enum":["local","test","staging","production"]},"fencing_token":{"type":"integer","minimum":1},"idempotency_key":{"type":"string","minLength":1,"maxLength":256},"issued_at":{"type":"string","minLength":1,"maxLength":64},"expires_at":{"type":"string","minLength":1,"maxLength":64},"status":{"enum":["VALID","CONSUMED","REVOKED","EXPIRED"]}}},
"project_decision": {"$schema":"https://json-schema.org/draft/2020-12/schema","title":"ProjectDecision","type":"object","additionalProperties":false,"required":["schema_version","id","project_id","decision_key","version","statement","selected_option_id","options","scope","source_type","source_ref","created_by","valid_from","created_at"],"properties":{"schema_version":{"const":"1.0"},"id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"project_id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"decision_key":{"type":"string","pattern":"^[a-z0-9][a-z0-9._-]{0,127}$"},"version":{"type":"integer","minimum":1},"statement":{"type":"string","minLength":1,"maxLength":16000},"selected_option_id":{"type":"string","minLength":1,"maxLength":100},"options":{"type":"array","minItems":1,"maxItems":12,"items":{"type":"object","additionalProperties":false,"required":["id","text"],"properties":{"id":{"type":"string","minLength":1,"maxLength":100},"text":{"type":"string","minLength":1,"maxLength":4000},"control_effect":{"enum":["business_choice","approve_once","stop_and_wait"]}}}},"scope":{"type":"object","additionalProperties":false,"required":["decision_kinds","actions","resource_selectors","environments","reversibilities"],"properties":{"decision_kinds":{"type":"array","minItems":1,"uniqueItems":true,"items":{"enum":["*","clarification","preference","design","approval","recovery","budget"]}},"actions":{"type":"array","minItems":1,"uniqueItems":true,"items":{"type":"string","minLength":1,"maxLength":128}},"resource_selectors":{"type":"array","minItems":1,"uniqueItems":true,"items":{"type":"string","minLength":1,"maxLength":512}},"environments":{"type":"array","minItems":1,"uniqueItems":true,"items":{"enum":["*","local","test","staging","production"]}},"reversibilities":{"type":"array","minItems":1,"uniqueItems":true,"items":{"enum":["*","reversible","partially_reversible","irreversible"]}},"polarity":{"enum":["select","exclude"]}}},"source_type":{"enum":["owner_confirmed","imported_candidate","policy_default"]},"source_ref":{"type":"string","minLength":1,"maxLength":1000},"created_by":{"type":"string","minLength":1,"maxLength":200},"valid_from":{"type":"string","minLength":1,"maxLength":64},"valid_until":{"type":"string","minLength":1,"maxLength":64},"supersedes_id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"superseded_by":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"revoked_at":{"type":"string","minLength":1,"maxLength":64},"revoked_by":{"type":"string","minLength":1,"maxLength":200},"revocation_reason":{"type":"string","minLength":1,"maxLength":2000},"created_at":{"type":"string","minLength":1,"maxLength":64}}},
"release_manifest": {"$schema":"https://json-schema.org/draft/2020-12/schema","title":"ReleaseManifest","type":"object","additionalProperties":false,"required":["schema_version","format","tag","package_version","release_channel","production_certified","source_commit","source_repo","source_branch","included_merge_shas","built_at","node_engine","package_manager","runtime_digest"],"properties":{"schema_version":{"const":"1.0"},"format":{"const":"keel-release-manifest/v1"},"tag":{"type":"string","minLength":1,"maxLength":64},"package_version":{"type":"string","minLength":1,"maxLength":64},"release_channel":{"enum":["candidate","0.x","stable"]},"production_certified":{"type":"boolean"},"source_commit":{"type":"string","pattern":"^[a-f0-9]{40}$"},"source_repo":{"type":"string","minLength":1,"maxLength":256},"source_branch":{"type":"string","minLength":1,"maxLength":128},"included_merge_shas":{"type":"array","items":{"type":"string","pattern":"^[a-f0-9]{40}$"}},"built_at":{"type":"string","minLength":1,"maxLength":64},"node_engine":{"type":"string","minLength":1,"maxLength":64},"package_manager":{"type":"string","minLength":1,"maxLength":64},"runtime_digest":{"type":"string","pattern":"^sha256:[a-f0-9]{64}$"},"archive":{"type":"object","additionalProperties":false,"required":["filename","sha256","size_bytes"],"properties":{"filename":{"type":"string","minLength":1,"maxLength":256},"sha256":{"type":"string","pattern":"^[a-f0-9]{64}$"},"size_bytes":{"type":"integer","minimum":0}}},"verification":{"type":"object","additionalProperties":false,"required":["ci_head_sha","checks_passed"],"properties":{"ci_workflow_run_id":{"type":["string","null"]},"ci_workflow_run_url":{"type":["string","null"]},"ci_head_sha":{"type":"string","pattern":"^[a-f0-9]{40}$"},"checks_passed":{"type":"array","items":{"type":"string","minLength":1,"maxLength":128}}}},"migrations":{"type":"object","additionalProperties":false,"required":["latest_id","count","digest","files"],"properties":{"latest_id":{"type":["string","null"]},"count":{"type":"integer","minimum":0},"digest":{"type":"string","pattern":"^sha256:[a-f0-9]{64}$"},"files":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["id","sha256","additive_only"],"properties":{"id":{"type":"string","minLength":1,"maxLength":256},"sha256":{"type":"string","pattern":"^sha256:[a-f0-9]{64}$"},"additive_only":{"type":"boolean"}}}}}},"component_digests":{"type":"object","additionalProperties":false,"required":["jstack_tools_sha256","lockfile_sha256"],"properties":{"jstack_tools_sha256":{"type":"string","pattern":"^sha256:[a-f0-9]{64}$"},"lockfile_sha256":{"type":"string","pattern":"^sha256:[a-f0-9]{64}$"}}}}},
"repo_commit_policy": {"$schema":"https://json-schema.org/draft/2020-12/schema","title":"RepoCommitPolicy","description":"仓库管理员可选的提交规范；不是 Artifact 或固定工作流包。缺省字段不改变旧提交行为。","type":"object","additionalProperties":false,"properties":{"commit_author":{"type":"string","maxLength":320,"pattern":"^[^<>\\u0000\\r\\n]+ <[^<>\\u0000\\s@]+@[^<>\\u0000\\s@]+>$"},"commit_message_template":{"type":"string","minLength":1,"maxLength":100,"pattern":"^[^\\u0000\\r\\n]+$"},"commit_message_check":{"type":"string","minLength":1,"maxLength":1000},"commit_types":{"type":"array","minItems":1,"uniqueItems":true,"items":{"type":"string","maxLength":32,"pattern":"^[a-z][a-z0-9-]*$"}},"commit_scopes":{"type":"array","minItems":1,"uniqueItems":true,"items":{"type":"string","maxLength":64,"pattern":"^[a-z][a-z0-9/-]*$"}},"merge_commit_title_template":{"type":"string","minLength":1,"maxLength":200,"pattern":"^[^\\u0000\\r\\n]+$"},"merge_commit_title_max_length":{"type":"integer","minimum":20,"maximum":200},"merge_commit_body_template":{"type":"string","minLength":1,"maxLength":4000,"pattern":"^[^\\u0000]+$"}},"dependentRequired":{"commit_message_template":["commit_types","commit_scopes"]}},
"repo_verification_contract": {"$schema":"https://json-schema.org/draft/2020-12/schema","title":"RepoVerificationContract","type":"object","additionalProperties":false,"required":["version","checks"],"properties":{"version":{"const":"1"},"checks":{"type":"array","minItems":1,"items":{"oneOf":[{"type":"object","additionalProperties":false,"required":["id","kind","argv"],"properties":{"id":{"$ref":"#/$defs/checkId"},"paths":{"$ref":"#/$defs/checkPaths"},"kind":{"const":"local"},"argv":{"type":"array","minItems":1,"items":{"type":"string","maxLength":1000,"pattern":"^[^\\u0000\\r\\n]*$"}}}},{"type":"object","additionalProperties":false,"required":["id","kind","name"],"properties":{"id":{"$ref":"#/$defs/checkId"},"paths":{"$ref":"#/$defs/checkPaths"},"kind":{"const":"remote"},"name":{"type":"string","minLength":1,"maxLength":200,"pattern":"^[^\\u0000\\r\\n]+$"}}}]}}},"$defs":{"checkId":{"type":"string","pattern":"^[a-z0-9][a-z0-9._-]{0,63}$"},"checkPaths":{"type":"array","minItems":1,"uniqueItems":true,"items":{"type":"string","minLength":1,"maxLength":500}}}},
"route_package": {"$schema":"https://json-schema.org/draft/2020-12/schema","title":"JstackRoutePackage","type":"object","additionalProperties":false,"required":["protocol_version","execution_model","obligations","direct_single_ticket_sizes","tool_policy","must_stop","workflow_id","mode","source_commit","completion_target","route_rules","stage_templates","instructions","archive_gate","sources","content_digest"],"properties":{"protocol_version":{"const":"2.0"},"execution_model":{"const":"autonomous_cycle"},"planning_contract":{"enum":["strict","advisory"]},"direct_single_ticket_sizes":{"type":"array","minItems":1,"uniqueItems":true,"items":{"enum":["XS","S","M","L","XL"]}},"obligations":{"type":"object","additionalProperties":false,"required":["recommended_order","author_turn","independent_gates","delivery_settlement"],"properties":{"recommended_order":{"type":"array","minItems":4,"maxItems":4,"items":{"enum":["execute","verify","review","land"]}},"author_turn":{"type":"object","additionalProperties":false,"required":["stage","provider","tool_profile","composable_capabilities","settlement","receipt_policy"],"properties":{"stage":{"const":"execute"},"provider":{"type":"string","minLength":1,"maxLength":300},"tool_profile":{"type":"string","pattern":"^[a-z][a-z0-9-]{0,63}$"},"composable_capabilities":{"type":"array","minItems":1,"uniqueItems":true,"items":{"type":"string","minLength":1,"maxLength":64}},"settlement":{"const":"clean_worktree_commit_in_scope"},"receipt_policy":{"enum":["strict","optional_on_clean_commit"]}}},"independent_gates":{"type":"array","minItems":2,"maxItems":2,"items":{"type":"object","additionalProperties":false,"required":["stage","after","provider","tool_profile","gate","fresh_context","author_self_report_excluded"],"properties":{"stage":{"enum":["verify","review"]},"after":{"type":"array","minItems":1,"uniqueItems":true,"items":{"enum":["execute","verify","review"]}},"provider":{"type":"string","minLength":1,"maxLength":300},"tool_profile":{"type":"string","pattern":"^[a-z][a-z0-9-]{0,63}$"},"gate":{"type":"string","minLength":1,"maxLength":2000},"fresh_context":{"const":true},"author_self_report_excluded":{"const":true},"allow_deterministic_project_contract":{"type":"boolean"},"required_reports_by_size":{"type":"object","additionalProperties":{"type":"integer","minimum":1,"maximum":5}},"parallel_with":{"type":"array","uniqueItems":true,"items":{"enum":["verify","review"]}}}}},"delivery_settlement":{"type":"object","additionalProperties":false,"required":["stage","after","provider","tool_profile","mode","completion_target"],"properties":{"stage":{"const":"land"},"after":{"type":"array","minItems":2,"uniqueItems":true,"items":{"enum":["verify","review"]}},"provider":{"type":"string","minLength":1,"maxLength":300},"tool_profile":{"type":"string","pattern":"^[a-z][a-z0-9-]{0,63}$"},"mode":{"const":"deterministic_control"},"completion_target":{"enum":["branch_ready","pr_ready","merged"]}}}}},"stage_tiers":{"type":"object","additionalProperties":{"type":"object","additionalProperties":false,"required":["work","gate"],"properties":{"work":{"type":"string","minLength":1,"maxLength":64},"gate":{"type":["string","null"],"maxLength":64}}}},"workflow_id":{"const":"jstack"},"mode":{"const":"route"},"source_commit":{"type":"string","minLength":1,"maxLength":100},"completion_target":{"enum":["branch_ready","pr_ready","merged"]},"route_rules":{"type":"array","minItems":5,"maxItems":5,"items":{"type":"object","additionalProperties":false,"required":["size","stage_path","min_tickets","max_tickets","description"],"properties":{"size":{"enum":["XS","S","M","L","XL"]},"stage_path":{"type":"array","minItems":4,"maxItems":4,"items":{"enum":["execute","verify","review","land"]}},"min_tickets":{"type":"integer","minimum":1,"maximum":20},"max_tickets":{"type":"integer","minimum":1,"maximum":20},"description":{"type":"string","minLength":1,"maxLength":2000}}}},"stage_templates":{"type":"array","minItems":4,"maxItems":4,"items":{"type":"object","additionalProperties":false,"required":["stage","provider","provider_path","gate","tool_profile","instructions","content_digest"],"properties":{"stage":{"enum":["execute","verify","review","land"]},"provider":{"type":"string","minLength":1,"maxLength":300},"provider_path":{"type":"string","minLength":1,"maxLength":500},"gate":{"type":"string","minLength":1,"maxLength":2000},"tool_profile":{"type":"string","pattern":"^[a-z][a-z0-9-]{0,63}$"},"instructions":{"type":"string","minLength":1,"maxLength":200000},"content_digest":{"type":"string","pattern":"^[a-f0-9]{64}$"}}}},"instructions":{"type":"object","additionalProperties":false,"required":["route","stages","must_stop","plan"],"properties":{"route":{"type":"string","minLength":1,"maxLength":200000},"stages":{"type":"string","minLength":1,"maxLength":100000},"plan":{"type":"string","minLength":1,"maxLength":100000},"must_stop":{"type":"string","minLength":1,"maxLength":100000}}},"tool_policy":{"type":"object","additionalProperties":false,"required":["protocol_version","source_commit","stages","profiles","harnesses","content_digest"],"properties":{"protocol_version":{"const":"1.0"},"source_commit":{"type":"string","minLength":1,"maxLength":100},"stages":{"type":"object","minProperties":1,"additionalProperties":{"type":"string","minLength":1}},"profiles":{"type":"object","minProperties":1,"additionalProperties":{"type":"object"}},"harnesses":{"type":"object","minProperties":1,"additionalProperties":{"type":"object"}},"content_digest":{"type":"string","pattern":"^[a-f0-9]{64}$"}}},"must_stop":{"type":"object","additionalProperties":false,"required":["content","actions","content_digest"],"properties":{"content":{"type":"string","minLength":1,"maxLength":100000},"actions":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["action","hook"],"properties":{"action":{"type":"string","minLength":1,"maxLength":2000},"hook":{"type":"string","minLength":1,"maxLength":200}}}},"content_digest":{"type":"string","pattern":"^[a-f0-9]{64}$"}}},"archive_gate":{"type":"string","minLength":1,"maxLength":4000},"sources":{"type":"array","minItems":5,"items":{"type":"object","additionalProperties":false,"required":["path","sha256","bytes"],"properties":{"path":{"type":"string","minLength":1,"maxLength":500},"sha256":{"type":"string","pattern":"^[a-f0-9]{64}$"},"bytes":{"type":"integer","minimum":1}}}},"content_digest":{"type":"string","pattern":"^[a-f0-9]{64}$"}}},
"route_plan": {"$schema":"https://json-schema.org/draft/2020-12/schema","title":"JstackRoutePlan","type":"object","additionalProperties":false,"required":["schema_version","route_size","summary","tickets"],"properties":{"schema_version":{"const":"1.0"},"route_size":{"enum":["XS","S","M","L","XL"]},"summary":{"type":"string","minLength":1,"maxLength":16000},"tickets":{"type":"array","minItems":1,"maxItems":20,"items":{"type":"object","additionalProperties":false,"required":["key","ticket_id","title","size","depends_on","scope_paths","acceptance"],"properties":{"key":{"type":"string","pattern":"^[a-z][a-z0-9._-]{0,63}$"},"ticket_id":{"type":"string","minLength":1,"maxLength":200},"external_issue":{"type":"string","minLength":1,"maxLength":300},"title":{"type":"string","minLength":1,"maxLength":1000},"description":{"type":"string","minLength":1,"maxLength":64000},"size":{"enum":["XS","S","M","L","XL"]},"depends_on":{"type":"array","maxItems":20,"uniqueItems":true,"items":{"type":"string","pattern":"^[a-z][a-z0-9._-]{0,63}$"}},"scope_paths":{"type":"array","minItems":1,"maxItems":50,"uniqueItems":true,"items":{"type":"string","minLength":1,"maxLength":500}},"acceptance":{"type":"array","minItems":1,"maxItems":200,"items":{"type":"string","minLength":1,"maxLength":16000}}}}}}},
"runtime_upgrade_policy": {"$schema":"https://json-schema.org/draft/2020-12/schema","title":"RuntimeUpgradePolicy","type":"object","additionalProperties":false,"required":["schema_version","policy_id","enabled","allowed_components","allowed_install_roots","allowed_release_channels","trusted_release_sources","drain_timeout_seconds","health_timeout_seconds","max_attempts_per_incident","cooldown_seconds","rollback_required","allow_irreversible_migrations"],"properties":{"schema_version":{"const":"1.0"},"policy_id":{"type":"string","minLength":1,"maxLength":128},"enabled":{"type":"boolean"},"allowed_components":{"type":"array","minItems":1,"items":{"enum":["keel","jstack","jspace"]}},"allowed_install_roots":{"type":"array","minItems":1,"items":{"type":"string","minLength":1,"maxLength":512}},"allowed_release_channels":{"type":"array","minItems":1,"items":{"enum":["candidate","0.x"]}},"trusted_release_sources":{"type":"array","minItems":1,"items":{"type":"object","additionalProperties":false,"required":["component","repo_authority"],"properties":{"component":{"enum":["keel","jstack","jspace"]},"repo_authority":{"type":"string","minLength":1,"maxLength":256},"manifest_base_url":{"type":"string","minLength":1,"maxLength":512},"local_release_dirs":{"type":"array","items":{"type":"string","minLength":1,"maxLength":512}}}}},"drain_timeout_seconds":{"type":"integer","minimum":1,"maximum":3600},"health_timeout_seconds":{"type":"integer","minimum":1,"maximum":1800},"max_attempts_per_incident":{"type":"integer","minimum":1,"maximum":10},"cooldown_seconds":{"type":"integer","minimum":0,"maximum":86400},"rollback_required":{"type":"boolean"},"allow_irreversible_migrations":{"const":false},"owner_contact":{"type":"string","minLength":1,"maxLength":256}}},
"tianwen_decision": {"$schema":"https://json-schema.org/draft/2020-12/schema","title":"TianwenDecision","type":"object","additionalProperties":false,"required":["recommendation","rationale","basis_refs","assumptions","alternatives","unresolved_conflicts","missing_authority"],"properties":{"recommendation":{"enum":["answer","approve","reject","defer"]},"answer_option_id":{"type":"string","minLength":1,"maxLength":100},"operator_summary":{"type":"string","minLength":1,"maxLength":400},"rationale":{"type":"string","minLength":1,"maxLength":16000},"basis_refs":{"type":"array","maxItems":64,"items":{"type":"object","additionalProperties":false,"required":["kind","id","version"],"properties":{"kind":{"enum":["project_decision","delegation_policy"]},"id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"version":{"type":"integer","minimum":1}}}},"assumptions":{"type":"array","maxItems":64,"items":{"type":"string","minLength":1,"maxLength":2000}},"alternatives":{"type":"array","maxItems":32,"items":{"type":"string","minLength":1,"maxLength":2000}},"unresolved_conflicts":{"type":"array","maxItems":32,"items":{"type":"string","minLength":1,"maxLength":2000}},"missing_authority":{"type":"array","maxItems":32,"items":{"type":"string","minLength":1,"maxLength":2000}},"observed_fact_refs":{"type":"array","maxItems":64,"uniqueItems":true,"items":{"type":"string","minLength":1,"maxLength":1000}},"validation_plan":{"type":"string","minLength":1,"maxLength":8000},"rollback_plan":{"type":"string","minLength":1,"maxLength":8000},"supervision_plan":{"type":"object","additionalProperties":false,"required":["fault_class","root_cause_code","diagnosis","recommended_action","expected_effect","rescue_budget","rollback_method"],"properties":{"fault_class":{"enum":["stalled_execution","repeated_ci_failure","worktree_anomaly","model_or_harness_fault","scope_or_plan_adjustment","systemic_keel_defect","business_or_redline_stop"]},"root_cause_code":{"type":"string","pattern":"^[a-z0-9][a-z0-9._:-]{1,95}$"},"diagnosis":{"type":"string","minLength":1,"maxLength":4000},"recommended_action":{"enum":["reobserve_checks","reverify","rework","adopt_commit","reset_worktree","expand_scope","switch_diagnostic_profile","targeted_investigate","cooldown_reschedule","coordinate_dependency","revise_plan_split","isolate_cancel","terminate_failed","escalate_human"]},"guidance":{"type":"string","minLength":1,"maxLength":2000},"diagnostic_profile":{"type":"string","minLength":1,"maxLength":128},"expand_scope_paths":{"type":"array","maxItems":32,"items":{"type":"string","minLength":1,"maxLength":512}},"expected_effect":{"type":"string","minLength":1,"maxLength":2000},"rescue_budget":{"type":"object","additionalProperties":false,"required":["max_rescue_attempts"],"properties":{"max_rescue_attempts":{"type":"integer","minimum":1,"maximum":10},"max_extra_stage_attempts":{"type":"integer","minimum":0,"maximum":4}}},"investigation_focus":{"type":"string","minLength":1,"maxLength":2000},"strategy_rationale":{"type":"string","minLength":1,"maxLength":2000},"cooldown_ms":{"type":"integer","minimum":0,"maximum":3600000},"dependency_wait":{"type":"object","additionalProperties":false,"required":["target_task_id"],"properties":{"target_task_id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"reason":{"type":"string","minLength":1,"maxLength":1000},"max_wait_ms":{"type":"integer","minimum":0,"maximum":86400000}}},"replan_spec":{"type":"object","additionalProperties":false,"required":["reason","sub_tickets"],"properties":{"reason":{"type":"string","minLength":1,"maxLength":2000},"preserve_acceptance_mode":{"enum":["cover_all_parent_acceptance"]},"sub_tickets":{"type":"array","minItems":1,"maxItems":6,"items":{"type":"object","additionalProperties":false,"required":["key","title","scope_paths","acceptance","depends_on"],"properties":{"key":{"type":"string","pattern":"^[a-z0-9][a-z0-9_-]{0,47}$"},"title":{"type":"string","minLength":1,"maxLength":300},"description":{"type":"string","minLength":1,"maxLength":4000},"size":{"enum":["XS","S","M"]},"scope_paths":{"type":"array","minItems":1,"maxItems":32,"items":{"type":"string","minLength":1,"maxLength":512}},"acceptance":{"type":"array","minItems":1,"maxItems":20,"items":{"type":"string","minLength":1,"maxLength":1000}},"depends_on":{"type":"array","maxItems":12,"items":{"type":"string","minLength":1,"maxLength":48}}}}}}},"rollback_method":{"type":"string","minLength":1,"maxLength":2000},"systemic":{"type":"boolean"},"compatible_fix_hint":{"type":"string","minLength":1,"maxLength":500},"fault_attribution":{"enum":["business_project","keel","jstack","jspace","external_dependency","unknown"]},"component_version":{"type":"string","minLength":1,"maxLength":128},"fix_probe_hint":{"type":"string","minLength":1,"maxLength":500},"owner_escalation":{"type":"object","additionalProperties":false,"required":["kind","question","options","why_owner_needed"],"properties":{"kind":{"enum":["business_tradeoff","authorization_or_budget","credential_or_login"]},"question":{"type":"string","minLength":1,"maxLength":4000},"options":{"type":"array","minItems":2,"maxItems":4,"items":{"type":"string","minLength":1,"maxLength":500}},"why_owner_needed":{"type":"string","minLength":1,"maxLength":1000}}}}}}},
"tianwen_proposal": {"$schema":"https://json-schema.org/draft/2020-12/schema","title":"TianwenProposal","type":"object","additionalProperties":false,"required":["schema_version","request_id","request_revision","input_digest","recommendation","rationale","claimed_evidence_grade","basis_refs","observed_fact_refs","assumptions","alternatives","unresolved_conflicts","missing_authority"],"properties":{"schema_version":{"const":"1.0"},"request_id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"request_revision":{"type":"integer","minimum":1},"input_digest":{"type":"string","pattern":"^[a-f0-9]{64}$"},"recommendation":{"enum":["answer","approve","reject","defer"]},"answer_option_id":{"type":"string","minLength":1,"maxLength":100},"operator_summary":{"type":"string","minLength":1,"maxLength":400},"rationale":{"type":"string","minLength":1,"maxLength":16000},"claimed_evidence_grade":{"enum":["E0","E1","E2","E3"]},"basis_refs":{"type":"array","maxItems":64,"items":{"type":"object","additionalProperties":false,"required":["kind","id","version"],"properties":{"kind":{"enum":["project_decision","delegation_policy"]},"id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"version":{"type":"integer","minimum":1}}}},"observed_fact_refs":{"type":"array","maxItems":64,"uniqueItems":true,"items":{"type":"string","minLength":1,"maxLength":1000}},"assumptions":{"type":"array","maxItems":64,"items":{"type":"string","minLength":1,"maxLength":2000}},"alternatives":{"type":"array","maxItems":32,"items":{"type":"string","minLength":1,"maxLength":2000}},"unresolved_conflicts":{"type":"array","maxItems":32,"items":{"type":"string","minLength":1,"maxLength":2000}},"missing_authority":{"type":"array","maxItems":32,"items":{"type":"string","minLength":1,"maxLength":2000}},"validation_plan":{"type":"string","minLength":1,"maxLength":8000},"rollback_plan":{"type":"string","minLength":1,"maxLength":8000},"model_profile_version":{"type":"string","minLength":1,"maxLength":300},"supervision_plan":{"type":"object","additionalProperties":false,"required":["fault_class","root_cause_code","diagnosis","recommended_action","expected_effect","rescue_budget","rollback_method"],"properties":{"fault_class":{"enum":["stalled_execution","repeated_ci_failure","worktree_anomaly","model_or_harness_fault","scope_or_plan_adjustment","systemic_keel_defect","business_or_redline_stop"]},"root_cause_code":{"type":"string","pattern":"^[a-z0-9][a-z0-9._:-]{1,95}$"},"diagnosis":{"type":"string","minLength":1,"maxLength":4000},"recommended_action":{"enum":["reobserve_checks","reverify","rework","adopt_commit","reset_worktree","expand_scope","switch_diagnostic_profile","targeted_investigate","cooldown_reschedule","coordinate_dependency","revise_plan_split","isolate_cancel","terminate_failed","escalate_human"]},"guidance":{"type":"string","minLength":1,"maxLength":2000},"diagnostic_profile":{"type":"string","minLength":1,"maxLength":128},"expand_scope_paths":{"type":"array","maxItems":32,"items":{"type":"string","minLength":1,"maxLength":512}},"expected_effect":{"type":"string","minLength":1,"maxLength":2000},"rescue_budget":{"type":"object","additionalProperties":false,"required":["max_rescue_attempts"],"properties":{"max_rescue_attempts":{"type":"integer","minimum":1,"maximum":10},"max_extra_stage_attempts":{"type":"integer","minimum":0,"maximum":4}}},"investigation_focus":{"type":"string","minLength":1,"maxLength":2000},"strategy_rationale":{"type":"string","minLength":1,"maxLength":2000},"cooldown_ms":{"type":"integer","minimum":0,"maximum":3600000},"dependency_wait":{"type":"object","additionalProperties":false,"required":["target_task_id"],"properties":{"target_task_id":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"},"reason":{"type":"string","minLength":1,"maxLength":1000},"max_wait_ms":{"type":"integer","minimum":0,"maximum":86400000}}},"replan_spec":{"type":"object","additionalProperties":false,"required":["reason","sub_tickets"],"properties":{"reason":{"type":"string","minLength":1,"maxLength":2000},"preserve_acceptance_mode":{"enum":["cover_all_parent_acceptance"]},"sub_tickets":{"type":"array","minItems":1,"maxItems":6,"items":{"type":"object","additionalProperties":false,"required":["key","title","scope_paths","acceptance","depends_on"],"properties":{"key":{"type":"string","pattern":"^[a-z0-9][a-z0-9_-]{0,47}$"},"title":{"type":"string","minLength":1,"maxLength":300},"description":{"type":"string","minLength":1,"maxLength":4000},"size":{"enum":["XS","S","M"]},"scope_paths":{"type":"array","minItems":1,"maxItems":32,"items":{"type":"string","minLength":1,"maxLength":512}},"acceptance":{"type":"array","minItems":1,"maxItems":20,"items":{"type":"string","minLength":1,"maxLength":1000}},"depends_on":{"type":"array","maxItems":12,"items":{"type":"string","minLength":1,"maxLength":48}}}}}}},"rollback_method":{"type":"string","minLength":1,"maxLength":2000},"systemic":{"type":"boolean"},"compatible_fix_hint":{"type":"string","minLength":1,"maxLength":500},"fault_attribution":{"enum":["business_project","keel","jstack","jspace","external_dependency","unknown"]},"component_version":{"type":"string","minLength":1,"maxLength":128},"fix_probe_hint":{"type":"string","minLength":1,"maxLength":500},"owner_escalation":{"type":"object","additionalProperties":false,"required":["kind","question","options","why_owner_needed"],"properties":{"kind":{"enum":["business_tradeoff","authorization_or_budget","credential_or_login"]},"question":{"type":"string","minLength":1,"maxLength":4000},"options":{"type":"array","minItems":2,"maxItems":4,"items":{"type":"string","minLength":1,"maxLength":500}},"why_owner_needed":{"type":"string","minLength":1,"maxLength":1000}}}}}}},
"ticket_package": {"$schema":"https://json-schema.org/draft/2020-12/schema","title":"JstackTicketPackage","type":"object","additionalProperties":false,"required":["protocol_version","execution_model","obligations","tool_policy","must_stop","workflow_id","mode","source_commit","ticket","route","stages","instructions","completion_target","sources","content_digest"],"properties":{"protocol_version":{"const":"2.0"},"execution_model":{"const":"autonomous_cycle"},"planning_contract":{"enum":["strict","advisory"]},"obligations":{"type":"object","additionalProperties":false,"required":["recommended_order","author_turn","independent_gates","delivery_settlement"],"properties":{"recommended_order":{"type":"array","minItems":4,"maxItems":4,"items":{"enum":["execute","verify","review","land"]}},"author_turn":{"type":"object","additionalProperties":false,"required":["stage","provider","tool_profile","composable_capabilities","settlement","receipt_policy"],"properties":{"stage":{"const":"execute"},"provider":{"type":"string","minLength":1,"maxLength":300},"tool_profile":{"type":"string","pattern":"^[a-z][a-z0-9-]{0,63}$"},"composable_capabilities":{"type":"array","minItems":1,"uniqueItems":true,"items":{"type":"string","minLength":1,"maxLength":64}},"settlement":{"const":"clean_worktree_commit_in_scope"},"receipt_policy":{"enum":["strict","optional_on_clean_commit"]}}},"independent_gates":{"type":"array","minItems":2,"maxItems":2,"items":{"type":"object","additionalProperties":false,"required":["stage","after","provider","tool_profile","gate","fresh_context","author_self_report_excluded"],"properties":{"stage":{"enum":["verify","review"]},"after":{"type":"array","minItems":1,"uniqueItems":true,"items":{"enum":["execute","verify","review"]}},"provider":{"type":"string","minLength":1,"maxLength":300},"tool_profile":{"type":"string","pattern":"^[a-z][a-z0-9-]{0,63}$"},"gate":{"type":"string","minLength":1,"maxLength":2000},"fresh_context":{"const":true},"author_self_report_excluded":{"const":true},"allow_deterministic_project_contract":{"type":"boolean"},"required_reports_by_size":{"type":"object","additionalProperties":{"type":"integer","minimum":1,"maximum":5}},"parallel_with":{"type":"array","uniqueItems":true,"items":{"enum":["verify","review"]}}}}},"delivery_settlement":{"type":"object","additionalProperties":false,"required":["stage","after","provider","tool_profile","mode","completion_target"],"properties":{"stage":{"const":"land"},"after":{"type":"array","minItems":2,"uniqueItems":true,"items":{"enum":["verify","review"]}},"provider":{"type":"string","minLength":1,"maxLength":300},"tool_profile":{"type":"string","pattern":"^[a-z][a-z0-9-]{0,63}$"},"mode":{"const":"deterministic_control"},"completion_target":{"enum":["branch_ready","pr_ready","merged"]}}}}},"stage_tiers":{"type":"object","additionalProperties":{"type":"object","additionalProperties":false,"required":["work","gate"],"properties":{"work":{"type":"string","minLength":1,"maxLength":64},"gate":{"type":["string","null"],"maxLength":64}}}},"workflow_id":{"const":"jstack"},"mode":{"const":"ticket"},"project_verification_digest":{"type":"string","pattern":"^[a-f0-9]{64}$"},"source_commit":{"type":"string","minLength":1,"maxLength":100},"ticket":{"type":"object","additionalProperties":false,"required":["id","title"],"properties":{"id":{"type":"string","minLength":1,"maxLength":200},"title":{"type":"string","minLength":1,"maxLength":1000},"description":{"type":"string","minLength":1,"maxLength":64000}}},"route":{"type":"object","additionalProperties":false,"required":["size","stages"],"properties":{"size":{"enum":["XS","S","M","L","XL"]},"stages":{"type":"array","minItems":4,"maxItems":4,"items":{"enum":["execute","verify","review","land"]}}}},"stages":{"type":"array","minItems":4,"maxItems":4,"items":{"type":"object","additionalProperties":false,"required":["stage","provider","provider_path","gate","tool_profile","instructions","content_digest"],"properties":{"stage":{"enum":["execute","verify","review","land"]},"provider":{"type":"string","minLength":1,"maxLength":300},"provider_path":{"type":"string","minLength":1,"maxLength":500},"gate":{"type":"string","minLength":1,"maxLength":2000},"tool_profile":{"type":"string","pattern":"^[a-z][a-z0-9-]{0,63}$"},"instructions":{"type":"string","minLength":1,"maxLength":200000},"content_digest":{"type":"string","pattern":"^[a-f0-9]{64}$"}}}},"instructions":{"type":"object","additionalProperties":false,"required":["route","stages","must_stop"],"properties":{"route":{"type":"string","minLength":1,"maxLength":200000},"stages":{"type":"string","minLength":1,"maxLength":100000},"must_stop":{"type":"string","minLength":1,"maxLength":100000}}},"tool_policy":{"type":"object","additionalProperties":false,"required":["protocol_version","source_commit","stages","profiles","harnesses","content_digest"],"properties":{"protocol_version":{"const":"1.0"},"source_commit":{"type":"string","minLength":1,"maxLength":100},"stages":{"type":"object","minProperties":1,"additionalProperties":{"type":"string","minLength":1}},"profiles":{"type":"object","minProperties":1,"additionalProperties":{"type":"object"}},"harnesses":{"type":"object","minProperties":1,"additionalProperties":{"type":"object"}},"content_digest":{"type":"string","pattern":"^[a-f0-9]{64}$"}}},"must_stop":{"type":"object","additionalProperties":false,"required":["content","actions","content_digest"],"properties":{"content":{"type":"string","minLength":1,"maxLength":100000},"actions":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["action","hook"],"properties":{"action":{"type":"string","minLength":1,"maxLength":2000},"hook":{"type":"string","minLength":1,"maxLength":200}}}},"content_digest":{"type":"string","pattern":"^[a-f0-9]{64}$"}}},"completion_target":{"enum":["branch_ready","pr_ready","merged"]},"sources":{"type":"array","minItems":4,"items":{"type":"object","additionalProperties":false,"required":["path","sha256","bytes"],"properties":{"path":{"type":"string","minLength":1,"maxLength":500},"sha256":{"type":"string","pattern":"^[a-f0-9]{64}$"},"bytes":{"type":"integer","minimum":1}}}},"content_digest":{"type":"string","pattern":"^[a-f0-9]{64}$"}}},
"ticket_stage_result": {"$schema":"https://json-schema.org/draft/2020-12/schema","title":"ManagedTicketStageResult","type":"object","additionalProperties":false,"required":["schema_version","stage","status","summary"],"properties":{"schema_version":{"const":"1.0"},"stage":{"enum":["execute","verify","review","land"]},"status":{"enum":["completed","rework","blocked","must_stop"]},"summary":{"type":"string","minLength":1,"maxLength":16000},"claim":{"type":"string","minLength":1,"maxLength":160,"pattern":"^[^\\r\\n]+$","description":"执行者对阶段意图的一句话说明；只写做了什么、为什么这样做、给下一阶段留了什么，不写可由 Control 派生的事实"},"commit":{"type":"string","pattern":"^[a-f0-9]{7,64}$"},"worktree_head":{"type":"string","pattern":"^[a-f0-9]{7,64}$"},"checks":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["command","exit_code","passed","output_digest","output_excerpt"],"properties":{"command":{"type":"string","minLength":1,"maxLength":4000},"exit_code":{"type":"integer","minimum":0,"maximum":255},"passed":{"type":"boolean"},"output_digest":{"type":"string","pattern":"^[a-f0-9]{64}$"},"output_excerpt":{"type":"string","minLength":1,"maxLength":16000}}}},"obligation_verifications":{"type":"array","maxItems":256,"items":{"type":"object","additionalProperties":false,"required":["obligation_id","status","basis"],"properties":{"obligation_id":{"type":"string","minLength":1,"maxLength":128},"status":{"enum":["satisfied","unsatisfied"]},"basis":{"type":"string","minLength":1,"maxLength":4000},"check_commands":{"type":"array","maxItems":32,"items":{"type":"string","minLength":1,"maxLength":4000}}}}},"review":{"type":"object","additionalProperties":false,"required":["reviewed_commit","diff_digest","findings"],"properties":{"reviewed_commit":{"type":"string","pattern":"^[a-f0-9]{7,64}$"},"diff_digest":{"type":"string","pattern":"^[a-f0-9]{64}$"},"findings":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["id","severity","summary","disposition","reason"],"properties":{"id":{"type":"string","minLength":1,"maxLength":200},"severity":{"enum":["low","medium","high","critical"]},"summary":{"type":"string","minLength":1,"maxLength":4000},"disposition":{"enum":["dismissed","open"]},"reason":{"type":"string","minLength":1,"maxLength":4000}}}}}},"land":{"type":"object","additionalProperties":false,"required":["branch","commit","action_intent"],"properties":{"branch":{"type":"string","minLength":1,"maxLength":300},"commit":{"type":"string","pattern":"^[a-f0-9]{7,64}$"},"action_intent":{"type":"object","additionalProperties":false,"required":["kind","remote","pr_title","pr_body"],"properties":{"kind":{"const":"push_and_pr"},"remote":{"type":"string","minLength":1,"maxLength":100},"pr_title":{"type":"string","minLength":1,"maxLength":1000},"pr_body":{"type":"string","minLength":1,"maxLength":16000}}}}},"requested_action":{"type":"object","description":"仅在阶段因未授权外部动作而 blocked 或 must_stop 时填写；非 land 阶段正常完成（status=completed）时禁止填写；push_and_pr 仅在 land 阶段通过 land.action_intent 表达","additionalProperties":false,"required":["action","reason"],"properties":{"action":{"type":"string","minLength":1,"maxLength":500},"reason":{"type":"string","minLength":1,"maxLength":4000}}},"decision":{"type":"object","additionalProperties":false,"required":["decision_key","kind","question","options","action_category","impact"],"properties":{"decision_key":{"type":"string","pattern":"^[a-z0-9][a-z0-9._-]{0,127}$"},"kind":{"enum":["clarification","preference","design","approval","recovery","budget"]},"question":{"type":"string","minLength":1,"maxLength":16000},"options":{"type":"array","minItems":2,"maxItems":12,"items":{"type":"string","minLength":1,"maxLength":4000}},"action_category":{"type":"string","minLength":1,"maxLength":128},"impact":{"type":"object","additionalProperties":false,"required":["environment","reversibility","affected_resources"],"properties":{"environment":{"enum":["local","test","staging","production"]},"reversibility":{"enum":["reversible","partially_reversible","irreversible"]},"affected_resources":{"type":"array","minItems":1,"maxItems":500,"uniqueItems":true,"items":{"type":"string","minLength":1,"maxLength":512}}}}}}}}} as const
