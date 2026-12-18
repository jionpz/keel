# 02 · 术语表（Glossary）

> 当前唯一产品路径为 jstack `managed`。历史 `legacy-v01` 术语已归档于 Git 标签 `archive/legacy-v01-final`。

---

## 1. 结构性概念

### Plane（平面）

**定义**：架构的职责域划分，共三个：Control Plane（控制）、Execution Plane（执行）、Fact Plane（事实）。
**中心不变量**：事实必须持久化；Session 只是临时计算资源，不是事实来源。

| 平面 | 职责 | 硬约束 |
|---|---|---|
| Control | 工作流/Ticket 调度、门禁校验、天问决策接纳、动作网关 | 不直接调用 LLM；转移函数保持纯函数（`C3`） |
| Execution | 宿主 Harness 适配器执行阶段任务与推理 | 不直接写 Fact Plane（`C2`）；只能返回结构化结果 |
| Fact | PostgreSQL 事实表与私有 Git 镜像 | 写权限按数据库角色隔离 |

---

## 2. 核心工作单元

### 工作项引用（work ref）

`work inspect` 与 `keel_inspect_work` 用同一引用定位 ticket、workflow 或已登记仓库的 GitHub 对象。PR 可以有远端快照且没有关联的 managed 任务。[查询示例](../README.md#查询单个工作项)

### Managed Workflow（`managed_workflow`）

**定义**：固定在某个 jstack route 包上的持久编排聚合，保存 route/graph 版本、依赖节点、scope、completion target 和证据，按依赖前沿调度 managed ticket。
**生命周期**：`ROUTING` → `READY` → `RUNNING`（及等待/暂停态）→ 全部节点 `ARCHIVED` 后进入 `DONE`。

### Managed Ticket（`managed_ticket_task`）

**定义**：绑定固定 jstack ticket 包的工作单元，拥有独立私有 Git 工作区/分支、baseline commit、package digest、四阶段进度与控制代次。
**生命周期**：推进 `execute → verify → review → land`，产出本地分支（`branch_ready`）、通过检查的 PR（`pr_ready`）或已合并 PR（`merged`）。协议 `2.0`（`execution_model=autonomous_cycle`）在单次租约内执行作者自主实现、并发独立 `verify || review` 合并单轮返工与确定性零 LLM `land`；对外由 `projectManagedTicketLifecycle` / `projectManagedWorkflowLifecycle` 统一投影为 `READY / RUNNING / WAITING / NEEDS_OWNER / PAUSED / DONE / FAILED / CANCELLED`。

### Managed Stage（`managed_ticket_stage`）

**定义**：managed ticket 对 `execute`、`verify`、`review` 或 `land` 的**一次持久执行尝试**，记录输入/输出 commit、结构化结果、git/diff 证据、usage 与门禁摘要。Workflow 的 `archive` 是额外的完成门证据，不是第五个 ticket 阶段。

### `DecisionRequest`（决策请求）

**定义**：控制面提出的持久、版本化问题，绑定项目、repo、来源 task/node/attempt、`decision_key`、kind、选项、约束、缺失信息、影响与 input digest。每个 revision 显式记录状态，旧答复不能静默套用到新问题。
**生命周期**：`OPEN` → `PROCESSING` → `WAITING_HUMAN` / `RESOLVED`；人工覆盖通过新 revision 将旧 revision 标为 `SUPERSEDED`。

### `ProjectDecision` & `DelegationPolicy`

- **`ProjectDecision`（项目决定）**：经人工明确确认并落入 `managed_project_decision` 的持久化项目规则，带生效时间窗与版本链，作为天问自动接纳的事实依据。
- **`DelegationPolicy`（委托策略）**：用户确认的可复用权限范围，规定哪些决定/动作可由天问代决、需要哪些证据，以及何时必须升级 owner（支持通过高自治预设 `high-autonomy` 开启）。

### `AutonomyPreset`（自治预设）

**定义**：仓库级风险基线开关（`conservative` | `high_autonomy`）。`conservative` 保留静态敏感路径/文件数红线；`high_autonomy` 由所有者显式开启，将 `.github/workflows/**`、`migrations/**`、`docs/schemas/**` 转为 `elevated_review` 强评审门禁，并在配套 `DelegationPolicy` 下开放可逆技术决策与 workflow 内 scope 扩展。

### 天问（Tianwen）

**定义**：项目范围内代表用户查证、建议与在委托授权内代答的 Role；属于 Execution Plane，可使用只读工作区调查工具核实本地代码与证据，只提交结构化 Proposal，由 Control Plane 确定性接纳器（`decision-acceptor`）裁决 `delegated`（含 `answer` / `approve` / `defer`） / `owner_required` / `denied`，不能冒充真实用户。同仓库同根因的人工升级聚合为结构化 `NEEDS_OWNER` 决策卡，与自动处置的 `fyi_telemetry` 分离。

### `PR_READY`（PR 检查通过）

**定义**：check gateway 对某个 PR 的**准确 head SHA** 读取全部 required checks，并以每个 check 的显式 `success` 结论与持久证据将 managed ticket 置为 `PR_READY`。`PR_READY` 不表示 PR 已合并。 目标为 `merged` 时，它与当前检查证据构成持久的续办输入，重启后由 Manager 继续判定，而不是由 CI 或外写者触发另一条流程。

---

## 3. 执行与治理概念

### Harness & Adapter

- **Harness**：外部编码代理 CLI（`omp`、`pi`、`claude`、`codex`），在宿主直连模式下保留用户配置，但由适配器剥离控制面/数据库/GitHub 凭据环境变量（`ADR-0021`）。
- **Adapter**：将具体 Harness CLI 翻译为统一 `HarnessAdapter` 契约并声明 `Capability` 的执行层组件。

### 加审（Elevated Review）

**定义**：位于硬红线与普通自动合并之间的可选仓库治理档（`ADR-0019`）；命中 `elevated_paths` 时在普通 `review` 0 findings 后追加独立只读加审，缺失或失败在 `merge_pr` 门禁降级为 `PR_READY + WAITING_HUMAN`。

### Action Gateway & ExecutionPermit

- **`managed_action_outbox`**：受控执行远端副作用（`push_and_pr` / `merge_pr`）的持久 outbox，支持租约与 `UNCERTAIN` 对账恢复。
- **`ExecutionPermit`**：执行远端动作前颁发的一次性许可，确保未授权或已过期/已吊销的动作不会越权触达 GitHub。
