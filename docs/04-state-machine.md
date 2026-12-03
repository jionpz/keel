# 04 · 状态机（State Machine）

> 满足 PRD `R3`；关闭缺口 `G8`（无形式化转移表、无失败/超时/取消/回滚路径、无幂等语义）。
> 本文仅定义 `legacy-v01` Task/Run；当前 jstack managed 主路径读
> [`managed-state-machine.md`](./managed-state-machine.md)，完成语义与状态不可混用。

---

## 0. 初稿为什么画不出失败路径

初稿 §15 的状态图里，`QA` 失败会走到 `REWORK`。但 `REWORK` 之后呢？回到 `DEVELOPING`。
那这次失败的记录去哪了？第二次 QA 又失败呢？第三次呢？

问题的根源是：**初稿只有一层状态机**，它同时试图表达两件事 ——

- 业务进展到哪了（长生命周期）
- 这次执行成功了吗（短生命周期，可重复）

一层装不下两件事，于是"失败"没有位置放，只能新造一个 `REWORK` 状态搪塞过去。

本章拆成两级：

| 级别 | 宿主 | 回答 | 生命周期 |
|---|---|---|---|
| **Task 级** `S-*` | `task.status` | 业务走到哪个阶段/关口 | 长 |
| **Run 级** | `run.status` | 这一次尝试的结果 | 短，可多次 |

拆开之后，重试是免费的：Task 停在 `S-DEVELOPING` 不动，
底下 Run #1 `FAILED`、Run #2 `RUNNING`。
`REWORK` 状态因此**不再需要** —— 返工就是同一阶段的下一次 Run。

再把"人工接管"提出来做**正交维度**（§3），状态数就不会爆炸。

---

## 1. Task 级状态

### 1.1 状态清单

**阶段态**（有 Run 在跑）：

| ID | 含义 |
|---|---|
| `S-PM_ANALYZING` | PM 正在判断这条反馈要不要做、怎么做 |
| `S-BRAINSTORM` | PM 与 Critic 循环推敲方案 |
| `S-RFC_DRAFT` | 起草 RFC |
| `S-DEVELOPING` | 开发 |
| `S-QA` | 测试 |
| `S-REVIEW` | 代码评审 |
| `S-REVISING` | 外部 PR 审核要求修改，在原分支返工 |

**关口态**（无 Run，等条件或等人）：

| ID | 含义 |
|---|---|
| `S-NEW` | 初态。Task 已创建，尚未派发 |
| `S-NEED_CLARIFICATION` | 等用户澄清 |
| `S-RFC_READY` | RFC 已冻结，等 Policy 裁决 |
| `S-HUMAN_REVIEW` | 等人工裁决 |
| `S-PR_OPEN` | PR 已开，等 CI / 等合并；CI 绿仍停在这里 |

**终态**：

| ID | 含义 |
|---|---|
| `S-DONE` | 完成 —— PR 已合并 |
| `S-REJECTED` | 判定不做（PM 判定或人工否决） |
| `S-ABANDONED` | 放弃（超时未澄清 / 人工取消 / PR 被关） |
| `S-FAILED` | 不可恢复失败 |

### 1.2 初稿中被移除的两个"状态"

| 初稿的写法 | 本章的处理 | 原因 |
|---|---|---|
| `AUTO_DEVELOP` | **不是状态，是 guard** | 它是 Policy 裁决的结果，用来决定 `S-RFC_READY` 往哪走，本身不是任务所处的位置 |
| `REWORK` | **不是状态，是下一次 Run** | 两级拆分后返工天然由 `attempt + 1` 表达 |

---

## 2. Task 级转移表

记法：`guard` 为真才可转移；状态变更与持久副作用或执行意图**在同一事务内**提交（不变量 `I4`）。
外部动作是否真正执行需看执行器证据；例如 `CancelRun` 当前只记录意图，
不能凭 Task 取消事件推断另一个进程中的 Session 已被中断。
所有转移隐含前置条件 **`control_mode = 'auto'`**（见 §3），
**`T-040`（取消）与 `T-041`（不可恢复错误）除外** —— 这两条无论谁在驾驶都必须生效。

| ID | from | event | guard | to | side-effect |
|---|---|---|---|---|---|
| `T-001` | ∅ | `FeedbackTriaged` | — | `S-NEW` | 创建 task；关联 feedback |
| `T-002` | `S-NEW` | `Dispatch` | — | `S-PM_ANALYZING` | 创建 `run(pm, 1)` |
| `T-003` | `S-PM_ANALYZING` | `RunSucceeded` | `verdict=actionable ∧ needs_design` | `S-BRAINSTORM` | 创建 `run(brainstorm, 1)` |
| `T-004` | `S-PM_ANALYZING` | `RunSucceeded` | `verdict=actionable ∧ ¬needs_design` | `S-RFC_DRAFT` | 创建 `run(rfc_draft, 1)` |
| `T-005` | `S-PM_ANALYZING` | `RunSucceeded` | `verdict=unclear` | `S-NEED_CLARIFICATION` | 向用户发问；启动 `clarification_ttl` 定时器 |
| `T-006` | `S-PM_ANALYZING` | `RunSucceeded` | `verdict=reject` | `S-REJECTED` ★ | 记录理由 |
| `T-007` | `S-NEED_CLARIFICATION` | `ClarificationReceived` | — | `S-PM_ANALYZING` | 关联新 feedback；**取消澄清 timer**；创建 `run(pm, n+1)` |
| `T-008` | `S-NEED_CLARIFICATION` | `TimerFired(clarification_ttl)` | `timer=clarification_ttl` | `S-ABANDONED` ★ | **收割 timer(置 fired,T-008 事务内)** |
| `T-009` | `S-BRAINSTORM` | `CapabilityRequested(critic)` | `policy=allow` | `S-BRAINSTORM` ⟲ | 创建 `run(critic, n)`；结果写回 `A-CriticReview` |
| `T-010` | `S-BRAINSTORM` | `RunSucceeded` | `stage=brainstorm` | `S-RFC_DRAFT` | 创建 `run(rfc_draft, n+1)`（`T-016` 人工回炉后可二次进入） |
| `T-009b` | `S-BRAINSTORM` | `RunSucceeded` | `stage=critic` | `S-BRAINSTORM` ⟲ | 评审回灌：创建 `run(brainstorm, n+1)`（`A-CriticReview` 经 Context 带入） |
| `T-011` | `S-RFC_DRAFT` | `ArtifactCommitted(rfc)` | — | `S-RFC_READY` | **冻结 RFC**（不变量 `I7`）；触发 Policy 求值 |
| `T-012` | `S-RFC_READY` | `PolicyEvaluated` | `decision=auto_develop` | `S-DEVELOPING` | 建工作分支（幂等）；创建 `run(develop, n+1)` |
| `T-013` | `S-RFC_READY` | `PolicyEvaluated` | `decision != auto_develop` | `S-HUMAN_REVIEW` | 通知人工（`security_review` 同样走这里）；启动 `human_review_ttl` 定时器 |
| `T-014` | `S-HUMAN_REVIEW` | `HumanApproved` | 非 CI 等待或当前证据的定向返工获准且有预算 | `S-DEVELOPING` | **取消 `human_review_ttl`**；建工作分支（幂等）；创建 `run(develop, n+1)` |
| `T-015` | `S-HUMAN_REVIEW` | `HumanRejected` | — | `S-REJECTED` ★ | **取消 `human_review_ttl`**；清理工作区（分支保留） |
| `T-016` | `S-HUMAN_REVIEW` | `HumanRequestedRework` | — | `S-BRAINSTORM` | **取消 `human_review_ttl`**；创建 `run(brainstorm, n+1)` |
| `T-028` | `S-HUMAN_REVIEW` | `TimerFired(human_review_ttl)` | timer=human_review_ttl 且无已绑定 PR | `S-ABANDONED` ★ | **收割 timer（置 fired，T-028 事务内）** |
| `T-017` | `S-DEVELOPING` | `RunSucceeded` | — | `S-QA` | 创建 `run(qa, n+1)`（`T-019` QA 返工后会二次进入） |
| `T-018` | `S-QA` | `RunSucceeded` | `qa_verdict=pass` | `S-REVIEW` | 创建 `run(review, n+1)`（`T-022` 评审返工后会二次进入） |
| `T-019` | `S-QA` | `RunSucceeded` | `qa_verdict=fail ∧ dev_attempts < max` | `S-DEVELOPING` | 创建 `run(develop, n+1)`，附 QA 报告 |
| `T-020` | `S-QA` | `RunSucceeded` | `qa_verdict=fail ∧ dev_attempts ≥ max` | `S-HUMAN_REVIEW` | 通知人工；启动 `human_review_ttl` 定时器 |
| `T-021` | `S-REVIEW` | `RunSucceeded` | `review_verdict=pass` | `S-PR_OPEN` | **创建 PR（幂等）** |
| `T-022` | `S-REVIEW` | `RunSucceeded` | `review_verdict=fail ∧ dev_attempts < max` | `S-DEVELOPING` | 创建 `run(develop, n+1)`，附评审意见 |
| `T-023` | `S-REVIEW` | `RunSucceeded` | `review_verdict=fail ∧ dev_attempts ≥ max` | `S-HUMAN_REVIEW` | 通知人工；启动 `human_review_ttl` 定时器 |
| `T-024` | `S-PR_OPEN` | `PRMerged` | — | `S-DONE` ★ | 记录 `merged_at` / merge SHA；清理工作区（分支保留） |
| `T-025` | `S-PR_OPEN` | `CIFailed` | 模拟 CI 无结构化证据且 dev_attempts < max | `S-DEVELOPING` | 兼容模拟 CI，创建 `run(develop, n+1)` |
| `T-026` | `S-PR_OPEN` | `CIFailed` | 真实 CI 确认失败、有结构化证据或 dev_attempts ≥ max | `S-HUMAN_REVIEW` | 保留 CI 结果；通知人工；启动 `human_review_ttl` 定时器 |
| `T-027` | `S-PR_OPEN` | `PRClosed` | — | `S-ABANDONED` ★ | 记录 `pr_closed_unmerged`；清理工作区 |
| `T-042` | `S-PR_OPEN` | `CIPassed` | — | `S-PR_OPEN` ⟲ | 只记录 CI 通过事实（含 head SHA），继续等 PR 合并/关闭 |
| `T-043` | 任一非终态 | `PRMerged` | 已绑定 GitHub PR 合并且无在跑 Run | `S-DONE` ★ | 记录合并时间与 merge SHA，取消待执行 Run 和定时器，清理工作区 |
| `T-044` | 任一非终态 | `PRClosed` | 已绑定 GitHub PR 未合并关闭且无在跑 Run | `S-ABANDONED` ★ | 记录 PR 的关闭事实，取消待执行 Run 和定时器，清理工作区 |
| `T-045` | `S-HUMAN_REVIEW` | `CIPassed` | 人工等待由 CI 触发且已绑定 GitHub PR 检查通过 | `S-PR_OPEN` | 取消人工等待定时器，继续等 PR 合并/关闭 |
| `T-046` | `S-PR_OPEN` | `ReviewChangesRequested` | `revision_rounds < max_revision_rounds` | `S-REVISING` | 创建 `run(revise, n+1)`，记录审核评论上下文 |
| `T-047` | `S-PR_OPEN` | `ReviewChangesRequested` | `revision_rounds >= max_revision_rounds` | `S-HUMAN_REVIEW` | 通知人工（`revision_limit`）；启动 `human_review_ttl` 定时器 |
| `T-048` | `S-REVISING` | `RevisionPushed` | — | `S-PR_OPEN` | 在 PR 回写 `event=revision_pushed`（含轮次），回到等待 CI 与审核状态 |

真实 GitHub 轮询在记录 CI 终态之前重新核对绑定 PR 的编号、状态和 head SHA。
未获准重跑或重跑等待结束后，编排器在两次 PR 核对之间重新观察失败证据。网关确认
Actions 轮次已过期时，后续轮询跳过同一旧结果。PR head 变化时重新观察当前提交，包括
PR 恢复到之前 head 的情况。

### 2.1 通用规则（适用于全部**阶段态**）

阶段态 = `{S-PM_ANALYZING, S-BRAINSTORM, S-RFC_DRAFT, S-DEVELOPING, S-QA, S-REVIEW, S-REVISING}`。
这两条避免为每个阶段重复写七遍失败分支：

| ID | from | event | guard | to | side-effect |
|---|---|---|---|---|---|
| `T-030` | 任一阶段态 | `RunFailed` \| `RunTimeout` \| `RunStalled` | 未达阶段重试上限且 CI 返工未因目标过期或零改动受阻 | 同状态 ⟲ | 创建 `run(stage, n+1)`，附失败原因 |
| `T-031` | 任一阶段态 | `RunFailed` \| `RunTimeout` \| `RunStalled` | 已达阶段重试上限或 CI 返工目标过期或零改动 | `S-HUMAN_REVIEW` | 保留失败证据并通知人工；CI 返工受阻标记 `ci_repair_target_changed` 或 `ci_repair_no_change`，可继续观察该 PR；启动 `human_review_ttl` 定时器 |

> `RunTimeout` 与 `RunCancelled` 是 **Run 级**的区分。在 Task 级，
> 超时与失败走同一条路 —— Task 只关心"这次没成"，原因留在 `run.error_kind`。
>
> `RunStalled` 是 `RunTimeout` 的**子类**：两者都让 run 以 `TIMEOUT` 收尾、
> 走同一条重试/升人工路径；区别只在 `run.error_kind='RUN_STALLED'` 与
> `RunStalled` 事件里的证据（沉默时长、最后进展类型、owner 心跳、孤儿清理结果）。
> 不新增 Run 状态，是因为对调度而言"卡死"与"超时"的后续动作完全相同。

### 2.2 通用规则（适用于全部**非终态**）

| ID | from | event | guard | to | side-effect |
|---|---|---|---|---|---|
| `T-040` | 任一非终态 | `Cancelled` | 显式取消或 issue 关闭且无已绑定 PR | `S-ABANDONED` ★ | 取消在跑的 Run；销毁 Session；清理工作区；**取消两类 Task 级 timer** |
| `T-041` | 任一非终态 | `UnrecoverableError` | — | `S-FAILED` ★ | 保留现场供诊断；**不清理工作区**；**取消两类 Task 级 timer** |

`UnrecoverableError` 的判定标准是**窄**的，仅限：schema 迁移不兼容、
凭据永久失效、目标仓库不存在。**其余一切都应走重试或人工**，
否则系统会用 `S-FAILED` 掩盖本可恢复的问题。

### 2.3 回滚

本状态机**没有"回滚"状态** —— 回滚是 side-effect，不是位置。

| 场景 | 处理 |
|---|---|
| 代码要回滚 | 工作分支上 `git revert`，作为下一次 `run(develop, n+1)` 的一部分 |
| RFC 要推翻 | `T-016` 回到 `S-BRAINSTORM`，产出新 version 的 RFC（旧版经 `superseded_by` 保留） |
| 已合并的 PR 要回滚 | **超出 Task 生命周期** —— 开一个新 Task，其 feedback 为"回滚 X" |

最后一条是刻意的：已完成的 Task 是终态，不复活。
让终态可复活会让"这个 Task 到底做了什么"永远没有确定答案。

### 2.4 完备性自检

**可达性** —— 每个状态至少有一条入边：

| 状态 | 入边 |
|---|---|
| `S-NEW` | `T-001`（初态） |
| `S-PM_ANALYZING` | `T-002` `T-007` `T-030` |
| `S-NEED_CLARIFICATION` | `T-005` |
| `S-BRAINSTORM` | `T-003` `T-016` `T-030` |
| `S-RFC_DRAFT` | `T-004` `T-010` `T-030` |
| `S-RFC_READY` | `T-011` |
| `S-HUMAN_REVIEW` | `T-013` `T-020` `T-023` `T-026` `T-031` `T-047` |
| `S-DEVELOPING` | `T-012` `T-014` `T-019` `T-022` `T-025` `T-030` |
| `S-QA` | `T-017` `T-030` |
| `S-REVIEW` | `T-018` `T-030` |
| `S-PR_OPEN` | `T-021` `T-042`（自环） `T-045` `T-048` |
| `S-REVISING` | `T-046` `T-030` |
| `S-DONE` | `T-024` `T-043` |
| `S-REJECTED` | `T-006` `T-015` |
| `S-ABANDONED` | `T-008` `T-027` `T-028` `T-040` `T-044` |
| `S-FAILED` | `T-041` |

✅ 无不可达状态。

**出边** —— 每个非终态至少有一条出边：

| 状态 | 出边 |
|---|---|
| `S-NEW` | `T-002` `T-040` `T-041` |
| `S-PM_ANALYZING` | `T-003`–`T-006` `T-030` `T-031` `T-040` `T-041` |
| `S-NEED_CLARIFICATION` | `T-007` `T-008` `T-040` `T-041` |
| `S-BRAINSTORM` | `T-009` `T-010` `T-030` `T-031` `T-040` `T-041` |
| `S-RFC_DRAFT` | `T-011` `T-030` `T-031` `T-040` `T-041` |
| `S-RFC_READY` | `T-012` `T-013` `T-040` `T-041` |
| `S-HUMAN_REVIEW` | `T-014` `T-015` `T-016` `T-028` `T-040` `T-041` `T-045` |
| `S-DEVELOPING` | `T-017` `T-030` `T-031` `T-040` `T-041` |
| `S-QA` | `T-018`–`T-020` `T-030` `T-031` `T-040` `T-041` |
| `S-REVIEW` | `T-021`–`T-023` `T-030` `T-031` `T-040` `T-041` |
| `S-PR_OPEN` | `T-024`–`T-027` `T-042` `T-046` `T-047` `T-040` `T-041` |
| `S-REVISING` | `T-048` `T-030` `T-031` `T-040` `T-041` |

✅ 无非终态死端。四个终态 `S-DONE` / `S-REJECTED` / `S-ABANDONED` / `S-FAILED` 无出边（符合定义）。

---

## 3. `control_mode` —— 与状态正交的驾驶权维度

初稿 §18 说"任何阶段都可以 PAUSE → HUMAN_TAKEOVER → RESUME"。
如果把它做成状态链里的状态，**每个状态都要配一个暂停孪生态**，状态数直接翻倍。

它其实是一个**正交维度**：

```
task.status        业务走到哪    ──┐
                                   ├──▶  两者独立演进
task.control_mode  谁在驾驶     ──┘
```

| 值 | 含义 | Control Plane 的行为 |
|---|---|---|
| `auto` | AI 自动推进 | 正常派发 Run |
| `paused` | 暂停 | **不派发新 Run**；已在跑的 Run 继续到自然结束 |
| `human` | 人工接管中 | 不派发；人在同一分支、同一 RFC 上工作 |

### 3.1 `control_mode` 转移表

| ID | from | event | to | side-effect |
|---|---|---|---|---|
| `C-001` | `auto` | `HumanPause` | `paused` | — |
| `C-002` | `auto` | `BudgetExceeded` | `paused` | 通知；**status 不变** |
| `C-003` | `auto` | `HumanTakeover` | `human` | 执行已收尾才可接管；否则拒绝并提示先暂停 |
| `C-004` | `paused` | `HumanTakeover` | `human` | 执行已收尾才可接管 |
| `C-005` | `paused` | `HumanResume` | `auto` | 从当前 `status` 继续派发 |
| `C-006` | `human` | `HumanHandback` | `auto` | **前置条件见 §3.2** |

> `BudgetExceeded` 走 `control_mode` 而**不改 status**，是刻意的：
> 预算耗尽与业务进展无关。改 status 会丢失"当时做到哪了"这个事实。

人工驾驶控制入口为 `keel pause|resume|takeover` 与控制台
`POST /api/tasks/:id/control`，共用 `control/transition/control-mode.ts` 与
`control/task-control.ts`。C-002 继续由预算熔断负责。
读取模式、校验、变更模式与写事件在同一 task 行锁事务内完成；认领 Run 锁同一行，
Task 状态转移的乐观锁同时核对 status、control_mode 与 current_run_id，
避免迟到 worker 在暂停/接管后继续认领或覆盖新模式。

当前接管不会声称已强制中断另一个进程中的 Harness。RUNNING 或正在结算的轮次返回
CONFLICT；暂停后等待当前轮次收尾，再接管。暂停期间已完成但未推进的轮次，
由带准确 run/stage 的 NoTransition 证据在恢复后消费一次，不重新执行原阶段。

### 3.2 人工交还的前置条件

`C-006`（human → auto）**必须**满足：

> 人工在交还前，已提交一条 `A-State` 更新（说明这段时间做了什么、改了什么决策、留下什么未决问题），
> 以及**若人工完成了某个阶段**，一条对应的 `A-StageOutcome`。

否则会出两种问题：

1. 不提交 `A-State` → AI 接手时看到的事实还停留在接管前，会基于过时事实继续干活
2. 不提交 `A-StageOutcome` → 控制平面不知道该阶段已完成，会**再派发一次 AI 执行**

控制台与 CLI 的 C-006 要求提交人工交接说明，经 Proposal 校验后追加到新版 A-State，
模式变更与产物提交同一事务，保留原有事实、决定和问题。该入口只交还驾驶权，
不宣布任何阶段完成；完整 Human Harness 阶段提交的保留设计见下节协议。

### 3.2.1 保留设计协议：人工被建模为一种 Harness

这一协议要求在人工执行阶段时，控制平面**创建一个正常的 `run`**，
其 `harness_id = "human"`：

| | AI 执行 | 人工执行 |
|---|---|---|
| 记账单位 | `run(stage, n)` | `run(stage, n)`，`harness_id="human"` |
| 产出通道 | Proposal | **同一个** Proposal |
| 阶段结论 | `A-StageOutcome` | **同一个** `A-StageOutcome` |
| attempt 计数 | 计入 | **同样计入** |

于是不需要为人工新增任何并行路径 —— `T-017`（develop 成功 → QA）
对人做完的开发和 AI 做完的开发**是同一条转移**。

> 这一设计是 [`07-flows.md`](./07-flows.md) §4 的流程走查逼出来的，
> 也是"人工与 AI 使用同一套工程规范"（初稿原则七）**唯一可强制的形式**：
> 人和 AI 受同一条约束 —— **你的工作成果必须落成 Artifact，否则系统当它没发生过**。

当前 `controlTask(takeover)` 只安全切换驾驶权，不创建人工 Run；交还入口只提交
交接说明。上述完整阶段协议不构成该入口已实现人工阶段提交的声明。

---

## 4. Run 级状态机

### 4.1 状态

| 状态 | 终态 | 含义 |
|---|---|---|
| `PENDING` | | 已创建，尚未认领执行 |
| `RUNNING` | | 已认领执行；Session 可能尚未启动 |
| `SUCCEEDED` | ★ | Proposal 通过校验并提交 |
| `FAILED` | ★ | Harness 报错，或 Proposal 反复校验失败 |
| `TIMEOUT` | ★ | 超过该 stage 的硬上限，或进展沉默达到阈值（`error_kind='RUN_STALLED'`） |
| `CANCELLED` | ★ | Adapter 返回撤回结果，由编排器结算；接管或预算暂停本身不产生该状态 |

### 4.2 转移表

| ID | from | event | guard | to | side-effect |
|---|---|---|---|---|---|
| `R-001` | ∅ | `RunCreated` | — | `PENDING` | 分配 `idempotency_key` |
| `R-002` | `PENDING` | `ExecutionClaimed` | `control_mode=auto ∧ 并发守卫通过` | `RUNNING` | 写 `started_at`、harness 身份；随后才尝试启动 Session |
| `R-003` | `RUNNING` | `SessionStartFailed` | — | `FAILED` ★ | 记 `error_kind`，随后走 Task 重试/升人工 |
| `R-004` | `PENDING` | `Cancelled` | 预留契约，当前无执行入口 | `CANCELLED` ★ | 不作为已实现能力 |
| `R-005` | `RUNNING` | `ProposalAccepted` | — | `SUCCEEDED` ★ | 提交 Artifact；销毁 Session；结算成本 |
| `R-006` | `RUNNING` | `ProposalRejected` | `retries ≥ max` | `FAILED` ★ | 记录全部拒绝理由 |
| `R-007` | `RUNNING` | `ProposalRejected` | `retries < max` | `RUNNING` ⟲ | 把拒绝理由回灌给 Session |
| `R-008` | `RUNNING` | `HarnessError` | — | `FAILED` ★ | 销毁 Session；结算成本 |
| `R-009` | `RUNNING` | `TimerFired(wall_clock)` | — | `TIMEOUT` ★ | 收割 DB 状态；进程清理与成本按可得证据记录 |
| `R-010` | `RUNNING` | `Cancelled` | — | `CANCELLED` ★ | Adapter 撤回后结算已上报成本，pipeline 关闭 Session |

表中 event 表示生命周期触发条件，不保证存在同名持久事件。Run 没有共享纯转移表；
实际写入分散在认领、Proposal pipeline、编排失败结算与 timer/patrol。
`R-004` 保留原设计编号；当前 Task 的 `CancelRun` 仅记录意图，不能把它当作
`PENDING → CANCELLED` 已执行的证据。

成功由 pipeline 在提交 Artifact 的同一事务中把 Run 置为 `SUCCEEDED`；
失败结算只更新仍为 `RUNNING` 的行，并按实际 usage 入账。已打开的 pipeline
在 `finally` 关闭 Session；独立 timer/patrol 收割不等于进程内清理已经执行。
目前没有“所有终态自动保存 `A-Checkpoint`”的统一路径。

> `R-007` 是 Proposal 机制的关键一环：校验失败**不等于** Run 失败。
> 结构化产物写错了，先把错误告诉 Session 让它改 —— 这比直接判死重跑整个阶段便宜得多。

> `R-009` 只描述「DB 墙钟 timer 到期」这一条路径。进展沉默由进程内
> `StallSupervisor` 或独立 `Patrol` 直接在同一事务里把 run 置 `TIMEOUT`
> 并写 `error_kind='RUN_STALLED'`，随后经 `driver.advance(RunStalled)`
> 走 `T-030` / `T-031` —— 不新增 Run 级状态，也不绕过守卫：
> `UPDATE ... WHERE status='RUNNING'` 与 `rowCount` 检查仍是最终裁判。
> 详情见 `adr/0009-liveness-by-progress.md`。

实现核对：`concurrency/limits.test.ts` 验证认领与拒绝后仍为 `PENDING`；
`orchestrator/run-failure.test.ts` 验证提案重试、启动失败、撤回、超时与成本结算；
`task-control.test.ts` 验证接管要等执行收尾；`src/timer/reap.test.ts`、
`src/timer/patrol.test.ts` 与 `liveness/` 测试验证收割和进展判定。
它们是行为证据，C4 不静态比较本表。

---

## 5. 幂等与重放语义

事件投递是 **at-least-once**，控制平面可能重放事件流。
因此：**每个副作用都必须幂等，否则一次重放就会重复开 PR。**

### 5.1 幂等键

```
idempotency_key = `${task_id}/${stage}/${attempt}`
```

由 `run` 表的 `UNIQUE (idempotency_key)` 强制（不变量 `I3`）。

### 5.2 必须幂等的副作用

| 副作用 | 幂等实现方式 |
|---|---|
| 创建工作分支 | 先查分支是否存在；存在即复用（分支名由 `task_id` 决定，非随机） |
| push 提交 | 以 commit SHA 判重；相同内容不重复 push |
| **创建 PR** | 先按 `head` 分支查已有 PR；存在即复用其编号 |
| 创建 Session | 以 `idempotency_key` 查 `run`；已有 `session_ref` 即复用（需 `CAP-RESUME`） |
| 发通知 | 以 `(task_id, event_seq)` 去重 |
| 提交 Artifact | `UNIQUE (task_id, kind, key, version)` 天然幂等 |
| **启动 / 收割 timer**(issue #24) | 部分唯一索引 `(task_id, kind) WHERE state='pending'`:重复 StartTimer DO NOTHING;ConsumeTimer 只 UPDATE 仍 pending 到期行,0 行即 skipped(重放安全) |

### 5.3 重放规则

| 规则 | 说明 |
|---|---|
| **重放不得重新执行副作用** | 重放只重建投影（如 `A-State`），不调外部系统 |
| 副作用执行前先查幂等键 | 命中即跳过，并记一条 `SideEffectSkipped` 事件 |
| 控制平面必须确定性 | 不得在转移判定中使用 `now()`、随机数、或直接调 LLM。时间来自 event 的 `occurred_at`（`02-glossary.md`：Control Plane 硬约束） |
| 非确定性只允许在 Run 内 | LLM 调用一律发生在 Execution Plane，其结果经 Proposal 落成 Artifact 后才对控制平面可见 |

> 最后两条是本架构能被任何 durable execution 引擎（Temporal 等）承载的前提。
> 若控制平面里混入了 LLM 调用，重放就会得到不同结果，整个事实平面失去意义。
> 具体引擎选型见 `adr/0003`。

---

## 6. 超时配置

| 计时器 | 作用域 | 到期事件 | 默认值 |
|---|---|---|---|
| `wall_clock(run)` | Run | `RunTimeout` → `R-009` | progress 模式按 stage 硬上限（§6.1）；wallclock 模式为全局 180s；显式 `--wall-clock` 覆盖并打 warning |
| `clarification_ttl` | Task | `TimerFired` → `T-008` | **24h**(issue #24,`src/shared/timers.ts`) |
| `human_review_ttl` | Task | `TimerFired` → `T-028` | **24h**（11-05-human-review-ttl，`src/shared/timers.ts`；`KEEL_HUMAN_REVIEW_TTL_H` 可覆盖，`0` = 关闭调度） |

> `human_review_ttl` 到期只做「放弃并留证」：走 `T-028` 到 `S-ABANDONED`，
> **不自动 approve / reject / rework** —— 超时不该替人做决定，也不删任何证据。
> 与 `clarification_ttl` 同一套机制：`StartTimer` 武装、离开状态时 `CancelTimer`、
> `T-028` 的 `ConsumeTimer` 与状态变更同事务置 `fired`。
> 五条进入 `S-HUMAN_REVIEW` 的转移（`T-013` / `T-020` / `T-023` / `T-026` / `T-031`）
> 都会武装它；终态转移（`T-040` / `T-041`）取消两类 Task 级 timer。
> **存量兜底（issue #75）**：功能上线前就已停在 `S-HUMAN_REVIEW` 的任务没有进门转移
> 可走，由 `timer-worker` 每轮 drain 在收割前对账补齐缺失的 pending timer ——
> 只补 `control_mode='auto'`、`due_at = now + 生效 TTL`，`0 = 关闭`时不补，
> 已有 pending 行不改期限。已绑定 PR 的任务由 PR 收口，人工等待 TTL 不触发弃单。
>
> **issue 关闭对账（issue #82）**：poller 每轮把已 ingest、非终态的任务与 issue 现状
> 对齐。issue 已被关闭 → 发 `Cancelled` 走 `T-040`，弃单原因记 `reason='issue_closed'`
> 与 GitHub 返回的 `closed_at`（写进 `TaskStatusChanged` 的 payload），
> 让事件流能区分「人没来决策」与「工作对象已不存在」。
> 已绑定 PR 的任务由同仓的持久 PR 编号继续收口，issue 关闭不撤单。PR 合并后
> `Closes #n` 可以先关闭 issue。poller 独立观察绑定 PR；仅凭这个观察入口可以结算
> PR，不能启动开发阶段。GitHub 查询失败或已有 Run 正在执行时，留到下一轮核对。
>
> **PR 与 CI 观测（issue #132、#164）**：`S-PR_OPEN` 的 CI 结果只说明代码可交付，
> 不说明交付已完成。`CIPassed` 走 `T-042` 自环记录事实（payload 带 `head_sha`），
> 任务继续留在 `S-PR_OPEN`；poller 每轮观察 PR：
>
> - `merged=true` → `PRMerged` 走 `T-024` → `S-DONE`，payload 带 `merged_at` 与
>   `merge_sha`；
> - `closed=true` 且未合并 → `PRClosed` 走 `T-027` → `S-ABANDONED`，payload 带
>   `reason='pr_closed_unmerged'` 与 `closed_at`；
> - 仍 open → 读取绑定 PR 当前 head 的最新检查结果。无人上报、排队和运行中继续等待。
> - 实际检查失败 → 只有可定位到同一个 Actions 首轮失败时，才登记后请求重跑失败 job，
>   每个任务的 PR 与 SHA 最多一次。仍失败或无法重跑时，保留检查、失败步骤与链接并等待人工。
>   人工重跑后转绿只解除 CI 引起的等待。代码返工要求修复理由，以及当前 PR、SHA、失败检查和失败步骤。
>   基线对照由人工在隔离且条件可比的环境核实。现有 GitHub 检查名称和步骤不能证明两次执行可比。
>   `T-014` 在任务事务里检查失败证据和返工历史，并随派发记录证据事件序号、失败指纹和目标。
>   每个任务最多派发三次 CI 定向返工。相同目标的重复审批保留人工等待。下一轮 develop 收到修复理由和 CI 证据。
>   启动 develop 前核对工作分支 HEAD 与获准的 SHA。发现不符时按 `T-031` 返回人工等待。
>   等待超时、观测过期或网关不可用时保留观测结果或错误。只有模拟 CI 失败能经 `T-025` 自动派发 develop。
> - 任务已离开 `S-PR_OPEN` 时，绑定 PR 仍可经 `T-043` / `T-044` 结算，并清除尚未运行的轮次。
>
> 未合并关闭后，若 issue 仍 open 且带注册 label，poller 可为同一 issue 创建新 Task
> （复用原 GitHub Feedback，并追加一条不可变的 `redrive:<previousTaskId>` 说明
> Feedback 作为 PM 上下文）；`keel run-issue <url> --redrive` 提供同一动作的手动入口。
>
> **外部 PR 审核与原分支返工**：Task 处于 `S-PR_OPEN` 且绑定 PR 仍 open 时，
> 仅当配置了非空可信审核者名单时才启用外部审核识别（默认关闭）。
> 每轮从 PR 评论中挑选满足全部条件的最新一条：
>
> 1. 非 Keel 自己发出的评论（按已持久化的 PR 评论 ID 与 `<!-- keel:... -->` 标记排除）；
> 2. 作者在 `KEEL_REVIEW_TRUSTED_REVIEWERS` 名单内；
> 3. 末行严格匹配 `<!-- review:v1 verdict=<pass|changes> sha=<40位提交> -->`（配置共享密钥时还须带 `sig=<64位小写hex>`）；
> 4. `sha` 严格等于当前 PR 的 head 提交（旧提交上的审核一律忽略）；
> 5. 若配置了 `KEEL_REVIEW_HMAC_SECRET`，`sig` 必须等于 `HMAC-SHA256(secret, "<owner>/<repo>#<pr_number>:<verdict>:<sha>")`（小写十六进制）。
>
> - `verdict=pass`：不做任何事（合并不归 Keel），其他评论照旧不读。
> - `verdict=changes`：未达 `KEEL_REVIEW_MAX_ROUNDS`（默认 `2`）时走 `T-046` 进入 `S-REVISING`（在原 PR 分支以远端当前 head 为基础合并目标分支，不变基不强推，只修审核问题并跑完验证后普通 push），回写 `keel:v1` 进度评论（`event=revision_pushed`，带轮次）后走 `T-048` 回到 `S-PR_OPEN`；达到上限时走 `T-047` 转入 `S-HUMAN_REVIEW` 并回写 `event=revision_limit`。返工中验证失败按既有 `T-030` / `T-031` 规则重试或转人工并回写原因。
> - 幂等：同一条审核评论按 `(repo_id, pr_number, comment_id)` 与 `(task_id, pr_number, head_sha)` 持久去重，进程重启后也不重复返工。
> - 配置项：`KEEL_REVIEW_TRUSTED_REVIEWERS`（默认空，即关闭）、`KEEL_REVIEW_HMAC_SECRET`（默认空，不校验签名）、`KEEL_REVIEW_MAX_ROUNDS`（默认 `2`）。

> **独立 timer worker(issue #26)**：方案 A/B 的收割由编排进程内执行
> （澄清 branch / watchdog setTimeout）；进程崩溃后到期无人收割。
> `src/timer/worker.ts` 的 `drainAllDueTimers` 由独立进程定期跑 ——
> 澄清 TTL → `T-008`；人工裁决 TTL → `T-028`；run 墙钟 → `reapTimeoutRun`（仅 `RUNNING` 标
> `TIMEOUT`，带 `RUNNING` guard）→ `T-030`/`T-031`。并发安全：
> `SKIP LOCKED` + `WHERE status='RUNNING'`，双 worker 不双投。
> 启动示例：`scripts/timer-worker.ts`。
>
> **常驻前提**：独立巡检挂在这个 worker 的常驻 drain 循环里
> （`keel timer-worker --interval <ms>`）。单次 drain 也会跑**一轮**巡检，
> 但只有常驻循环才会持续扫描；进程崩溃后的卡死 run 要等 worker 启动 /
> 下一轮 drain 才被处理。

### 6.1 每 stage 策略：沉默阈值与硬上限

「卡死」按**进展信号**判定，不按总耗时 —— 长不等于卡住。`develop`
合法跑 10 小时是常态，旧 `180s` 一刀切会误杀。

| stage | `silenceMs`（无新进展） | `hardCapS`（总墙钟兜底） |
|---|---|---|
| `pm` | 5m | 30m |
| `brainstorm` | 10m | 2h |
| `critic` | 10m | 2h |
| `rfc_draft` | 10m | 2h |
| `develop` | 20m | 12h |
| `qa` | 10m | 2h |
| `review` | 10m | 2h |
| `revise` | 20m | 12h |

豁免与降级：

- **human**：不判沉默、不设默认硬上限（`hardCapS: null`）；
- **无 `CAP-STREAM`**：拿不到进展事件，`progressSource` 降为 `'none'`，
  只保留硬上限；
- **显式 `--wall-clock <秒>`**：覆盖所有 stage 硬上限（逃生阀），
  并在启动时打 warning；
- **`KEEL_LIVENESS_MODE=wallclock`**：整体退回改造前的全局 180s，
  进程内 watchdog 与 DB timer 行为不变；非法值启动失败，不静默回退。

硬上限仍由 `wall_clock` timer 承担（harness `--max-time` 作单轮双保险）；
巡检**不重复计时**，只消费策略表。

### 6.2 两层检测

| 层 | 位置 | 覆盖的故障 | 判据 |
|---|---|---|---|
| 进程内 `StallSupervisor` | 编排进程 | 进程活着、模型静默（挂起、死循环、流断） | 单调时钟上 `now - lastProgressAt ≥ silenceMs` → `interrupt('stalled')` |
| 独立 `Patrol` | timer worker | 编排进程崩溃 / 被 SIGKILL，无人中断 | `owner_heartbeat_at` 过期且沉默超过该 run 持久化的 `silence_ms` |

两者互补，职责不重叠。`run_liveness.silence_ms` 由 supervisor 启动时写入，
巡检只读它 —— 独立进程无法重算策略，重算会把 human / 无信号 run 误判成卡死
（NULL 表示「不做沉默判定」）。巡检用 `stall_reported_at` 做幂等 claim，
并发 worker 只收割一次。

判定结果：

- run → `TIMEOUT`，`error_kind='RUN_STALLED'`；
- 事件 `RunStalled`，payload 带 `silence_ms` / `last_progress_at` /
  `last_kind` / `owner_heartbeat_at` / `source`(`supervisor`|`patrol`) /
  `orphan_killed`；
- Task 级走 `T-030`（重试）或 `T-031`（升人工），与 `RunTimeout` 同路。

**保守方向**：遥测写失败、liveness 行缺失、启动时间无法校验时，
一律**不收割**（宁可由硬上限兜底），绝不误杀活着的长任务。

---

**下一篇**：[`06-artifacts.md`](./06-artifacts.md) —— 转移表中出现的 `A-*` 产物的具体 schema。
