/** managed ticket、workflow 与外部动作核心契约。 */

import type {
  JstackRoutePackage,
  JstackRoutePlan,
  JstackTicketPackage,
  ManagedActionIntent,
  ManagedTicketStageResult,
  TianwenDecision,
} from '../generated/managed.js'
import type { KeelError, ResultWithUsage } from './errors.js'
import type { RunHooks, TurnObservation } from './harness-adapter.js'
import type { Context, Usage } from './types.js'

export type ManagedCompletionTarget = 'branch_ready' | 'pr_ready' | 'merged'
export type ManagedActionKind = 'push_and_pr' | 'merge_pr'

export type ManagedTicketStageName = 'execute' | 'verify' | 'review' | 'land'
export type ManagedTicketStatus =
  | 'READY'
  | 'RUNNING'
  | 'WAITING_HUMAN'
  | 'WAITING_GATEWAY'
  | 'PAUSED'
  | 'PR_OPENED'
  | 'CHECKING'
  | 'PR_READY'
  | 'PR_CHECKS_FAILED'
  | 'MERGING'
  | 'MERGED'
  | 'DONE'
  | 'FAILED'
  | 'CANCELLED'

export interface ManagedTicketTask {
  readonly id: string
  readonly repo_id: string
  readonly package_digest: string
  readonly project_verification?: unknown
  readonly ticket_id: string
  readonly ticket_title: string
  readonly baseline_commit: string
  readonly worktree_path: string
  readonly current_stage: ManagedTicketStageName
  readonly status: ManagedTicketStatus
  readonly completion_target: ManagedCompletionTarget
  readonly lease_token: string | null
  readonly lease_until: string | null
  readonly attempts: number
  readonly max_attempts: number
  readonly rework_count: number
  readonly control_generation: number
  readonly pending_decision_id: string | null
  readonly pending_decision_revision: number | null
  readonly last_error: string | null
  readonly handoff: unknown
  readonly created_at: string
  readonly updated_at: string
}

export interface ManagedTicketStageRecord {
  readonly id: string
  readonly task_id: string
  readonly stage: ManagedTicketStageName
  readonly attempt: number
  readonly status: 'RUNNING' | 'SUCCEEDED' | 'REUSED' | 'REWORK' | 'FAILED' | 'MUST_STOP'
  readonly package_digest: string
  readonly baseline_commit: string
  readonly input_commit: string
  readonly output_commit: string | null
  readonly input_digest: string
  readonly output_digest: string | null
  readonly evidence_digest: string | null
  readonly result: unknown
  readonly evidence: unknown
  readonly usage: unknown
  readonly reused_from_evidence_id: string | null
  readonly gate_digest: string | null
  readonly error: string | null
  readonly started_at: string
  readonly ended_at: string | null
}

export interface ManagedTicketToolPlan {
  readonly harness: string
  readonly stage: ManagedTicketStageName
  readonly profile: string
  readonly role: string
  readonly native_tools: readonly string[]
  readonly degradations: readonly unknown[]
  readonly missing_optional: readonly string[]
}

export interface ExecutionFailoverHop {
  readonly harness: string
  readonly model: string | null
  readonly attempt_index: number
  readonly ok: boolean
  readonly error_kind?: string
  readonly error_detail?: string
  readonly native_session_ref?: string | null
  readonly session_refs_observed?: readonly string[]
  readonly session_ref_changed?: boolean
  readonly worktree_clean_before?: boolean | null
  readonly worktree_head_before?: string | null
  readonly worktree_head_after?: string | null
}

export interface ManagedExecutionProvenance {
  readonly harness_id: string
  readonly model: string | null
  readonly native_session_ref: string | null
  readonly session_refs_observed: readonly string[]
  readonly session_ref_changed: boolean
  readonly failover_trace: readonly ExecutionFailoverHop[]
  readonly usage_accumulated?: Usage
  readonly turn_observation?: TurnObservation
  readonly resumed_from_session_ref?: string | null
  readonly session_resume_degraded?: boolean
}

export interface ManagedExecutionBinding {
  readonly execution_id: string
  readonly workflow_id: string | null
  readonly ticket_id: string
  readonly task_id: string
  readonly stage_id: string
  readonly attempt: number
  readonly control_generation: number
  readonly lease_token: string
  readonly package_digest: string
  readonly policy_digest: string
  readonly jstack_state_dir?: string
}

export interface ManagedTicketStageInput {
  /** 控制代次、暂停或租约变化时撤回当前执行；由 Control Plane 驱动。 */
  readonly signal?: AbortSignal
  readonly onProgress?: RunHooks['onProgress']
  readonly attempt_id: string
  readonly task_id: string
  readonly repo_id: string
  readonly stage: ManagedTicketStageName
  readonly context: Context
  readonly workspace_path: string
  readonly package: JstackTicketPackage
  readonly stage_definition: JstackTicketPackage['stages'][number]
  readonly tool_plan: ManagedTicketToolPlan
  readonly baseline_commit: string
  readonly input_commit: string
  readonly rework_notes: readonly string[]
  readonly human_decisions: readonly unknown[]
  /** 加审档显式指定的模型 profile 名（如 elevated_review_profile）；未传时沿用默认路由。 */
  readonly model_profile_override?: string
  /** 仓库配置的固定提交作者身份（注入隔离工作区 git config，不进入敏感凭据 env）。 */
  readonly commit_author?: { readonly name: string; readonly email: string }
  /** 运行时签发的规范执行身份绑定（LLM 不可伪造）；执行面据此传递非凭据身份与状态隔离路径。 */
  readonly execution?: ManagedExecutionBinding
  /** 上一轮留下的原生会话标识（仅当控制面确认满足续用条件时传入）。 */
  readonly resume_session_ref?: string | undefined
}

export type ManagedTicketStageOutcome<
  TOutput extends ManagedTicketStageResult = ManagedTicketStageResult,
> = ResultWithUsage<{
  readonly output: TOutput
  readonly usage: Usage
  readonly provenance?: ManagedExecutionProvenance
}> & {
  readonly provenance?: ManagedExecutionProvenance
}

export type ManagedTicketStageRunner = (
  input: ManagedTicketStageInput,
) => Promise<ManagedTicketStageOutcome>

export interface ManagedTicketDecisionFailoverInput {
  readonly preferred_profiles?: readonly string[]
  readonly cooldown_routes?: readonly string[]
  readonly validation_feedback?: string
  readonly format_attempt?: number
}

export interface ManagedTicketDecisionRouteAttempt {
  readonly route: string
  readonly profile?: string
  readonly model?: string
  readonly ok: boolean
  readonly error_kind?: string
  readonly error_detail?: string
  readonly latency_ms: number
  readonly cost_usd: number
}

export interface ManagedTicketDecisionRouteMeta {
  readonly selected_route: string
  readonly selected_profile?: string
  readonly switched_from: readonly string[]
  readonly attempts: readonly ManagedTicketDecisionRouteAttempt[]
}

export interface ManagedTicketDecisionRunInput {
  readonly attempt_id: string
  readonly task_id: string
  readonly repo_id: string
  readonly workspace_path: string
  readonly context: Context
  readonly failover?: ManagedTicketDecisionFailoverInput
}

export type ManagedTicketDecisionRunOutcome =
  | {
      readonly ok: true
      readonly value: {
        readonly output: TianwenDecision
        readonly usage: Usage
        readonly route_meta?: ManagedTicketDecisionRouteMeta
      }
    }
  | {
      readonly ok: false
      readonly error: KeelError
      readonly usage: Usage
      readonly route_meta?: ManagedTicketDecisionRouteMeta
    }

export type ManagedTicketDecisionRunner = (
  input: ManagedTicketDecisionRunInput,
) => Promise<ManagedTicketDecisionRunOutcome>

export type ManagedWorkflowStatus =
  | 'ROUTING'
  | 'READY'
  | 'RUNNING'
  | 'WAITING_HUMAN'
  | 'WAITING_GATEWAY'
  | 'PR_READY'
  | 'PAUSED'
  | 'DONE'
  | 'FAILED'
  | 'CANCELLED'

export type ManagedWorkflowSpecSyncStatus =
  | 'pending'
  | 'complete'
  | 'incomplete'
  | 'closed'
  | 'failed'

export interface ManagedWorkflowSpecSyncState {
  readonly status: ManagedWorkflowSpecSyncStatus
  readonly last_attempted_at?: string | null
  readonly last_synced_at?: string | null
  readonly last_complete_synced_at?: string | null
  readonly last_full_check_at?: string | null
  readonly last_remote_updated_at?: string | null
  readonly last_remote_comments_count?: number | null
  readonly last_comment_synced_at?: string | null
  readonly last_synced_ledger_revision?: number | null
  readonly consecutive_failures?: number
  readonly unchanged_complete_checks?: number
  readonly last_error_kind?: string | null
  readonly last_error_detail?: string | null
  readonly incomplete_reason?: string | null
  readonly intake_comments_complete?: boolean | null
}

export interface ManagedWorkflow {
  readonly id: string
  readonly repo_id: string
  readonly package_digest: string
  readonly verification_contract?: unknown
  readonly repo_config_digest: string
  readonly baseline_commit: string
  readonly baseline_source?: 'local' | 'remote_mirror'
  readonly worktree_root: string
  readonly request: string
  readonly intake_issue_body_digest?: string | null
  readonly spec_sync_status?: ManagedWorkflowSpecSyncStatus
  readonly spec_sync_next_at?: string | null
  readonly spec_sync_state?: ManagedWorkflowSpecSyncState | null
  readonly scope_paths: readonly string[]
  readonly external_issue: string | null
  readonly completion_target: ManagedCompletionTarget
  readonly status: ManagedWorkflowStatus
  readonly current_graph_version: number
  readonly lease_token: string | null
  readonly lease_until: string | null
  readonly attempts: number
  readonly max_attempts: number
  readonly last_error: string | null
  readonly created_at: string
  readonly updated_at: string
}

export type ManagedWorkflowNodeStatus =
  | 'PENDING'
  | 'READY'
  | 'RUNNING'
  | 'WAITING_HUMAN'
  | 'WAITING_GATEWAY'
  | 'PR_READY'
  | 'ARCHIVED'
  | 'FAILED'
  | 'CANCELLED'

export interface ManagedWorkflowNode {
  readonly id: string
  readonly workflow_id: string
  readonly graph_version: number
  readonly node_key: string
  readonly ticket_id: string
  readonly external_issue: string | null
  readonly ticket_title: string
  readonly ticket_size: 'XS' | 'S' | 'M'
  readonly depends_on: readonly string[]
  readonly scope_paths: readonly string[]
  readonly acceptance: readonly string[]
  readonly status: ManagedWorkflowNodeStatus
  readonly ticket_task_id: string | null
  readonly base_commit: string | null
  readonly worktree_path: string | null
  readonly output_commit: string | null
  readonly last_error: string | null
  readonly created_at: string
  readonly updated_at: string
}

export interface ManagedWorkflowGraph {
  readonly workflow_id: string
  readonly version: number
  readonly plan_digest: string
  readonly plan: unknown
  readonly status: 'COMMITTED' | 'SUPERSEDED'
  readonly created_at: string
  readonly committed_at: string
  readonly invalidated_reason: string | null
}

export interface ManagedWorkflowEvidence {
  readonly id: string
  readonly workflow_id: string
  readonly graph_version: number
  readonly node_id: string
  readonly source_node_id: string | null
  readonly stage: ManagedTicketStageName | 'archive'
  readonly input_commit: string
  readonly diff_digest: string
  readonly stage_digest: string
  readonly branch: string
  readonly target_digest: string
  readonly result_digest: string
  readonly evidence_digest: string
  readonly result: unknown
  readonly evidence: unknown
  readonly status: 'VALID' | 'INVALIDATED'
  readonly invalidated_reason: string | null
  readonly created_at: string
  readonly invalidated_at: string | null
}

export interface ManagedWorkflowPlanInput {
  readonly attempt_id: string
  readonly workflow_id: string
  readonly repo_id: string
  readonly request: string
  readonly context: Context
  readonly workspace_path: string
  readonly scope_paths: readonly string[]
  readonly package: JstackRoutePackage
}

export type ManagedWorkflowPlanRunner = (input: ManagedWorkflowPlanInput) => Promise<
  ResultWithUsage<{
    readonly output: JstackRoutePlan
    readonly usage: Usage
  }>
>

export interface ManagedWorkflowTickResult {
  readonly workflowId: string
  readonly status: ManagedWorkflowStatus
  readonly action:
    | 'planned'
    | 'materialized'
    | 'ticketed'
    | 'waiting'
    | 'plan_required'
    | 'plan_backoff'
    | 'root_verify_backoff'
    | 'plan_failed'
    | 'plan_rejected'
    | 'context_budget'
    | 'protocol_error'
    | 'workspace_error'
    | 'materialize_failed'
  readonly nodeKey?: string
  readonly ticketStatus?: string
  readonly error?: string
}

export type ManagedActionOutboxStatus =
  | 'PENDING'
  | 'LEASED'
  | 'EXECUTING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'BLOCKED'
  | 'UNCERTAIN'

export interface ManagedActionOutboxRecord {
  readonly id: string
  readonly action_intent_id: string
  readonly status: ManagedActionOutboxStatus
  readonly lease_token: string | null
  readonly lease_until: string | null
  readonly fence: number
  readonly attempts: number
  readonly permit_id: string | null
  readonly remote_kind: 'pull_request' | null
  readonly remote_id: string | null
  readonly remote_url: string | null
  readonly result: unknown
  readonly last_error: string | null
  readonly next_attempt_at: string | null
  readonly created_at: string
  readonly updated_at: string
}

export interface ManagedActionOutboxClaim {
  readonly outbox: ManagedActionOutboxRecord
  readonly intent: ManagedActionIntent
}

export interface ManagedActionGatewayResult {
  readonly outboxId: string
  readonly taskId: string
  readonly status: ManagedActionOutboxStatus
  readonly prNumber?: number
  readonly prUrl?: string
  readonly error?: string
}

export interface ManagedCheckGatewayResult {
  readonly targetId: string
  readonly taskId: string
  readonly status: 'PENDING' | 'CHECKING' | 'READY' | 'FAILED'
  readonly prNumber: number
  readonly headSha: string
  readonly evidenceDigest?: string
  readonly error?: string
}
