# ADR-0024 · AI Native 极简自治闭环：自主工作轮次、天问主动协调、前置集成与可解释预算账本

- **Status**: **Accepted** — 2026-12-09（关联议题 `#428`、跨仓配套 `jstack#187`）
- **关联议题与前置决策**: `#428`、`jstack#187`（`ADR-0015`）、`ADR-0011`、`ADR-0014`、`ADR-0018`、`ADR-0019`、`ADR-0021`、`ADR-0022`、`ADR-0023`。

---

## Context

`ADR-0023`（Autonomy First）建立了 `high_autonomy` 风险预设、天问监督器与 99% 自治评测体系，但在真实持续运行中仍存在四项结构性过度控制与资源误判：

1. **逐阶段 BPM 游标与仪式损耗**：`v1.0` 包强制所有任务先启动独立 `ROUTING` LLM 规划会话（含 `.plan-<id>` 克隆），再逐阶段认领 `execute → verify → review → land` 共四次独立会话。其中 `land` 阶段启动完整 LLM 会话仅输出最终被 `persistLandCompletionInTx` 确定性重算覆盖的 PR 元数据；`execute` 在已有干净合规提交但末尾回执 JSON 格式瑕疵时，仍先记 `FAILED` 再耗费下一轮 LLM 会话重复确认。
2. **天问调查工具空白与单协程队头阻塞**：`ticket-stage-runner.ts` 将天问 `decide` 硬编码为 `allowed_tools: []`（缺乏只读工作区调查能力），`decision-acceptor.ts` 拦截授权内非 `answer` 型（`approve` / `defer`）提案，且 `keel serve` 单协程 `runCoordinator` 将 `decision / supervise / workflow` 串行耦合，长耗时规划或诊断会阻塞其他已完成工作流归档。同时缺少跨活跃任务的共享路径热点前置协调，且 `SCOPE_FOLLOWUP_WORKFLOW:` 子工作流未纳入自动对账。
3. **`behind / dirty + pending/missing CI` 等待死锁**：`check-gateway.ts` 在 `CHECKING` 的 `PENDING` 分支未前置识别 `dirty`（GitHub 不生成 `refs/pull/<n>/merge`，导致 `pull_request` 检查永不触发）与 `behind`，超时后 `check-rework.ts` 仅原地 `AutoReobserve` 而不触发 `syncTicketBranchWithBase`，最终冷却耗尽被判为 `FAILED`。
4. **自然墙钟与阶段认领次数误杀可恢复任务**：`adaptive-rescue-store.ts` 用 `now - created_at` 纯墙钟对比 4 小时救援上限（把 CI 排队、依赖等待、模型冷却与人工等待计入执行耗时），`ticket-store.ts` 对每次阶段认领（含纯机械基线同步后的重验）均扣减 `task.attempts`，导致正常等待或机械同步任务过早触顶 `FAILED`。

---

## Options

### Option A：新建第二套自治工作流引擎或改写 PostgreSQL 持久化状态枚举
- 另起一套无阶段记录的状态表，或将 `managed_ticket_task.status` 的 14 个持久化状态直接替换为 6 个新枚举。
- **拒绝**：破坏唯一引擎原则、`C1–C4` 不变量、`033` SQL `managed_execution_permit_available()` 许可守卫、终态不可变触发器与存量 `v1.0` 在途任务兼容性。

### Option B：仅在现有四阶段外层叠加新的 AI 规划器或更多异常分支枚举
- 保留 5 轮 LLM 会话与逐阶段认领扣费，仅继续为特定错误码堆砌补丁分支。
- **拒绝**：违背奥卡姆剃刀，不能实质减少控制路径、延迟与会话失败面。

### Option C：双仓显式协商 `protocol_version: "2.0"`（`autonomous_cycle`）+ 保留底层客观证据与三平面边界（选用）
- 与 `jstack#187` 显式协商 `protocol_version: "2.0"`（`execution_model: "autonomous_cycle"`），分离作者可组合工作能力、独立隔离 `verify`/`review` 义务与控制面确定性 `land` 结算；在运行控制层消除冗余会话，同时继续向现有 PostgreSQL 持久表写入客观证据记录。

---

## Decision

1. **默认自主工作轮次（`protocol_version: "2.0"` / `autonomous_cycle`）**：
   - 在已开启 `high_autonomy` 且绑定 `2.0` 包的仓库，正常 Issue ingress 默认走自主轮次；旧 `1.0` 包与在途任务按原契约运行，未知协议版本显式报错拒绝，绝不静默降级。
   - **简单单目标任务免独立 LLM planner**：`ROUTING` 对适用单交付物请求直接提交单逻辑节点图并物化 ticket（省去 `.plan-<id>` 克隆与 40-turn 规划会话）；复杂多依赖请求仍走无环 DAG 规划或按需受控拆分。
   - **单轮作者闭环与干净提交权威结算**：作者在同一轮内自由调查、实现、自测与纠错；只要进程已确认退场且留下作用域内、符合提交策略且无弱化测试的干净新提交（且未返回 `blocked`/`must_stop`/`requested_action`），非关键回执格式缺失直接由 Control 依据 Git 权威提交结算 `execute` 证据，零重跑确认。
   - **独立隔离验收并行化与 `land` 零 LLM 确定性结算**：在同一认领租约内，对候选提交在隔离只读检出/新鲜上下文中并行运行独立 `verify`（优先执行已绑定确定性验证契约）与独立 `review`（裁剪作者自述，命中敏感路径照常跑异构 `elevated_review`）；未通过时将验证与评审具体反馈合并一次性交回原作者，全部通过后由 Control 直接确定性合成 `land` 证据并入队 `managed_action_outbox`，彻底消除第四轮 `land` LLM 会话与重复阶段认领扣费。
2. **天问实际推进与协调解耦**：
   - 为天问 `decide` 按 `tianwen` profile 开放严格排除 `edit`/`write`/`bash` 的只读工作区调查工具；`decision-acceptor` 在有效 `DelegationPolicy` 支撑下接纳 `answer` / `approve` / `defer` 委托提案（硬红线与未授权 `requested_action` 仍强制 `owner_required`）。
   - 将 `keel serve` 单协程 `runCoordinator` 拆分为 `decision`、`supervise`、`workflow` 独立并发循环；补齐 `SCOPE_FOLLOWUP_WORKFLOW:` 对账、预算继承与评测豁免；支持同 `(repo_id, base_branch)` 共享路径热点的跨任务优先级与依赖协调，并对同根因需人通知去重合并。
3. **前置 `behind / dirty` 交付恢复**：
   - `check-gateway` 在 `CHECKING` 期间尽早观测远端 PR `baseSha`/`headSha`/`mergeableState`：遇 `dirty` 立即转冲突修复而不空等超时；遇 `behind` 且检查缺失/未就绪时提前触发 `syncTicketBranchWithBase`。纯机械无冲突基线同步保留作者原业务提交、不重跑 `execute`、不扣减语义返工与编码 `attempts`，仅在新组合树上补齐必需验证/评审与远端检查。
4. **统一可解释预算账本与顶层纯生命周期投影**：
   - 预算账本从持久事实严格区分 `active_execution_ms`（实际阶段运行与语义返工）、`external_wait_ms`（CI/合并槽/依赖/模型冷却，期间释放 Worker）、`human_wait_ms` 与端到端 `delivery_slo_ms` / 显式 owner `deadline_at`；自适应救援时长上限仅计量活跃执行时间，不以 4h 自然墙钟误杀等待中的健康任务，且重试/拆分/重启绝不重置原始接单 SLO 与累计成本。
   - 在 `src/control/managed/state-machine.ts` 提供 100% 纯函数顶层生命周期投影（`READY | RUNNING | WAITING | NEEDS_OWNER | PAUSED | DONE | FAILED | CANCELLED` + 责任方与下一步可执行动作/唤醒条件），在不改动底层 14 个持久化状态与 `C1–C4` 门禁的前提下收敛观测心智负担。

---

## Consequences

- **实质减法**：常规单票任务从 `5 次独立 LLM 会话 + 4 次阶段认领` 降至 `1 次作者工作轮次 + 独立验证/评审 + 0 LLM 确定性交付`，消除 `land` 独立 LLM 轮次、回执格式重跑轮次与 `behind + pending/missing CI` 30 分钟盲等。
- **不变底线**：零新增数据库表，100% 保持 `C1–C4`、三平面角色权限隔离、`ExecutionPermit` / `UNCERTAIN` 对账、独立验收/加审证据链与存量 `v1.0` 包向后兼容。
