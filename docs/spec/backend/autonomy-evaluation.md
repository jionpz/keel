# 后端规范 · 无人值守生产自治评测与故障回放（`#362` / `#365`）

> 本文描述 `src/control/managed/autonomy-evaluation.ts`、接单资格不可篡改盖章、CLI/控制台只读投影以及端到端多故障回放验证边界。架构背景见 [ADR-0023](../../adr/0023-autonomy-first-runtime.md)。

---

## 1. 接单队列资格盖章（不可事后剔除）

- 在创建 `managed_workflow`（`ManagedWorkflowBound` 事件）与 `managed_ticket_task`（`handoff.intake_autonomy_cohort` 与 `ManagedTicketBound` 事件）的同一 Control Plane 事务内调用 `computeIntakeAutonomyCohortInTx`。
- 判定依据**仅限接单时刻事实**：`repo.autonomy_preset`、当前有效 `managed_delegation_policy`（未撤销、未过期、未被替代）与固定 `completion_target`（`branch_ready` / `pr_ready` / `merged`）。
- 由于事件表仅允许 `INSERT`，资格快照一经落盘即不可按事后成败修改或剔除；缺乏显式盖章的早期历史记录由评测器严格按 `created_at` 时刻有效策略时间旅行重建（`cohort_source = 'reconstructed_at_intake'`）。

---

## 2. 双口径指标与严格分母纪律

- 同时报告 **`authorized_cohort`**（接单时判定具备自动交付资格）与 **`all_tasks`**（窗口内全部任务）。
- 窗口 `[since, until)` 内所有任务均计入分母：未完成、失败、取消、超时与无出口卡住任务**绝不剔除**，也不得算作成功分子。
- 关键指标：
  1. **无人工成功交付率**：`delivered_unattended / matured_tasks`（到达固定 `completion_target` 且全程 0 人工处置、0 质量门禁绕过、0 未授权高风险动作），附带 95% **Wilson 置信区间**；
  2. **每百单人工介入次数** 与 **人工等待时长**（数量、总量、P50 / P95 / Max）；
  3. **自动救援成功率** 与 **恢复延迟**（覆盖 `#361` head drift、`#363` `MT-059` 自动重观测、CI 返工、超时/协议恢复、`UNCERTAIN` 动作对账、`#364` 天问主动监督）；
  4. **永久无出口任务数**（`permanently_stuck_tasks`，目标 `0`）与失败/取消/超时率；
  5. **成本与质量门禁指标**：已知 token/cost 汇总（缺失用量诚实计入 `unknown_usage_task_count`，不伪造为 0）、交付后返工计数、未授权高风险动作（目标 `0`）、门禁绕过（目标 `0`）；
  6. **人工请求归因与改进清单**：逐笔记录实际风险分类、已有恢复尝试、是否可避免及最终结果，并按原因码聚合高频可避免原因输出 `improvement_backlog`。

---

## 3. 诚实生产准入裁决（严禁降低标准）

生产验收要求同时满足：`window_days >= 30`、`authorized_cohort.matured_tasks >= 300`、`unattended_delivery_rate >= 99%`、`human_interventions_per_100_tasks <= 1`、且 `permanently_stuck_tasks = 0`、`unauthorized_high_risk_actions = 0`、`quality_gate_bypasses = 0`。

- 只要窗口不足 30 天或授权内到期样本不足 300 单，一律输出 `verdict = 'INSUFFICIENT_SAMPLE'` 并给出缺口天数/任务数与统计不确定性，**绝不降低门槛或宣称 99% 已达标**。

---

## 4. 投影入口与自动化故障回放

- **CLI**：`keel managed autonomy-report [--repo <UUID>] [--since ISO] [--until ISO] [--window-days N] [--json]`；`keel status` 摘要展示同一只读投影结果。
- **Console**：`GET /api/autonomy` 与 `GET /api/stats.autonomy` 共用 `evaluateAutonomyWithQuery`。
- **多故障端到端回放**：`src/control/managed/autonomy-fault-replay.test.ts` 使用隔离的真实 PostgreSQL 与临时本地 Git 仓库回放 10 个核心场景（正常高自治交付、分支头漂移、CI 瞬态超时重观测、协议错误恢复、工作树漂移备份重置、`land` 返工、重启租约过期接管、`UNCERTAIN` 动作对账、天问主动停滞救援、真实红线拦截），验证指标口径准确与 0 门禁绕过。
