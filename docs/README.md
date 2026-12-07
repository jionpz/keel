# Keel 文档导航与权威来源

> **这里是导航，不是第二套规范。** 当前产品引擎只有 **jstack managed**；`legacy-v01` 引擎与历史归档已固化于 Git 历史与 `archive/legacy-v01-final` 标签，不作为当前功能设计源。

## 最短阅读路径

- **理解产品**：[总览](./01-overview.md) → [术语](./02-glossary.md) → [当前 managed 状态机](./managed-state-machine.md)。
- **实施变更**：先读根目录 [AGENTS.md](../AGENTS.md)，再按模块查看 [后端规范](./spec/backend/index.md) 或 [控制台规范](./spec/frontend/index.md)，以及相应测试。
- **排查安全 / 准备上线**：[执行隔离](./spec/backend/executor-isolation.md)、[决策接纳](./spec/backend/decision-acceptance.md)、[天问主动监督](./spec/backend/tianwen-supervisor.md)、[Autonomy 风险策略](./spec/backend/autonomy-risk-policy.md)、[自治评测与回放](./spec/backend/autonomy-evaluation.md)、[动作网关](./spec/backend/action-gateway.md)、[服务与恢复](./spec/backend/service-runtime.md)。
- **检查与制品交付**：[CI / 候选交付契约](./spec/backend/ci-cd.md)：解释 PR 检查、可运行包、候选制品与人工生产准入的独立边界。

## 当前引擎与完成条件

| 分类 | 使用场景 | 状态与完成条件 |
|---|---|---|
| **jstack managed（当前唯一产品引擎）** | 新建与运行中 workflow/ticket、天问决策、动作网关与持久调度 | 详见 [managed-state-machine.md](./managed-state-machine.md)：`workflow DONE` 表示当前图中**全部节点均已归档（`ARCHIVED`）**。<br>- `branch_ready`：本地分支与 handoff 提交完成（不 push、不创建 PR），对应节点归档；<br>- `pr_ready`：受控推送并打开 PR 且所需 required checks 全部通过，对应节点归档（PR 已打开但检查仍在跑不算完成）；<br>- `merged`：在 `pr_ready` 基础上 PR 完成合并且对账确认已合并后，对应节点才归档（检查通过但尚未合并仍停留在等待合并，不算完成）。 |
| **已退役历史资料** | 查阅既有架构演进与早期契约 | 已固化在 Git annotated tag `archive/legacy-v01-final` 与 Git 历史中，**不定义 current managed 行为**。 |

`scripts/check-transition-table.ts`（C4）直接校验 [managed-state-machine.md](./managed-state-machine.md) 中的 `MW-*` / `MT-*` 转移表与 `src/control/managed/state-machine.ts` 的双向同步。

## 一个事实，一个权威定义

| 问题 | 权威来源 | 其他文档的职责 |
|---|---|---|
| jstack 阶段、provider、门禁 | 任务绑定的 jstack **固定工作流包**及其来源版本 | [ADR-0011](./adr/0011-jstack-tianwen-runtime.md)、[工作流路由](./spec/backend/workflow-routing.md) 解释接入边界，不复制第二份阶段表 |
| managed 的业务状态和完成语义 | [managed 状态机](./managed-state-machine.md) 对照 `src/control/`、相关测试与持久表 | 总览只给概念，不重复枚举转移 |
| 消息/产物的结构 | [JSON Schema](./schemas/)；`scripts/generate-types.ts` 生成代码类型 | 不手工维护一份相同的 TypeScript 类型表（C1） |
| 数据库表、角色与写权限 | `migrations/` 中实际 SQL 和相应集成测试 | [数据库规范](./spec/backend/database-guidelines.md) 解释原因 |
| 错误种类与可重试性 | `src/contracts/errors.ts` 的 `ERROR_KINDS` / `RETRYABLE` | [错误处理](./spec/backend/error-handling.md) 解释策略 |
| 隔离、授权和远程副作用 | `migrations/`、运行时代码及负例/恢复测试 | [执行隔离](./spec/backend/executor-isolation.md)、[动作网关](./spec/backend/action-gateway.md)、[ADR-0014](./adr/0014-managed-private-git.md) 保留不可省的安全依据 |
| 为什么选择此架构 | [ADR 索引](./adr/) 中已记录的决策和证据 | 当前规范不要把设计理由再次写成第二份决策 |
| 实际进度与未完成项 | GitHub Issues（`jionpz/keel`）和真实验收 | 不在 Markdown 维护第二份实时看板 |

## 文档分层

- **当前规范**：[managed 状态机](./managed-state-machine.md)、[后端](./spec/backend/index.md)、[前端/控制台](./spec/frontend/index.md)。只记录已落地的行为、可检查的限制和相应测试。
- **契约与决策**：[schemas/](./schemas/)、[adr/](./adr/)，以及受 C4 门禁检查的 [managed 状态机](./managed-state-machine.md)。改动必须同步生成物/代码与测试。
- **历史证据**：通过 Git 历史及 `archive/legacy-v01-final` 标签查阅，不作为新 managed 功能的设计源。

## 修改纪律

1. 先确定**事实归属**：改 schema 就改生成和调用方；改数据库权限就改 SQL/测试；改运行行为就改实现与对应规范；改历史决策用新 ADR，不擦写旧因果。
2. **禁止空白模板**或以“将来会有 React/日志框架”为依据编写规范。新增文件要回答一个当前存在、无法由其他事实源明确回答的问题。
3. 只保留**一个进度入口**：不在文档中维护第二套进度列表，以 GitHub Issues 与真实验收为准。
4. 文档与代码注释用中文；技术标识符保留英文。外部能力未经验证必须写 `未验证`。架构文档的可寻址 ID 与证据约定见 [架构文档约定](./spec/guides/architecture-doc-conventions.md)。
5. 提交前运行 `pnpm run check`：C1 schema 同步、C2/C3 架构边界、C4 managed 转移表一致性，以及测试。仅仅文档排版变化也不得让转移表解析出 0 行并“通过”。

**生产边界**：`doctor` 和 `status` 只读指标已存在，**不等于**正式生产准入。完整范围的平台隔离支持、持续真实运行验证和独立评测仍需以当前验收证据确认，不能凭本文宣布完成。
