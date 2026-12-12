# 后端规范 · 停机与拦截规则全量台账（`#500` / `#497`）

> 代码事实源：[`src/control/managed/stop-rule-catalog.ts`](../../../src/control/managed/stop-rule-catalog.ts)（`STOP_RULE_CATALOG`）与 [`stop-rule-catalog.test.ts`](../../../src/control/managed/stop-rule-catalog.test.ts)。本页只汇总来源、跨层相互遮挡与各执行票归属，不新增运行时状态机或第二套策略引擎。

## 1. 规则清查方法

1. **双向追踪**：正向沿 `ingress → planning → budget → execution → tianwen → escalation → scope_and_parallel → remote_ci_and_review → merge_and_redline → archive_and_liveness` 盘点；逆向从 `PAUSED`、`WAITING_HUMAN`、`FAILED`、SQL `WHERE` 漏选、数据库 `CHECK` 约束、JSON Schema 与只读展示投影反查。
2. **合并多端消费者**：同一规则的 TS 锁内判断、SQL 扫描过滤与数据库约束归入同一 `SR-*` 条目（例如 `SR-002` 同时包含 `escalation-policy.ts`、`supervisor-scanner.ts` 与 `supervisor-human-reeval.ts`），在 `#502`–`#514` 成对验证相互遮挡。
3. **剔除只读展示假阳性**：`projectManagedTicketLifecycle`（`SR-017`）仅负责只读展示映射，不拦截调度器或天问唤醒。

## 2. 全量规则归属表

| 规则 ID | 层级 | 核心消费者 | 当前状态 | 归属步骤 | 处置方向 |
|---|---|---|---|---|---|
| `SR-001` | `execution` | `ticket-rework.ts`、`ticket-runtime.ts` | `proven_in_498` | `#498` | 删除高自治核验前置上限 `3` |
| `SR-002` | `escalation` | `escalation-policy.ts`、`supervisor-scanner.ts`、`supervisor-human-reeval.ts` | `proven_in_498` | `#498` | 取消高自治复查上限 `10`，保留指纹去重与人工裁决保护 |
| `SR-003` | `execution` | `ticket-autonomous-cycle.ts`、`ticket-context.ts` | `proven_in_498` | `#498` | 协议 2.0 新评审意见允许在额度内继续返工 |
| `SR-004` | `planning` | `route-protocol.ts` | `proven_in_498` | `#498` | 删除前序约束已蕴含的两项冗余校验 |
| `SR-005` | `scope_and_parallel` | `ticket-stage-gates.ts`、`ticket-scope.ts`、`ticket-rework.ts`、`head-drift.ts` | `assigned_to_step` | `#502` | 区分所有者授权与规划提示；保留显式窄授权、保护路径与 symlink 边界 |
| `SR-006` | `escalation` | `tianwen-supervisor.ts`、`supervisor-actions.ts`、`owner-decision-card.ts`、`decisionGate.ts` | `assigned_to_step` | `#503` | 阻止 14 项内部选项进 owner 界面，移除首项默认兜底 |
| `SR-007` | `scope_and_parallel` | `ticket-scope.ts`、`action-merge-store.ts`、`merge-controller.ts` | `assigned_to_step` | `#504` | 移除静态重叠升级；强制基线祖先新鲜度重验与按前移放行同步 |
| `SR-008` | `budget` | `decision-store.ts`、`decision-acceptor.ts`、`ticket-store.ts`、`0013` 迁移 | `assigned_to_step` | `#505` | 统一根工作流账本与派发前预留，解耦内部切片与显式上限 |
| `SR-009` | `tianwen` | `tianwen-failover-policy.ts`、`infra-backoff.ts`、`tianwen-supervisor.ts`、`supervisor-scanner.ts` | `assigned_to_step` | `#506` | 取消 `$0.50` / 4 次 / 3 次隔离与第 7 次退避断崖，遵循 `Retry-After` |
| `SR-010` | `remote_ci_and_review` | `ticket-resume.ts`、`check-rework.ts`、`pr-review-poller.ts`、`head-drift.ts` | `assigned_to_step` | `#507` | 按实质进展推进 verify / CI / review / drift 多轮恢复 |
| `SR-011` | `planning` | `route-protocol.ts`、`workflow-runtime.ts`、`0018` 迁移 | `assigned_to_step` | `#508` | 协商 `autonomous_v1` 新包，解除 `min/max_tickets`、6000 字符与尺寸限制 |
| `SR-012` | `merge_and_redline` | `redline-policy.ts`、`autonomy-policy.ts`、`action-gateway.ts` | `assigned_to_step` | `#509` | 消融默认数量代理，确定性规范化交付元数据 |
| `SR-013` | `archive_and_liveness` | `workflow-runtime.ts`、`managed-ingress.ts`、`workflow-archive.ts` | `assigned_to_step` | `#510` / `#511` | 取消 15 项 / 2000 / 16000 截断，按组合结果逐项验收并补做漏项 |
| `SR-014` | `archive_and_liveness` | `workflow-archive.ts`、`workflow-store.ts`、`action-gateway.ts`、`poller.ts` | `assigned_to_step` | `#512` | 修复 `PR_READY` 漏汇总、规划期孤儿、失联重推与轮询截断 |
| `SR-015` | `execution` | `turn-observation.ts`、`systemic-healing-policy.ts`、`supervisor-scanner.ts` | `pending_step_16` | `#514` | 步骤 16 复核切片防空转与 `SYSTEMIC_ISOLATED` 双端消融 |
| `SR-016` | `merge_and_redline` | `ticket-gates.ts`、`budget-evidence.ts`、`action-authorization.ts` | `pending_step_16` | `#514` | 保留三条硬底线，步骤 16 补删减负例 |
| `SR-017` | `display_projection` | `state-machine.ts`、`inspect-work.ts` | `display_only_excluded` | — | 只读展示投影映射，剔除假阳性 |
