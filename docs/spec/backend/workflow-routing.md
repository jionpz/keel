# jstack 路线图与多 ticket 工作流

> 范围：JT-04。jstack 负责判断 XS/S/M/L/XL、拆分 ticket 并给出依赖图；
> Keel 只做确定性校验、节点调度、阶段执行与证据归档。Keel 不自行重新规划，
> 也不把旧 `legacy-v01` 任务迁入新表。

## 1. 两层固定包

### 1.1 route 包

默认使用内置 `config/default-route-package.json`（`protocol_version="2.0"`、`execution_model="autonomous_cycle"`、`planning_contract="advisory"`、`completion_target="pr_ready"`），也可按 `repo.route_package_path > KEEL_JSTACK_ROUTE_PACKAGE > 内置默认包` 优先级使用任意兼容 `2.x`（`^2\.\d+$`）的外部路线包 JSON（含历史 JStack `3.x` `managed-export --route --protocol-version 2.0` 导出包或自定义 `2.x` 包）覆盖；`source_commit` 与可选 `source_version` 仅作为审计元数据记录，不再做单提交硬锁：

- `route_rules`：五档规模与 ticket 数量范围；
- `direct_single_ticket_sizes`：允许零 planner 直通的单节点规模列表；
- `stage_templates`：四个固定阶段及对应 provider、`provider_path`、gate、`tool_profile`（与 `tool_policy.stages` 一致，须满足控制面阶段权限天花板）；
- `instructions`：route、stages、`must_stop`、plan 全文；
- `tool_policy`（必需，其中 `harnesses` 可省略或为空对象；已知内置 Harness 一律以 Keel `BUILTIN_HARNESS_TOOL_MAPPINGS` 为唯一权威）、`must_stop`（必需，允许 `actions` 为空数组但控制面内置 `sudo` / `rm-rf` / `force-push` 不可削弱基线）、`obligations`（必需）、`archive_gate`；
- `sources`：所有来源路径、SHA256、字节数（要求路径无重复，且 `instructions.route` / `stages` / `plan` 与各阶段 `provider_path` 均能匹配 `sources` 摘要，不再硬编码 JStack 内部目录名）；
- `content_digest`：排除本字段后的 canonical JSON SHA256。

阶段表的 `Tier` 列不由 Keel 消费，语义见 jstack 的 `stages.md`。

五档规则：

| 规模 | ticket 数 | 单 ticket 规模 |
|---|---:|---|
| XS | 1 | XS |
| S | 1 | S |
| M | 1–3 | 不超过 M |
| L | 2–12 | XS/S/M |
| XL | 2–20 | XS/S/M |

所有 managed ticket 固定 `execute → verify → review → land`。XS/S 也强制 review，
这是后台写路径的安全覆盖，不声称与交互式 jstack 路线完全相同。

### 1.3 自主规划能力协商（`planning_contract: "advisory"`）

当绑定包显式协商 `protocol_version="2.0"`、`execution_model="autonomous_cycle"` 且 `planning_contract="advisory"`（例如自定义 `2.x` 路线包或历史 JStack `3.x` `managed-export --route --protocol-version 2.0 --planning-contract advisory` 导出包）时：

- `route_size`、`route_rules` 与 ticket `size`（`XS..XL`）仅作为参考估计，不再限制图节点数量范围，也不要求节点必须拆为 `XS/S/M` 或锁定 `XS/S` 直通；
- `tryBuildDirectAutonomousPlan` 取消 `6000` 字符长度截断（仅保留 `[Epic]`/多节点显式拆票信号判断与工单请求 16000 字符系统容量上界），允许大型单一交付单节点直接入图；
- `managed_workflow_node.ticket_size`（迁移 `051`）支持持久化 `XS/S/M/L/XL`；
- DAG 无环、依赖存在性、唯一 `key`/`ticket_id`/`external_issue`、归一化相对 `scope_paths`（落入已授权 `workflow.scope_paths`）、`sources`/`content_digest` 完整性及独立 `verify`/`review` 义务保持强制；
- 兼容矩阵：未声明 `planning_contract="advisory"` 的 `2.0` 包维持 `strict` 规则；旧 `1.0` 包、来源提交不匹配的包或不支持该字段的旧版契约均确定性拒绝，避免静默误读。

### 1.2 ticket 包

节点物化时，Keel 从固定 route 包与节点定义生成 `JstackTicketPackage`。
ticket id、标题、阶段模板与 provider 均来自 route 包；节点额外保存
`depends_on`、`scope_paths`、`acceptance`。ticket 包摘要写入
`managed_ticket_task.package_digest`，任务运行期不再读 jstack 工作区。

## 2. 计划校验

`commitManagedWorkflowPlan` 在提交图之前拒绝：

- route 规模缺失或 ticket 数不在对应范围；
- XS/S ticket 规模不一致，或 ticket 大于整体路线；
- 重复 key、ticket id、external issue；
- 自依赖、依赖不存在、循环依赖、没有根节点；
- 注：无环多依赖扇入节点（例如 `r -> a, b -> c` 或独立根 `a, b -> c`）允许提交；物化阶段按确定性顺序逐个集成分支产出，发生冲突时标记 `DEPENDENCY_HANDOFF_CONFLICT` 并暂停；
- scope path 非相对规范路径，或越出 workflow `scope_paths`；
- route 包/来源/阶段模板摘要被篡改；
- ticket 引用的 provider profile 不在固定 tool policy 中；
- issue 已被 `legacy-v01` 或另一个 managed 所有者占用。

自动规划与手动提交共用校验逻辑。Keel 在检查路径格式和 workflow 范围前去掉
ticket 目录 scope 的尾部斜杠，并合并同一路径的重复写法。全仓通配符仍须写为 `*`。
计划正文、摘要和节点 scope 均使用规范化后的路径。

通过校验的计划写入 `managed_workflow_graph`，计划正文与摘要不可变；
图版本递增。只有节点尚未物化、尚未执行时才能显式 `replan`，旧版本标记
`SUPERSEDED`，已绑定任务不跟随新图。

规划上下文会补充 Keel 的 ticket 身份规则与 `plan_scope_guidance` 口径：拆分同一个来源 issue 时，每个节点使用稳定且唯一的 `ticket_id`，例如 `215-1`、`215-2`。来源 issue 归工作流持有，节点的 `external_issue` 可引用已明确指定的独立子 issue，每个引用最多出现一次。同时引导 planner 在 `facts.scope_paths` 边界内把实现任务必然触碰的伴生测试目录/文件、共享 patterns/components/mocks、规格文档与模块配置文件一并纳入 `scope_paths`（跨多目录时优先写目录前缀），避免执行超时或提交阶段误报越界。`workflow-retry` 重新规划时，如果上一次结果是 `plan_rejected`，上下文会携带该次校验诊断，最多 2000 字符。

## 3. 节点与调度

工作流状态：

```
ROUTING → READY → RUNNING → WAITING_HUMAN / WAITING_GATEWAY → READY → DONE
                         ↘ PAUSED / FAILED / CANCELLED
```

节点状态：

```
PENDING → READY → RUNNING → WAITING_HUMAN / WAITING_GATEWAY
        → PR_READY → ARCHIVED
        ↘ FAILED / CANCELLED
```

`tickManagedWorkflow` 默认兼容单步推进模式（`inlineTicket=true`），而在 `keel serve` 的解耦执行池中由编排协调协程以 `inlineTicket=false` 调用：

1. 无图时：由于运行时仅接受 `2.0`（`autonomous_cycle`），只要请求不包含 `[Epic]` 或显式多节点依赖拆票标记，`tryBuildDirectAutonomousPlan` 零 planner LLM、零临时克隆直通构建单节点图并在同一轮 `inlineTicket=false` 调用内直接物化为 `READY` ticket（协商 `planning_contract="advisory"` 时放开 `6000` 字符限制并支持 `XS..XL` 估计规模）；多 ticket / `[Epic]` 请求仍调用 jstack planner 校验并提交图；
2. 图已存在时先同步全部节点状态、对 `PR_READY` 节点执行 `archive`，再物化全部依赖已满足的 `PENDING` 节点并重算工作流状态，不内联等待 `READY` ticket 执行（`claimManagedWorkflow(..., { skipInlineTicket: true })` 会跳过仅剩已物化 `READY`/`RUNNING` ticket 的工作流）；
3. 单步模式（`workflow-tick` / `workflow-worker`）仍在无未物化节点时推进一个 `READY` 节点的一个阶段；完整状态与优先级见 [managed 状态机](../../managed-state-machine.md)。

当工作流以 `remote_mirror` 从 bare mirror 克隆规划临时工作区或物化节点独立副本时，控制面经 `GitWorkspace.withManagedMirrorLock` 在同仓 per-repo 文件锁内执行克隆，避免与 `prepareManagedBaseline` 对同一 bare mirror 的 `git fetch` / `update-ref` 并发竞态。

`claimManagedWorkflow` 区分执行尝试与纯协调/同步认领：规划后对 `READY` 工作流的图调度以及来自 `WAITING_HUMAN` / `WAITING_GATEWAY` / `PAUSED` 的状态同步认领不消耗 `managed_workflow.attempts` 预算，且无协调工作或仅剩运行中 ticket 时直接跳过，避免多 worker 场景下空转烧穿预算。当 `attempts >= max_attempts` 时：若仍有 ticket 处于 `RUNNING` / `MERGING` / `CHECKING` / `PR_OPENED` / `WAITING_GATEWAY`，仅释放过期租约并记录 `ManagedWorkflowBudgetDeferred` 等待在途票落地；若已有未归档节点到达 `PR_READY` / `MERGED` / `DONE`，允许完成同步与归档；仅当无在途或已成功待归档节点时才触发 `ManagedWorkflowBudgetExhausted`（存在已 `ARCHIVED` 节点时暂停为 `PAUSED`，否则终止为 `FAILED`），并在 `last_error` 与事件中附带 `ATTEMPT_LIMIT` 与最近认领时间线诊断。通过 `workflow-retry` 重试因预算触顶而 `PAUSED` 的工作流时，会保留历史 `attempts` 并自动按 `attempts + 5` 扩容 `max_attempts`。

独立节点只等待自己的依赖闭包。一个节点进入 `WAITING_HUMAN` 不会阻塞无依赖关系的
根节点；依赖它的节点仍保持 `PENDING`。

依赖只有到 `ARCHIVED` 才满足，不能绕过完成门就启动下游。多个依赖提交必须位于同一条历史线上，Keel 用 `git merge-base --is-ancestor`
选出确定的覆盖 commit 作为下游基线；分叉历史直接拒绝，不做隐式合并。

## 4. scope 与工作树

每个节点有独立 Git 副本，分支名 `ai/wf-<workflow8>-<node-key>`，基线来自
workflow baseline 或已归档依赖节点输出 commit。根节点从注册源仓库复制，
下游从覆盖全部依赖的前驱私有仓库复制，不向宿主写回 refs 或对象。
Control Plane 使用 `clone --no-local --no-checkout`，不借用源对象库或硬链接；
旧 linked worktree 拒绝执行并保留原现场。数据库 `worktree_path` 与 CLI
`--worktree-root` 沿用名称，仅表示存储路径。工作树必须干净，HEAD 必须等于绑定输入；
有证据的超时恢复例外见 [ticket-execution.md](./ticket-execution.md)。

`execute` 成功后，Keel 用 `git diff --name-only baseline..HEAD` 重新计算改动文件；
每个路径必须落在节点 `scope_paths` 的某个前缀下。越界改动使阶段失败，
任务暂停为 `SCOPE_VIOLATION`，不会把越权提交带入 verify/review/land。

阶段执行器不 push、不创建 PR。`pr_ready` 目标的 `land` 只登记 `push_and_pr`
action intent，外部副作用仍由 action gateway 与 check gateway 承担；
`branch_ready` 目标的 `land` 只写 branch/commit handoff，不创建 action intent
或 outbox，ticket 直接进入 `DONE`。

协调器持有父 workflow 行锁后，按当前图的节点状态汇总，在同一事务更新父状态并记录回写。`claimManagedWorkflow` 在 `READY` 工作流分支对齐与 `syncWorkflowNode` 一致的 `FAILED` 节点可恢复条件，当一张子票暂停/进入监督诊断（节点保留 `FAILED`）而独立兄弟票仍在 `RUNNING` 时直接跳过无变化协调认领，直到暂停子票真正恢复可推进态才精确同步，消除多节点并发执行期间 `READY ↔ RUNNING` 紧自旋（#721-29）。CI 返工也在更新父状态前锁定同一行。升级前残留的 `PAUSED / CHECK_FAILED` 可在后续轮询恢复。协调器检查当前图存在 CI 返工或升级人工的事件，且已无失败节点。恢复后沿用现有归档证据检查。

## 5. 证据与复用

每个成功阶段写一条 `managed_workflow_evidence`：

- workflow、graph version、node；
- stage、input commit、diff digest；
- stage/gate digest、branch；
- target digest、result digest、evidence digest。

target digest 绑定 stage、节点 ticket id、scope、acceptance、输入 commit、diff 与
branch。`verify` / `review` 若找到同 workflow、同 stage、同 target 的 `VALID` 证据，
可把阶段标为 `REUSED` 并引用来源 evidence id；不会重复调用模型。

review 要求 rework 或 verify 的 check 未通过时，该节点的 verify/review/land 证据
失效；重新 execute 产生新 commit 后 target 改变，旧证据不能复活。未通过的 verify
不写入证据，同一提交上再次 verify 必须真实重跑。execute 经恢复决定确认原提交时，该节点
同一提交上旧的 execute 证据失效，由这次确认的证据取代。缺 gate、旧 SHA、旧 diff、伪造摘要均被拒绝。

## 6. 取消与静止边界

`managed workflow-cancel --workflow <workflow-uuid> --graph-version <N> --reason '...'`
只能取消命令指定的准确图版本。版本必须等于 workflow 当前图版本（未提交图时为 0）；
缺失、过期或不匹配时返回冲突且不写入任何取消副作用。

取消只在静止边界提交，并在同一事务中先锁定、复核再写入。workflow 或任一 ticket
仍为 `RUNNING`，或任一未归档节点关联的 outbox 仍为 `EXECUTING`、`UNCERTAIN`、
`SUCCEEDED` 时，整体拒绝取消；这些事实必须先结算、回查或归档。通过检查后：

- workflow 置为 `CANCELLED`，清除 workflow lease；
- 非终态 ticket 与待答 decision 置为 `CANCELLED`，ticket 递增
  `control_generation` 并清除 lease；
- 本流程的 `PENDING` / `LEASED` outbox 置为 `BLOCKED`，`VALID` permit 置为
  `REVOKED`；
- `ARCHIVED` 节点及其 claim 保持原样，`FAILED` 节点与 `DONE` / `FAILED` /
  `CANCELLED` ticket 保留原状态；其余未归档节点置为 `CANCELLED`，释放本流程持有
  且不属于归档节点的 `ACTIVE` claim，允许新 workflow 认领。

所有历史 stage、graph、evidence 与 claim 审计记录都保留，取消不改写历史事实；终态（`DONE` / `CANCELLED` / `FAILED`）工作流的工作树目录与 bare mirror 基线引用在保留期满后（默认 24 小时，可通过 `KEEL_WORKTREE_RETENTION_HOURS` 调整，或手动执行 `keel managed worktree-prune`）按安全边界自动回收，并写入 `ManagedWorkflowWorktreesPruned` 审计事件。若绑定远端 PR 已被关闭且未合并（`closed && !merged`），控制面会在检查/合并/归档/监督路径确定性取消该节点、释放其 `ACTIVE` claim，并在无其他活跃兄弟节点时收敛父工作流为 `CANCELLED`（保持原 GitHub Issue `OPEN`）；人工亦可通过 `workflow-cancel --reconcile-closed-target <TARGET_UUID>` 核对已关闭 PR 并结案。成功取消的同一 `workflow_id + graph_version` 可幂等重试：再次返回成功，
不重复递增代次，也不释放已转交给新 owner 的 claim。`CANCELLED` workflow 是终态，
`workflow-retry` 必须拒绝；`FAILED` 与 `CANCELLED` 终态工作流均会释放父流程及未归档节点的 `ACTIVE` claim，并支持经 `keel managed issue-redrive` 重驱。

新基线或新固定包必须创建新 workflow。已执行的图不能 `replan`，旧 workflow 的
stage/evidence 也不能跨 workflow 冒充新图通过。

## 7. archive

`archive` 是工作流完成门，不是远程 Issue 自动关闭器。归档要求：

- `pr_ready` 目标下 ticket 已到 `PR_READY`，或 `branch_ready` 目标下已到 `DONE`；
- execute、verify、review、land 的最新尝试成功或复用，输出 head、包、门禁摘要与当前
  `VALID` workflow 证据匹配；
- handoff 提供准确 40 位 head SHA，工作树仍干净，当前 HEAD 与 diff 均匹配 handoff；
- `pr_ready` 目标还要求当前远端 PR 与原绑定一致，且仍开放或已经合并。
  check gate 必须为 `READY`，与持久 check 观察绑定同一 head、分支和证据摘要。

归档写 `archive` 证据并记录 archive gate 摘要；成功后节点变 `ARCHIVED`，所有节点
归档后 workflow 变 `DONE`。归档失败写节点 `FAILED` 与持久错误；无其他可推进节点时
workflow 为 `PAUSED`，修复后用 `workflow-retry` 重新尝试完成门。`archive` 证据明确注明“远端 issue 的关闭仍需受控写入口”，
不把本地归档冒充远程关闭。

## 8. 两套投影

- legacy：`task / run / event`，`legacy-v01`；
- managed workflow：`managed_workflow*`，`jstack-managed-v1`。

CLI：

```bash
pnpm keel work inspect workflow:<uuid>
pnpm keel managed workflow-list
pnpm keel managed workflow-retry --workflow <uuid> [--node <node-key>]
pnpm keel managed workflow-cancel --workflow <workflow-uuid> --graph-version 2 \
  --reason '停止已到静止边界的工作流'
```

`workflow-retry` 只把失败节点恢复为 `READY`，保留原 attempt 预算与当前阶段；
ticket 已达到完成目标时只重试 archive，不改写已结束 ticket、不重新执行四阶段。
`ARCHIVED`、`CANCELLED` 与工作流终态不可回退。

控制台只读 API：

- `GET /api/workflows` → `projection: jstack-managed-v1`
- `GET /api/workflows/:id` → workflow、当前图、节点、证据

## 9. 未覆盖

- 真实 L 多 ticket 模型 E2E 已通过（Pi + `opencode-go/deepseek-v4.1-flash`，2 个
  依赖 ticket、两节点 archive、outbox 为空）；XL 复用同一路径，但未单独跑真实模型 E2E。
- archive 不自动关闭 GitHub Issue；远程关闭需要后续受控写入口。
- managed issue claim 通过事务 advisory lock（`lockIssueOwnership` / `claimIssue`）保证唯一认领；不允许新入口绕过 Control 事务直接写 `managed_issue_claim`。
- 节点级有限可控重规划已支持受控子工作流拆分，仍由 Control 校验范围与预算边界。
- 全链路需求义务账本（#510）：`src/control/managed/requirement-obligations.ts` 以无损分片事件（`ManagedWorkflowSourceChunk`）持久化超长需求原文（上限 256k 字符，超限显式失败）并维护版本化需求义务账本（`ManagedWorkflowObligationLedgerUpdated`），取消 15 项与 2000 字符截取，严格区分背景清单、`## 验收标准` 与 `## 非目标`，并在直通、多节点拆分、重规划、`spawnControlledReplanWorkflowInTx` / `proposeChildScopeFollowup` 子工作流继承及受信任正文修订/补充间跟踪稳定 `obligation_id` 与 `min_valid_ledger_revision`，拒绝旧版本迟到回执关闭新版需求，同时完全保留 31 张公共表不变。
- 根级最终组合验收与最小增量返工（#511）：`src/control/managed/workflow-root-verification.ts` 在所有图节点 `ARCHIVED` 后、结算 workflow 为 `DONE` 前执行最终门禁——单节点且义务/证据均匹配时直接复用零额外轮次，多节点自动合流构建临时集成候选执行 `verification_contract` 本地确定性检查，交叉核对 `managed_ticket_stage`、拒绝 `open` PR 冒充 `merged`、拦截非授权回滚与测试弱化（新增 `skip`/`todo` 且删减断言），发现缺项/陈旧 SHA/组合回归时通过升版本图保留既有 `ARCHIVED` 历史并自动追加 `delta-repair-r<round>` 最小修复节点，重放幂等并向 `keel inspect` 暴露 `obligations` 与 `root_verification` 摘要。
- 合流冲突修复物化与实时基线约束（#546）：`validateConflictRepairScope` 强制核对节点、工作流与 `repo.protected_paths` 边界；仅在根门派生的 `INTEGRATION_MERGE_CONFLICT` 增量修复节点物化时为全部上游依赖填入本地 `refs/keel/conflict-inputs/<node_key>` 与 `handoff.integration_conflict` 并保持工作区干净待 `execute` 解冲突，普通菱形汇合冲突继续 fail-closed；`execute`/`verify`/`review` 阶段门与复用门同步校验所有冲突输入提交与实时 `merge_sync` 基线均为祖先；根门检测重复冲突指纹时阻断为 `INTEGRATION_CONFLICT_NO_PROGRESS` 停止重复派单。
- 根级验证失败分类、暂障退避、无进展监督与全归档恢复（#547）：`runCombinedCandidateVerification` 与 `reconcileWorkflowRootDelivery` 按结构化 `ErrorKind` 与 `RETRYABLE` 区分 `transient_infra`（指数退避入事件 `ManagedWorkflowRootVerificationDeferred` 并由普通 `keel serve` 非内联认领自动重观测、不生修复票）、`auth_blocked`/`owner_budget_exhausted`（优先检查策略撤销与真实所有者预算）和真实 `code_defect`（以 SHA/时间戳归一化的 `progress_fingerprint` 判断进展：`high_autonomy` 有新进展可突破 3 轮固定切片上限并受所有者预算约束，无进展收敛为 `ROOT_VERIFY_NO_PROGRESS` 由天问监督切换 `reobserve_root_gate`/`guided_repair` 或按 `MW-035` 终止）；`retryManagedWorkflow` 与天问 Step A2 同步支持全归档暂停工作流的显式单门重试与存量 `ROOT_DELTA_REPAIR_LIMIT` 自动唤醒，并发重放幂等且不重复触发已完成外部动作。
- 需求义务作用域与交付路径门禁（#686-12 / #686-18 / #687-2）：
  - `RequirementObligationEntry` 支持 `assignment_mode`（`node` / `root_only` / `waived`）。多节点规划中未被叶子票认领的父级摘要/文档义务标为 `root_only`，子工作流继承时显式路径完全超出子范围的义务自动标为 `waived`；操作员可通过 `keel managed workflow-obligation-reassign` 或 `reassignWorkflowObligationsInTx` 重分派/豁免并写入 `ManagedWorkflowObligationReassigned` 不可变事件。
  - `extractExplicitRepoFilePaths` 先剥离内联 shell 命令片段（含 `cd <dir> &&`、`pnpm -C/--filter`、`node`、`vitest`、`pytest` 等），避免把命令参数误判为仓库根交付文件；`findMissingDeliverableFiles` 自动跳过 `.gitignore` 忽略路径，且在未锁定具体 `scope_paths` 时允许裸路径匹配真实含清单文件的子应用目录。
  - `repo.deliverable_path_gate`（迁移 `0062`，默认 `strict`，可通过 `keel register-repo --deliverable-path-gate strict|escalate_human|off` 配置）控制根验收对缺失交付文件的处理策略：`strict` 触发补齐、`escalate_human` 直接转人工、`off` 跳过缺失检查；但始终拦截新增的被 `.gitignore` 忽略文件。
- **证据原子替换、级联失效与单原单单开 PR 不变量（#686-11 / #686-20 / #686-25）**：`insertWorkflowEvidence` 在写入新证据前原子作废同一 `(workflow_id, stage, target_digest)` 下内容不同的旧 `VALID` 行；`requeue_elevated_review` 仅作废 `['review']`（保留未变提交的 `land` 证据以支持 `MT-065` 复用 `READY` 检查），`requeueChangedProjectEnvironment` 级联作废 `['verify', 'review', 'land']`；`issue-redrive` 默认调用 `findOpenPrsForExternalIssueInTx` 拒绝为仍存在开放/未收口 PR 的原单重复开单（除非显式传入 `--allow-duplicate-pr`）。
- **义务账本与 `.gitignore` 防绕过收口（#686-12 / #686-18 / #686-23 / #687-2）**：`reassignWorkflowObligationsInTx` 清理已移除节点残留的 `satisfied_by`；`sanitizeObligationVerifications` 支持 0 分配义务子票；源修订保留既有 `waived`/`root_only`，继承时仅在存在已匹配节点时将未匹配义务归一为 `root_only`（与 `bindWorkflowObligationsToPlanInTx` 语义一致）；`answerManagedTicketDecision` 支持执行 `action_payload.reassign_obligations`；`verify`/`review` 透传 `repo.deliverable_path_gate` 并向 `findGitIgnoredPaths` 传入子应用前缀候选；根门 `escalate_human` 打开真实 workflow 级 `WAITING_HUMAN` 决策且改用 `computeEffectiveBranchDelta` 计算新增文件；`ticket-stage-gates`（含单票模式）、`verifyWorktreeCommitProvenance` 与 `evaluateTaskGovernanceForHead` 全链路 fail-closed 拦截新增被 `.gitignore` 忽略的文件。
- **需求义务五级柔性归属、256k 无损补充同步与交付路径/根门自愈放宽（#721 批次四：`#2, #3, #9, #30, #37, #39, #40`）**：
  - `buildPlanContext` 引导 planner 在子票 `acceptance` 标注 `[obl-xxx]`；`bindWorkflowPlanObligationsInTx` 在字面匹配之外提供 5 级柔性自动归属（字面/子串 → 多票纯 PR 描述/标题元数据归 `root_only` → 显式正/删路径匹配具体 `scope_paths` → 去模板共有词后的专属代码标识符与实词重合度匹配 → 单票保底唯一节点 / 多票全未认领保底汇聚尾节点或 `root_only`），杜绝 0 匹配悬空导致全量义务倾倒给无关子票（`#2`）。
  - `reassignWorkflowObligationsInTx` 在人工改派部分条目后自动将同账本其余悬空未分配条目补绑至未归档子票或归入 `root_only`，并在未归档汇聚尾节点提供历史悬空兜底核验；`projectObligationCoverage` 与 `reconcileWorkflowRootDelivery` 对由根门负责的 `root_only` 义务在组合验证与交付文件检查通过后自动调用 `satisfyRootOnlyObligationsInTx` 闭环满足，不误判 `UNCOVERED_OBLIGATIONS` 派生空修复节点（`#37`）。
  - `sanitizeSupplementBody` / `sanitizeIssueBodyForSpec` 无损清洗上限对齐 `256_000` 字符（与 `managed_spec_supplement.body` 表列的 `15500` 预览裁剪解耦，兼容 `revision === 0` 存量 `8000` 字截断摘要防假编辑），`readWorkflowSourceInTx` 严格隔离 `trusted_comment` 分片并使用全局单调递增 `source_revision`，`preserveOrDiffObligations` 对微调标点/复选框且路径集一致的未实质变更项增量保留原 `obligation_id`、人工改派与有效证据（`#39`）。
  - `extractRequiredAndDeletedRepoFilePaths` 区分需存在的正交付文件与要求删除的 `deleted` 路径（不要求已删文件存在于 `git ls-tree`），并排除含省略号截断路径、外部 `owner/repo` 引用路径与“不修改/保持不变”否定句路径（`#9, #2`）；扩充多语言 `SUBAPP_MANIFEST_FILES`（含 Java/Kotlin/C++/Ruby/PHP/Elixir/Dart/Swift/Deno/.NET），在守住具体排他子应用防串台前提下，对 `['*']`、非子应用辅助目录及合并后根验收始终启用 `discoverManifestSubappDirs` 与唯一子目录后缀匹配（`#3`）。
- **克隆半成品残留自愈、根验证超时退避与完结原单新世代续接（#721 批次五：`#4, #5, #10, #26, #35`）**：
  - `createTicketRepository` 在克隆或检出失败时自动抹除当次新建的半成品目录；`ensureWorktree` 对尚未绑定活跃任务（`ticket_task_id IS NULL`）的损坏/半成品目录在物化或 `workflow-retry` 时自动清理重克隆；`GitWorkspace.ensureGitDir` 采用同父目录 `.tmp-<repoId>-<pid>-<now>` 临时克隆后原子 `rename`，并对非裸半成品缓存目录自动清理重建（`#5`）。
  - `reconcileWorkflowRootDelivery` 按 `options.verificationTimeoutMs ?? repo.check_timeout_ms ?? 300_000`（默认 5 分钟）设置根级组合验证超时，`workflow-runtime` 同步透传显式 `verifyTimeoutMs`；`classifyRootExecutionError` 将本地检查 `RUN_TIMEOUT` / `RUN_STALLED` / `RUN_CANCELLED` 归入 `transient_infra`（`ROOT_VERIFY_TRANSIENT`）走指数退避重验并在重试时将超时适度放大至 `min(2x, 900_000)`，严禁将验证超时判为 `code_defect` 派生 `delta-repair` 篡改仓库脚本（`#10`）。
  - 终态 `DONE` 工作流对应原单保持 `OPEN` 时支持零新开关运行 `keel managed issue-redrive --issue ...`（先核验远端原单 `state === 'open'`，自动豁免上代 `DONE` 工作流已 `merged` 的历史 PR 并继续拦截任何在途 `open` PR）；后台 `poller` 继续跳过从未关闭过的普通 `DONE` open issue 防死循环，仅在 `shouldRedriveReopenedDoneIssue` 确认存在 `issue_delivery` 已投递关单记录（证据 A）或 `stateReason === 'reopened'` 且最新 `reopened` 生命周期事件晚于 `w.updated_at`（证据 B）、同时无非终态流程与开放 PR 时，自动以新世代 `managed_workflow` 续接（`#4`）。
