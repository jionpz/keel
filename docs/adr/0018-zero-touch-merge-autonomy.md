# ADR-0018 · Zero-Touch Merge 与红线分级自治

**Status**: Accepted — 2026-12-04，owner 确认按建议推进（Spec #229，T1 #230）
**Date**: 2026-12-04
**Related**: ADR-0011、ADR-0012、ADR-0014、ADR-0017；GitHub #229、#230–#235。

## Context

`origin/main`（`v0.2.0`）已完成 `managed` GitHub Issue 自动接入（ADR-0017）、四阶段执行与 `PR_READY` 观测，但在“非必要不让人介入”方面仍存在三个结构性断点：

1. **最后一步仍需人工审并与收拾现场**：`completion_target` 止步于 `pr_ready`，`action` 写死为 `push_and_pr`，且 `managed_action_intent` 的 `UNIQUE (task_id, action)` 约束锁死了同一 ticket 无法多轮重推或追加 `merge_pr` 动作；
2. **常规失败仍依赖人工批复或卡死**：`verify` 检查失败常落入人工确认返工，`PR_CHECKS_FAILED` 缺少自动提取 CI 失败摘要并回流修复重推的闭环；
3. **天问代决与项目记忆过度保守**：`decision-acceptor` 仅放行字面一致的 E3 历史决定与写死默认选项的 E1 规则，项目记忆摘要也只停留在 `DRAFT`。

如果后台编排在测试失败、CI 失败、常规工程决策或 PR 合并处频繁停下来等待人工，Keel 相对直接使用 Claude Code 等 Harness 就无法提供足够的异步无人吞吐价值。

## Options

| 方案 | 机制 | 评价 |
|---|---|---|
| A. 维持 `pr_ready` 终点 + 人工合并 | 由外部或人工点审点合 | 并发吞吐仍受限于人工瓶颈，无法证明后台无人价值 |
| B. 无条件全自动合并 | 任何改动只要 CI 绿就合并 | 缺少仓库级红线分级，高危迁移/工作流/Schema 变更缺乏最后一道护栏 |
| **C. 红线分级 Zero-Touch Merge** | **红线外全自动自愈、独立交叉评审与受控 `merge_pr`；命中红线动态降级 `PR_READY + WAITING_HUMAN`** | **兼顾常规任务零介入吞吐与高危边界 fail-closed 安全** |

## Decision

采用 **方案 C（红线分级 Zero-Touch Merge）**，拆分为 T1–T6 垂直切片推进（#230–#235）：

1. **新增 `completion_target = 'merged'` 与受控 `merge_pr` 动作**：
   - `JstackRoutePackage` / `JstackTicketPackage` 的 `completion_target` 扩展为 `'branch_ready' | 'pr_ready' | 'merged'`；
   - `ManagedActionIntent` / `ManagedExecutionPermit` 的 `action` 扩展为 `'push_and_pr' | 'merge_pr'`；
   - `managed_ticket_task` 新增 `'MERGING' | 'MERGED'` 状态；
   - `managed_action_intent` 唯一约束由 `UNIQUE (task_id, action)` 演进为 `UNIQUE (task_id, action, head_sha)`，允许单 ticket 在自愈返工后对同一 PR 推送新提交并追加 `merge_pr` 动作意图。
2. **仓库级红线策略与动态降级**：
   - `repo` 新增 `merge_method`（默认 `'squash'`，可选 `'merge'` / `'rebase'`）、`delete_branch_on_merge`（默认 `true`）、`protected_paths`（默认 `['.github/workflows/**', 'migrations/**', 'docs/schemas/**']`，`NULL` 取默认、`[]` 显式清空关闭路径红线）与 `max_auto_merge_files`（默认 `30`，`0` 表示不限文件数）；
   - `land=merged` 任务在合并前确定性核对 `baseline..HEAD` 改动文件：未命中红线且全部门禁通过则自动执行 `merge_pr`；命中红线或超阈值时自动降级为 `PR_READY + WAITING_HUMAN`，PR 与全绿 CI 证据已就绪，仅需人工确认。
3. **常规失败全自动自愈（T2 / T3）**：
   - `verify` 失败在返工额度内携带结构化失败证据直接回流 `execute` 修复；
   - `PR_CHECKS_FAILED` 拉取脱敏 CI 失败摘要后在 `ci_rework_limit` 内自动回流修复并以新 `head_sha` 重推重验；
   - `merge_pr` 前分支落后或轻度冲突先尝试同步再重验重推。
4. **独立评审门禁与 `merge_pr` 网关（T4）**：
   - `review` 强制 fresh 只读上下文、绑定准确 `reviewed_commit` / `diff_digest` 且 `0 open findings`（配置了独立 `review` 模型槽位时自动异构交叉评审）；
   - `merge_pr` 使用远端 `sha` 乐观锁防止合并竞态，网络不确定进入 `UNCERTAIN` 并通过 `getPullRequest` 回查确认 `merged === true`。
5. **天问 E2 接纳与项目记忆受控自动发布（T5）**：
   - 补齐 `observed_fact_refs` 核验、E2 语义复核、可逆工程决策放行与真实 `max_cost_usd` / `max_tokens` 预算核验；
   - 通过确定性校验的项目记忆 `DRAFT` 摘要自动发布为 `ACTIVE`，保留人工即时回滚与 `epoch` 实时失效。
6. **不变量不变**：`keel_execution` 对 Fact Plane 仍保持零写权限；天问与执行器不能修改 `DelegationPolicy` 或仓库红线策略；红线与授权变更只能由本机 owner 显式配置。

## Consequences

- **正面**：常规低风险任务从 GitHub Issue 接入到代码合入、分支清理与关单全链路无需人工介入；同时高危路径与超规模变更保留自动降级护栏。
- **权衡**：多轮 `push_and_pr` 与 `merge_pr` 使单个 ticket 生命周期更长，需要严格依靠 `(task_id, action, head_sha)`、`head_sha` 绑定及 `UNCERTAIN` 回查防止并发竞态。
- **回退方案**：将仓库 `merge_method` / `protected_paths` 设回严格基线或把 `completion_target` 保持为 `pr_ready`，即可立即退回人工确认合并模式；`T1` 数据库迁移支持完整 `down 1` 回退。
