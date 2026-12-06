# ADR-0022: 退役仪式化与平行子系统

## Status

**Accepted** — 2026-12-06（架构收敛 `slim-50`）

## Context

Keel 已确立「jstack `managed` + 天问 + 宿主直连四类 Harness（`omp` / `pi` / `claude` / `codex`）」为唯一产品路径（ADR-0020 / ADR-0021），核心职责是将 GitHub Issue 经 jstack 阶段推进为受控 PR/合并并在控制台人工拍板。

在实际运行中，以下四类早期或仪式化子系统与当前定位冲突，持续带来维护与轮询成本：

1. **JT-01 独立只读调查平行引擎**（`managed_task` / `managed_question` / `managed_attempt` / `managed_event` + Linux `/proc/self/fd` 读取器 `src/fact/managed-files.ts`）：GitHub 接入与 Web 控制台从不创建或展示该实体，`keel serve` 每秒空转轮询 `investigation` 阶段，且 Linux 专属 `/proc/self/fd` 读取路径违背宿主只读快照收口方向。
2. **JT-05 四表物化项目记忆摘要状态机**（`managed_project_memory_state` / `summary` / `event` / `retrieval`）：单仓库 `managed_project_decision` 通常仅数十条记录，却叠加 `DRAFT`/`ACTIVE`/`ROLLED_BACK` 摘要、epoch 锁、回归评测与后台 `memory` 协程；检索仍实时回查原表，增加复杂性却无实质收益。
3. **JT-07 试运行启停账本**（`managed_trial` / `managed_trial_project` 与 `trial-start` / `trial-status` / `trial-stop`）：仅为统计样本计数维护独立启停表与顶层 CLI 命令。
4. **`/api/v1/automation/*` 外部机器 Bearer Token HTTP 通道**（`managed_automation_token` / `audit` / `external_review_evidence`）：单机个人研发运行层已具备本机 CLI 与会话鉴权控制台，独立机器 HTTP 令牌通道与外部评审凭证表属于多余攻击面。

## Options

1. **维持现状**：继续为四套子系统维护表结构、轮询协程、CLI 命令与测试。
2. **统一收敛（采用）**：按 Expand–Contract 纪律先退役应用层代码与入口，保留唯一权威路径后集中收缩冗余数据库表。

## Decision

1. **退役 JT-01 独立只读调查引擎**：所有研发与调查任务统一由 `managed_workflow` 承载；移除 `tickManaged`、`managed-files.ts`、`managed_question` 决策旁路及对应 Schema。
2. **用直接规则查询替代 JT-05 四表摘要状态机**：`ticket-tianwen` 直接在事务内查询权威表 `managed_project_decision`（校验未撤销、未取代、时间窗与作用域匹配并施加条目/token 预算），移除后台 `memory` 协程；保留 `promoteHumanAnswerToProjectRule`（CLI `rule-promote`）用于将真实人工确认答案幂等提升为项目规则。
3. **将试运行指标折叠为只读状态聚合**：移除 `trial-*` 命令与状态表写入，直接在 `keel status --json` 中输出各仓库只读治理样本指标（已完成工作流数、委托代决数、人工确认数、`UNCERTAIN`/`FAILED` 动作数）。
4. **退役 `/api/v1/automation/*` 通道**：管理与人工干预统一走本机 CLI 与控制台会话 API，移除 Bearer Token HTTP 通道与 `token-*` 命令；高风险加审继续由内置 `elevated_review` 与控制台人工拍板完成。

## Consequences

- `keel serve` 与控制面彻底消除空转轮询与陈旧摘要窗口，天问检索与规则提升直接依托强一致的 `managed_project_decision`。
- 数据库表将在应用层引用清零后通过受控 Contract 迁移集中收缩，消除孤立触发器与授权维护面。
- 本 ADR 仅退役未使用的平行与仪式子系统，不改变 jstack 固定工作流四阶段门禁、节点私有 Git 克隆隔离与 `ExecutionPermit` 动作网关安全边界。
