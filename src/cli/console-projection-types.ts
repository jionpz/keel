/**
 * Keel 控制台前后端共享投影契约类型定义。
 *
 * 保持纯类型、零运行时依赖，供服务端 `console-projection*.ts` 组装并输出给 SPA。
 */

import type { StatusTone } from '../shared/console-status-tone.js'

export type WorkItemType = 'ticket' | 'workflow'

export type WorkItemKind = 'stage' | 'gate' | 'done' | 'bad'

export type { StatusTone } from '../shared/console-status-tone.js'

export type LivenessTone = 'active' | 'silent' | 'stuck' | 'none'

export type TeamChatSenderKind =
  | 'plan'
  | 'dev'
  | 'verify'
  | 'review'
  | 'tianwen'
  | 'land'
  | 'human'
  | 'system'

export interface ConsoleMeta {
  readonly statuses: {
    readonly workflow: readonly string[]
    readonly workflowTerminal: readonly string[]
    readonly ticket: readonly string[]
    readonly ticketTerminal: readonly string[]
    readonly stages: readonly string[]
  }
  readonly managedStatusLabels?: Readonly<Record<string, string>>
  readonly managedStageLabels?: Readonly<Record<string, string>>
  readonly managedEventLabels?: Readonly<Record<string, string>>
}

export interface WorkflowNodeSummary {
  readonly control_last_progress_at?: string | null
  readonly control_model_event?: Record<string, unknown> | null
  readonly control_has_lease?: boolean
  readonly control_lease_until?: string | null
  readonly control_heartbeat_at?: string | null
  readonly control_local_verification_deadline_at?: string | null
  readonly control_outbox_preempts?: boolean
  readonly id?: string
  readonly workflow_id?: string
  readonly graph_version?: number
  readonly node_key?: string
  readonly ticket_id?: string
  readonly external_issue?: string | null
  readonly ticket_title?: string
  readonly ticket_size?: string
  readonly depends_on?: readonly string[]
  readonly scope_paths?: readonly string[]
  readonly acceptance?: readonly string[]
  readonly status?: string
  readonly ticket_task_id?: string | null
  readonly ticket_status?: string | null
  readonly ticket_completion_target?: string | null
  readonly ticket_attempts?: number | null
  readonly ticket_max_attempts?: number | null
  readonly has_bound_pr?: boolean | null
  readonly pr_number?: number | null
  readonly pr_url?: string | null
  readonly check_target_id?: string | null
  readonly check_head_sha?: string | null
  readonly check_status?: string | null
  readonly check_failure_kind?: string | null
  readonly check_reobserve_deadline_at?: string | null
  readonly check_last_error?: string | null
  readonly check_reobserve_settled?: boolean | null
  readonly outbox_status?: string | null
  readonly outbox_action?: string | null
  readonly current_stage?: string | null
  readonly ticket_error?: string | null
  readonly decision_status?: string | null
  readonly pending_decision_id?: string | null
  readonly pending_decision_revision?: number | null
  readonly decision_question?: string | null
  readonly decision_category?: string | null
  readonly run_count?: number | null
  readonly latest_stage?: string | null
  readonly stage_status?: string | null
  readonly stage_attempt?: number | null
  readonly stage_error?: string | null
  readonly stage_started_at?: string | null
  readonly stage_ended_at?: string | null
  readonly last_progress_at?: string | null
  readonly status_updated_at?: string | null
  readonly reported_tokens?: string | number | null
  readonly token_usage_partial?: boolean
  readonly last_status_event?: string | null
  readonly activity_at?: string | null
  readonly updated_at?: string | null
  readonly base_commit?: string | null
  readonly output_commit?: string | null
  readonly last_error?: string | null
  readonly workflow_status?: string | null
  readonly workflow_request?: string | null
  readonly workflow_scope_paths?: readonly string[]
  readonly current_graph_version?: number
  readonly workflow_external_issue?: string | null
  readonly workflow_completion_target?: string | null
}

export interface WorkflowRecord {
  readonly id: string
  readonly repo_id?: string
  readonly repo?: string | null
  readonly repo_provider?: string | null
  readonly status: string
  readonly current_graph_version?: number
  readonly request?: string | null
  readonly scope_paths?: readonly string[]
  readonly external_issue?: string | null
  readonly completion_target?: string | null
  readonly package_digest?: string | null
  readonly baseline_commit?: string | null
  readonly last_error?: string | null
  readonly created_at?: string | null
  readonly updated_at?: string | null
  readonly own_status_updated_at?: string | null
  readonly status_updated_at?: string | null
  readonly last_status_event?: string | null
  readonly activity_at?: string | null
  readonly node_count?: number
  readonly archived_count?: number
  readonly waiting_human?: number
  readonly failed_count?: number
  readonly run_count?: number | null
  readonly tickets?: readonly WorkflowNodeSummary[]
}

export interface WorkItem {
  readonly id: string
  readonly item_type: WorkItemType
  readonly title: string
  readonly shortRef: string
  readonly status: string
  readonly repo: string
  readonly repo_id?: string | null
  readonly repo_provider?: string | null
  readonly workflow_id?: string | null
  readonly workflow_external_issue?: string | null
  readonly workflow_title?: string | null
  readonly workflow_status?: string | null
  readonly ticket_task_id?: string | null
  readonly node_key?: string | null
  readonly node_status?: string | null
  readonly depends_on?: readonly string[]
  readonly completion_target?: string | null
  readonly ticket_id?: string | null
  readonly external_issue?: string | null
  readonly current_stage?: string | null
  readonly decision_status?: string | null
  readonly decision_question?: string | null
  readonly decision_category?: string | null
  readonly is_redline?: boolean
  readonly pr_number?: number | null
  readonly pr_url?: string | null
  readonly check_target_id?: string | null
  readonly check_head_sha?: string | null
  readonly check_status?: string | null
  readonly check_failure_kind?: string | null
  readonly check_reobserve_deadline_at?: string | null
  readonly check_last_error?: string | null
  readonly check_reobserve_settled?: boolean | null
  readonly outbox_status?: string | null
  readonly outbox_action?: string | null
  readonly model_call_summary?: string | null
  readonly liveness_tone?: LivenessTone
  readonly liveness_reason?: string | null
  readonly is_manual_pause?: boolean
  readonly can_reconcile_pr?: boolean
  readonly can_reobserve_checks?: boolean
  readonly can_supervise?: boolean
  readonly ticket_error?: string | null
  readonly work_branch?: string | null
  readonly control_mode?: string | null
  readonly run_count?: number | null
  readonly total_cost_usd?: string | number | null
  readonly updated_at: string | null
  readonly status_updated_at?: string | null
  readonly reported_tokens?: string | number | null
  readonly token_usage_partial?: boolean
  readonly last_status_event?: string | null
  readonly last_status_event_label?: string | null
  readonly last_progress_at?: string | null
  readonly lifecycle_state?: string | null
  readonly responsible_party?: string | null
  readonly next_action_summary?: string | null
  readonly raw: WorkflowNodeSummary | WorkflowRecord
}

export interface TicketStageRecord {
  readonly id: string
  readonly task_id: string
  readonly stage: 'execute' | 'verify' | 'review' | 'land'
  readonly attempt: number
  readonly status: 'RUNNING' | 'SUCCEEDED' | 'REUSED' | 'REWORK' | 'FAILED' | 'MUST_STOP'
  readonly baseline_commit: string
  readonly input_commit: string
  readonly output_commit: string | null
  readonly result: Record<string, unknown> | null
  readonly evidence: Record<string, unknown> | null
  readonly usage: Record<string, unknown> | null
  readonly error: string | null
  readonly started_at: string
  readonly ended_at: string | null
}

export interface TicketEventRecord {
  readonly seq: number | string
  readonly task_id: string
  readonly type: string
  readonly payload: Record<string, unknown>
  readonly occurred_at: string
}

export interface DecisionOption {
  readonly id: string
  readonly text?: string
  readonly label?: string
  readonly consequence?: string
  readonly control_effect?: 'business_choice' | 'approve_once' | 'stop_and_wait'
  readonly controlEffect?: 'business_choice' | 'approve_once' | 'stop_and_wait'
  readonly promotable?: boolean
}

export interface DecisionRequestRecord {
  readonly id: string
  readonly revision: number
  readonly decision_key: string
  readonly kind: string
  readonly question: string
  readonly options: readonly DecisionOption[]
  readonly suggested_option_id?: string | null
  readonly constraints?: readonly unknown[]
  readonly missing_information?: readonly unknown[]
  readonly impact?: Record<string, unknown>
  readonly action_category: string
  readonly input_digest?: string | null
  readonly status: 'OPEN' | 'PROCESSING' | 'WAITING_HUMAN' | 'RESOLVED' | 'CANCELLED' | 'SUPERSEDED'
  readonly expires_at?: string | null
  readonly created_at: string
  readonly updated_at: string
}

export interface TianwenProposalRecord {
  readonly id: string
  readonly request_id: string
  readonly request_revision: number
  readonly input_digest?: string | null
  readonly payload: Record<string, unknown>
  readonly created_at: string
}

export interface DecisionResolutionRecord {
  readonly id: string
  readonly request_id: string
  readonly request_revision: number
  readonly disposition: 'delegated' | 'human_confirmed' | 'owner_required' | 'denied'
  readonly answer_option_id: string | null
  readonly answer: string | null
  readonly rationale: string
  readonly evidence_grade: string
  readonly actor: Record<string, unknown>
  readonly resolved_at: string
}

export interface TicketActionRecord {
  readonly intent_id: string
  readonly action: string
  readonly target_remote_url: string
  readonly base_branch: string
  readonly head_branch: string
  readonly head_sha: string
  readonly pr_title: string
  readonly pr_number?: number | null
  readonly merge_method?: string | null
  readonly delete_branch?: boolean | null
  readonly intent_created_at: string
  readonly outbox_id: string | null
  readonly outbox_status: string | null
  readonly remote_id: string | null
  readonly pr_url: string | null
  readonly outbox_error: string | null
  readonly outbox_lease_until?: string | null
  readonly outbox_next_attempt_at?: string | null
  readonly outbox_created_at?: string | null
  readonly outbox_updated_at: string | null
}

export interface CheckTargetRecord {
  readonly id: string
  readonly pr_number: number
  readonly pr_url: string
  readonly base_branch: string
  readonly head_branch: string
  readonly head_sha: string
  readonly required_checks: readonly unknown[]
  readonly status: 'PENDING' | 'CHECKING' | 'READY' | 'FAILED'
  readonly failure_kind?: string | null
  readonly deadline_at?: string | null
  readonly active_deadline_at?: string | null
  readonly reobserve_deadline_at?: string | null
  readonly lease_until?: string | null
  readonly attempts: number
  readonly last_observed_at: string | null
  readonly last_error: string | null
  readonly created_at: string
  readonly updated_at: string
}

export interface CheckObservationRecord {
  readonly id: string
  readonly target_id: string
  readonly attempt: number
  readonly pr_number: number
  readonly head_sha: string
  readonly check_name: string
  readonly source: 'check_run' | 'commit_status' | 'none' | string
  readonly conclusion: string
  readonly details_url?: string | null
  readonly observed_at: string
}

export interface PrReviewRevisionRecord {
  readonly id: number | string
  readonly pr_number: number
  readonly comment_id: number | string
  readonly head_sha: string
  readonly reviewer: string
  readonly sanitized_body: string
  readonly revision_round: number
  readonly outcome: 'revising' | 'pushed' | 'limit_reached' | string
  readonly pushed_sha?: string | null
  readonly created_at: string
  readonly updated_at: string
}

export interface SpecSupplementRecord {
  readonly id: string
  readonly issue_number: number
  readonly comment_id?: number | string | null
  readonly source_kind?: 'comment' | 'issue_body_edit' | string
  readonly revision?: number | null
  readonly author_login: string
  readonly author_association?: string | null
  readonly body: string
  readonly phase_applied: 'intake' | 'pre_pr' | 'post_pr_rework' | string
  readonly comment_created_at?: string | null
  readonly applied_at: string
}

export interface IssueDeliverySummaryRecord {
  readonly id: string
  readonly dedupe_key: string
  readonly attempts: number
  readonly delivered_at: string | null
  readonly comment_id: string | null
  readonly created_at: string
}

export interface WorkflowWritebackEventRecord {
  readonly type: string
  readonly payload: Record<string, unknown> | null
  readonly occurred_at: string
}

export interface TicketDetailInput {
  readonly projection?: string
  readonly ticket: {
    readonly id: string
    readonly repo_id: string
    readonly package_digest: string
    readonly ticket_id: string
    readonly ticket_title: string
    readonly baseline_commit: string
    readonly worktree_path: string
    readonly current_stage: 'execute' | 'verify' | 'review' | 'land'
    readonly status: string
    readonly completion_target: string
    readonly attempts: number
    readonly max_attempts: number
    readonly rework_count: number
    readonly pr_rework_count?: number
    readonly control_last_progress_at?: string | null
    readonly control_heartbeat_at?: string | null
    readonly control_local_verification_deadline_at?: string | null
    readonly control_model_event?: Record<string, unknown> | null
    readonly lease_token?: string | null
    readonly lease_until?: string | null
    readonly pending_decision_id: string | null
    readonly pending_decision_revision: number | null
    readonly last_error: string | null
    readonly handoff: Record<string, unknown> | null
    readonly created_at: string
    readonly updated_at: string
    readonly repo: string
    readonly repo_provider: string
    readonly default_branch?: string | null
    readonly repo_default_scope_paths?: readonly string[] | null
    readonly issue_writeback?: 'off' | 'comment' | 'comment_and_close' | string | null
    readonly merge_method?: 'squash' | 'merge' | 'rebase' | string | null
    readonly delete_branch_on_merge?: boolean | null
    readonly protected_paths?: readonly string[] | null
    readonly max_auto_merge_files?: number | null
    readonly elevated_review?: 'off' | 'on' | string | null
    readonly elevated_paths?: readonly string[] | null
    readonly elevated_review_profile?: string | null
    readonly elevated_review_passes?: number | null
  }
  readonly node: WorkflowNodeSummary | null
  readonly siblings: readonly WorkflowNodeSummary[]
  readonly stages: readonly TicketStageRecord[]
  readonly events: readonly TicketEventRecord[]
  readonly decisions: readonly DecisionRequestRecord[]
  readonly proposals: readonly TianwenProposalRecord[]
  readonly resolutions: readonly DecisionResolutionRecord[]
  readonly actions: readonly TicketActionRecord[]
  readonly checkTargets: readonly CheckTargetRecord[]
  readonly checkObservations?: readonly CheckObservationRecord[]
  readonly prReviewRevisions?: readonly PrReviewRevisionRecord[]
  readonly specSupplements?: readonly SpecSupplementRecord[]
  readonly issueDeliveries?: readonly IssueDeliverySummaryRecord[]
  readonly writebackEvents?: readonly WorkflowWritebackEventRecord[]
  readonly evidence: readonly Record<string, unknown>[]
}

export interface WorkflowDetailInput {
  readonly projection?: string
  readonly workflow: WorkflowRecord
  readonly graph: {
    readonly version: number
    readonly status: string
    readonly plan_digest?: string
    readonly committed_at?: string
  } | null
  readonly nodes: readonly WorkflowNodeSummary[]
  readonly evidence: readonly Record<string, unknown>[]
}

export type StageReceiptTone = 'success' | 'warning' | 'danger' | 'neutral'

export interface StageReceiptFact {
  readonly label: string
  readonly value: string
  readonly mono?: boolean
}

export interface StageReceipt {
  readonly stage: string
  readonly stageLabel: string
  readonly attempt: number
  readonly status: TicketStageRecord['status']
  readonly title: string
  readonly claim: string | null
  readonly facts: readonly StageReceiptFact[]
  readonly next: string | null
  readonly tone: StageReceiptTone
}

export interface TimelineFact {
  readonly label: string
  readonly value: string
  readonly mono?: boolean
  readonly title?: string
  readonly tone?: 'success' | 'danger' | 'warning'
}

export interface TimelineCheck {
  readonly command: string
  readonly passed: boolean
  readonly detail: string | null
}

export interface TimelineTechnicalField {
  readonly label: string
  readonly value: string
  readonly mono?: boolean
  readonly title?: string
}

export interface TimelineNarrative {
  readonly summary: string
  readonly facts: readonly TimelineFact[]
  readonly checks: readonly TimelineCheck[]
  readonly findings: readonly string[]
  readonly files: readonly string[]
  readonly techFields: readonly TimelineTechnicalField[]
  readonly techRaw: Record<string, unknown>
}

export interface TimelineRunSummary {
  readonly stageId: string
  readonly stage: string
  readonly attempt: number | null
  readonly count: number
  readonly firstIso: string
  readonly lastIso: string
  readonly kindCounts: Readonly<Record<string, number>>
  readonly readableMessages: readonly TimelineEntry[]
  readonly messages: readonly TimelineEntry[]
}

export interface TimelineEntry {
  readonly id: string
  readonly timeIso: string
  readonly actorName: string
  readonly actorKind: 'dev' | 'verify' | 'review' | 'tianwen' | 'tool' | 'human' | 'system'
  readonly tagLabel: string
  readonly summary: string
  readonly isToolEvent: boolean
  readonly rawType: string
  readonly payload?: Record<string, unknown>
  readonly run?: TimelineRunSummary
  readonly facts?: readonly TimelineFact[]
  readonly checks?: readonly TimelineCheck[]
  readonly findings?: readonly string[]
  readonly files?: readonly string[]
  readonly techFields?: readonly TimelineTechnicalField[]
  readonly techRaw?: Record<string, unknown>
  readonly stageReceipt?: StageReceipt | null
}

export interface TimelineDayGroup {
  readonly key: string
  readonly label: string
  readonly entries: readonly TimelineEntry[]
}

export interface TeamChatMessage {
  readonly id: string
  readonly senderKind: TeamChatSenderKind
  readonly senderName: string
  readonly stageTag: string
  readonly timeIso: string
  readonly text: string
  readonly isMe?: boolean
  readonly isLive?: boolean
  readonly tone?: 'neutral' | 'success' | 'warning' | 'danger'
  readonly checks?: readonly TimelineCheck[]
  readonly findings?: readonly string[]
  readonly detailText?: string | null
  readonly linkHref?: string | null
  readonly linkLabel?: string | null
  readonly jumpTaskId?: string | null
  readonly jumpLabel?: string | null
  readonly badge?: string | null
}

export interface StepperNode {
  readonly key: string
  readonly label: string
  readonly status: 'done' | 'active' | 'pending' | 'failed' | 'waiting' | 'cancelled' | 'paused'
}

export interface DialogueMessage {
  readonly id: string
  readonly sender: 'human' | 'agent' | 'tianwen'
  readonly senderLabel: string
  readonly timeIso: string
  readonly text: string
  readonly badge?: string
}

export interface RelationPill {
  readonly id: string
  readonly label: string
  readonly targetTaskId: string | null
  readonly kind: 'depends' | 'related'
}

export interface AssociatedPrItem {
  readonly id: string
  readonly title: string
  readonly statusText: string
  readonly url: string | null
  readonly tone: 'pending' | 'checking' | 'ready' | 'failed'
  readonly headSha?: string | null
}

export interface ScopeDecisionGuidance {
  readonly tone: 'info' | 'warning'
  readonly title: string
  readonly detail: string
  readonly commands: readonly string[]
}

export interface RedlineEvidenceModel {
  readonly tier: 'redline' | 'elevated_review' | 'commit_policy' | 'review_limit'
  readonly label: string
  readonly reasons: readonly string[]
  readonly matchedFiles: readonly string[]
  readonly fileCount: number | null
  readonly prNumber: number | null
  readonly headSha: string | null
}

export interface PrCheckRunItem {
  readonly name: string
  readonly required: boolean
  readonly status: 'passed' | 'failed' | 'pending'
  readonly conclusionLabel: string
  readonly sourceLabel: string
  readonly detailsUrl: string | null
  readonly observedAt: string | null
}

export interface PrGovernanceModel {
  readonly prNumber: number | null
  readonly prUrl: string | null
  readonly headBranch: string | null
  readonly baseBranch: string | null
  readonly headSha: string | null
  readonly mergeMethodLabel: string | null
  readonly deleteBranchOnMerge: boolean | null
  readonly checkStatus: 'PENDING' | 'CHECKING' | 'READY' | 'FAILED' | 'NONE'
  readonly checkSummaryLabel: string
  readonly failureKindLabel: string | null
  readonly checks: readonly PrCheckRunItem[]
  readonly outboxActionLabel: string | null
  readonly outboxStatus: string | null
  readonly outboxStatusLabel: string | null
  readonly outboxAlert: string | null
  readonly mergeSyncLabel: string | null
  readonly elevatedReview: {
    readonly profile: string | null
    readonly completedPasses: number
    readonly requiredPasses: number
  } | null
  readonly externalRevisions: readonly {
    readonly round: number
    readonly reviewer: string
    readonly outcomeLabel: string
    readonly summary: string
  }[]
  readonly deliverySteps: readonly StepperNode[]
}

export interface SpecSupplementItem {
  readonly id: string
  readonly authorLogin: string
  readonly sourceLabel: string
  readonly phaseLabel: string
  readonly body: string
  readonly appliedAt: string
}

export interface DecisionGateOutreach {
  readonly status:
    | 'delivered'
    | 'pending'
    | 'undelivered'
    | 'local_only'
    | 'unknown_needs_reconcile'
  readonly label: string
  readonly commentId?: string | null
  readonly attempts?: number
}

export interface DecisionGateImpactView {
  readonly environment?: string | null
  readonly environmentLabel?: string | null
  readonly reversibility?: string | null
  readonly reversibilityLabel?: string | null
  readonly affectedResources: readonly string[]
}

export interface ActiveDecisionGate {
  readonly kind: 'managed_decision' | 'managed_pr_decision' | 'managed_override'
  readonly requestId?: string
  readonly revision?: number
  readonly decisionKey?: string | null
  readonly decisionKind?: string | null
  readonly decisionKindLabel?: string | null
  readonly actionCategory?: string | null
  readonly actionCategoryLabel?: string | null
  readonly impact?: DecisionGateImpactView | null
  readonly isDestructive?: boolean
  readonly impactWarning?: string | null
  readonly promotable?: boolean
  readonly unpromotableReason?: string | null
  readonly outreach?: DecisionGateOutreach | null
  readonly headSha?: string | null
  readonly observedHeadSha?: string | null
  readonly prNumber?: number | null
  readonly question?: string
  readonly suggestedOptionId?: string | null
  readonly options: readonly DecisionOption[]
  readonly tianwenNote?: string | null
  readonly tianwenDetail?: string | null
  readonly scopeGuidance?: ScopeDecisionGuidance | null
  readonly redlineEvidence?: RedlineEvidenceModel | null
  readonly cliCommands: readonly string[]
}

export interface LatestResolutionSummary {
  readonly requestId: string
  readonly revision: number
  readonly conclusionLabel: string
  readonly disposition: string
  readonly chosenOptionText: string | null
  readonly rationale: string | null
  readonly actorLabel: string
  readonly resolvedAt: string
  readonly downstreamStatusText: string
}

export interface NextStepInlineAction {
  readonly kind: 'reconcile_pr' | 'reobserve_checks' | 'retry_workflow' | 'adopt_pr_head'
  readonly label: string
  readonly targetId: string
  readonly checkTargetId?: string
  readonly headSha?: string
}

export interface NextStepModel {
  readonly kind:
    | 'done_no_pr'
    | 'done_with_pr'
    | 'done'
    | 'waiting_human'
    | 'running'
    | 'paused'
    | 'failed'
    | 'cancelled'
    | 'archived'
    | 'none'
  readonly title: string
  readonly detail: string | null
  readonly href: string | null
  readonly linkLabel: string | null
  readonly inlineAction?: NextStepInlineAction | null
}

export interface TicketLivenessView {
  readonly status: string
  readonly liveness_state: 'active' | 'valid_wait' | 'expired_wait' | 'anomalous' | 'terminal'
  readonly owner: string
  readonly owner_label?: string
  readonly waiting_reason: string
  readonly waiting_reason_label?: string
  readonly last_meaningful_progress_at: string | null
  readonly last_heartbeat_at: string | null
  readonly deadline_at: string | null
  readonly next_eligible_action: string
  readonly next_action_label?: string
  readonly next_eligible_at: string | null
  readonly anomaly: string | null
}

export interface InspectorModel {
  readonly headerTitle: string
  readonly bannerTone: StatusTone
  readonly bannerTitle: string
  readonly currentActionText: string
  readonly nextStep: NextStepModel
  readonly liveness?: TicketLivenessView | null
  readonly summaryText: string
  readonly candidateCommit: string | null
  readonly latestToolEvent: string | null
  readonly latestEventId: string | null
  readonly workBranch: string | null
  readonly worktreePath?: string | null
  readonly costSummary: string | null
  readonly prGovernance?: PrGovernanceModel | null
  readonly redlineEvidence?: RedlineEvidenceModel | null
  readonly dialogueTitle: string
  readonly dialogueHint: string
  readonly dialogueMessages: readonly DialogueMessage[]
  readonly gate: ActiveDecisionGate | null
  readonly latestResolutionSummary?: LatestResolutionSummary | null
  readonly canPause: boolean
  readonly canResume: boolean
  readonly canCancel: boolean
  readonly controlMode?: string | null
  readonly logsPayload: unknown
}

export interface WorkspaceDetailModel {
  readonly kind: 'ticket' | 'workflow'
  readonly title: string
  readonly subtitle: string
  readonly statusLabel: string
  readonly statusTone: StatusTone
  readonly phaseLabel: string | null
  readonly attemptLabel: string | null
  readonly reworkLabel: string | null
  readonly modeLabel: string | null
  readonly steps: readonly StepperNode[]
  readonly objectiveText: string
  readonly objectiveMarkdown?: string | null
  readonly issueBodyMarkdown?: string | null
  readonly specSupplements?: readonly SpecSupplementItem[]
  readonly sourceUrl?: string | null
  readonly sourceIssueLabel?: string | null
  readonly timeline: readonly TimelineEntry[]
  readonly chatMessages: readonly TeamChatMessage[]
  readonly inspector: InspectorModel
  readonly relations: readonly RelationPill[]
  readonly prs: readonly AssociatedPrItem[]
  readonly diffPatches: readonly { label: string; patch: string }[]
}
