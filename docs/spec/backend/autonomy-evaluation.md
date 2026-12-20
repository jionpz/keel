# 后端规范 · 自治运行指标与故障回放

> 本文描述轻量化只读指标模块 `src/control/managed/autonomy-metrics.ts` 与隔离 PostgreSQL 故障回放测试套件。历史认证流水线与三张合成认证台账表已通过 Contract 迁移 `059` 退役，原架构背景见 [ADR-0023](../../adr/0023-autonomy-first-runtime.md)。

---

## 1. 只读自治运行指标（`autonomy-metrics.ts`）

- **100% 只读权威事实表**：直接查询 `managed_ticket_task`、`managed_workflow`、`managed_decision_request`、`managed_decision_resolution`、`managed_ticket_stage` 与 `managed_ticket_event`，不发远端 GitHub 请求、不写库，不依赖旁路认证台账。
- **明确分母（诚实口径）**：
  - 成熟任务分母 `matured = done + failed + waiting_human`；`cancelled` 与 `in_progress` 单列展示，不混入分母。
  - `done` 包含 `DONE`、`MERGED` 以及 `completion_target = 'pr_ready'` 下的 `PR_READY`。
  - `unattended_done` 仅统计无 `human_confirmed` 决策决议且无手工 `ManagedTicketPaused`（无自动暂停 `code`）事件的已完成任务；`matured = 0` 时比率返回 `null`。
- **缺失成本不填零**：统计 `tasks_with_cost` 与 `tasks_missing_cost`（任一完成/返工/失败/停机阶段缺失有效 `cost_usd` 或 `cost_basis = 'unavailable'` 即诚实计入 `tasks_missing_cost`）；当无任何可信成本样本时 `total_cost_usd` 返回 `null`，绝不伪造零成本。
- **按原始 Issue 去重与固定清单对账（`original-issue-metrics.ts`）**：
  - `evaluateAutonomyMetrics` 同时输出按 `(repo_id, issue_number)` 去重的 `original_issues` 窗口汇总（重试、续跑与拆单节点均只计 1 单；分母包含全部已发现原单，含待接单队列投影）；
  - `keel managed autonomy-report --manifest <FILE>` 支持按批次开始前锁定的固定原单清单对账，显式暴露 `not_ingested`、`queued_capacity`、`blocked_dependency`、`filtered_out`、`in_progress`、`waiting_human`、`paused`、`failed`、`cancelled`、`evidence_gaps`（含 `spec_sync_incomplete`），并按 `merged` / `pr_ready` / `branch_ready` 分列交付数，输出墙钟吞吐、P50/P95/P99、最久等待、成本缺失率以及 `spec_sync_freshness`（最老未核对时间、滞留时长与规范变更生效延迟 P50/P95/P99）。

---

## 2. CLI 与 Console 共用投影

- **CLI**：`keel managed autonomy-report [--repo <UUID>] [--since ISO] [--until ISO] [--window-days N] [--manifest FILE] [--json|--markdown]`；`keel status` 摘要复用同一指标查询。
- **Console**：`GET /api/autonomy` 与 `GET /api/stats.autonomy` 共用 `evaluateAutonomyMetricsWithQuery`（带轻量 TTL 缓存，只读）。

---

## 3. 故障回放与端到端回归测试

以下真实隔离测试保留并随 `pnpm run check` 运行：

- `src/control/managed/autonomy-metrics.test.ts` 与 `src/control/managed/original-issue-metrics.test.ts`：隔离 PG16 校验空窗口、成熟分母、按原单去重、固定清单对账、人工确认/手工暂停排除、成本缺失诚实性与窗口过滤；
- `src/control/managed/thousand-task-scale.test.ts`：隔离 PG16 + 真实本地 Git 覆盖千单级批量扫描影子等价、1,000 工作流 3 类需求同步故障隔离/增量调度/限流退避与按主机配额预留、未读全阻断自动合并与最终结案、验收命令精确匹配与合并前需求义务门禁、同仓热点 scope 错峰与按仓同类故障熔断、以及 1,000 原单清单全量对账；
- `scripts/benchmark-thousand-tasks.ts`：可复现的固定种子分档基准与压测脚本（支持 `--stage 10|50|200|1000`、`--workers 1,4,8,16`、`--mode single|five-repo`，覆盖 60% 独立 / 20% 依赖链 / 15% 同文件热点 / 5% 多节点原单与红线保护样本，自动校验零丢单、零重复合并、零错误 SHA 合并与零越权合并）；
- `src/control/managed/autonomy-fault-replay.test.ts`：隔离真实 PG16 + 本地 Git 仓库覆盖 10 场景故障回放（网络抖动、租约超时、head 漂移、CI 失败、红线降级等）；
- `src/acceptance/uncertain-window.test.ts`、`src/acceptance/zero-touch-merge.acceptance.test.ts`、`src/acceptance/github-pr.acceptance.test.ts`、`src/acceptance/check-fault-replay.test.ts`：覆盖 outbox uncertain 对账、零干预自动合并闭环与检查故障回放。
