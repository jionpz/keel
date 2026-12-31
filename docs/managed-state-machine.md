# 当前 managed 状态机与职责边界

本页描述 Keel 唯一的 jstack managed 状态机（`legacy-v01` 引擎与旧 `task/run` 运行时已退役，历史契约归档于 [`archive/04-state-machine-legacy-v01.md`](./archive/04-state-machine-legacy-v01.md)）。研发侧可选个人端 JStack（v7 `route` 专项方法索引及直调 `pstack` / `matt` 技能，含 `v7.4+` `--harness agents` 平铺软链、`v7.5+` 62 技能精选集与 `v7.6+` 日常工程默认归项目约定及 `route/SKILL.md` 安装期路径直投；业务仓亦可按需启用 JStack `v7.1+` `--project` 单份 `.claude/` 安装、`v7.3+` `--harnesses` 按宿主裁剪、`v7.4+` `.agents/` 相对软链同步与 `v7.6+` `.gitignore` 受管路径校验，Keel 仓本身保持自足，无插件时按 `AGENTS.md` 自足推进）；若目标业务仓启用了 JStack `v7.2+` `--project` 路由分流规则，Keel 无人值守受管会话会在顶层角色提示词自动声明“本次会话不用 jstack”跳过交互路由。产品运行时默认消费内置 `config/default-route-package.json`（或按仓库/`KEEL_JSTACK_ROUTE_PACKAGE` 覆盖的兼容 `2.x` 固定路线包），两者解耦且不共用会话状态。

## 定义源与不变量

- jstack 定义路线、provider、门禁和工具策略；Keel 校验固定包、持久化事实并调度。
- Execution 只提交结构化结果；Control 决定接纳、状态变化和受控副作用。
- `branch_ready` 交付本地 commit；`pr_ready` 交付准确 head 的 required checks 成功。
  `PR_READY` 不等于 merge。
- workflow 只有全部当前图节点 `ARCHIVED` 才到 `DONE`。取消、失败和缺证据都不算成功。
- `workflow-cancel` 是 workflow 的显式取消与所有权释放入口；节点取消也可使父流程
  汇总为 `CANCELLED`，但不会自动释放其他节点的 claim。终态不可 `workflow-retry`。
- 包版本由创建时的 digest 固定。更新工程侧 jstack 不替换进行中任务的包。
  新基线或新固定包必须新建 workflow；已执行的图不能 replan，旧证据不能跨
  workflow 复用。

协议枚举见 `src/contracts/managed.ts`，数据库约束见 `migrations/`；以下列出各自的
宿主与执行入口。相同的 `READY`、`FAILED` 等名称不表示相同的生命周期。

## Workflow 与图节点

| 宿主 | 状态集合 | 状态写入与验证入口 |
|---|---|---|
| `managed_workflow` | `ROUTING`、`READY`、`RUNNING`、`WAITING_HUMAN`、`WAITING_GATEWAY`、`PR_READY`、`PAUSED`、`DONE`、`FAILED`、`CANCELLED` | `workflow-store.ts` 认领/租约；`workflow-runtime.ts` 规划、推进、汇总；`workflow-runtime.test.ts` 真实 DB/git 回归 |
| `managed_workflow_graph` | `COMMITTED`、`SUPERSEDED` | `commitManagedWorkflowPlan`；已物化节点的图不可替换 |
| `managed_workflow_node` | `PENDING`、`READY`、`RUNNING`、`WAITING_HUMAN`、`WAITING_GATEWAY`、`PR_READY`、`ARCHIVED`、`FAILED`、`CANCELLED` | `nodeStatusForTicket`、节点同步、依赖物化和 archive |
| `managed_workflow_evidence` | `VALID`、`INVALIDATED` | `recordWorkflowStageEvidence`、`invalidateNodeEvidence`；失效证据不能用于复用或归档 |

workflow 的 `PR_READY` 与节点的 `RUNNING` 仍在持久协议枚举中，但当前汇总器不写
workflow `PR_READY`，ticket 的执行状态按现有节点映射处理。枚举存在不代表有独立
运行阶段；删除持久协议值需要单独评估存量与迁移。

调度先同步 ticket 事实，再选依赖前沿。`WAITING_HUMAN` 的 ticket 恢复为 `READY` 后，
不能因旧节点状态继续等待；旧节点 `PR_READY` 也不能盖住 ticket 的暂停或失败。
已归档/取消的节点不再回退；`FAILED` 节点只允许显式重试或已恢复 ticket 将其转回
`READY`，遵守数据库触发器。

每次推进期间持有 workflow lease。内联执行 ticket 阶段后还可能继续调用天问，
外层 workflow 以持有的 token 每 30 秒续约，不延长 ticket 自己的阶段租约；续约只能
延长仍有效的认领，不得复活过期/被替换的 token。内层完成后若续约失败，
直接返回 `CONFLICT`，不写回一个伪造的成功终态。worker 崩溃时续约停止，
原租约自然到期后再由其他 worker 认领。结算必须验证相同 token 与未过期租约；验证失败
返回 `CONFLICT`，不能把尚未落库的状态作为成功结果。状态结算记录
`ManagedWorkflowStatusChanged`，归档失败记录 `ManagedWorkflowArchiveFailed`。

汇总按以下顺序求值，前面的条件优先：

1. 当前图全部节点 `ARCHIVED` → `DONE`。
2. 存在可运行节点或依赖满足的未物化节点 → `READY`。
3. 存在等人工节点 → `WAITING_HUMAN`；存在等网关节点 → `WAITING_GATEWAY`。
4. 存在失败节点 → `PAUSED` 并保留错误。
5. 剩余节点包含取消 → `CANCELLED`；其他无进展情况 → `PAUSED`，保留阻塞原因。

一个节点等人、失败或取消不阻塞其他独立节点；依赖未满足的节点保持 `PENDING`。
没有节点的已提交图不能被解释为完成。

`workflow-cancel` 必须携带当前准确 `graph_version`。workflow 或任一 ticket 为
`RUNNING`，或未归档节点仍有 `EXECUTING` / `UNCERTAIN` / `SUCCEEDED` 外部动作时，
默认取消整体拒绝；仅在下文所述的具名目标对账后才有不补验收的结案出口。只在静止边界把 workflow 置为 `CANCELLED`，取消非终态 ticket 与
待答 decision，递增 `control_generation`、清空 lease、阻断 `PENDING` / `LEASED`
outbox 并撤销 `VALID` permit。详细约束见
[workflow-routing](./spec/backend/workflow-routing.md#6-取消与静止边界)。

## Ticket 与阶段

| 宿主 | 状态集合 | 边界 |
|---|---|---|
| `managed_ticket_task` | `READY`、`RUNNING`、`WAITING_HUMAN`、`WAITING_GATEWAY`、`PAUSED`、`PR_OPENED`、`CHECKING`、`PR_READY`、`PR_CHECKS_FAILED`、`MERGING`、`MERGED`、`DONE`、`FAILED`、`CANCELLED` | `ticket-runtime.ts` / `ticket-store.ts` 管阶段；control/decision/action/check 模块只写各自职责下的转移 |
| `managed_ticket_stage` | `RUNNING`、`SUCCEEDED`、`REUSED`、`REWORK`、`FAILED`、`MUST_STOP` | 一行是一次尝试；结束后不可改写；失败产物只供诊断 |

阶段固定为 `execute → verify → review → land`。首次 check 未通过时，`verify` 记录
失败并回到 `READY/verify`，在相同提交、固定包和工作区上实跑一次。Keel 核对干净的
工作区和已有成功的 `execute` 证据。重验通过后进入 `review`。再次失败时，有返工
预算的 ticket 进入 `WAITING_HUMAN`，等待绑定该次失败的定向返工决议。普通暂停恢复
和重复批准都保留已用额度。权限或协议错误直接暂停，暂时的执行基础设施故障另有一次
原阶段重试。重验缺少任一原失败命令的结果时暂停。

`review` 有 open finding 时回 `execute`。`verify` 失败须有符合
[恢复策略](spec/backend/ticket-execution.md#4-阶段门禁)的证据才能回 `execute`。
review 回退和接纳的实际代码修复默认共用三轮上限。高自治协议 2.0 的并行评审发现新问题时可继续返工。同一提交最多派发一次定向返工。
失败证据留在阶段记录，相关尝试收到脱敏、限长的摘录。新提交会改变 verify 和 review
的证据绑定。升级前记录为 `REWORK` 的 verify 回退继续沿用原有恢复规则。
managed XS/S 同样经过 review。

暂停/取消递增 `control_generation`，撤销未开始动作的 permit 并阻断 outbox；已开始
执行的外部动作必须回查，不能把本地暂停声称为外部副作用撤销。
人工恢复只接受可恢复状态，终态不复活；archive 修复后的重试可以只重试完成门，
不改写已完成的 ticket、不重跑四阶段，也不消耗新的执行尝试预算。

`execute` 的恢复决定被接纳后，可继续暂停时记录的干净提交。恢复必须绑定同一
stage 的决议版本，并重新核对原 HEAD、分支、diff、scope 与证据摘要；记录
`ManagedTicketDecisionRecovery` 后重新执行，原 `MUST_STOP`/`FAILED` 不变，后续
verify/review 门禁照常执行。恢复决定的控制代次和当前授权仍须有效；未改变现场的
可重试 Harness 错误不丢失恢复点。普通偏好决定不能授权工作区漂移，详见
[ticket-execution.md](spec/backend/ticket-execution.md)。
带请求动作而暂停的 recovery 还须同请求精确版本的人工一次批准，不能用委托
代替；真正 `MUST_STOP` 不走普通恢复。人工覆盖理由随台账决议下发到阶段上下文。

workflow 取消保留 `ARCHIVED` 节点及 claim；`FAILED` 节点和 `DONE` / `FAILED` /
`CANCELLED` ticket 保留原状态，其余未归档节点取消并释放本 workflow 持有的
`ACTIVE` claim。历史 stage、graph、evidence、worktree 全部保留；同一成功取消可
幂等重试，且不得释放新 owner 的 claim。

## Archive 是完成门

archive 要求 ticket 达到其固定目标：`branch_ready` 必须为 `DONE`，
`pr_ready` 必须为 `PR_READY`，`merged` 必须为 `MERGED`。不能把等待 push/PR/merge 当作交付完成。

归档事务锁定 ticket 和节点，然后核对：

- 工作树干净，当前 HEAD 精确等于 handoff 的 40 位 SHA。
- 当前 baseline..HEAD diff 等于 handoff。
- 每个阶段的最新尝试为 `SUCCEEDED` / `REUSED`，输出 commit、包与门禁摘要匹配（无冲突 `merge_sync` 时 `execute` 阶段允许绑定同步前祖先提交及对应 diff）。
- 对应 workflow 证据仍为 `VALID`，绑定当前图、stage、head、diff 与证据摘要。
- `pr_ready` / `merged` 的 check gate 为 `READY`。归档选择最新 `READY` 的绑定 PR 核对当前仓库、编号、URL、
  分支与 head，并重算持久观察的证据摘要。`pr_ready` 允许 PR 开放或已合并；
  `merged` 要求远端 PR 已显式合并且 `handoff.merge_gate` 与已结算的 `merge_pr` outbox 记录精确匹配同一 `merge_sha`。
  PR 已关闭且未合并时归档失败。

失败时节点记为 `FAILED` 并保留具体原因；没有其他可推进节点时 workflow 为
`PAUSED`。后续轮次不反复尝试失败的 archive；修复后通过 `workflow-retry` 显式重试。
`merged` 节点归档只记录该节点已合并与交付证据，**不再**提前入队根 Issue 的 `merged` 回写或关闭；仅当根工作流全部叶子聚合与根验收入账 `ManagedWorkflowRootVerificationPassed` 并在同一事务中权威结算为 `DONE` 后，才唯一入队根 `merged` Issue 回写（当仓库配置 `comment_and_close` 时附带 `close_reason='completed'`），且 `drainIssueWriteback` 投递前再次核对 `DONE`、当前 `graph_version` 与账本 `ledger_revision` 并通过远端状态避免失收重试重复关单；对 `merged`、多节点及子工作流的根单引用统一生成 `Refs #n` 而非 `Closes #n`（仅顶层单节点 `pr_ready` 保留由 PR `Closes #n` 关单）。
已合并的绑定 PR 缺本地证据时，归档报告 `PR_MERGED_EVIDENCE_MISSING` 并保留未完成节点。

## 决策与记忆

| 宿主 | 生命周期与入口 |
|---|---|
| `managed_decision_request` | `OPEN` → `PROCESSING` → `WAITING_HUMAN` / `RESOLVED`；可取消为 `CANCELLED`，旧 revision 被新 revision 取代为 `SUPERSEDED`；见 `decision-store.ts` |
| `managed_decision_resolution` | revision 下唯一决议，保留真实人工与委托来源；天问 proposal 经 `decision-acceptor.ts` 接纳，不伪装成 HumanApproved |
| `managed_project_decision` / `managed_delegation_policy` | 通过版本、适用范围、撤销和替代字段判定有效性，不能只看最新版本号；直接规则查询见 `project-decision-query.ts`与 `decision-acceptance.md` |

`WAITING_HUMAN` 是持久等待，不是进程存活承诺；答复必须携带 request id 和 revision。
“批准继续”不等于生产动作许可，动作网关仍重新检验有效授权和当前证据。

## 外部动作与 required checks

| 宿主 | 状态集合 | 边界 |
|---|---|---|
| `managed_action_outbox` | `PENDING`、`LEASED`、`EXECUTING`、`SUCCEEDED`、`FAILED`、`BLOCKED`、`UNCERTAIN` | `action-store.ts` / `action-gateway.ts`；执行后失联进入 `UNCERTAIN`，先回查远端再重试 |
| `managed_execution_permit` | `VALID`、`CONSUMED`、`REVOKED`、`EXPIRED` | 精确绑定动作、资源、SHA、diff、授权和控制代次；一次性消费 |
| `managed_check_target` | `PENDING`、`CHECKING`、`READY`、`FAILED` | `check-store.ts` / `check-gateway.ts`；只读外部 checks，不能把缺失/旧 SHA 当成功 |

action 网关的 `push_and_pr` 成功只使 ticket 进入 `PR_OPENED`；check gateway 才能推进 `CHECKING → PR_READY`。
对于 `completion_target = 'merged'` 的 ticket，`PR_READY` 后由 `merge-controller.ts` 核验以下全部硬门槛，
通过后入队 `merge_pr` 并经 `PR_READY → MERGING → MERGED → DONE` 完成闭环：

- 当前工作树、`head_sha`、独立 `review` 证据（`open_findings = 0`）与必需检查 `READY` 证据摘要全部一致；
- 仓库治理按 **`红线（redline）> 加审（elevated）> 普通（normal）`** 优先级求值（包含本地 `git diff --no-renames` 与 PR 文件 `filename`/`previous_filename` 改名路径）：
  - 命中红线（`repo.protected_paths`、`max_auto_merge_files` 及内建关键路径如 `.github/workflows/**`、`migrations/**`）时自动降级 `WAITING_HUMAN`（`merge_pr.redline`），保留开放 PR 等待人工确认，绝不调用合并接口；
  - 若开启仓库加审（`elevated_review = 'on'`）且改动命中 `elevated_paths`（且未命中红线），阶段执行按 workflow 创建时快照在普通 `review` 0 findings 后追加独立加审（绑定 `reviewed_commit`、`diff_digest` 与遍数）；`merge_pr` 签发 `ExecutionPermit` 前重读实时 `repo` 配置，若缺有效加审证据或加审不可用则自动降级为 `PR_READY + WAITING_HUMAN`（`merge_pr.elevated_review`）；
- `DelegationPolicyVersion` 对 `merge_pr` 声明了精确匹配（非通配符）的 `resource_selectors`、`environments`、`reversibility` 与 `required_checks`；策略撤销或分支 `behind` 会在 `acquireExecutingPermit` / `executeMergeClaim` 阶段重新校验并阻断或同步返工。
- PR 必需检查红灯（`PR_CHECKS_FAILED`）先由 `check-rework.ts` 在重试与授权预算内自动派发修复返工；执行进程、租约、outbox、PR 与 CI 各有独立状态，不能从其中一个推断另一个成功。
- 停留在 `WAITING_HUMAN`（如 `merge_pr.redline` / `merge_pr.elevated_review` / `merge_pr.review_rework_limit` / `check_reobservation` / `head_drift_rejected`）或 `PR_READY` 的 PR 任务，除了触发包含降级原因、命中路径、PR 链接与 `head_sha` 的丰富 GitHub `waiting_human` 回写外，后台轮询与监督器还会持续跟随远端 PR 最新状态（远端已合并时按本地证据完整性自动收口并释放占用，远端开放 PR head 已更新时刷新 `live_pr_observation`，高自治满足安全门禁时自动重验），并由控制台会话 API 或本机 CLI 经 `pr-decision-control.ts` 严格校验 `head_sha` 后提供四类受控处置：
  - `approve`：记录 `human_confirmed` 决议并入队绑定当前 `head_sha` 与 `decision` 的 `merge_pr` 意图进入 `MERGING`（已批准对应层级的门禁不再重复降级）；
  - `reject`：记录决议、关闭远端 PR 并取消任务与工作流节点（`CANCELLED`），递增 `control_generation` 并回写取消原因；
  - `rework`（及受信外部 `review:v1 verdict=changes` 轮询 `pr-review-poller.ts`）：在 `pr_rework_count` 未超限时记录 `managed_pr_review_revision`、失效 `verify`/`review`/`land` 证据，带意见回到 `execute` 生成新提交重走完整门禁与 PR 更新，超限则停在 `WAITING_HUMAN` 并回写；
  - `adopt_head`：当远端开放 PR head 已更新而任务仍绑定旧提交时，先核验远端当前 `head_sha` 与变更路径安全、留存本地备份 ref 并将工作树同步至该 `head_sha`，取消旧待决请求并失效旧阶段与检查证据，从 `verify` 重新验证并继续交付。

`PR_CHECKS_FAILED` 的检查红灯与观测超时可以请求人工 `DecisionRequest`。若绑定的 PR
仍开放，且原授权、控制代次、分支、提交和 diff 全部通过复核，可由操作员答复精确
请求版本，消耗 target 的一次独立观测窗口并回到 `CHECKING`。原截止时间、阶段历史、
执行预算和返工预算保留。观测结算须持相同 token 与尚未过期的租约。
等待答复期间可只读对账。已合并、关闭未合并和 head 漂移会分别报告。

### CI 中断不是代码返工凭证

必检项只有取消或超时（没有明确失败）时，在原 PR/head 与原期限内只读等待新结果。不重跑远端、不延长预算、不把中断当作通过；明确的失败汇总仍保持红色，即使其他步骤被取消。只有新出现的真实成功结论才能解除门禁。执行器不得用空提交或空白改动制造 CI 通过证据。监督器按网关实际记录的检查名和失败步骤展示事实；未获准的工作树重置不会仅因建议文字被加入可执行选项。

### 外部已合并但缺本地验收

若明确停止跟踪，操作者可调用 `keel managed workflow-cancel --workflow UUID --graph-version N --reason TEXT --reconcile-merged-target UUID`。只读核实原 PR、分支、head 和合并提交，并在当前图上核对每笔成功动作；仍有未知发送/待执行动作、其他 PR、对象不符或远端不可达，均不结案。成功仅表示 **CANCELLED / 结束本地跟踪**，不是通过 CI，不补签归档、不撤回远端合并，重复操作不会重复发送外部动作。常规取消守卫不变。

父流程正常完成交还自己的 Issue 占用。已归档子项保留原所有权，扫描仍识别历史工作流，不会把完成单重新派发。旧版本若残留终态父占用，只在下次明确登记同一原单时在原锁内交接，不做全表回填。`service-status.queues` 保留全部历史状态；是否需处理看 `pending`、`recovery` 和 `dead_letter`。终态旧单的 FAILED/BLOCKED 回执不代表当前故障，远端结果不确定的动作仍须对账。历史检查目标与观测是验收证据，并非待删垃圾；检查工人只领取当前仍需检查工单的目标。

## 保留边界

- JT-01 独立只读调查平行引擎及四表记忆摘要/试运行账本已按 [ADR-0022](./adr/0022-retire-ceremony-subsystems.md) 退役；所有研发与调查任务统一由 `managed_workflow` + `managed_ticket_task` 承载。
- `managed_issue_claim` 的 `ACTIVE` / `RELEASED` 表示 issue 所有权，不是执行完成态。
- service 角色健康与重启恢复边界见 [service-runtime](./spec/backend/service-runtime.md)。

`keel serve` 是当前唯一的常驻运行入口，`managed <workflow-*|ticket-*|policy-*|action-*|rule-promote>` 为控制与排障 CLI（`legacy-v01` 独立引擎与 `migrate-repo` 已移除，历史库表只作归档保留）。

## 规范状态转移表（C4 双向校验）

下列两张转移表与 [`src/control/managed/state-machine.ts`](../src/control/managed/state-machine.ts) 逐行双向同步，由 `pnpm run check:transitions` 强制门禁校验（C4）。

### Workflow 状态转移表（MW-001 ~ MW-040）

| ID | From | Trigger | To | Guard / 说明 |
|---|---|---|---|---|
| `MW-001` | `ROUTING` | `ClaimWorkflow` | `RUNNING` | 有效租约认领成功 |
| `MW-002` | `ROUTING` | `CommitPlan` | `READY` | route plan 校验通过并写入图 |
| `MW-003` | `READY` | `ClaimWorkflow` | `RUNNING` | 未耗尽 attempts 且持有租约 |
| `MW-004` | `RUNNING` | `CommitPlan` | `READY` | 规划提交完成，等待推进节点 |
| `MW-005` | `RUNNING` | `AggregateReady` | `READY` | 存在可运行或依赖满足的节点 |
| `MW-006` | `RUNNING` | `AggregateWaitingHuman` | `WAITING_HUMAN` | 无就绪节点且存在 WAITING_HUMAN 节点 |
| `MW-007` | `RUNNING` | `AggregateWaitingGateway` | `WAITING_GATEWAY` | 无就绪/等人节点且存在 WAITING_GATEWAY 节点 |
| `MW-008` | `RUNNING` | `AggregatePaused` | `PAUSED` | 存在失败或停滞阻塞节点 |
| `MW-009` | `RUNNING` | `AggregateDone` | `DONE` | 当前图全部节点均已 ARCHIVED |
| `MW-010` | `RUNNING` | `AggregateCancelled` | `CANCELLED` | 无活跃节点且剩余节点包含 CANCELLED |
| `MW-011` | `RUNNING` | `WorkflowFailed` | `FAILED` | 规划/预算耗尽或不可恢复协议错误 |
| `MW-012` | `WAITING_HUMAN` | `ResumeReady` | `READY` | 人工决议或恢复已落盘并解锁节点 |
| `MW-013` | `WAITING_GATEWAY` | `GatewaySettled` | `READY` | outbox/checks/merge 网关结果推动节点就绪 |
| `MW-014` | `PAUSED` | `WorkflowRetry` | `READY` | 显式 workflow-retry 解锁失败节点或重试 archive |
| `MW-015` | `PAUSED` | `WorkflowReplan` | `ROUTING` | 尚未物化节点且允许重置规划 |
| `MW-016` | `ROUTING` | `WorkflowCancel` | `CANCELLED` | 静止边界校验通过且 graph_version 匹配 |
| `MW-017` | `READY` | `WorkflowCancel` | `CANCELLED` | 静止边界校验通过且 graph_version 匹配 |
| `MW-018` | `WAITING_HUMAN` | `WorkflowCancel` | `CANCELLED` | 静止边界校验通过且 graph_version 匹配 |
| `MW-019` | `WAITING_GATEWAY` | `WorkflowCancel` | `CANCELLED` | 静止边界校验通过且 graph_version 匹配 |
| `MW-020` | `PAUSED` | `WorkflowCancel` | `CANCELLED` | 静止边界校验通过且 graph_version 匹配 |
| `MW-021` | `WAITING_HUMAN` | `ClaimWorkflow` | `RUNNING` | 节点状态更新后由协调认领触发同步 |
| `MW-022` | `WAITING_GATEWAY` | `ClaimWorkflow` | `RUNNING` | 网关结果落盘后由协调认领触发同步 |
| `MW-023` | `PAUSED` | `ClaimWorkflow` | `RUNNING` | 子任务恢复或检查重跑后触发同步认领 |
| `MW-024` | `ROUTING` | `WorkflowFailed` | `FAILED` | 规划尝试预算耗尽且无已归档进度 |
| `MW-025` | `ROUTING` | `AggregatePaused` | `PAUSED` | 规划尝试预算耗尽且保留已归档进度 |
| `MW-026` | `READY` | `WorkflowFailed` | `FAILED` | 认领前确认 attempts 耗尽且无已归档进度 |
| `MW-027` | `READY` | `AggregatePaused` | `PAUSED` | 认领前确认 attempts 耗尽且保留已归档进度 |
| `MW-028` | `READY` | `AggregateWaitingHuman` | `WAITING_HUMAN` | CI 返工超限等子事件升级人工确认 |
| `MW-029` | `PAUSED` | `AggregateWaitingHuman` | `WAITING_HUMAN` | CI 返工超限等子事件升级人工确认 |
| `MW-030` | `WAITING_GATEWAY` | `AggregateWaitingHuman` | `WAITING_HUMAN` | CI 返工超限等子事件升级人工确认 |
| `MW-031` | `WAITING_HUMAN` | `AggregateWaitingGateway` | `WAITING_GATEWAY` | PR 人工批准入队 merge_pr 网关执行 |
| `MW-032` | `READY` | `AggregateWaitingGateway` | `WAITING_GATEWAY` | PR 批准入队 merge_pr 网关执行 |
| `MW-033` | `PAUSED` | `AggregateWaitingGateway` | `WAITING_GATEWAY` | PR 批准入队 merge_pr 网关执行 |
| `MW-034` | `RUNNING` | `RoutingBackoff` | `ROUTING` | ROUTING 规划暂时不可用按退避回退重排 |
| `MW-035` | `PAUSED` | `SupervisorWorkflowFailed` | `FAILED` | 自治监督确认工作流规划或系统级故障不可恢复并安全终结 |
| `MW-036` | `READY` | `ExternalMergeSettled` | `DONE` | 只读对账确认全部节点绑定的远端 PR 已在外部合入默认分支，工作流按外部合并收口 |
| `MW-037` | `WAITING_HUMAN` | `ExternalMergeSettled` | `DONE` | 只读对账确认全部节点绑定的远端 PR 已在外部合入默认分支，工作流按外部合并收口 |
| `MW-038` | `WAITING_GATEWAY` | `ExternalMergeSettled` | `DONE` | 只读对账确认全部节点绑定的远端 PR 已在外部合入默认分支，工作流按外部合并收口 |
| `MW-039` | `PAUSED` | `ExternalMergeSettled` | `DONE` | 只读对账确认全部节点绑定的远端 PR 已在外部合入默认分支，工作流按外部合并收口 |
| `MW-040` | `PR_READY` | `ExternalMergeSettled` | `DONE` | 只读对账确认全部节点绑定的远端 PR 已在外部合入默认分支，工作流按外部合并收口 |

### Ticket 状态转移表（MT-001 ~ MT-088）

| ID | From | Trigger | To | Guard / 说明 |
|---|---|---|---|---|
| `MT-001` | `READY` | `ClaimStage` | `RUNNING` | 持有阶段租约与 control_generation |
| `MT-002` | `RUNNING` | `AdvanceStage` | `READY` | 阶段通过或自动返工回到可认领态 |
| `MT-003` | `RUNNING` | `NeedDecision` | `WAITING_HUMAN` | 创建版本化 DecisionRequest 等待裁决 |
| `MT-004` | `RUNNING` | `QueueAction` | `WAITING_GATEWAY` | land 产出的受控外部动作已入 outbox |
| `MT-005` | `RUNNING` | `CompleteBranch` | `DONE` | completion_target=branch_ready 且 land 完成 |
| `MT-006` | `RUNNING` | `PauseTicket` | `PAUSED` | 人工暂停或可重试外部/协议错误 |
| `MT-007` | `RUNNING` | `FailTicket` | `FAILED` | 重试耗尽或不可恢复失败 |
| `MT-008` | `WAITING_HUMAN` | `DecisionAccepted` | `READY` | 天问委托接纳或人工答复恢复执行 |
| `MT-009` | `WAITING_HUMAN` | `PrDecisionApprove` | `MERGING` | PR 人工批准且绑定准确 head_sha 入队 merge_pr |
| `MT-010` | `WAITING_HUMAN` | `CancelTicket` | `CANCELLED` | 人工取消、must-stop 停止或 PR 拒收 |
| `MT-011` | `WAITING_GATEWAY` | `PushAndPrSucceeded` | `PR_OPENED` | outbox 受控 push_and_pr 成功 |
| `MT-012` | `WAITING_GATEWAY` | `GatewayBlockedOrFailed` | `PAUSED` | permit 阻断、执行失败或失联转 UNCERTAIN |
| `MT-013` | `PR_OPENED` | `StartCheckPoll` | `CHECKING` | check gateway 认领并开始观测 required checks |
| `MT-014` | `CHECKING` | `ChecksPassed` | `PR_READY` | 准确 head_sha 全部 required checks 显式 success |
| `MT-015` | `CHECKING` | `ChecksFailed` | `PR_CHECKS_FAILED` | required checks 出现失败或观测超时 |
| `MT-016` | `PR_CHECKS_FAILED` | `AutoRework` | `READY` | 返工预算内回 execute 修复 |
| `MT-017` | `PR_CHECKS_FAILED` | `NeedHuman` | `WAITING_HUMAN` | 返工预算耗尽或需人工确认 |
| `MT-018` | `PR_READY` | `QueueAutoMerge` | `MERGING` | completion_target=merged 且未命中红线/加审门禁 |
| `MT-019` | `PR_READY` | `DowngradeToHuman` | `WAITING_HUMAN` | 命中红线、缺加审证据或超过合并文件阈值 |
| `MT-020` | `PR_READY` | `PrReviewRework` | `READY` | 收到 review:v1 changes 或维护者补充回拨 execute |
| `MT-021` | `MERGING` | `MergePrSucceeded` | `MERGED` | 远端 merge_pr 确认 merged=true |
| `MT-022` | `MERGING` | `MergePrBlockedOrUncertain` | `PAUSED` | 合并冲突、分支落后或失联等待对账 |
| `MT-023` | `MERGING` | `MergeNeedsHuman` | `WAITING_HUMAN` | 合并门禁实时复核降级人工 |
| `MT-024` | `PAUSED` | `ResumeTicket` | `READY` | 人工 resume 或工作流重试恢复执行 |
| `MT-025` | `PAUSED` | `ReconcilePrOpened` | `PR_OPENED` | UNCERTAIN push_and_pr 回查确认远端已开 PR |
| `MT-026` | `PAUSED` | `ReconcileMerged` | `MERGED` | UNCERTAIN merge_pr 回查确认远端已合并 |
| `MT-027` | `PAUSED` | `CancelTicket` | `CANCELLED` | 显式取消并释放租约与 permit |
| `MT-028` | `READY` | `CancelTicket` | `CANCELLED` | 显式取消或所属工作流取消 |
| `MT-029` | `PR_OPENED` | `CancelTicket` | `CANCELLED` | 所属工作流取消或显式关闭 |
| `MT-030` | `PR_READY` | `CancelTicket` | `CANCELLED` | 人工 reject 关 PR 或工作流取消 |
| `MT-031` | `PR_CHECKS_FAILED` | `ManualReobserve` | `CHECKING` | 人工批准重新观测同一提交 required checks |
| `MT-032` | `MERGED` | `ArchiveMerged` | `DONE` | completion_target=merged 节点归档收口 |
| `MT-033` | `READY` | `FailTicket` | `FAILED` | 认领前确认 attempts 耗尽且无重试预算 |
| `MT-034` | `READY` | `PauseTicket` | `PAUSED` | 人工暂停尚未认领的任务 |
| `MT-035` | `WAITING_HUMAN` | `PauseTicket` | `PAUSED` | 人工暂停等待人工决策的任务 |
| `MT-036` | `PR_OPENED` | `PauseTicket` | `PAUSED` | 人工暂停已开 PR 待检任务 |
| `MT-037` | `CHECKING` | `PauseTicket` | `PAUSED` | 人工暂停 checks 观测中的任务 |
| `MT-038` | `PR_READY` | `PauseTicket` | `PAUSED` | 人工暂停已就绪待合并的任务 |
| `MT-039` | `PR_CHECKS_FAILED` | `PauseTicket` | `PAUSED` | 人工暂停 checks 失败待恢复的任务 |
| `MT-040` | `RUNNING` | `CancelTicket` | `CANCELLED` | 停止无活跃阶段与外部动作的执行中任务 |
| `MT-041` | `WAITING_GATEWAY` | `CancelTicket` | `CANCELLED` | 所属工作流或人工取消静止边界网关任务 |
| `MT-042` | `CHECKING` | `CancelTicket` | `CANCELLED` | 所属工作流或人工取消 checks 观测中任务 |
| `MT-043` | `PR_CHECKS_FAILED` | `CancelTicket` | `CANCELLED` | 所属工作流或人工取消 checks 失败任务 |
| `MT-044` | `MERGING` | `CancelTicket` | `CANCELLED` | 所属工作流或人工取消静止边界合并中任务 |
| `MT-045` | `PAUSED` | `ReconcileRetryGateway` | `WAITING_GATEWAY` | UNCERTAIN push_and_pr 对账后重新入队执行 |
| `MT-046` | `PAUSED` | `ReconcileRetryMerge` | `MERGING` | UNCERTAIN merge_pr 对账后重新入队执行 |
| `MT-047` | `WAITING_GATEWAY` | `MergePrSucceeded` | `MERGED` | 外部合并动作在网关态直接结算成功 |
| `MT-048` | `CHECKING` | `PrReviewRework` | `READY` | checks 观测期间收到 review 意见或补充回拨 execute |
| `MT-049` | `CHECKING` | `NeedHuman` | `WAITING_HUMAN` | checks 观测期间返工超限升级人工裁决 |
| `MT-050` | `PR_OPENED` | `PrReviewRework` | `READY` | PR 已开期间收到维护者补充回拨 execute |
| `MT-051` | `PR_OPENED` | `NeedHuman` | `WAITING_HUMAN` | PR 已开期间维护者补充超限升级人工裁决 |
| `MT-052` | `WAITING_GATEWAY` | `DecisionOverride` | `READY` | 人工覆盖非终态决策恢复任务执行 |
| `MT-053` | `MERGING` | `DecisionOverride` | `READY` | 人工覆盖合并态决策恢复任务执行 |
| `MT-054` | `WAITING_GATEWAY` | `HeadDriftReverify` | `READY` | 远端分支头安全变更，失效旧证据并重跑验证门禁 |
| `MT-055` | `WAITING_GATEWAY` | `HeadDriftNeedsHuman` | `WAITING_HUMAN` | 远端分支头变更越权或超限，保留现场升级人工 |
| `MT-056` | `PR_READY` | `HeadDriftReverify` | `READY` | PR 分支头或基线安全变更，失效旧证据并重跑验证门禁 |
| `MT-057` | `MERGING` | `BranchSyncOrDriftReverify` | `READY` | 合并前分支落后或分支头安全变更，退回重验或解冲突 |
| `MT-058` | `PAUSED` | `HeadDriftNeedsHuman` | `WAITING_HUMAN` | 暂停态对账发现分支头变更越权或超限，升级人工 |
| `MT-059` | `PR_CHECKS_FAILED` | `AutoReobserve` | `CHECKING` | 检查未触发、观测超时或首轮偶发基础设施失败在授权与现场有效时自动重观测一次 |
| `MT-060` | `PAUSED` | `SupervisorNeedDecision` | `WAITING_HUMAN` | 自治监督识别停滞并创建去重诊断决策或升级人工 |
| `MT-061` | `PAUSED` | `SupervisorFailTicket` | `FAILED` | 自治监督确认不可恢复故障并安全终结任务 |
| `MT-062` | `WAITING_HUMAN` | `SupervisorFailTicket` | `FAILED` | 自治监督确认不可恢复故障并从待决状态安全终结任务 |
| `MT-063` | `WAITING_HUMAN` | `SupervisorReobserve` | `CHECKING` | 自治监督授权对绑定开放 PR 重新观测 required checks |
| `MT-064` | `WAITING_HUMAN` | `PolicyReevalRequeueMerge` | `PR_READY` | 策略或事实变化后重新评估原降级合并请求，释放旧待决请求并回到 PR_READY 重走自动合并门禁 |
| `MT-065` | `RUNNING` | `CompleteElevatedReview` | `PR_READY` | 补跑加审通过且当前提交已有匹配 head_sha 与 diff_digest 的 READY check 及 land 证据，直接回到 PR_READY 评估合并 |
| `MT-066` | `MERGING` | `RequeueLostMergeSlot` | `PR_READY` | 合并队列槽位租约已过期转移给其他任务；不扣减预算，保留已有评审与人工批准证据安全回队 |
| `MT-067` | `PAUSED` | `ReconcilePrReady` | `PR_READY` | 暂态远端读取或门禁恢复且当前提交 READY 检查与授权绑定仍有效，恢复 PR_READY 重走合并门禁 |
| `MT-068` | `MERGING` | `MergeQueueEvictedRequeue` | `PR_READY` | 原生合并队列组移出但本 PR head_sha 未变、检查与授权仍有效，不重写代码直接回 PR_READY 重新评估入队 |
| `MT-069` | `MERGING` | `MergeQueueChecksFailed` | `PR_CHECKS_FAILED` | 原生合并队列或 merge_group 检查失败/缺失触发器，转入 PR_CHECKS_FAILED 进入受控返工 |
| `MT-070` | `WAITING_HUMAN` | `HeadDriftReverify` | `READY` | 高自治下等待人工期间远端分支头安全变更，取消陈旧决策并失效旧证据后重跑验证门禁 |
| `MT-071` | `WAITING_HUMAN` | `ReconcileExternalMerge` | `PR_READY` | pr_ready 目标下等待人工期间观测到远端 PR 已合并且本地必检与阶段证据完整匹配，交归档完成收口 |
| `MT-072` | `WAITING_HUMAN` | `ReconcileExternalMerge` | `MERGED` | merged 目标下等待人工期间观测到远端 PR 已合并且存在精确匹配的已成功受控 merge_pr 回执，交归档完成收口 |
| `MT-073` | `READY` | `ExternalMergeSettled` | `DONE` | 只读对账确认绑定 PR 已在外部合入仓库默认分支，旁路预算耗尽直接收口并落审计事件 |
| `MT-074` | `RUNNING` | `ExternalMergeSettled` | `DONE` | 只读对账确认绑定 PR 已在外部合入仓库默认分支，旁路预算耗尽直接收口并落审计事件 |
| `MT-075` | `WAITING_HUMAN` | `ExternalMergeSettled` | `DONE` | 只读对账确认绑定 PR 已在外部合入仓库默认分支，旁路预算耗尽直接收口并落审计事件 |
| `MT-076` | `WAITING_GATEWAY` | `ExternalMergeSettled` | `DONE` | 只读对账确认绑定 PR 已在外部合入仓库默认分支，旁路预算耗尽直接收口并落审计事件 |
| `MT-077` | `PAUSED` | `ExternalMergeSettled` | `DONE` | 只读对账确认绑定 PR 已在外部合入仓库默认分支，旁路预算耗尽直接收口并落审计事件 |
| `MT-078` | `PR_OPENED` | `ExternalMergeSettled` | `DONE` | 只读对账确认绑定 PR 已在外部合入仓库默认分支，旁路预算耗尽直接收口并落审计事件 |
| `MT-079` | `CHECKING` | `ExternalMergeSettled` | `DONE` | 只读对账确认绑定 PR 已在外部合入仓库默认分支，旁路预算耗尽直接收口并落审计事件 |
| `MT-080` | `PR_READY` | `ExternalMergeSettled` | `DONE` | 只读对账确认绑定 PR 已在外部合入仓库默认分支，旁路预算耗尽直接收口并落审计事件 |
| `MT-081` | `PR_CHECKS_FAILED` | `ExternalMergeSettled` | `DONE` | 只读对账确认绑定 PR 已在外部合入仓库默认分支，旁路预算耗尽直接收口并落审计事件 |
| `MT-082` | `MERGING` | `ExternalMergeSettled` | `DONE` | 只读对账确认绑定 PR 已在外部合入仓库默认分支，旁路预算耗尽直接收口并落审计事件 |
| `MT-083` | `PAUSED` | `SupervisorReobserve` | `CHECKING` | 人工接管或自治监督授权对暂停任务绑定的开放 PR 重新观测 required checks |
| `MT-084` | `PR_CHECKS_FAILED` | `ChecksPassed` | `PR_READY` | 只读复核确认同一提交 required checks 已全部显式 success 且绑定与证据有效 |
| `MT-085` | `RUNNING` | `ChecksPassed` | `PR_READY` | CI 返工阶段确认同一提交远端 required checks 已全部显式 success，恢复交付证据直达 PR_READY |
| `MT-086` | `RUNNING` | `AutoReobserve` | `CHECKING` | CI 返工阶段探测到同一提交远端 required checks 仍在运行，恢复交付证据转回 CHECKING |
| `MT-087` | `READY` | `ManualReobserve` | `CHECKING` | 干净同提交 CI 返工态显式重观测或恢复探测确认远端检查运行中，恢复交付证据转回 CHECKING |
| `MT-088` | `READY` | `ReconcilePrReady` | `PR_READY` | 干净同提交 CI 返工态只读探测确认远端 required checks 已全部通过，恢复交付证据直达 PR_READY |

## 验证范围

`pnpm run check` 的 C3/C4 强制校验 `src/control/managed/state-machine.ts` 的纯度以及与本页状态集合、Workflow（`MW-001`..`MW-040`）和 Ticket（`MT-001`..`MT-088`）转移表的双向一致；managed 的具体持久化和 Git/Harness 行为由真实 DB/Git 的 runtime、decision、action、check 与 memory 测试验证。

2026-12 清理基准：详见 [ADR-0020](./adr/0020-remove-legacy-v01-and-linux-sandbox.md)（历史方案与迁移过程文档已归档于 Git annotated tag `archive/legacy-v01-final`）。
