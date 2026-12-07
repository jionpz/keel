# 后端规范 · 天问主动自治监督者（`#362` / `#364`）

> 本文描述 `src/control/managed/tianwen-supervisor.ts` 的主动异常识别、确定性优先恢复、受控天问监督闭环、跨任务系统根因去重建单与对账恢复边界。架构决策依据见 [ADR-0023](../../adr/0023-autonomy-first-runtime.md)。

---

## 1. 职责与平面边界（C2）

- **Control Plane 发现并执行**：`tickTianwenSupervisor` 由 `keel serve`（`managed` 组件的 `supervise` 阶段）或运维命令 `keel managed supervise-once` 触发，基于持久事实（状态、租约、阶段历史、check target、outbox、进展指纹）识别异常。
- **Execution Plane 只读诊断提案**：天问监督上下文经过 `sanitizeText` 脱敏（剥离凭据、签名与本机路径前缀），通过 `worker.decide` 运行，**无任何数据库写权限或 GitHub 写凭据**。
- **Control Plane 权威核验与落库**：接纳提案前重新锁定所属工作流与任务（`lockWorkflowForTaskResumeInTx` → `FOR UPDATE SKIP LOCKED`），验证当前 `status`、`control_generation`、租约、有效 `DelegationPolicy`（含 `autonomy-supervisory-recovery`）与动作前置条件。
- **零新表不变量**：所有监督请求、提案、决议、进展指纹、指导意见与系统修复关联均复用既有 `managed_decision_request`、`managed_tianwen_proposal`、`managed_decision_resolution`、`managed_ticket_task.handoff` 与 `managed_ticket_event` 承载。

---

## 2. 异常识别与防误判规则

### 2.1 严格忽略（绝不误判）

1. **正常运行**：`RUNNING` 且 `lease_until > clock_timestamp()`，或 `READY` 且 `attempts < max_attempts`。
2. **人工显式暂停**：`last_error` 以 `PAUSED:` / `PAUSED_BY_USER` / `MANUALLY_PAUSED` 开头，或最近暂停相关事件为人工 `ManagedTicketPaused`。
3. **已有活跃 `DecisionRequest`**：`pending_decision_id IS NOT NULL` 且对应请求状态为 `OPEN` / `PROCESSING` / `WAITING_HUMAN`（分别由既有天问决策流或人工通道处理）。
4. **正常外部等待**：`CHECKING` / `PR_OPENED` / `PR_READY` 且不存在 `UNCERTAIN` outbox 或 `FAILED` check target；`WAITING_GATEWAY` / `MERGING` 且有 `PENDING` / `LEASED` / 有效租约 `EXECUTING` outbox；以及等待系统修复单关闭的 `SYSTEMIC_ISSUE_WAIT:#<N>`。

### 2.2 识别与确定性优先处置

| 异常类型 | 确定性优先路径 | 进入天问监督判断条件 |
|---|---|---|
| `uncertain_action` | 调用 `reconcileUncertainActions` 先回查远端 | 动作对账未解或仍阻塞 |
| `pr_checks_failed` | 调用 `recoverFailedPrChecks`（含 `MT-059` 自动重观测 / `MT-016` CI 返工） | 确定性路径返回 `null` 或仍停滞 |
| `worktree_anomaly` / `model_or_harness_fault` | 对首次 `RUN_TIMEOUT` / `HARNESS_UNAVAILABLE` 且 `assessTicketResumeWorktree === 'recoverable'` 直接安全恢复 `READY` | 同指纹已试过或存在 `adoptable_commit` / `drifted` / 模型故障 |
| `orphaned_waiting_human` / `repeated_stage_failure` / `expired_lease_stall` / `stalled_paused` | — | 直接创建幂等 `supervisor.rescue` 诊断请求（`PAUSED` → `WAITING_HUMAN`，`MT-060`） |

### 2.3 有界公平可续扫（消除扫描饥饿，#373）

- **SQL 下推过滤**：`selectAnomalyCandidates` 在数据库中通过 LATERAL 事实汇总（租约、活跃决策、outbox 状态、check target、最近有效进展 `last_meaningful_progress_at` 与纯心跳区分）直接剔除正常任务、合法等待、人工暂停及 `SYSTEMIC_ISSUE_WAIT:#<N>`，不再先取 `LIMIT 32` 后再内存丢弃。
- **跨仓 × 跨故障类别公平探测 + 微秒游标续扫**：每轮扫描严格受 `pageSize`（默认 `32`，上限 `128`）约束；优先抽取不同 `(repo_id, anomaly_bucket)` 的队首代表并按上轮已服务对象轮转，同时推进 `(cursor_updated_at, id)` 精确微秒游标并支持回绕续扫，确保千级多仓混合队列在有限轮数内覆盖全部可恢复任务且健康任务零干扰。
- **系统等待对账同样有界**：`reconcileSystemicIssueWaits` 同步采用 `LIMIT 32` + 独立游标续扫。
- **`supervisor_recovery` 隔离**：`tickPendingTicketTianwen` 显式跳过 `action_category = 'supervisor_recovery'`，防止普通决策循环误抢天问监督的 `PROCESSING` 请求。

### 2.4 全生命周期活性清单（状态 × 合法等待条件 × 进展期限 × 责任方 × 下一步）

> 由纯模块 `src/control/managed/liveness-policy.ts`（`LIFECYCLE_LIVENESS_MATRIX` 与 `evaluateTicketLiveness`）作为唯一判定源，并由 CLI `keel managed ticket-status` 与 Console `InspectorModel.liveness` 同步只读投影。

| 状态 | 合法等待条件 | 进展 / 截止期限 | 责任方 | 超期 / 异常下一步动作 |
|---|---|---|---|---|
| `READY` | `attempts < max_attempts` 且处于 `infra_backoff` 冷却期或等待 worker 认领 | `handoff.infra_backoff.retry_after` | `ticket_worker` | `attempts >= max_attempts` 时确定性转 `FAILED`（`MT-033`）并同步节点 |
| `RUNNING` | `lease_until > now` 且距最近有效进展未超 `runningNoProgressMs`（30m） | `min(lease_until, last_meaningful_progress_at + 30m)` | `ticket_worker` | 租约过期按预算恢复/终结或交天问；纯心跳无进展围栏转 `PAUSED`（`MT-006`） |
| `WAITING_HUMAN` | 存在未过 `expires_at` 的有效活跃 `DecisionRequest` | `decision.expires_at`（监督 `PROCESSING` 另受 `lease_until + 60s` 约束） | `human_operator` / `tianwen_decision` | 孤立或过期请求取消旧单并转 `PAUSED` 重新评估（`MT-035`） |
| `WAITING_GATEWAY` | 存在未超期 `PENDING` / `LEASED` / 未过期 `EXECUTING` outbox | `outbox.lease_until` 或 `PENDING` 10m 阈值 | `action_gateway` | 过期 `EXECUTING` 转 `UNCERTAIN` 对账；超期 `LEASED`/`PENDING` 重置 `PENDING`；孤立转 `PAUSED` |
| `PAUSED` | 人工显式暂停或挂载有效 `SYSTEMIC_ISSUE_WAIT:#<N>` | 系统依赖展示 7d 参考期限 | `human_operator` / `systemic_reconciler` | 非人工停滞先走确定性恢复，再交天问诊断救援 |
| `PR_OPENED` | 存在未超期且非 `FAILED` 的 `managed_check_target` | `COALESCE(reobserve_deadline_at, deadline_at) + 5m` | `check_gateway` | 缺失或超期收敛转 `PAUSED`（`MT-036`） |
| `CHECKING` | 存在观测中 `managed_check_target`（`PENDING`/`CHECKING` 未超期） | `COALESCE(reobserve_deadline_at, deadline_at) + 5m` | `check_gateway` | 目标已 `READY` 同步进 `PR_READY`（`MT-014`）；超期转 `PR_CHECKS_FAILED`（`MT-015`） |
| `PR_READY` | `pr_ready` 等归档，或 `merged` 宽限内等待 `merge_controller` | `updated_at + 5m` | `merge_controller` / `workflow_archive` | 超宽限自动触发合并门禁复核，受阻转 `PAUSED`（`MT-038`） |
| `PR_CHECKS_FAILED` | 检查失败入口（或等待已绑定未过期人工请求） | 立即处理 | `tianwen_supervisor` | `recoverFailedPrChecks`（`MT-059` / `MT-016`）或天问诊断 |
| `MERGING` | 存在未超期 `merge_pr` 在途 outbox | `outbox.lease_until` 或 `PENDING` 10m 阈值 | `action_gateway` | 同 `WAITING_GATEWAY`：对账 `UNCERTAIN`、重置超期、孤立转 `PAUSED`（`MT-022`） |
| `MERGED` | PR 已合并，等待 `workflow_archive` 归档收口 | `updated_at + 5m` | `workflow_archive` | 由 `workflow-archive` 完成 `DONE` 归档门禁 |

---

## 3. 受控恢复动作与前置门禁

天问通过 `supervision_plan`（`docs/schemas/managed/tianwen-decision.schema.json`）提交结构化诊断，Control 核验后分派至既有原语：

- `reobserve_checks`：校验存在绑定 `managed_check_target`，刷新 `reobserve_deadline_at` 并经 `MT-063` 回到 `CHECKING`。
- `reverify`：失效 `verify`/`review`/`land` 证据，经 `MT-008` 回到 `READY/verify`。
- `rework`：将脱敏诊断指导写入 `handoff.supervisor_guidance`（由 `ticket-context.ts` 注入下一轮上下文），在策略 `max_attempts` 上限内至多提供 1 次返工额度，回到 `READY/execute`。
- `adopt_commit`：调用 `adoptManagedTicketCommitInTx` 完整校验 Clean、祖先关系、`scope_paths` 与 `commit_policy` 后进入 `READY/verify`。
- `reset_worktree`：先通过 `snapshotAndResetWorktree` 备份现场至 `refs/keel/backups/...`，再重置回绑定提交进入 `READY/execute`。
- `expand_scope`：先核验扩展路径未命中有效 `protected_paths` / 敏感代码路径且全部落在父工作流总 `scope_paths` 内，通过 `expandManagedTicketScopeInTx` 后恢复 `READY`。
- `switch_diagnostic_profile`：校验目标 `diagnostic_profile` 必须属于启动期加载的 `allowedProfiles` 白名单，写入 `handoff.diagnostic_profile_override` 后恢复 `READY`。
- `isolate_cancel` / `terminate_failed`：阻断在途 outbox 动作并经 `MT-010` / `MT-062` 安全终结，若工作流内尚有独立兄弟节点可推进，同步解锁父工作流回到 `READY` 继续执行。
- 业务取舍（`missing_authority` 非空、`business_or_redline_stop`）、越权/超限、策略撤销、陈旧 `control_generation` 或伪造 `input_digest` 一律拒绝并升级 `WAITING_HUMAN`，完整保留提案与决议审计记录。

---

## 4. 防死循环与跨任务系统根因去重

- **防死循环与有界预算**：记录救援前后的 `progress_fingerprint`（阶段、最新 `output_commit`、stage 次数、check 次数），下次进入监督时核验是否产生实际推进并写入 `ManagedSupervisorOutcomeTracked`；单故障指纹最多 **2 次**、单任务累计最多 **3 次**监督救援，超限后强制升级 `WAITING_HUMAN`（`ManagedSupervisorBudgetExhausted`）。
- **跨任务系统根因聚合**：同一仓库内有 `>= 2` 个非终态任务诊断为同一 `systemic: true` 且相同 `root_cause_code` 时，以 `<!-- keel:systemic-root-cause:v1 fingerprint=<sha256> -->` 先查本地再查远端 open issue（每仓库同时挂起的系统修复单上限为 **3** 张），经 `IssueGateway.createIssue` 创建唯一修复单并将受影响任务置为 `PAUSED`（`SYSTEMIC_ISSUE_WAIT:#<N>`）；当修复单关闭且兼容条件满足时，对账自动恢复 `READY`。

---

## 5. 监督器与决策器自身高可用与故障转移（#375）

> 纯策略源位于 `src/control/managed/tianwen-failover-policy.ts`，Execution 路由实现位于 `src/execution/isolated-ticket-worker.ts` 与 `src/execution/model-routing.ts`，Control 调度闭环位于 `src/control/managed/tianwen-supervisor.ts` 与 `src/control/managed/ticket-tianwen.ts`。

1. **故障分类与严格隔离语义**：
   - 将监督/决策调用失败明确划分为 `rate_limit_or_quota`（429/限额）、`transient_network`、`timeout`、`model_unavailable`、`format_or_schema_invalid`、`permanent_config_or_auth`（401/403/`AUTH_FAILED`/`CONFIG_INVALID`）、`budget_or_context_exceeded` 与 `semantic_or_authority_violation` 8 类。
   - **区分格式与语义/权限**：JSON 提取或 Schema 校验失败（`format_or_schema_invalid`）仅在单轮 `maxFormatRetriesPerTurn` / 跨轮 `maxFormatAttempts` 有界预算内附带纠错提示重生成；一旦命中语义或授权越界（`semantic_or_authority_violation` / 未授权 profile / 越界 `expand_scope` / 策略撤销 / 陈旧 `control_generation`），立即拒绝并保留审计与人工出口，绝不自动纠错绕过。
2. **仅在已授权白名单内切换与退避冷却**：
   - Execution Plane (`worker.decide`) 按顺序尝试主路由、`fallback_models` 与 `allowedProfiles` 白名单内解析通过 `resolveTianwenProfileRoute` 的备用 profile；对未定义或越出 allowlist 的目标一律 fail-closed 报错。
   - 主备路由均遇瞬态或格式失败时，释放 `PROCESSING` 请求并按幂等键与指数退避（尊重 `Retry-After`、夹紧 `[baseBackoffMs, maxBackoffMs]`）写入 `handoff.supervision.failover`（普通决策写入 `handoff.tianwen_failover`），保留原始故障上下文且**不误扣代码返工次数（`attempts` / `rework_count`）与监督救援预算**。
   - 冷却期内确定性恢复与其他仓库任务照常运行；到期后自动重排，长期永久不可用或超尝试/成本硬上限时明确隔离（写入 `isolated_at` 与原因码）停转，不阻塞独立兄弟节点。
3. **跨入口统一接线**：`keel serve`（`src/cli/service.ts`）、`keel managed supervise-once`（`src/cli/managed.ts`）与 Console（`src/cli/console.ts`）均通过 `src/cli/supervisor-runtime.ts` 与 `src/shared/runtime-version.ts` 统一透传 `allowedProfiles`、`runtimeVersion` 与同源 `decide` 路由。

---

## 6. 已有 `WAITING_HUMAN` 再评估、7 类归因与受控扩圈子工作流（#374）

> 纯策略源位于 `src/control/managed/escalation-policy.ts`，状态机新增 `MT-064`（`WAITING_HUMAN → PR_READY`，触发器 `PolicyReevalRequeueMerge`），复用 `decision-store.ts`、`ticket-scope.ts`、`workflow-store.ts` 与 `tianwen-supervisor.ts` 闭环。

1. **7 类结构化归因（`attributeEscalation`）**：
   - 严格基于结构化请求元数据（`action_category`、`kind`、`impact`）、repo 治理配置、有效 `DelegationPolicyVersion` / `ProjectDecision`、已验证 PR/checks/review/git 事实与安全拒绝码划分 7 类：`real_business_tradeoff`、`missing_or_denied_authority`、`explicit_operator_pause`、`mechanically_recoverable_fault`、`delegatable_within_policy`、`transient_resource_unavailable`、`no_feasible_path`。
   - **禁止使用错误文本正则或主观模型信心做放行依据**；凡保留人工等待（`ownerOnly = true`）均产出可解释的中文 `ownerOnlyReason` 与 `evidenceSummary`，并在事件流记录 `ManagedHumanEscalationAttributed`。
2. **已有 `WAITING_HUMAN` 存量请求有界再评估（`tryReevaluateWaitingHuman`）**：
   - `selectAnomalyCandidates` 在 `repo` 高自治开关开启、新策略/项目决定发布、红线/加审配置变化、或 epoch 摘要变化 / `recheck_after` 到期时将存量 `WAITING_HUMAN` 纳入有界巡检（受每请求 `MAX_HUMAN_REEVALS_PER_REQUEST = 3` 上限、SQL 游标与公平队列保护）；
   - **严格不变量**：绝不抢占活跃 `PROCESSING` 租约，绝不覆写已有 `human_confirmed` 裁决，绝不绕过 `explicit_operator_pause`、`must_stop`、显式 `protected_paths`、`revoked` 策略、过期请求或伪造 `input_digest`；
   - 根据 `recommendedExit` 分发：`requeue_merge_gate` 取消陈旧红线待决并经 `MT-064` 回到 `PR_READY`；`requeue_elevated_review` 清降级标记后经 `MT-008` 回到 `READY/review` 补跑绑定精确 SHA 的加强评审；`cooldown_pause` / `terminate_failed` 按 `MT-035` / `MT-062` 干净退出；可委托技术决策经 `supersedeDecisionRequestForReevalInTx`（`SUPERSEDED → revision + 1`）交由 `runTicketTianwen` 在既有验收链重判。
3. **非业务故障与预算耗尽干净退出**：
   - 高自治下 `CHECK_REOBSERVE_EXHAUSTED`（授权有效时）、`HEAD_DRIFT_LIMIT` 先进入受控冷却 `PAUSED`（写入 `handoff.supervision.non_business_exit`）；`CI_REWORK_LIMIT`、`ATTEMPT_LIMIT`、冷却上限耗尽以及天问监督救援预算耗尽不再制造无意义 `WAITING_HUMAN` 或伪成功 `CANCELLED`，而是通过 `MT-061` / `MT-062` / `MT-007` / `MT-033` 安全终结为 `FAILED`（保留在 `evaluateAutonomy` 自治分母）并调用 `isolateWorkflowNodeOnNonBusinessExitInTx` 释放同工作流独立兄弟节点继续推进。
4. **受控跨工作流技术扩圈（`spawnControlledScopeFollowupWorkflowInTx`）**：
   - 当技术必需扩圈路径超出当前 `workflow.scope_paths`，同时满足：**全部落入所有者预授权 `repo.default_scope_paths`、不命中 `protected_paths` 与敏感代码路径、未改变目标/生产风险、存在未撤销严格 `scope:` 委托策略、且通过 `findParallelActiveScopeConflictsInTx` 无活跃并行写冲突**时，在不变更已执行父工作流图（`docs/managed-state-machine.md`）的前提下插入关联 `ROUTING` 子工作流，并将当前任务置为 `PAUSED`（`SCOPE_FOLLOWUP_WORKFLOW:<childWorkflowId>`）；任一条件不满足或存在并行冲突立即 fail-closed 退回 `WAITING_HUMAN`。
