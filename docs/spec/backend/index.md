# 后端开发规范

> 按**当前实现和测试**编写；这里仅导航到能说明实际约束的文档，不给每个条目复制一份会过期的「已填/完成日期」。

改动前：先读 [文档权威来源](../../README.md) 和对应的实现与测试。managed 阶段/状态看 [当前状态机](../../managed-state-machine.md)。

## 规范索引

| 规范 | 约束与适用场景 |
|---|---|
| [Directory Structure](./directory-structure.md) | 三平面结构、边界规则、生成物纪律、import 写法 |
| [Database Guidelines](./database-guidelines.md) | 角色身份写入（`keel_control` / `keel_execution`）、SECURITY DEFINER、乐观版本号、错误映射、测试隔离 |
| [Error Handling](./error-handling.md) | `Result<T>`、`ErrorKind` 注册表、`retryable` 语义、防假绿 |
| [Quality Guidelines](./quality-guidelines.md) | 质量门槛、测试分层、mock 纪律、验收凭据、禁用模式、review 清单 |
| [Harness Adapter](./harness-adapter.md) | 子进程环境隔离（宿主运行时变量）、同 Run 多轮 state 定位、argv 以当前 CLI 版本为准 |
| [Executor Isolation](./executor-isolation.md) | 宿主直连执行边界：控制面凭据与嵌套变量剥离、私有 Git 工作区校验与进程组回收（OS 沙箱已按 ADR-0021 退役） |
| [Model Routing](./model-routing.md) | 项目不预设模型、部署方 profile 按 harness/stage/role 配置、managed 阶段墙钟上限 `timeout_s`、allowlist 启动期预检先于 ingest |
| [Git Workspace](./git-workspace.md) | managed 私有裸仓库基线、锁与工作树边界 |
| [GitHub Provider](./github-provider.md) | host 解析单一事实源、`KEEL_GITHUB_API_ROOT` 优先级、空白配置 fail-closed、GHES 测试点、token 三来源与启动期 fail fast |
| [GitHub 原单接入](./ingress-poller.md) | 每仓库 `issue_label`、分页与 `truncated`、来源占用、接续、局部退避与投影 |
| [Issue Writeback](./issue-writeback.md) | 仓库回写开关、持久投递、v1 评论标记、失回执对账与投递 |
| [CLI Lifecycle](./cli-lifecycle.md) | 分发层统一关池（`finally`）、常驻循环 SIGTERM 必跳出、监听不叠加、关池失败不改退出码、常驻角色单实例 advisory lock |
| [Decision Acceptance](./decision-acceptance.md) | 项目决定/委托版本、E3/E1 确定性接纳、request revision CAS、唯一决议与角色权限 |
| [Tianwen Supervisor](./tianwen-supervisor.md) | 天问主动自治监督：停滞识别、确定性优先恢复、受控救援预算与跨任务系统修复单对账 |
| [Autonomy Risk Policy](./autonomy-risk-policy.md) | Autonomy First 风险授权预设、停止点全量台账、敏感代码加强评审与单次自动重观测 |
| [Stop Rule Catalog](./stop-rule-catalog.md) | 停机与拦截规则全量台账（`#500` / `#497`）：跨层消费点、双端遮挡与执行票归属 |
| [Autonomy Evaluation](./autonomy-evaluation.md) | 接单资格不可篡改盖章、双口径生产自治评测指标、95% Wilson CI 与 10 场景故障回放 |
| [Ticket Execution](./ticket-execution.md) | jstack 单 ticket 固定包、阶段门禁、阶段墙钟与租约、execute/verify 检查分工、verify/review 证据绑定、must-stop DecisionRequest、scope 检查与 branch_ready/pr_ready 边界 |
| [Workflow Routing](./workflow-routing.md) | jstack XS/S/M/L/XL route 包、依赖图校验、节点调度、scope、证据复用、archive 与双投影 |
| [Action Gateway](./action-gateway.md) | action intent / ExecutionPermit / 持久 outbox、受控 push 与 PR、required checks 与准确 SHA 的 `pr_ready` |
| [PR Description](./pr-description.md) | PR 标题模板回退与 header 校验、问题/根因/改动/验证章节、artifact 来源、兼容标记 |
| [Service Runtime](./service-runtime.md) | 单一 `serve` 入口、角色健康、公平调度、SIGTERM 边界、一致性备份与隔离恢复校验 |

**暂无统一日志模块规范**：不保留没有对应实现的空白 `logging-guidelines.md`。已有日志脱敏、健康检查和审计要求以各运行模块的实现、测试及上表具体规范为准。

**文档语言**：中文；代码标识符、类型、命令保持英文。
