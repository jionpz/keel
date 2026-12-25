# 01 · 总览

> 当前唯一产品路径为 jstack `managed`，定义源与运行职责见 [ADR-0011](./adr/0011-jstack-tianwen-runtime.md)、[ADR-0020](./adr/0020-remove-legacy-v01-and-linux-sandbox.md)、[ADR-0021](./adr/0021-host-harness-execution-and-codex.md) 与 [ADR-0024](./adr/0024-ai-native-autonomous-cycle.md)。
> 早期 `legacy-v01` 历史契约已固化至 Git 标签 `archive/legacy-v01-final`，不再作为当前功能设计源。

---

## 1. Keel 是什么

> 让 AI、人工、多个 Agent、多个模型、多个 Harness 在**同一套软件研发流程**中长期协作的运行层。

当前产品由 jstack 定义路线、ticket、provider、工具策略和门禁，由 Keel 持久推进：

```
GitHub Issue → route/依赖图 → ticket(execute → verify → review → land) → 受控网关 → archive
```

- `branch_ready`：交付本地分支与准确 commit；
- `pr_ready`：受控 push/PR 且准确 head SHA 的 required checks 全部通过；
- `merged`：在 `pr_ready` 基础上 PR 完成合并并对账确认已合并后，对应节点才归档。

工作流全部节点 `ARCHIVED` 才进入 `DONE`。当前运行时接受协议 `2.x`（`protocol_version` 匹配 `^2\.\d+$`、`execution_model="autonomous_cycle"`，单逻辑任务零 planner 直通物化、单租约连续执行 + 并发独立 `verify || review` + 确定性零 LLM `land`），内置默认 `pr_ready` 路线包（`config/default-route-package.json`）并允许通过 `--route-package` 或 `KEEL_JSTACK_ROUTE_PACKAGE` 覆盖（[ADR-0028](./adr/0028-protocol-ceiling-and-overridable-default-package.md)），同时对外统一投影 8 个顶层生命周期（`READY / RUNNING / WAITING / NEEDS_OWNER / PAUSED / DONE / FAILED / CANCELLED`）；非 `2.x` 包与违反控制面权限天花板/安全下界的包在校验与接入阶段直接拒绝，已落库历史记录保持不可变。天问拥有只读工作区调查能力并先处理持久决策请求与跨任务热点错峰协调，确定性接纳器依据有效项目规则与委托策略决定自动接纳还是聚合成 `NEEDS_OWNER` 决策卡升级人工。详细状态与失败路径见 [managed 状态机](./managed-state-machine.md)。

---

## 2. 中心不变量与三平面模型

> **事实必须持久化；Session 只是临时计算资源，不是事实来源。**

由不变量推出三个职责域，**每个平面的定义性特征是它"不许做什么"**：

| 平面 | 职责 | 硬约束 |
|---|---|---|
| Control Plane | 调度工作流图、执行状态转移、接纳天问决策、驱动动作网关 | 不直接调用 LLM；转移逻辑可确定性重放（`C3` / `C4`） |
| Fact Plane | PostgreSQL 持久化事实表（工作流、ticket、阶段证据、决策台账、outbox）与私有 Git 镜像 | 只由 Control Plane / 授权网关写入 |
| Execution Plane | 宿主直连 `omp` / `pi` / `claude` / `codex` 执行单阶段或推理 | 不直接写 Fact Plane（`C2`）；只返回结构化提案/结果 |

隔离与授权细节见 [执行隔离](./spec/backend/executor-isolation.md) 与 [动作网关](./spec/backend/action-gateway.md)。

---

## 3. 分层与周边工具边界

```
Workflow → Ticket Stage / Tianwen → HarnessAdapter → 宿主 Harness（omp / pi / claude / codex）
```

**Keel 长期不做**：自己实现 coding agent、自己实现模型推理、替代 CI、做通用工作流引擎。

| 组件 | 负责 | 与 Keel 的边界 |
|---|---|---|
| 宿主 Harness | 单次会话内的推理与代码修改 | 保留用户宿主配置，但剥离控制面/数据库/GitHub 凭据环境变量 |
| jstack | 路线、阶段、provider、工具策略与门禁定义 | Keel 消费内容寻址固定包；已绑定任务不随升级漂移 |
| CI / GitHub | 代码验证与 PR 合并目标 | Keel 通过只读回读与受控 outbox 网关交互 |
| PostgreSQL + Git | 状态持久化与私有工作区隔离 | 每个节点使用独立私有 Git 克隆，不共享宿主工作目录 |

---

**下一篇**：[`02-glossary.md`](./02-glossary.md) —— 核心领域术语。
