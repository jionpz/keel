# 后端规范 · Autonomy First 风险授权与人工停止点治理（`#362` / `#363`）

> 本文描述当前 `jstack managed` 运行时的风险授权边界、高自治预设（`high_autonomy`）与人工停止点分类边界；架构决策背景见 [ADR-0023](../../adr/0023-autonomy-first-runtime.md)，动态安全硬底线与双端协同行为不变量由 `src/control/managed/hard-lines-invariants.test.ts` 与 `liveness.test.ts` 持续验证。

---

## 1. 设计原则

1. **统一策略来源，不建第二套状态机**：所有自动推进、代答与外部动作均受同一套 `repo` 红线配置 + 持久 `DelegationPolicyVersion` 约束，并通过 [managed 状态机](../../managed-state-machine.md) 推进。运行态能力由 `src/control/managed/autonomy-runtime.ts`（`resolveAutonomyRuntimeCapabilities` / `readRepoAutonomyCapabilitiesInTx` / `computeNextAttemptSlice` / `isBudgetedPolicyRevocationBlocked` / `isAnyPolicyRevocationBlocked`）单一收口，不再在控制面各处散落重复查询与分叉判断；带预算策略撤销阻断、提交元数据树摘要不变规范化与干净提交回执恢复对所有预设统一生效。
2. **可逆性阈值匹配（向上兼容易逆任务）**：`DelegationPolicy` 规则的 `reversibility` 作为**最大允许风险上限**——规则声明 `partially_reversible` 时可匹配 `reversible` 与 `partially_reversible` 请求（`decision-acceptor` 对非 `approval` 类请求仍守住非 `reversible` 不由 E1/E2 代答的底线；`approval` 类规则仍须精确非通配选择器）。
3. **区分“修改敏感代码”与“执行生产副作用”**：
   - 在 `conservative` 默认模式下，`DEFAULT_PROTECTED_PATHS`（含 `.github/workflows/**`、`migrations/**`、`docs/schemas/**`、`deploy/**`、`infra/**`、`.env*` 等）与 `DEFAULT_MAX_AUTO_MERGE_FILES = 30` 默认启用；
   - 当仓库所有者显式启用 `high-autonomy`（`repo.autonomy_preset = 'high_autonomy'` 且已发布/生效对应 `DelegationPolicy`）时，仅保留用户显式声明的 `repo.protected_paths` 与硬 `must_stop` 动作，`.github/workflows/**`、`migrations/**`、`docs/schemas/**` 从静态路径红线转为**加强评审（`elevated_review` + 敏感代码评审清单）**。
4. **调查与可逆修复先于等人**：`ticket-context` 显式要求在信息不足或失败时先读取日志/代码/测试并尝试可逆修复；除非命中硬红线、`scope_paths` 超出 workflow 总边界或授权缺失/已撤销，不得用空泛的“请确认是否继续”占用人工注意力。

---

## 2. 现有停止点全量盘点与去留分类

> 覆盖 `src/control/managed/` 与 `src/cli/` 中所有会写出 `MUST_STOP`、`WAITING_HUMAN`、`PAUSED` 或返回 `owner_required` 的运行时路径。

### 2.1 机械恢复（Deterministic Recovery — 不应消耗人工注意力）

| 触发点 | 当前位置 | 原状态 / 动作 | 处置与规范说明 |
|---|---|---|---|
| PR 分支头与基准证据漂移（`HEAD_MISMATCH` / stale PR） | `check-gateway.ts`、`merge-controller.ts`、`workflow-archive.ts`、`ticket-gates.ts`、`head-drift.ts` | 永久 `PAUSED` / 死锁 | **已在 `#361` 修复为确定性重验**：识别远端/本地 head 漂移并在预算内失效 stale 证据回 `execute` / `verify` / `CHECKING` 重验（`MT-054`~`MT-058`）。 |
| PR 必需检查 `CHECK_NOT_TRIGGERED` / `CHECK_TIMEOUT` | `check-rework.ts`、`check-gateway.ts` | 直接 `PR_CHECKS_FAILED` -> 等待或消耗返工 | **新增单次自动重观测（`MT-059`）**：若 PR 仍开放、head SHA/授权/控制代次均有效且此前未自动重观测过，自动消耗唯一 1 次重观测机会回到 `CHECKING`；第 2 次仍失败才入 `WAITING_HUMAN`。 |
| 分支 `behind` base 或 merge 409/同步冲突 | `action-merge-store.ts`、`ticket-rework.ts`、`head-drift.ts` | 冲突超限后 `PAUSED` | **保留预算内自动同步返工**：前 `MANAGED_MERGE_SYNC_LIMIT` 次自动回 `execute` merge/rebase；耗尽后才停在 `PAUSED` 等待人工解冲突。 |
| Harness 瞬态不可用 / 超时 / 429 | `ticket-gates.ts`、`workflow-runtime.ts`、`ticket-stage-gates.ts` | 退避重跑；`elevated_review` 原直接报错暂停 | **对齐退避重跑**：`ticket-gates` 延续退避阶梯；`elevated_review` 遇 `HARNESS_UNAVAILABLE` / `RUN_TIMEOUT` 时按阶段退避回排再重审，耗尽预算再降级 `PR_READY + WAITING_HUMAN`。 |
| 进程崩溃 / outbox `UNCERTAIN` / 租约过期 | `action-gateway.ts`、`ticket-resume.ts` | 启动恢复与对账 | **保留确定性恢复**：由对账逻辑确认真实远端结果，仅在真实不可调和异常时暂停并写明诊断。 |

### 2.2 授权内自主判断（Delegated Autonomy — 通过 `high-autonomy` / `DelegationPolicy` 消减）

| 触发点 | 当前位置 | 原状态 / 动作 | 处置与规范说明 |
|---|---|---|---|
| 修改 `migrations/**`、`.github/workflows/**`、`docs/schemas/**` | `redline-policy.ts`、`merge-controller.ts` | 默认静态红线 -> `PR_READY + WAITING_HUMAN` | **`high_autonomy` 下改为加强评审**：不再阻塞自动合并，由 `HIGH_AUTONOMY_SENSITIVE_CODE_PATHS` 自动触发 `elevated_review`（含不可逆迁移/CI 权限/Schema 兼容性核对清单）与 required checks 门禁。 |
| 改动文件数超过 `max_auto_merge_files`（默认 30） | `merge-controller.ts`、`redline-policy.ts` | 自动合并降级 `WAITING_HUMAN` | **`high_autonomy` 默认 `max_auto_merge_files = 0`（不限文件数）**：改为由测试覆盖与 review 门禁把关；保守模式下保留阈值 30。 |
| Workflow 总 scope 内的 `scope_expansion` | `ticket-scope.ts`、`decision-acceptor.ts`、`ticket-gates.ts` | 硬编码一律 `owner_required` 等人 | **开放受控委托**：当扩展路径全部落在 `workflow_scope_paths` 内且不命中有效 `protected_paths` 时，标记 `scope_expansion:expandable` 约束；匹配带显式 `scope:` 选择器的 `delegated` 规则即可由天问自动接纳并扩圈；通配 `' * '` 或越界扩展仍硬性阻断。 |
| 可逆的技术设计选型（`kind = 'design'` / `'preference'`）与恢复/复验策略（`kind = 'recovery'`） | `decision-acceptor.ts`、`autonomy-policy.ts` | 若无高自治策略默认 `owner_required` | **`high-autonomy` 预设覆盖**：预设策略显式委托 `design` / `preference` / `recovery` 在 `test` / `dev` 等非生产环境的可逆/部分可逆裁决；Omitted `decision.kind` 默认归类 `'recovery'` 而非随意阻断。 |
| `verify` 定向复现或环境抖动导致的二次验证放行 | `ticket-rework.ts`、`ticket-gates.ts`、`autonomy-policy.ts` | 需策略授权方可自动回 `verify` | **`high-autonomy` 预设显式授权 `ticket.verify.targeted-rework`**：带通过的定向检查且经策略授权时直接免审批回 `verify` 重验（同 SHA 二次失败仍阻断防无限循环）。 |

### 2.3 确需所有者决定 / 硬红线（Retained Hard Redlines — 每一项均对应真实风险与回归测试）

| 触发点 | 当前位置 | 风险依据 | 回归验证 |
|---|---|---|---|
| jstack 固定包声明的 `must_stop` 动作（如 `git push --force`、删库、绕过安全机制） | `ticket-gates.ts`、`ticket-rework.ts`、`ticket-runtime.ts` | 不可逆破坏、数据丢失或绕过审计链 | `autonomy-policy.test.ts` 与 `ticket-runtime.test.ts` |
| 超出 `workflow_scope_paths` 的越界文件改动 | `ticket-stage-gates.ts`、`ticket-scope.ts` | 破坏并行多 ticket 写隔离边界或修改无关核心模块 | `autonomy-policy.test.ts` |
| 所有者显式保留的 `repo.protected_paths`（非默认值）或精确规则未覆盖的资源/动作 | `merge-controller.ts`、`decision-acceptor.ts`、`action-authorization.ts` | 仓库所有者主动锁定的高敏路径与未授权资源 | `autonomy-policy.test.ts`、`merge-gateway.test.ts` |
| 命中 `DelegationPolicy` 的 `deny` 规则，或所有者调用 `policy-revoke` 撤销策略 | `decision-acceptor.ts`、`action-authorization.ts`、`policy-store.ts` | 所有者明确禁止或已收回授权，必须秒级阻断 | `autonomy-policy.test.ts`、`decision-store.test.ts` |
| 超出预算上限（`attempts` / `rework_count` / 第二次重观测失败 / `HEAD_DRIFT_LIMIT`） | `check-rework.ts`、`head-drift.ts`、`tianwen-supervisor.ts` | **`conservative` 保留 `WAITING_HUMAN`；`high_autonomy` 转干净非业务退出**：`CHECK_REOBSERVE_EXHAUSTED`（授权仍有效）与 `HEAD_DRIFT_LIMIT` 先进入受控冷却 `PAUSED`（`non_business_exit`），到期重观测或再超限及 `CI_REWORK_LIMIT` / 监督救援预算耗尽时干净终结为 `FAILED` 并写入明确 `retry_condition`（保留在自治率统计分母，绝不伪造 `CANCELLED`；同工作流独立兄弟任务继续推进）；授权失效（`AUTHORIZATION_UNAVAILABLE`）或安全类 `head_drift` 仍走 `WAITING_HUMAN`。 | `autonomy-policy.test.ts`、`human-escalation-last.test.ts` |
| `merge_pr.review_rework_limit`（受信外部审核达返工上限） | `pr-review-poller.ts`、`escalation-policy.ts` | 属真实代码意见分歧/取舍，保留 `WAITING_HUMAN` 等待所有者裁决（不自动强合）。 | `pr-review-poller.test.ts` |
| 缺少必须的 `elevated_review` 通过证据或 `required checks` 未全绿 | `merge-controller.ts`、`check-gateway.ts` | 不允许跳过质量门禁与精确 SHA 证据合并 | `autonomy-policy.test.ts`、`merge-gateway.test.ts` |
| `must_stop` / 权限不足以外的阶段异常导致超出预算无法继续 | `ticket-gates.ts`、`workflow-store.ts` | 隔离故障任务防阻塞其他节点，同时交由上层或人工接管 | `workflow-runtime.test.ts` |

---

## 3. CLI 显式开启与可审计字段

- **新仓库或更新仓库配置**：
  - `keel register-repo <git-url> --autonomy-preset high-autonomy --owner <OWNER> --confirm [...]`
  - 开启高自治预设必须显式传 `--owner` 与 `--confirm`；除非命令行显式传入 `--protected-paths` / `--max-auto-merge-files`，否则自动落库 `autonomy_preset = 'high_autonomy'` 与 `max_auto_merge_files = 0`；并由 `resolveHighAutonomySensitiveGovernance` 强制执行敏感代码（`HIGH_AUTONOMY_SENSITIVE_CODE_PATHS`：`.github/workflows/**`、`migrations/**`、`docs/schemas/**`）不降级保护：
    - 配置了 `--elevated-review-profile` 时自动开启 `elevated_review = 'on'`，将自定义 `--elevated-paths` 与 `HIGH_AUTONOMY_SENSITIVE_CODE_PATHS` 取并集，并清空此前由降级保护写入的 `protected_paths`；
    - 缺省 `--elevated-review-profile` 时强制在 `protected_paths` 中保留 `HIGH_AUTONOMY_SENSITIVE_CODE_PATHS` 并输出明确 CLI 警告，绝不静默清空敏感路径红线；
    - 显式 `--elevated-review off`（除非 `--protected-paths` 显式保留全部 `HIGH_AUTONOMY_SENSITIVE_CODE_PATHS`）或无 profile 时传 `--protected-paths none` 或 `--elevated-paths none` 一律以退出码 1 拒绝；
    - 合并前由 `evaluateMergeGovernance`（传入 `autonomyPreset`）再次 fail-closed 复核：即使历史库行存在 `protected_paths = []`，无有效 `elevated_review = 'on' + profile` 仍硬降级 `redline`（`WAITING_HUMAN`）。
  - 同时原子（Control 事务）发布或更新 `autonomy-first-preset` 委托策略。
- **已有项目单独发布预设策略**：
  - `keel managed policy-publish --preset high-autonomy --project <PROJECT_ID> --owner <OWNER> --confirm [--required-checks check1,check2] [--expires-at <ISO>]`
- **立即撤销**：
  - `keel managed policy-revoke <policy-id> --owner <OWNER> --reason <REASON> --confirm`
  - 撤销后控制面在 `recheckDecisionAuthority` 与 `authorizeAction` 立即拦截待决决策与自动合并。

### 高自治下的计数与新证据（#492）

- 高自治执行产生可恢复的干净提交时，协议回执恢复计数只作审计。登记本次恢复后，下一轮不能因该计数刚达 3 而拒绝核验。派发额度、提交来源、工作区、写入者退出、范围与独立验收仍须满足。
- 已完整重评 3 次的待决请求，在高自治下仍可响应变更。只更新事实时按当前及最近 20 次确定性复查未见过的指纹做确定性复查，累计 10 次后仍有效。仓库配置或策略版本变化可重新归因；同一事实、冷却中或已有人工裁决不触发。扫描与锁内判断均保留保护。
- 协议 2.0 并行验收遇到尚未记录的未结评审意见时，高自治允许继续返工，包括与验证失败合并处理。历史意见的摘要与原因用于避免重复派发，不证明问题已解决。验证、独立评审和提交绑定不变。仅验证失败、旧协议和外部评审仍有各自的恢复条件。

回归见 `checkpoint-recovery.test.ts`、`human-escalation-last.test.ts` 和 `ticket-autonomous-cycle.test.ts`。以上不改变保守模式限额。

---

## 4. 授权范围来源矩阵与跨目录治理（#502）

高自治仓库中，规划器产出的 `managed_workflow_node.scope_paths`（`plan_hint`）与所有者真实授权边界分离，由 `resolveEffectiveScopeAuthorityInTx` / `evaluateAutoScopeExpansionAuthorizationInTx` 与 `inspectChangedPathsSecurity` 统一仲裁：

| 来源标识（`scopeOrigin`） | 典型产生途径 | 真实所有者上限（`ownerCeilingPaths`） | `plan_hint` 越规划跨目录提交（`high_autonomy`） | `conservative` / 显式拒绝 / `protected_paths` / 符号链接逃逸 |
|---|---|---|---|---|
| `repo_default_unrestricted` | 仓库未设置窄 `default_scope_paths`（或显式 `*`）接入 `managed-ingress` | 实时 `repo.default_scope_paths ?? ['*']` | **允许原位自动扩圈并交付**（需有效 `DelegationPolicy` 含 `scope:` 委托且无 `deny`/`owner_required` 否决） | **硬拦截**（`SCOPE_VIOLATION` / `PROTECTED_PATH_TOUCHED` / `SYMLINK_ESCAPE`） |
| `repo_owner_narrow` | 所有者通过 `register-repo --default-scope-paths ...` 声明窄范围接入 | 实时 `repo.default_scope_paths` | 允许在该窄范围内跨节点目录提交，**超出窄范围即拦截** | **硬拦截** |
| `workflow_explicit` / `child_scope_followup` | 显式绑定工作流 `scope_paths` 或跨工作流受控扩圈子单 | `intersect(workflow.scope_paths, liveRepoDefaultScopePaths)` | 仅在工作流与仓库实时交集内原位扩圈 | **硬拦截** |
| `legacy_unknown` | 无 `scopeOrigin` 历史存量绑定 | 保守保留 `workflow.scope_paths`（与实时 `repo.default_scope_paths` 取交集） | **保守继承**旧工作流范围不自动放宽，仅在既有绑定范围内生效 | **硬拦截** |

- **规则优先级**：`deny > owner_required > delegated`。任意激活策略的 `deny` / `owner_required` 规则命中任一候选路径即一票否决。
- **符号链接与路径穿越防护**：所有执行完成、提交采纳、WIP 中断恢复、决策恢复与外部 head-drift 检查均先执行 `inspectChangedPathsSecurity`（校验路径规范、Git `120000` 符号链接目标、工作区真实路径及 `.git` 隔离），并将合法仓内链接目标纳入 `protected_paths` 与范围检查。
- **迁移与回滚**：
  - 存量仓库或已运行工作流默认以 `legacy_unknown` 保守保留原边界；重新接入或通过 `keel register-repo <url> --default-scope-paths <paths>` 可随时收敛或调整仓库授权上限；
  - 若需立即回滚宽授权：执行 `keel register-repo <url> --default-scope-paths <narrow-paths>`（实时收缩已绑定仓库流）或 `keel managed policy-revoke <policy-id> --owner <OWNER> --reason <REASON> --confirm`（秒级收回自动扩圈授权）。

### 仓库预检与实际授权（#629）

`doctor` 与控制台仓库预检只读当前已登记的策略和路线包。目标为 `branch_ready` 不检查远程委托，`pr_ready` 只检查推送建 PR 的已知范围，`merged` 再检查默认分支的精确合并规则。监督恢复单独显示有没有本地部分可逆恢复的显式候选规则。

有效策略不是执行许可；运行项未核验时，即使静态配置没有阻断，控制台也不会标为绿色就绪。真实工作分支、PR 证据、预算、GitHub 权限、分支保护和 CI 仍由运行时核验。若缺少委托，先用 `keel managed policy-list --project <UUID>` 查看范围；预检不会发布、修改或扩大任何权限。
