# 后端规范 · 天问主动自治监督者（`#362` / `#364`）

> 本文描述 `src/control/managed/tianwen-supervisor.ts` 的主动异常识别、确定性优先恢复、受控天问监督闭环、跨任务热点错峰协调、跨任务系统根因去重建单与对账恢复边界。架构决策依据见 [ADR-0023](../../adr/0023-autonomy-first-runtime.md)、[ADR-0024](../../adr/0024-ai-native-autonomous-cycle.md) 与 [ADR-0026](../../adr/0026-unattended-three-hard-lines.md)。

---

## 1. 职责与平面边界（C2）

- **Control Plane 发现并执行**：`tickTianwenSupervisor` 由 `keel serve`（`managed` 组件解耦为独立并发的 `decision` / `supervise` / `workflow` 三路协调循环，消除队头阻塞）或运维命令 `keel managed supervise-once` 触发，基于持久事实（状态、租约、阶段历史、check target、outbox、热点范围重叠与进展指纹）识别异常与冲突热点。
- **Execution Plane 只读诊断提案**：天问监督与决策上下文经过 `sanitizeText` 脱敏（剥离凭据、签名与本机路径前缀），通过 `worker.decide` 运行并开放只读工作区调查工具（`resolveTianwenReadOnlyNativeTools`，严格剔除任何映射至 `edit`/`write`/`bash` 的工具），**无任何数据库写权限或 GitHub 写凭据**。
- **Control Plane 权威核验与落库**：接纳提案前重新锁定所属工作流与任务（`lockWorkflowForTaskResumeInTx` → `FOR UPDATE SKIP LOCKED`），验证当前 `status`、`control_generation`、租约、有效 `DelegationPolicy`（含 `autonomy-supervisory-recovery`）与动作前置条件。
- **Control Plane 权威核验与持久化台账**：接纳提案前重新锁定所属工作流与任务（`lockWorkflowForTaskResumeInTx` → `FOR UPDATE SKIP LOCKED`），验证当前 `status`、`control_generation`、租约、有效 `DelegationPolicy`（含 `autonomy-supervisory-recovery`）与动作前置条件。监督请求、提案与决议复用既有 `managed_decision_request` / `managed_tianwen_proposal` / `managed_decision_resolution` / `managed_ticket_task.handoff` / `managed_ticket_event`；跨项目系统级故障的去重聚合、幂等键、不确定外部建单对账与 4 道恢复验证台账由仅允许 `keel_control` 读写的 `managed_systemic_incident`（migration `046`，`keel_execution` 零权限）承载。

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
| `uncertain_action` | 由 Outbox 持有对账责任；过期 `EXECUTING` 由动作网关转为 `UNCERTAIN` | 不进入监督扫描，也不用模型判断远端是否已执行 |
| `pr_checks_failed` | 调用 `recoverFailedPrChecks`（含 `MT-059` 自动重观测 / `MT-016` CI 返工） | 确定性路径返回 `null` 或仍停滞 |
| `worktree_anomaly` / `model_or_harness_fault` | 对首次 `RUN_TIMEOUT` / `HARNESS_UNAVAILABLE` 且 `assessTicketResumeWorktree === 'recoverable'` 直接安全恢复 `READY` | 同指纹已试过或存在 `adoptable_commit` / `drifted` / 模型故障 |
| `orphaned_waiting_human` / `repeated_stage_failure` / `expired_lease_stall` / `stalled_paused` | — | 直接创建幂等 `supervisor.rescue` 诊断请求（`PAUSED` → `WAITING_HUMAN`，`MT-060`） |

### 2.3 有界公平可续扫（消除扫描饥饿，#373）

- **SQL 下推过滤**：`selectAnomalyCandidates` 在数据库中通过 LATERAL 事实汇总（租约、活跃决策、outbox 状态、check target、最近有效进展 `last_meaningful_progress_at` 与纯心跳区分）直接剔除正常任务、合法等待、人工暂停及 `SYSTEMIC_ISSUE_WAIT:#<N>`，不再先取 `LIMIT 32` 后再内存丢弃。
- **跨仓 × 跨故障类别公平探测 + 微秒游标续扫**：每轮扫描严格受 `pageSize`（默认 `32`，上限 `128`）约束；优先抽取不同 `(repo_id, anomaly_bucket)` 的队首代表并按上轮已服务对象轮转，同时推进 `(cursor_updated_at, id)` 精确微秒游标并支持回绕续扫，确保千级多仓混合队列在有限轮数内覆盖全部可恢复任务且健康任务零干扰。
- **系统等待与专属等待对账同样有界公平（#543）**：`reconcileSystemicIssueWaits` 采用 `LIMIT 32` + 独立游标续扫；`reconcileReplanAndAdaptiveWaits` 对 `ADAPTIVE_RESCUE_COOLDOWN`、`DEPENDENCY_WAIT`（保留 `#557` 到期重观测）与 `REPLAN_CHILD_WORKFLOW` / `SCOPE_FOLLOWUP_WORKFLOW` 执行 SQL 就绪下推过滤，并与 `wakeOwnerBudgetExhaustedWorkflowsInTx` 共享跨仓公平探测 + `(updated_at, id)` 微秒游标续扫及锁内前缀/租约/人工暂停/撤销/预算复核，消除多仓或大量未就绪等待引起的饥饿与误唤醒。
- **`supervisor_recovery` 隔离**：`tickPendingTicketTianwen` 显式跳过 `action_category = 'supervisor_recovery'`，防止普通决策循环误抢天问监督的 `PROCESSING` 请求。

### 2.4 全生命周期活性清单（状态 × 合法等待条件 × 进展期限 × 责任方 × 下一步）

> 由纯模块 `src/control/managed/liveness-policy.ts`（`LIFECYCLE_LIVENESS_MATRIX` 与 `evaluateTicketLiveness`）作为唯一判定源，`keel work inspect ticket:<UUID>` 返回活性状态、等待期限与异常，控制台通过 `InspectorModel.liveness` 展示详细判定。

| 状态 | 合法等待条件 | 进展 / 截止期限 | 责任方 | 超期 / 异常下一步动作 |
|---|---|---|---|---|
| `READY` | `attempts < max_attempts` 且处于 `infra_backoff` 冷却期或等待 worker 认领 | `handoff.infra_backoff.retry_after` | `ticket_worker` | `attempts >= max_attempts` 时确定性转 `FAILED`（`MT-033`）并同步节点 |
| `RUNNING` | `lease_until > now`，且仍有可采信进展或正在等待原期限内的本地验证命令 | 租约、最近有效进展的静默截止时间；本次本地检查仍在运行时，不早于原墙钟期限 | `ticket_worker` | 租约过期按预算恢复/终结或交天问；纯心跳无进展围栏转 `PAUSED`（`MT-006`） |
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

配置的本地检查只在宿主确认进程启动后成为有界等待：按当前任务、阶段、执行与控制代次匹配；使用原批次硬超时剩余时间，不从每条命令重新计时，不延长租约。正常退出（包括失败的退出码）是新取得的证据；撤回/超时不是。退出、租约失效、旧代次、远端检查、命令原始输出与心跳均不能开启或续期该窗口。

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

- **全归档根验收诊断暂障**：当诊断调用或格式失败后，在当前暂停版本的工作流事件中记录失败类别及机器可读的下次重试时刻。调度在有界候选窗口之前排除尚在冷却的根；到期按重试时刻重新排队，让同一时间之前已在等待的独立候选先走，再核验当前图、租约、委托与所有者预算。同一时间戳的再次暂停仍由持久状态事件区分，旧的诊断结果和冷却不适用于新暂停。诊断成功后重新获锁，并以当时的时钟校验所有者截止期再接受结果；子票以 `branch_ready` 交付时保留已配置的所有者截止期供根门读取。冷却不改根的暂停原因，也不计为已恢复、业务决议或用户通知。

- **防死循环与三条硬底线**：记录救援前后的 `progress_fingerprint`（阶段、最新 `output_commit`、stage 次数、check 次数），下次进入监督时核验是否产生实际推进并写入 `ManagedSupervisorOutcomeTracked`；`high_autonomy` 下高自治仅以「所有者显式总预算/截止期、策略撤销或 `must_stop` 越权红线、所有者取消」三条底线为硬停机，原故障类别次数、救援总次数（6）、同策略连续无进展次数（2）与默认 4 小时窗口均降为 `soft_signals`（仅禁止重复执行已证明无效的同一策略，全部分支耗尽后由天问提议 `terminate_failed` 经 `terminateTaskNonBusinessInTx` 诚实终结为 `FAILED` 而不阻塞兄弟票）；`conservative` 与显式所有者配置维持原有硬上限。
- **重复失败先换策后继续**：`selectAnomalyCandidates` 新增 `ready_repeated_failure`（`READY` 且当前 `control_generation` 下同指纹连续失败已写入 `handoff.repeated_failure`），优先于 worker 再次认领交天问切换策略；`high_autonomy` 未配置显式 `max_attempts` 时，`claimManagedTicketTask` 在切片次数耗尽后暂停为 `PAUSED (ATTEMPT_LIMIT_REACHED)` 交天问决策与自动扩充切片额度。
- **跨任务系统根因聚合**：同一仓库内有 `>= 2` 个非终态任务诊断为同一 `systemic: true` 且相同 `root_cause_code` 时，以 `<!-- keel:systemic-root-cause:v1 fingerprint=<sha256> -->` 先查本地再查远端 open issue（每仓库同时挂起的系统修复单上限为 **3** 张），经 `IssueGateway.createIssue` 创建唯一修复单并将受影响任务置为 `PAUSED`（`SYSTEMIC_ISSUE_WAIT:#<N>`）；当修复单关闭且兼容条件满足时，对账自动恢复 `READY`。

---

## 5. 监督器与决策器自身高可用与故障转移（#375）

新一轮诊断在固定包、项目记忆和上下文预算准备成功前，不持久化临时请求、任务代次或租约。准备失败只返回原错误，保留已结算的上一轮救援事实；没有启动模型，也不生成所有者待答。普通诊断锁定任务后重读非业务冷却时刻；若扫描后新增或延后的冷却尚未到期，本轮不再登记诊断或调用模型。

监督准备的两种证据分别复跑，不把已修复版本当成旧行为基线：

- **冻结基线**：在独立检出的 `f0730109aa2ac3de406844b7fbcec2eb17acb89e` 运行 `pnpm run check:isolated -- pnpm exec vitest run src/control/managed/tianwen-supervisor.test.ts -t '监督准备同超限错误的提交原样与原子退出'`。该对照分别观察旧路径提交后留下的请求及过期回收、同事务整体回滚后未留下请求。
- **当前回归**：用同一文件中的 `监督准备失败不留下新诊断认领` 选择真实的准备错误入口；项目还需保留独立观测与剩余因果对照，两者都不把内部租约或台账回执当成已发询问。

> 纯策略源位于 `src/control/managed/tianwen-failover-policy.ts`，Execution 路由实现位于 `src/execution/isolated-ticket-worker.ts` 与 `src/execution/model-routing.ts`，Control 调度闭环位于 `src/control/managed/tianwen-supervisor.ts` 与 `src/control/managed/ticket-tianwen.ts`。

1. **故障分类与严格隔离语义**：
   - 将监督/决策调用失败明确划分为 `rate_limit_or_quota`（429/限额）、`transient_network`、`timeout`、`model_unavailable`、`format_or_schema_invalid`、`permanent_config_or_auth`（401/403/`AUTH_FAILED`/`CONFIG_INVALID`）、`budget_or_context_exceeded` 与 `semantic_or_authority_violation` 8 类。
   - **区分格式与语义/权限**：JSON 提取、Schema 校验、可执行监督提案缺少结构方案或动作与当前请求选项不一致（`format_or_schema_invalid`）仅在单轮 `maxFormatRetriesPerTurn` / 跨轮 `maxFormatAttempts` 有界预算内附带纠错提示重生成；格式错误不生成所有者请求，超限仍走既有冷却/隔离。结构检查仅用于纠错，不能替代锁内的当前策略、预算与证据检查。一旦命中语义或授权越界（`semantic_or_authority_violation` / 未授权 profile / 越界 `expand_scope` / 策略撤销 / 陈旧 `control_generation`），立即拒绝并保留审计与人工出口，绝不自动纠错绕过。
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
   - 根据 `recommendedExit` 分发：`fulfill_project_decision` 当存在唯一有效且作用域精确匹配的 `owner_confirmed` 项目决定且无 `deny`/`owner_required`/审批阻断时直接换版并以 `actor.type = 'policy'` 写入 `delegated / E3` 决议推进任务（无需天问模型参与；策略/项目决定/配置变更在超过常规 `MAX_HUMAN_REEVALS_PER_REQUEST` 与保守复查封顶时仍触发完整重评）；`requeue_merge_gate` 取消陈旧红线待决并经 `MT-064` 回到 `PR_READY`；`requeue_elevated_review` 清降级标记后经 `MT-008` 回到 `READY/review` 补跑绑定精确 SHA 的加强评审；`cooldown_pause` / `terminate_failed` 按 `MT-035` / `MT-062` 干净退出；可委托技术决策经 `supersedeDecisionRequestForReevalInTx`（`SUPERSEDED → revision + 1`）交由 `runTicketTianwen` 在既有验收链重判。
3. **非业务故障与预算耗尽干净退出**：
   - 高自治下 `CHECK_REOBSERVE_EXHAUSTED`（授权有效时）、`HEAD_DRIFT_LIMIT` 先进入受控冷却 `PAUSED`（写入 `handoff.supervision.non_business_exit`）；`CI_REWORK_LIMIT`、`ATTEMPT_LIMIT`、冷却上限耗尽以及天问监督救援预算耗尽不再制造无意义 `WAITING_HUMAN` 或伪成功 `CANCELLED`，而是通过 `MT-061` / `MT-062` / `MT-007` / `MT-033` 安全终结为 `FAILED`（保留在 `evaluateAutonomy` 自治分母）并调用 `isolateWorkflowNodeOnNonBusinessExitInTx` 释放同工作流独立兄弟节点继续推进。
4. **受控跨工作流技术扩圈（`spawnControlledScopeFollowupWorkflowInTx`）**：
   - 当技术必需扩圈路径超出当前 `workflow.scope_paths`，同时满足：**全部落入所有者预授权 `repo.default_scope_paths`、不命中 `protected_paths` 与敏感代码路径、未改变目标/生产风险、存在未撤销严格 `scope:` 委托策略、且通过 `findParallelActiveScopeConflictsInTx` 无活跃并行写冲突**时，在不变更已执行父工作流图（`docs/managed-state-machine.md`）的前提下插入关联 `ROUTING` 子工作流，并将当前任务置为 `PAUSED`（`SCOPE_FOLLOWUP_WORKFLOW:<childWorkflowId>`）；任一条件不满足或存在并行冲突立即 fail-closed 退回 `WAITING_HUMAN`。

---

## 7. 跨项目系统级自愈闭环与证据驱动恢复（#376）

> 纯策略源位于 `src/control/managed/systemic-healing-policy.ts`，持久化台账与证据收集器位于 `src/control/managed/systemic-healing-store.ts`，持久化表为 `managed_systemic_incident`（仅 `keel_control` 可写，`keel_execution` 零权限）。

1. **6 类可信故障归属与组件版本指纹**：
   - `attributeSystemicFault` 交叉核验 `root_cause_code` 命名空间（`keel.*` / `jstack.*` / `jspace.*` / `business.*` / `external.*` / `unknown.*`）、`fault_class`、`fault_attribution` 与实际受影响仓库范围，将故障划分为 `business_project`、`keel`、`jstack`、`jspace`、`external_dependency`、`unknown` 6 类，并记录当前组件版本指纹（`keel`、`jstack`、`.jstack/lock.json`、`jspace`、`harness`）。
   - **冲突与未知 Fail-Closed**：一旦信号冲突或无法归属即降级为 `unknown`，登记 `INVESTIGATING` 调查台账，**绝不向任意业务仓或框架仓写入修复单**。
2. **所有者显式目标仓库映射与跨仓路由授权**：
   - `resolveAuthorizedTargetRepo` 强制 `keel` / `jstack` / `jspace` 修复单只能路由至所有者显式配置（`KEEL_SYSTEMIC_TARGET_REPOS_JSON` / `KEEL_SYSTEMIC_TARGET_REPOS_FILE` / `SystemicHealingConfig.targetRepos`）且在 `repo` 表已注册并启用的目标仓库；未配置、被禁用或未注册的目标路由直接拒绝并审计 `ManagedSupervisorSystemicRouteRejected`。
   - `business_project` 仅允许收敛于来源仓库自身；`external_dependency` 进入 `EXTERNAL_WAIT` 有界探针退避等待而不伪造代码仓修复单。
3. **跨仓/跨任务活跃故障聚合、持久化幂等与并发保护**：
   - 仅纳入诊断后未推进（`latest_progress_seq <= diagnosed_event_seq`）、控制代次未变、未持活跃执行租约、非健康交付状态且非显式人工暂停的任务；旧诊断快照（`active_systemic_fault`）会在 stage 推进、人工暂停/恢复和动作入队时同步清除。
   - 聚合采用数据库 `pg_advisory_xact_lock`、唯一活跃指纹索引、epoch 级持久化 `idempotency_key`、目标仓库并发开放预算（默认 ≤ 3），以及**先按 marker 查远端再建单 + 响应丢失转 `UNCERTAIN_ISSUE` 重试对账**机制，确保并发监督、网络超限与进程重启下不重复建单。
   - 建单正文与所有事件严格经 `sanitizeSystemicText` 剥离令牌与本机绝对路径；故障节点经 `isolateWorkflowNodeOnNonBusinessExitInTx` 隔离等待，不阻塞同仓或同工作流独立兄弟节点继续推进。
4. **防修复任务饥饿调度**：
   - 系统修复单携带 `keel-systemic-fix` 标签，在 `src/ingress/poller.ts` 中赋予最高 `urgent` 接入优先级，并在 `claimManagedWorkflow` / `claimManagedTicketTask` 的 `ORDER BY` 中优先于普通 backlog 认领，防止受影响业务任务占满执行位导致目标仓修复流程饥饿。
5. **以 4 道修复证据驱动恢复（Issue 关闭仅作信号）**：
   - `evaluateSystemicRecoveryEvidence` 对所有非外部故障归属（含 `business_project` 与 `keel` / `jstack` / `jspace`）统一强制核验：**① 非 `not_planned`/重复关闭且有关联修复 PR 已合入目标分支；② 修复 PR 必要 CI 检查全部核验通过；③ 对应组件实际加载了满足版本与 `requiredCapability` 要求的运行时（版本号缺失或 `unknown` 一律拒绝跳过，已合并但仍运行旧版本或缺失能力指纹时进入 `FIX_MERGED_PENDING_DEPLOY` 明确记录待部署依赖，仅当显式注入预授权 `upgradeChannel` 时方可受控触发升级并记录审计与回滚索引）；④ 原故障定向探针 `systemicFaultProbe` 实测通过（默认探针遇到未配置专用探测的 `requiredCapability` 时 fail-closed 返回 `not_configured`，禁止退化为基线 SHA 放行）**。
   - 恢复前在 `resumeWaitingTasksForVerifiedIncident` 内按 `workflow -> task` 锁序加锁复核 `SYSTEMIC_*_WAIT` 前缀、人工任务暂停、父工作流终止/人工暂停、仓库授权策略撤销、所有者根预算上限及传统切片尝试额度；被保护任务在自愈恢复瞬间保持 `PAUSED` 并剥离 `systemic_wait`（写入 `systemic_resume_protected` 与 `ManagedSupervisorSystemicResumeProtected` 事件）确保台账收敛至 `VERIFIED_RECOVERED` 不自旋；随后在正常服务驱动下，人工暂停与超预算任务保持 `PAUSED`，策略撤销任务转入 `WAITING_HUMAN`（`missing_or_denied_authority`）待重授后评估且零越权阶段执行；授权 `high_autonomy` 任务切片用尽时安全展期继续交付 `DONE`。
   - 验证失败、依赖长期不可用或超等待截止期限时，按指数退避重排并在 `maxRecoveryFailures` 次后安全收敛为 `ISOLATED`（高自治下安全终结 `FAILED` 并保留兄弟节点独立推进）；同时在聚合建单前阻止来自系统修复工作流自身的递归故障衍生（`ManagedSupervisorSystemicRecursionBlocked`），并对同指纹复发施加有界轮次上限（`maxIncidentEpochsPerFingerprint` 默认 `2`，合法 `e2` 保留 `e1` 血缘与既有修复证据，超限或无变化隔离后阻断并审计 `ManagedSupervisorSystemicRecurrenceBlocked`）。

---

## 8. 自适应救援预算、真实进展核验与受控重规划（#377）

高自治把可尝试的动作、已证实的失败与剩余预算交给当前天问上下文，不用固定分数预选工程策略。名单按名称排列；猜测不算进展，接纳仍由当前授权与硬门禁决定。保守预设保留既有排序。

> 纯策略源位于 `src/control/managed/adaptive-rescue-policy.ts`，持久化账本与重规划执行器位于 `src/control/managed/adaptive-rescue-store.ts`，监督入口为 `src/control/managed/tianwen-supervisor.ts`。

1. **真实有效进展判定与防假进展（`evaluateEffectiveProgress`）**：
   - `normalizeErrorSignature` 剥离随提交/worktree/轮询漂移的 SHA、UUID、时间戳与本地路径行号；仅 `output_commit` 变化但错误签名相同且无门禁/验收改善，或仅 `check_attempts` 轮询增加但 checks 无改善，以及在历史错误间震荡一律判定为 `effective = false`（绝不延长预算）。
   - 仅已验证阶段前进、verify 命令通过集合改善、required checks 净改善、review open findings 减少、验收进展增加、根因彻底消除或任务最终交付才计为 `effective = true`。
2. **独立计数与所有者显式预算守卫**：
   - 主动执行时长按同一任务所有阶段的执行区间并集计算，范围从接单到本次读取账本的时刻。并行的 verify 与 review 只占用一份墙钟时间。成本与 token 仍逐次累加，所有者设定的绝对截止时间继续独立生效。
   - `readIndependentBudgetLedgerInTx` 严格区分 `ci_reobserve_count`、`head_drift_count`、`code_rework_count` 与 `supervisory_rescue_count` 语义，互不混扣；`buildHighAutonomyDelegationPolicy` 默认不设金额或 token 封顶，仅当所有者显式配置 `max_cost_usd` / `max_tokens` / `max_attempts` 时通过 `readRootWorkflowBudgetUsageInTx`（含根工作流家族、`ManagedWorkflowPlanned` 与天问支出，订阅席位无美元成本时按 `max_tokens` 回退）在派发前加 `pg_advisory_xact_lock` 校验；达限转可恢复 `PAUSED (OWNER_BUDGET_EXHAUSTED)`，所有者调高或取消上限后经 `wakeOwnerBudgetExhaustedTasksInTx` / `wakeOwnerBudgetExhaustedWorkflowsInTx` 自动唤醒续跑（覆盖无图 `ROUTING` 与有图 `READY`/ticket，且绝不误唤醒人工暂停或策略撤销任务）；模型提案绝不可抬高硬上限或绕过计数。
   - 原始派发次数（`rawAttempts`）永久保留、绝不清零；仅结构化阶段证据（`budget_settlement` 或充分历史零执行 `work_turn`）证实上游未接纳、工作区无变更且零工具/token/cost 消耗的瞬态准入拒绝（如 admission `429`）按 `(task_id, attempt)` 唯一免扣有效业务尝试（`knownAttempts`）与未知用量。通用 `HARNESS_UNAVAILABLE`、部分执行、真实返工及未知用量绝不盲目豁免，且未知用量禁止记为零；`isPermanentHarnessConfigError` 命中的永久模型/鉴权/CLI 错误立即转 `PAUSED` 不热循环。所有根预算消费点在 `failStage` 事务内先结算再判退避与冷却窗口（`infra_backoff.retry_after` 在可靠重置前不提前重试，含 `tickManagedWorkflow` 内联路径）；显式 `workflow-retry` / `ticket-resume` 通过 `checkRootBudgetForExplicitResumeInTx` 核验真实预算与内部切片差异，耗尽或策略撤销时直接返回 `CONFLICT` 不空转，`archiveOnly` 归档收口与只读对账不误拦。
3. **优先不同恢复路径与已验证历史经验复用**：
   - 除常规 `reobserve_checks`/`reverify`/`rework`/`adopt_commit`/`reset_worktree`/`expand_scope`/`switch_diagnostic_profile` 外，新增 `targeted_investigate`（定向根因调查）、`cooldown_reschedule`（受控退避定时唤醒）、`coordinate_dependency`（无环跨任务依赖等待）与 `revise_plan_split`（受控拆分重规划）。
   - `loadVerifiedRecoveryExperienceInTx` 仅聚合同仓库经 Control 真实门禁验证通过/失败的 `ManagedSupervisorOutcomeTracked` 事实统计，不信任或复制模型自由文本指令，并随排序依据、已试方案、预算消耗与停机条件审计写入 `ManagedSupervisorStrategySelected`。
4. **受控重规划 / 拆分与并行写隔离**：
   - `spawnControlledReplanWorkflowInTx`（Control Plane）在执行前核验：父节点全部 `acceptance` 100% 保留、依赖 DAG 无环且满足线性收敛、`scope_paths` 落在父工作流且未命中保护/敏感路径、图内可并行子票之间与跨工作流活跃任务之间均无 `scope_paths` 写入重叠，并保持按 `(task_id, strategy_fingerprint)` 幂等及继承已消耗成本/token/救援次数（写死于 `ManagedWorkflowBound` 与子票 `handoff.replan_budget_inheritance`，重启前后一致）。
   - `reconcileReplanAndAdaptiveWaits` 有界对账冷却唤醒、依赖完成及重规划子工作流交付收敛（全部交付后安全取代父任务 `REPLAN_SUPERSEDED_DELIVERED`，不阻断同工作流独立兄弟节点，亦不误算业务审批）。
