# 02 · 术语表（Glossary）

> 满足 PRD `R1`；关闭缺口 `G1`。
> **本文是全部下游文档的地基。** 术语一改，`03`–`09` 全部要改 —— 因此它必须最先冻结。

---

## 0. 为什么需要这一章

初稿最严重的问题不是遗漏，而是**同一个词在不同章节指不同东西**。
最典型的是 `State`：它在 §15 指状态机的枚举位置（`RFC_READY`、`DEVELOPING`），
在 §6、§11 又指共享的事实存储（`confirmed_facts`、`decisions`）。

这两者的 owner、生命周期、写入频率、崩溃语义**完全不同**。用一个词承载，
就意味着任何一次讨论都可能在两个概念之间悄悄滑动 —— 接口也就无法定死。

本章把每个词钉死到：**一句定义 · 与易混词的区分 · 生命周期归属**。

---

## 1. 结构性概念

### Plane（平面）

**定义**：架构的职责域划分，共三个：Control Plane（控制）、Execution Plane（执行）、Fact Plane（事实）。

**区分**：Plane **不是部署单元**，是职责边界。三个平面可以同进程运行，但不许跨界写。

**生命周期**：架构常量，不随运行变化。

**中心不变量**：

> 事实必须持久化；Session 只是临时计算资源，不是事实来源。

| 平面 | 组件 | 硬约束 |
|---|---|---|
| Control | Workflow Engine、Policy Engine | 绝不直接调用 LLM；必须可确定性重放 |
| Execution | Session Manager、Harness Adapter、Model Provider | 绝不直接写 Fact Plane；只能 emit 提案 |
| Fact | Artifact Store | 只由 Control Plane 写入 |

---

## 2. 工作单元

### Feedback（反馈）

**定义**：系统的原始输入 —— 一条来自用户或外部系统的、**未经解释**的诉求。

**区分**：`Feedback` ≠ `Task`。Feedback 是原材料，Task 是系统决定为它开的工单。
一条 Feedback 可能被判为重复或被拒绝而**永远不产生 Task**；也可能被拆成多个 Task。

**生命周期**：Ingress 创建 → **永不修改** → 永久保留（审计与去重需要）。

> ⚠️ Feedback 是**不可信输入**。它会被送进 LLM 上下文，因此是 prompt injection 的主要入口。
> 见 `08-cross-cutting.md`。

### `legacy-v01` Task（旧任务）

**定义**：系统为推进一条或多条 Feedback 而开的旧版工单，**是 `legacy-v01`
Task 级状态机的宿主**。

**区分**：`legacy-v01 Task` ≠ `legacy-v01 Run`。Task 是"这件事"，Run 是"这次尝试"。
本文未加限定的 `Task` 只指旧驱动；managed 工作单元使用下文的 Workflow / Ticket / Stage。

**生命周期**：Control Plane 创建 → Control Plane **独占写** → 到达终态后不再变更（不删除）。

### `legacy-v01` Run（旧执行记录）

**定义**：对某个 `legacy-v01 Task` 的某个 stage 的**一次执行尝试**，是 Run 级状态机的宿主。

**区分**：`Run` ≠ `Session`。
Run 是 Control Plane 的**记账单位**（第几次尝试、成功还是超时）；
Session 是 Execution Plane 的**计算资源**。
一个 Run 通常绑定一个 Session，但 **Run 在 Session 销毁后依然存在** —— 这正是失败可追溯的原因。
Run 也不等同于 managed Stage：两者都记录尝试与证据，但属于不同投影和状态机。

**生命周期**：Control Plane 创建 → Control Plane 写 → 终态后不可变。

> Task 与 Run 的两级拆分，是初稿画不出失败路径的根因所在。详见 `04-state-machine.md`。

### Managed Workflow（managed 工作流）

**定义**：`managed_workflow` 是固定在某个 jstack route 包上的持久编排聚合；
它保存 route/graph 版本、依赖节点、scope、completion target 和证据，按依赖前沿调度
managed ticket。它可以包含一个或多个 ticket。

**区分**：Managed Workflow ≠ `legacy-v01 Task`，也 ≠ 单个 managed Ticket。
工作流负责整条路线的图与完成门；旧 Task 只属于 `S-*` 状态机。

**生命周期**：Control Plane 创建并推进；已绑定 ticket 固定包，不随 route 升级漂移；
所有节点 archive 后工作流结束。

### Managed Ticket（managed ticket）

**定义**：`managed_ticket_task` 是一个绑定固定 jstack ticket 包的工作单元，
包含独立工作树/分支、baseline commit、package digest、四阶段进度、控制代次和 handoff。
它由单 ticket CLI 创建，或由 managed Workflow 的节点物化。

**区分**：Managed Ticket ≠ `legacy-v01 Task`；它没有 `S-*` 状态，而是使用
`READY` / `RUNNING` / `WAITING_HUMAN` / `WAITING_GATEWAY` / `PR_OPENED` /
`CHECKING` / `PR_READY` 等 managed 状态。

**生命周期**：Control Plane 绑定固定包 → 执行
`execute → verify → review → land` → 得到 branch handoff 或创建 PR 并等待 check gate；
终态记录不可重新回退。

### Managed Stage（managed 阶段记录）

**定义**：`managed_ticket_stage` 是 managed ticket 对 `execute`、`verify`、`review`
或 `land` 的**一次持久执行尝试**，记录输入/输出 commit、result、evidence、usage
与门禁摘要。Workflow 的 `archive` 是额外的完成门证据，不是第五个 jstack ticket 阶段。

**区分**：Managed Stage ≠ `legacy-v01 Run`。Stage 只属于固定 ticket 包与 managed
门禁；Run 属于旧 Task 状态机。Session 仍只是执行资源，不等于两者中的任何一个。

**生命周期**：认领阶段时创建 → 执行器提交结构化结果 → Control Plane 重算 git/diff/
证据并通过门禁 → 行不可重写。

### `DecisionRequest`（决策请求）

**定义**：工作流提出的持久、版本化问题，绑定项目、repo、来源 task/node/attempt、
`decision_key`、kind、选项、约束、缺失信息、影响与 input digest。每个 revision
显式记录状态，不能把旧答复静默套用到新问题。

**区分**：DecisionRequest ≠ `ProjectDecision`，前者是待答问题，后者是已确认的项目事实；
也 ≠ `DelegationPolicy`，后者只规定可复用的委托范围。系统生成的问题先交给天问形成
proposal，由确定性接纳器判定 `delegated` / `owner_required` / `denied`，人工纠正创建新 revision。

**生命周期**：`OPEN` → `PROCESSING` → `WAITING_HUMAN` / `RESOLVED`；控制路径可将其
取消，人工覆盖会通过新 revision 将旧 revision 标为 `SUPERSEDED`，历史 revision 保留。

### `PR_READY`（PR 检查通过）

**定义**：check gateway 对某个 PR 的**准确 head SHA** 读取全部 required checks，
并以每个 check 的显式 `success` 结论与持久证据将 managed ticket 置为 `PR_READY`。

**区分**：`PR_READY` 只表示 required checks 已通过，**不表示 PR 已合并**。
普通 `PR_OPENED`、仍在 `CHECKING`、`PR_READY`、merge、部署是不同阶段；
当前 gateway 不把任一项写成合并事实。

---

## 3. 执行侧概念

### Session（会话）

**定义**：一个 Agent 的**连续推理上下文**，是临时计算资源。

**区分**：
- `Session` ≠ `Run`（见上）
- `Session` ≠ `Context`：Context 是喂给 Session 的输入，Session 是消费它的进程

**生命周期**：Session Manager 创建 → Execution Plane 持有 →
**崩溃即丢失，且这被认为是正常的** → 显式销毁。

**核心约束**：**Session 不是事实来源。** 它对系统的全部贡献，必须通过 Emit 通道落成 Artifact；
没有 emit 出来的推理成果，在崩溃后就是不存在的。

### Role（角色）

**定义**：Agent 在流程中承担的职能 —— `PM` / `Critic` / `Developer` / `QA` / `Reviewer` / `Architect` / `Security`。

**区分**：`Role` ≠ `Harness` ≠ `Model`。三者正交：

| | 回答的问题 | 例 |
|---|---|---|
| Role | 要干什么 | Developer |
| Harness | 用什么工具干 | Claude Code |
| Model | 用哪个脑子 | 由 Harness 自行配置 |

同一个 Role 可以在不同 Harness 上执行 —— 这正是"Harness 可替换"的含义。

**生命周期**：配置态，不随 Task 变化。

### Harness（执行框架）

**定义**：一个能驱动 LLM 完成编码类工作的**外部程序**（Claude Code、OpenCode、Aider、OpenHands 等）。

**区分**：`Harness` ≠ `Model`。**多数 Harness 自带模型配置** —— 因此 Keel 的 `ModelProvider`
只服务于运行时自身的 LLM 调用（如 Context 摘要），不服务于 Agent 干活。见 `05-contracts/harness-adapter.md`。

**生命周期**：外部系统，**Keel 不管理其生命周期**，只管理对它的一次调用。

### Adapter（适配器）

**定义**：Keel 侧把某个具体 Harness 翻译成 `HarnessAdapter` 契约的代码。

**区分**：一个 Harness 对应一个 Adapter。Adapter 的核心职责之一是**声明 Capability**。

**生命周期**：代码，随 Keel 发布。

### Capability（能力）

**定义**：Adapter 声明的、其底层 Harness 是否支持某项能力的标记，ID 形如 `CAP-RESUME`。

**用途**：Runtime 据此选择执行路径与**降级策略**。这是"Harness 可替换"能否成立的关键 ——
各家 Harness 能力并不齐整，一个扁平接口套所有 Harness 是假的。

**生命周期**：Adapter 静态声明，可在运行时探测校正。

---

## 4. 事实侧概念

### Artifact（产物）

**定义**：Fact Plane 中一条**可寻址、带版本、崩溃后仍存在**的结构化记录。

**区分**：Artifact 是**总称**。以下都是 Artifact 的具体类型：
`A-State`、`A-RFC`、`A-Checkpoint`、`A-Event`、`A-CriticReview`、`A-PolicyDecision`、`A-CapabilityRequest`。

**生命周期**：**只由 Control Plane 写入**。Execution Plane 只能提交 Proposal。

### State（状态事实）· ⚠️ 初稿主要混用点

**定义**：某个 Task 的**当前事实集合** —— 已确认事实、已做决策、未决问题、风险、候选方案。

**区分（本表最重要的一条）**：

> **`State` ≠ `Task.status`。**
> `Task.status` 是状态机的**位置**（一个枚举值，如 `S-RFC_READY`）。
> `State` 是**内容**（我们关于这个 Task 知道些什么）。

初稿中 `State` 一词同时承担这两义。本文档集起，**强制拆分**：

| 概念 | 本文档集的固定写法 | 初稿中的写法 |
|---|---|---|
| 状态机位置 | `Task.status`，值形如 `S-RFC_READY` | "State"、"状态"、§15 状态机图 |
| 事实集合 | `State` / `A-State` | "State"、"Shared State"、§6/§11 的 JSON |

**生命周期**：随 Task 创建 → Control Plane 写 → 与 Task 同寿。

### Checkpoint（检查点）

**定义**：某个 **Session** 在某一时刻的**可恢复摘要**。

**区分**：

> `Checkpoint` 属**执行平面**语义，`State` 属**事实平面**语义。

| | 回答的问题 | owner |
|---|---|---|
| `State` | 关于这个 Task，我们知道什么 | Task |
| `Checkpoint` | 这个会话进行到哪了、怎么接着往下 | Session |

Checkpoint 被 State **引用**，而不是被 State **包含**。
一个 Task 可以有多个 Session，因而有多条互不相关的 Checkpoint 线。

**生命周期**：Session 运行中周期性生成 → Control Plane 提交为 Artifact →
**Session 销毁后仍可用于 resume** → Task 终态后可归档。

### RFC

**定义**：PM 阶段的产出 —— 对"要做什么、怎么做、验收标准"的结构化描述，
是 **PM → Developer 的核心交接物**。

**区分**：`RFC` ≠ `State`。RFC 是**定稿的决议**，State 是**过程中的事实**。
RFC 一旦进入 `S-RFC_READY` 即**冻结**；变更走新版本，不原地改写。

**生命周期**：PM Session emit → Control Plane 校验并提交 → 冻结 → 后续阶段**只读**。

### Event（事件）

**定义**：append-only 日志中的一条**不可变**记录，描述"某时刻发生了什么"。

**区分**：`Event` ≠ Artifact 变更本身。Event 是变更的**记录**；`State` 是 Event 的**投影**。

**生命周期**：只追加，**永不修改、永不删除**。

Event log 同时承担四个职责：审计、确定性重放、可观测性载体、State 投影源。

### Policy（策略）

**定义**：一组规则，输入取自 Fact Plane 的 facts，输出一个 `A-PolicyDecision`。

**区分**：`Policy` ≠ 写在 Prompt 里的指令。
Policy 在 Control Plane **确定性求值**，因此可审计、可重放；Prompt 里的约束做不到这两点。

**默认语义**：**deny**。没有规则命中就走人工，而不是放行。

**生命周期**：配置态，带版本；每次求值都记录所用的 policy version。

---

## 5. 桥接概念

Fact Plane 与 Execution Plane 之间**只有两条通道**，各单向：

```
Fact Plane  ──[ Context ]──▶  Execution Plane      读事实 → 造输入
Fact Plane  ◀──[ Proposal ]──  Execution Plane      产出 → 校验后落盘
```

### Context（上下文）

**定义**：Context Builder 为某个 Session 的**某一轮**构造的输入材料。

**区分**：
- `Context` ≠ `State`：Context 是从 State 等事实**派生**的、面向单次调用的**视图**
- `Context` ≠ `Memory`：旧路径不设独立 Memory；managed 项目记忆是从权威
  `ProjectDecision` 重建的版本化读模型，仍不是第二个事实源，也不替代当前授权检查。
  （初稿 §3 架构图里出现过 "Memory"，本文档集起不再把它当作独立组件）

**生命周期**：每轮构造 → **用完即弃** → 不是事实来源。
但其**构造参数**会被 Event 记录，以便复现"当时这个 Agent 到底看到了什么"。

### Proposal（提案）/ Emit（提交）

**定义**：Execution Plane 向 Control Plane 提交结构化结果的**唯一通道**。

**区分**：**emit 不等于写入**。提案必须经 Control Plane 校验（schema + policy）后才成为 Artifact。

**生命周期**：Session 产出 → Control Plane 校验 →
接受则成为 Artifact；拒绝则记为 Event 并把拒绝理由反馈给 Session。

> Proposal 机制是"State 是事实"从**原则**变成**机制**的地方。
> 它同时解答了初稿 §8 遗留的问题：PM **不调用** Critic，
> PM emit 一个 `A-CapabilityRequest`，由 Control Plane 查 Policy 后决定是否派发 Critic。
> 初稿里那个特例，在这里只是通用机制的一个实例。

---

### Issue Writeback（Issue 回写）

**定义**：Control Plane 将 legacy Task 的关键节点经持久投递记录回写到来源 GitHub Issue。
仓库开关默认关闭；评论带版本化机器标记，失败不阻断业务状态机。

**区分**：回写不等于自动合并或 managed archive；只有 `comment_and_close` 模式下的
拒收允许关闭 Issue。澄清评论答复仍作为 Ingress Feedback，经既有转移进入 PM。

**生命周期**：投递记录由 Control Plane 维护，外部评论是回执，不替代内部 Event。

## 6. 废弃与更名对照表

初稿中出现、但本文档集**不再使用**的写法：

| 初稿写法 | 出处 | 本文档集的对应写法 | 原因 |
|---|---|---|---|
| `State`（指状态机位置） | §15 | `Task.status` | 与事实集合同名，必须拆分 |
| `Shared State` | §3、§7 | `State`（`A-State`） | "Shared" 暗示多方可写，违反中心不变量 |
| `Memory` | §3 架构图 | 无独立 Memory 组件；旧路径保留 Fact Plane，managed 使用 `ProjectDecision` 与可重建记忆摘要 | 引入独立 Memory 会产生第二个事实来源 |
| `Agent`（笼统指代） | 全文 | 按语境拆为 `Role` / `Session` / `Harness` | 一个词混指职能、进程、工具三层 |
| `Agent Runtime` | §3、§19 | `Execution Plane` | 与项目名 "Runtime" 混淆 |

---

## 7. 术语一致性自检

下游文档写作与复核时，逐条检查：

- [ ] 出现 `State` 处，指的是**事实集合**；若指状态机位置，必须写 `Task.status`
- [ ] 出现 `Checkpoint` 处，owner 是 **Session** 而非 Task
- [ ] 出现 `Agent` 处，已按语境替换为 `Role` / `Session` / `Harness`
- [ ] 未将 `Shared State`、`Memory` 或 `Agent Runtime` 恢复为独立事实源；managed 项目记忆只作读模型
- [ ] `Task` / `Run` 仅指 `legacy-v01`；managed 工作单元写成 Workflow / Ticket / Stage
- [ ] 描述 `PR_READY` 时没有把它说成 merge
- [ ] 描述"某平面写某数据"时，未出现 Execution Plane 直接写 Fact Plane

---

## 8. Managed 模式补充术语

以下术语已进入 managed 实现的协议、持久模型或运行路径。存在代码和规范只表示该切片
具备实现与测试，不表示真实模型验收或生产准入已经完成；当前边界见
[实施进度](./plans/jstack-tianwen/implementation.md)。

| 术语 | 定义与边界 |
|---|---|
| 天问（Tianwen） | 项目范围内代表用户查证、代答与作出授权内取舍的 Role；属于 Execution Plane，只提交 Proposal，不冒充真实用户 |
| 委托策略（DelegationPolicy） | 用户明确确认的可复用权限范围；定义哪些决定/动作可由天问代决、需要哪些证据，以及何时必须由 owner 决定 |
| 项目记忆 | 从项目有效 `ProjectDecision` 生成、带 epoch/水位与来源的版本化读模型；不是独立事实源，不恢复为可写 Memory 组件 |
| jstack 固定包 | `JstackInvestigationPackage` / `JstackRoutePackage` / `JstackTicketPackage` 按内容摘要固定来源、阶段、provider、工具策略与门禁；新导出不会改写已绑定任务 |
| managed projection | `managed_workflow*` / `managed_ticket*` 等表及其状态、证据、队列；与 `legacy-v01` 的 Task/Run 投影不共享状态机 |
| 加审（Elevated Review） | 位于硬红线与普通自动合并之间的可选仓库治理档（ADR-0019）；命中 `elevated_paths` 时在普通 `review` 0 findings 后追加由 `elevated_review_profile` 执行的独立只读加审，缺失或失败在 `merge_pr` 门禁降级为 `PR_READY + WAITING_HUMAN` |
| 自动化令牌（Automation Token） | 按仓库签发、限作用域、可撤销的 Bearer 机器令牌（`keel_at_...`），只允许通过 `/api/v1/automation/*` 读取待决事项、提交受控决定或补交绑定 `head_sha` 的外部评审证据，并与浏览器控制台会话严格隔离 |
| 遗留维护期（Legacy Maintenance Mode） | `legacy-v01` 状态机自 ADR-0019 起冻结新功能，仅保留现有任务的在途排水与缺陷修复；新仓库与迁移后仓库统一运行 `managed` |

---

**下一篇**：[`03-domain-model.md`](./03-domain-model.md) —— 把这些概念落成实体与表。
