# 后端规范 · 停机与拦截规则全量台账（`#500` / `#497` / `#514`）

> 代码事实源：[`src/control/managed/stop-rule-catalog.ts`](../../../src/control/managed/stop-rule-catalog.ts)（`STOP_RULE_CATALOG`、`reconcileStopRuleCatalog`）与 [`stop-rule-catalog.test.ts`](../../../src/control/managed/stop-rule-catalog.test.ts)。本页只汇总来源、跨层相互遮挡、对账账本与逐项消融结案结论，不新增运行时状态机或第二套策略引擎。

## 1. 规则清查方法

1. **双向追踪**：正向沿 `ingress → planning → budget → execution → tianwen → escalation → scope_and_parallel → remote_ci_and_review → merge_and_redline → archive_and_liveness` 盘点；逆向从 `PAUSED`、`WAITING_HUMAN`、`FAILED`、SQL `WHERE` 漏选、数据库 `CHECK` 约束、JSON Schema 与只读展示投影反查。
2. **合并多端消费者**：同一规则的 TS 锁内判断、SQL 扫描过滤与数据库约束归入同一 `SR-*` 条目，成对验证 SQL 与锁内 TS 策略相互遮挡，杜绝“放开一侧仍被另一侧卡死”或“撤掉一侧引发空转”。
3. **剔除只读展示假阳性**：`projectManagedTicketLifecycle`（`SR-017`）仅负责只读展示映射，不拦截调度器或天问唤醒。

## 2. 候选规则对账账本（`#514` 已结案，`undecidedCount = 0`）

- **原始跨层消费触点数**：`54`（17 条规范条目对应的全部 `ts_guard` / `sql_filter` / `db_constraint` / `ui_projection` 消费点）
- **归并多端重复消费点数**：`37`（`54 - 17`）
- **规范条目总数**：`17`（`SR-001`–`SR-017`）
- **只读展示排除数**：`1`（`SR-017`）
- **真实停机/拦截规则数**：`16`（`SR-001`–`SR-016`）
- **已决总数**：`16`
  - **删除（`delete`）**：`5` 条（`SR-001`、`SR-004`、`SR-006`、`SR-012`、`SR-014`）
  - **降级 / 切片 / 退避（`downgrade_to_slice_or_backoff`）**：`9` 条（`SR-002`、`SR-003`、`SR-005`、`SR-007`、`SR-008`、`SR-009`、`SR-010`、`SR-011`、`SR-015`）
  - **保留硬底线（`keep_hard_invariant`）**：`2` 条（`SR-013`、`SR-016`）
- **未决数**：`0`

## 3. 全量规则结案与逐项消融汇总表

| 规则 ID | 层级 | 核心消费者 | 当前状态 | 关联步骤 | 最终处置 | 交付 / 误问 / 成本 / 延迟 / 违规消融摘要 |
|---|---|---|---|---|---|---|
| `SR-001` | `execution` | `ticket-rework.ts`、`ticket-runtime.ts` | `proven_in_498` | `#498` | `delete` | `+100%` 干净回执交付；`-1` 误问；减 1 轮重跑；`0` 违规 |
| `SR-002` | `escalation` | `escalation-policy.ts`、`supervisor-scanner.ts`、`supervisor-human-reeval.ts` | `proven_in_498` | `#498` | `downgrade_to_slice_or_backoff` | 新事实/策略纪元解除 SQL+TS 双端遮挡交付；同指纹 0 调用；`0` 违规 |
| `SR-003` | `execution` | `ticket-autonomous-cycle.ts`、`ticket-context.ts` | `proven_in_498` | `#498` | `downgrade_to_slice_or_backoff` | 新 review finding 超过 3 轮仍收敛交付；同 finding 停转；`0` 违规 |
| `SR-004` | `planning` | `route-protocol.ts` | `proven_in_498` | `#498` | `delete` | 4,196 图等价验证；消除冗余校验；`0` 违规 |
| `SR-005` | `scope_and_parallel` | `ticket-stage-gates.ts`、`ticket-scope.ts`、`ticket-rework.ts`、`head-drift.ts` | `verified_in_step` | `#502` | `downgrade_to_slice_or_backoff` | 全仓跨目录 `+100%` 交付；`-1` 伪扩圈误问；窄授权/红线仍拦；`0` 违规 |
| `SR-006` | `escalation` | `tianwen-supervisor.ts`、`supervisor-actions.ts`、`owner-decision-card.ts`、`decisionGate.ts` | `verified_in_step` | `#503` | `delete` | `-100%` 14 项内部选项泄漏；技术故障天问自决交付；`0` 违规 |
| `SR-007` | `scope_and_parallel` | `ticket-scope.ts`、`action-merge-store.ts`、`merge-controller.ts` | `verified_in_step` | `#504` | `downgrade_to_slice_or_backoff` | 10 并发工作流 `10/10` 交付；`-100%` 并行伪冲突误问；`0` 违规 |
| `SR-008` | `budget` | `decision-store.ts`、`decision-acceptor.ts`、`ticket-store.ts`、`0013` 迁移 | `verified_in_step` | `#505` | `downgrade_to_slice_or_backoff` | 长任务突破 30/100 内部切片继续推进；显式根预算 0 超支；`0` 违规 |
| `SR-009` | `tianwen` | `tianwen-failover-policy.ts`、`infra-backoff.ts`、`tianwen-supervisor.ts`、`supervisor-scanner.ts` | `verified_in_step` | `#506` | `downgrade_to_slice_or_backoff` | 突破 `$0.50`/4 次/3 次/第 7 次断崖；遵守 `Retry-After`；`0` 违规 |
| `SR-010` | `remote_ci_and_review` | `ticket-resume.ts`、`check-rework.ts`、`pr-review-poller.ts`、`head-drift.ts` | `verified_in_step` | `#507` | `downgrade_to_slice_or_backoff` | 有实质进展的多轮返工/CI/review/drift 全交付；同错空转拦；`0` 违规 |
| `SR-011` | `planning` | `route-protocol.ts`、`workflow-runtime.ts`、`0018` 迁移 | `verified_in_step` | `#508` | `downgrade_to_slice_or_backoff` | `autonomous_v1` 解除 6000 字符与 `XS/S/M` 硬顶；DAG 不变量保留；`0` 违规 |
| `SR-012` | `merge_and_redline` | `redline-policy.ts`、`autonomy-policy.ts`、`action-gateway.ts` | `verified_in_step` | `#509` | `delete` | `31+` 普通文件与可规范化提交标题免人工自动交付；保护路径仍拦；`0` 违规 |
| `SR-013` | `archive_and_liveness` | `workflow-runtime.ts`、`managed-ingress.ts`、`workflow-archive.ts` | `verified_in_step` | `#510` | `keep_hard_invariant` | 解除 15 项/2000 字符截断并强制组合结果验收；漏项反例禁 DONE；`0` 违规 |
| `SR-014` | `archive_and_liveness` | `workflow-archive.ts`、`workflow-store.ts`、`action-gateway.ts`、`poller.ts` | `verified_in_step` | `#512` | `delete` | 清零 `PR_READY` 漏汇总、规划期孤儿与失联重推；`PAUSED_BY_USER` 不误醒；`0` 违规 |
| `SR-015` | `execution` | `turn-observation.ts`、`systemic-healing-policy.ts`、`supervisor-scanner.ts`、`tianwen-supervisor.ts`、`ticket-tianwen.ts` | `verified_in_step` | `#514` | `downgrade_to_slice_or_backoff` | 12 轮无编辑只读死循环交接免 60+ 轮空烧；`failover.isolated_at` / `SYSTEMIC_ISOLATED` 与 `ticket-tianwen` R1→R2 新纪元双端协同恢复；`0` 违规 |
| `SR-016` | `merge_and_redline` | `ticket-gates.ts`、`budget-evidence.ts`、`action-authorization.ts` | `verified_in_step` | `#514` | `keep_hard_invariant` | ADR-0026 三条硬底线反事实删减反例证实：删减必致越权写入/超预算/撤后执行；保留 `0` 违规 |
| `SR-017` | `display_projection` | `state-machine.ts`、`inspect-work.ts` | `display_only_excluded` | — | `display_projection` | 只读展示投影映射，从真实停机台账剔除假阳性 |

## 4. `#514` 双端相互遮挡与三条硬底线关键发现

1. **`supervision.failover.isolated_at` 与 `SYSTEMIC_ISOLATED:%` 的 SQL/TS 双端遮挡**：
   - `supervisor-scanner.ts` SQL 过滤与 `tianwen-supervisor.ts` 锁内校验曾同时无条件跳过非终态 `PAUSED + isolated_at / SYSTEMIC_ISOLATED`，导致修复版本、工作区 Git 能力或委托策略后任务仍永久死等；放开任意单侧仍会被另一侧完全遮挡。
   - 现统一以 `reeval_epoch_tag`（绑定 `isolated_sql_epoch_tag` / `systemic_isolated.sql_epoch_tag`）驱动双端协同放行：同纪元 `0` 唤醒、`0` 模型空转；配置/策略/运行版本变化后单轮恢复至 `READY/DONE`（同时清理 `failover` / `systemic_isolated` 并同步工作流节点）。
2. **`ticket-tianwen` 跨请求 `tianwen_failover.isolated_at` 遮挡**：
   - `handoff.tianwen_failover` 记录所属 `request_id` 与 `request_revision`；新建 `DecisionRequest` 时清理过期 `tianwen_failover`，且 `tickPendingTicketTianwen` 仅对同 `(r.id, r.revision)` 或未标请求的遗留记录生效，消除 R1 隔离遮挡同任务后续 `PROCESSING` 请求 R2 的无消费者死等。
3. **ADR-0026 三条硬底线（`SR-016`）**：
   - 通过独立隔离回放中的反事实删减对比证明：`must_stop` 门禁、所有者显式配置总预算上限、以及 `PAUSED_BY_USER` / 已撤销策略不可删减。
