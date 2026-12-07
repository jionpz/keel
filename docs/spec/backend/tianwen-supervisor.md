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

- **进展追踪与有界预算**：记录救援前后的 `progress_fingerprint`（阶段、最新 `output_commit`、stage 次数、check 次数），下次进入监督时核验是否产生实际推进并写入 `ManagedSupervisorOutcomeTracked`；单故障指纹最多 **2 次**、单任务累计最多 **3 次**监督救援，超限后强制升级 `WAITING_HUMAN`（`ManagedSupervisorBudgetExhausted`）。
- **跨任务系统根因聚合**：同一仓库内有 `>= 2` 个非终态任务诊断为同一 `systemic: true` 且相同 `root_cause_code` 时，以 `<!-- keel:systemic-root-cause:v1 fingerprint=<sha256> -->` 先查本地再查远端 open issue（每仓库同时挂起的系统修复单上限为 **3** 张），经 `IssueGateway.createIssue` 创建唯一修复单并将受影响任务置为 `PAUSED`（`SYSTEMIC_ISSUE_WAIT:#<N>`）；当修复单关闭且兼容条件满足时，对账自动恢复 `READY`。
