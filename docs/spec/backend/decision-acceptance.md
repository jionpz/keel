# 项目决定与确定性接纳

> 范围：JT-02B。managed 调查的 `waiting_decision` 已落为 `DecisionRequest`，
> 天问产出 `TianwenProposal`，确定性接纳器决定是否委派；委派后 runtime 自动唤醒任务，
> 无依据或拒绝时进入 `WAITING_HUMAN`。人工答复与纠正都写入决议台账。

## Schema

事实来源是 `docs/schemas/managed/`：

| 文件 | 类型 | 用途 |
|---|---|---|
| `project-decision.schema.json` | `ProjectDecision` | 项目内明确决定、来源、范围、有效期与替代/撤销关系 |
| `decision-request.schema.json` | `DecisionRequest` | 稳定问题 ID、revision、input digest、当前状态与影响范围 |
| `tianwen-proposal.schema.json` | `TianwenProposal` | 天问候选；含可选面向操作者的简明中文摘要 `operator_summary`；`claimed_evidence_grade` 不可信 |
| `tianwen-decision.schema.json` | `TianwenDecision` | 天问阶段的模型输出草稿；要求填写 `operator_summary`（完整审计依据写 `rationale`）；运行时补 request 身份后才是 Proposal |
| `decision-resolution.schema.json` | `DecisionResolution` | `delegated` / `human_confirmed` / `owner_required` / `denied` 及计算后的等级 |
| `delegation-policy.schema.json` | `DelegationPolicyVersion` | owner 确认的版本化委托规则，含影响/预算/证据/检查限制 |

`pnpm run generate` 生成 `src/generated/managed.ts`；不允许手改生成物。

## 接纳顺序

`src/control/managed/decision-acceptor.ts` 是纯函数，调用方传入时间、可信调用者、
当前项目决定、全部当前策略和控制状态。顺序固定为：

1. request/proposal schema、可信 actor/source 与 UUID；
2. request ID/revision、请求 input digest、提案 digest、过期时间；
3. 项目范围、引用存在性、版本、有效期、撤销/替代状态；
4. 所有当前策略的最严规则、影响/预算/证据/检查限制与任务/预算控制状态；
5. 重算证据等级并生成唯一决议。

不会采信模型自报的 `claimed_evidence_grade`：

- **E3**：只接受 `owner_confirmed`、仍有效、作用域精确匹配的项目决定；选项需按 ID+文案匹配或唯一重排文案映射，文案漂移时 fail closed。支持 `scope.polarity`（`select` / `exclude`）：`evaluateApplicableProjectDecisions` 在完整有效决定集合上求值，即使提案未在 `basis_refs` 中列出或附带 E1 委托 / E2 观测事实，也不得选择与有效决定相反或被排除的选项；对于非 `approval` 请求，若有效排除决定把剩余可用 `business_choice` 选项收敛到唯一一项，控制面允许按 `unique_select` 自动兑现并记录排除规则到 `authority_refs`，若仍剩 2 个及以上可用业务选项则保持 `constrained` 绝不擅自推定唯一答案（由策略选中剩余项时仍需在 `authority_refs` 留存有效排除规则引用）。
- **人工答复作用域与提升守卫**：`answerManagedTicketDecision` / `overrideManagedTicketDecision` 默认 `this_time_only`；显式选择 `promote_same_scope` 时支持正向沿用或排除规则，并保留原话 `statement`、来源 `request/revision`、`kind`、动作、资源与环境。一次性审批（`approval`、`approve_once`、`stop_and_wait`、`merge_pr.*`）、命中 `protected_paths` 红线/扩圈、旧版本、非人工（天问/系统转述）及跨环境扩宽一律禁止提升。规则落盘冲突时保留单次答复结果并在 `SAVEPOINT` 回滚后返回部分成功提示与幂等恢复命令（携带 `clientRequestId` 重试不重复消费）。通过 `queryProjectDecisionDetails`（`GET /api/repos/:id/decisions`、`keel managed rule-list`）可回查原话、来源请求、后续 `citing_resolutions` 引用及撤销历史（`revokeProjectDecision` / `rule-revoke`）。
- **答复即自动续跑与同范围唤醒**：`answerManagedTicketDecision` / `overrideManagedTicketDecision` 原子清理瞬态 `last_error`、在尝试切片耗尽且未超所有者总预算时自动放宽单轮 `max_attempts`、同步 `moveWorkflowNodeAndSyncInTx` 与停止整单取消时的 `cancelled` 外部回写；规则提升后立即重评同项目同 `decision_key` 且仍在 `WAITING_HUMAN` 的兄弟任务并唤醒可唯一确定的项（保留独立审批）。
- **类型化恢复与 PR 决策选项契约（#686-2 / #686-5 / #686-21 / #686-24-B / #721-16 / #721-23 / #721-28）**：`DecisionRequest.options[]` 支持可选 `action_kind` 与 `action_payload`（含 `switch_diagnostic_profile` 与 `wait_merge_queue`，`SUPERVISORY_OPTIONS` 初始即携带标准 `action_kind`）；`normalizeDecisionActionCategory` 在所有建单与升级入口将超长 `action_category`（如 500 字符 `requested_action.action`）确定性收敛至 `<= 128` 字符并将完整原文保留于 `question`（建单异常时 `pauseForDecision` 原子结束阶段并转 `PAUSED` 释放租约，防 30 分钟空等）；`pr-decision-control` 优先按 `action_kind`（`approve_merge` / `rework_pr` / `reject_pr`）匹配选项并排除停机/批准文案误匹配，找不到匹配项时 fail-closed 不再回退首项；`buildCleanOwnerEscalationSpec` 禁止把 `alternatives` 否定文本映射为按钮，按真实任务状态合成带可执行 `action_kind` 的正向恢复菜单；`answerManagedTicketDecision` 在接管 `PROCESSING` 或答复待决请求时原子结清遗留 `RUNNING` stage 行、结算在途预算预留并剥离陈旧 `handoff.active_writer` / `execute_checkpoint`，真实执行 `adopt_commit`、`reset_worktree`、`reverify`、`switch_diagnostic_profile`、`reconcile_pr`、`wait_merge_queue`、`rework_execute`（仅在检查目标确为 `FAILED` 或显式 CI 恢复类别未就绪时注入 `ci_rework`，普通人工返工记为 `human_decision_rework` 并清理旧 `ci_rework`）、`reobserve_checks`（支持人工重跑远端 CI 后刷新观测窗口直入 `CHECKING`）、`extend_attempts`、`stop_and_wait`，CLI `ticket-answer --takeover-processing` 与 Console 接口支持显式接管卡滞在 `PROCESSING` 的请求（`PAUSED -> CHECKING` 由 `MT-083` `SupervisorReobserve` 守卫）。`workflow-retry --extend-attempts <1..20>` 扩展尝试预算并允许在无 `FAILED` 节点时恢复暂停工作流；`DEFAULT_ADAPTIVE_RESCUE_POLICY` 移除硬编码 `maxUnobservableBudgetRescues`，使 `high_autonomy` 且无 `maxCostUsd` 硬顶时的默认救援上限 `3` 生效。
- 同一 `decision_key` 存在多条仍有效、作用域匹配但答案冲突（或同时选择与排除同一选项、或排除全部选项）的决定时一律 `owner_required`。
- **执行前权威重验**：阶段执行前重验当前阶段已委派的 `RESOLVED` 决议；若关联决定或策略已撤销、替代、过期或出现新冲突，控制面把旧 revision 标为 `SUPERSEDED`、打开 `revision + 1` 并重走决策路径（`humanDecisions` 查询仅包含 `status = 'RESOLVED'` 的有效决议）。
- **E3 确定性兑现**：对于非 `approval`、非受保护扩圈的待决请求，若完整集合存在唯一有效且作用域精确匹配的 `owner_confirmed` 项目决定且无 `deny`/`owner_required`/缺失证据阻断，控制面可在无天问 runner、记忆预算不足、模型暂障或模型给出 `owner_required` 提案时直接以 `actor.type = 'policy'` 写入 `delegated / E3` 决议并推进任务；执行前若权威失效则自动重开 `revision + 1`。
- **E2**：支持 `observed_fact_refs` 引用校验（需与控制平面核验的 `observed_facts` 匹配、所属当前项目、`fresh === true` 且绑定 `commit_sha` / `digest`；`compactDiagnosticSnapshotJson` 压缩快照时优先保留全部 `fresh: true` 事实及头部最新记录，当提案引用省略摘要或指向旧轮次但当前项目同前缀类别存在唯一 `fresh: true` 事实时安全自愈对齐，无法核验或已过期时在决议详情中明确列出具体引用与当前可用 `fresh` 事实，`#721-14`），并可结合作用域匹配的项目决定或有效可逆策略完成确定性接纳；证据等级按实时事实支撑提升为 `E2`。
- **E1 / 可逆免写死默认**：只接受 owner 确认、仍有效且显式覆盖当前动作、环境、资源与可逆性的策略规则；不可逆影响一律不能自动放行。若策略规则未写死单个 `default_option_id`，非审批类可逆工程决策在提供可验证假设或 `validation_plan` 与明确 `rollback_plan` 时可确定性放行，否则 `owner_required`。
- `approval` 类请求及受管 `scope_paths` 扩圈请求（`action_category` / `decision_key` 属扩圈类或约束含 `scope_expansion:`）一律 `owner_required`，必须由人工显式确认；
  审批类 `approval` 请求没有执行网关核对动作与环境时一律 `owner_required`；
  作用域要求至少一个受影响资源，空资源列表不再匹配任意策略；审批类委托必须精确
  声明动作、环境与资源，任何包含 `*` 的 selector（包括 `foo*` 前缀通配）都不能
  自动代批。
- 策略要求 `required_checks`、`required_evidence` 或 `max_attempts` / `max_tokens` /
  `max_cost_usd` 预算上限时，由控制平面从持久化阶段用量与真实证据中确定性核验；
  缺失可信统计、证据不足或超限一律 `owner_required`。

无引用、引用缺失/失效、作用域不匹配或存在未解决冲突时 `owner_required`；
跨项目、digest/revision/request_id 失配、请求过期、伪造 actor/source、暂停/取消、
策略明确 deny 时输出 `denied`。

## 持久模型

迁移：`migrations/1000000000012_decision-ledger.sql`。
v0.1 延续 repo 即项目，`project_id` 使用受管 repo 的稳定 UUID。

| 表 | 关键约束 |
|---|---|
| `managed_project_decision` | `(project_id, decision_key, version)` 唯一；核心列不可 UPDATE；替代/撤销只能经 `SECURITY DEFINER` 函数 |
| `managed_delegation_policy` | `(project_id, policy_id, version)` 唯一；规则 JSON；同样只能经审计函数回填终态 |
| `managed_decision_change` | append-only；记录替代/撤销前后状态、actor、理由和时间 |
| `managed_decision_request` | `(id, revision)` 主键；活跃 question 唯一；项目/任务/决定键/摘要去重；状态迁移受 trigger 约束 |
| `managed_tianwen_proposal` | actor/source 列固定为 `tianwen` / `model_proposal`；payload 不得自带身份 |
| `managed_decision_resolution` | `(request_id, request_revision)` 唯一；必须有答案的处置才带答案；actor 类型与处置强校验 |
| `managed_question_correction` | 已继续任务的纠正只能追加，不改写已 RESOLVED 的问题行 |

request 的 `attempt_id` 指向产生问题的 `managed_attempt`，把决策尝试与调查尝试关联起来。
`src/control/managed/decision-store.ts` 从现有 `managed_question` 映射题目与选项，
不重写 prompt。候选提交与接纳均以 `keel_control` 身份运行；`keel_execution`
对决策台账没有任何读写权限。`keel_control` 只有 request 状态列的直接 UPDATE 权限；
`RESOLVED` 必须有同 revision 决议，身份/输入列不可改。

调查链与 ticket 链都以 DecisionRequest 为唯一决策入口。调查链不再接纳 JT-01
旧 `TianwenSuggestion`，也不允许人工绕过台账直接写入答案。历史问题、建议与事件
仍可读取；缺少 request 的天问结算写入 `DECISION_REQUEST_MISSING` 并将调查置为
`FAILED`，人工答复返回 `CONFLICT`，不会自动迁移、补造授权或唤醒任务。

## 并发语义

接纳在单个 `keel_control` 事务内重新读取当前项目决定与全部当前策略并调用纯函数。
读取前先 `FOR UPDATE` 锁 request，并以 `FOR SHARE` 锁项目决定、所有未撤销/未替代的
策略版本与任务行；撤销、替代和取消路径使用 `FOR UPDATE`。因此撤销/替代/取消与
接纳串行化，不会出现「读取时仍有效、落决议时已被撤销」的窗口。

所有未撤销、未被显式替代的策略版本都参与最严规则，不能只取同一 `policy_id` 的
最高版本；旧版本只有在被新版本显式替代后才失效。提案同时引用多条仍有效且属于当前项目的委托策略版本时，接纳器允许联合匹配全部有效规则，并继续严格执行全局 `deny > owner_required > delegated` 优先级，同时将全部参与匹配的策略写入 `authority_refs` 与 `validity_conditions`（#686-24-A）。决议插入使用
`UNIQUE (request_id, request_revision)`；只有插入成功的事务能继续更新 request 状态。
并发提交同一 revision 时一个成功，其余返回 `CONFLICT`，不会产生第二条决议。
人工答复与 worker 都先锁 request 和 task；同一问题只有一个事务能完成状态迁移。
答复选项优先消费受信任 `DecisionRequest.options[].control_effect`（`business_choice` / `approve_once` / `stop_and_wait`）；仅当旧记录缺少该字段时才按保守文案语义兜底判断：停止类选项转 `CANCELLED`；must-stop 只有明确批准/允许/继续的选项才回到 `READY`，未知文案与缺少明确继续信号时 fail closed，不按固定选项 ID 放行。

## 集中拍板

`keel status` 和控制台拍板中心共用 `queryOwnerDecisionCards`。每次查询只读取 ticket 当前绑定且状态为 `WAITING_HUMAN` 的请求修订。PR 降级卡的分组依据是仓库、动作类别、命中规则、完整原因和全部命中文件。展示问题中的 PR 号、分支和提交可因任务而异。首次修订的旧降级记录可用已有原因和文件集合归组；缺少匹配请求的降级证据时单列。

每张卡列出成员的 task、request id、revision 和已绑定的 PR / head SHA。逐条答复仍走原有决策入口，`decision_key`、审批证据与网关校验独立于展示分组。处理一项后，下一次查询仍列出组内其余待决请求。

## 人工覆盖与纠正

- 天问委派后任务进入 `READY`，runtime 下一轮自动继续。
- 任务继续前，本机操作员可对原问题给出精确选项答复；store 会创建 `revision + 1`，
  旧 request 标为 `SUPERSEDED`，新 revision 写入 `human_confirmed` 决议。
- 已进入 `RUNNING` 的任务不做隐式改写；必须先暂停/取消，留给后续控制切片。

## 接线状态

- managed 调查路径和 managed ticket 的 `blocked` + `decision` 路径都已接入天问：
  worker 用当前 harness/model 产生 `TianwenProposal`，再由确定性接纳器裁决。
- ticket 的 `must_stop` / `requested_action` 也先进入天问；只有精确委托覆盖当前
  动作、环境与资源时才可代批，否则 `owner_required` 等待人工。人工答复在已有决议
  时创建 `revision + 1`；`ticket-override` 可在任务继续前显式覆盖。
- `recordProjectDecision()` 与 `recordDelegationPolicy()` 目前只允许受信控制入口调用；
  `policy-publish/policy-revoke` 的 owner 身份来自本机 CLI 显式参数并要求
  `--confirm`，不接受策略文件自报身份。Keel 定位为个人单用户工具，不做多租户/
  HTTP 多用户认证。
- `impact` 仍由调查或 ticket 模型声明；已实现的 JT-02D 执行网关会重新核对动作、环境与
  资源，`approval` 不会自动委派。
- outbox/PR 与 required checks 已分别在 JT-02D / JT-02E 实现；action gateway 独立消费
  `required_checks`，决策接纳器仍按本切片规则拒绝带这些要求的自动代答。
