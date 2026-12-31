# 受控 action outbox、PR 与 required checks 网关

> 范围：JT-02D/02E。ticket 的 `land` 阶段只登记外部动作意图；独立的 action gateway
> 重验当前授权与证据后签发 `ExecutionPermit`，再由它执行 push 和创建 PR。
> 独立 check gateway 只读取准确 PR head SHA 上的 required checks，全部显式成功
> 后才把任务推进到 `PR_READY`。

## 1. 事实来源与边界

`land` 阶段成功后，`managed_ticket_runtime` 在同一个 `keel_control` 事务里写入：

- `managed_action_intent`：动作参数、准确 head SHA、diff 摘要、目标分支、PR 标题/正文；
- `managed_action_outbox`：状态为 `PENDING` 的持久待办；
- `managed_ticket_task.status = WAITING_GATEWAY`。

执行器和 Harness 不持有 GitHub 写凭据，也不执行 `git push`、PR API 或 legacy
发布 CLI。只有 `keel managed action-gateway` 进程读取 outbox，签发许可并执行外部动作。
check gateway 只做 GitHub 读操作，不接收模型或阶段结果里的“completed”自报。
尚未出现任何必检记录、即将判定未上报时，允许只读查询同 PR 同提交的在途工作流。
即使尚无 check-run，也可以在原截止时间内继续等；此活动不能替代必检或证明它们通过。

真实冲突造成的技术等待仅在 GitHub 确认同一开放 PR、同一提交的冲突已解除，且工作树和授权仍匹配时，
通过原检查入口重新读取一次。保守模式可在控制台点「冲突修复后复查」。不会代答人工审批，不复用旧的绿灯，不增加返工预算。
控制台的「核对远端 PR」只报告当前远端事实，本身不改变 Keel 的工单状态。

## 2. 绑定与状态

`managed_action_intent` 不可变；单 ticket 可按 `(task_id, action, head_sha)` 记录多轮
`push_and_pr`（CI 失败自动返工后对新提交重推）及后续 `merge_pr` 意图。每条 intent 固定：

- `project_id` / `repo_id` / `task_id`；
- `remote_url`、`base_branch`、`head_branch`（只允许 `ai/*`）；
- 完整 `head_sha` 与 `baseline..HEAD` 的 `diff_digest`；
- PR 标题/正文与幂等键。

同一提交重复登记完全相同的推送意图时复用原记录和 outbox，不再次发送。
目标、内容或决定绑定变化不能覆盖原记录；已开始或状态未知的动作仍先核实结果。

`managed_action_outbox` 状态：

| 状态 | 含义 |
|---|---|
| `PENDING` | 等待 gateway 认领 |
| `LEASED` | 已认领，尚未开始外部动作 |
| `EXECUTING` | 已签发 permit 并开始外部动作 |
| `SUCCEEDED` | PR 已确认存在并记录 |
| `FAILED` | 确定失败（授权、分支冲突、认证等） |
| `BLOCKED` | 授权或当前事实不满足，未开始动作 |
| `UNCERTAIN` | 外部结果未知；必须先回查远端，禁止盲重试 |

租约过期时：`LEASED` 可安全重新认领；`EXECUTING` 自动转 `UNCERTAIN`，
并把 task 置为 `PAUSED`。`UNCERTAIN` 不参与普通认领。

## 3. ExecutionPermit

许可由 gateway 在 `keel_control` 事务中写入，绑定：

- `action_intent_id`、项目/repo、动作；
- 授权来源（当前仅 `delegation_policy`）的 id、版本、规则 id 与摘要；
- 签发时的项目授权 epoch（项目记忆 epoch）与任务 `control_generation`；
- 预算快照；当前只实现可验证的 `max_attempts`，按 outbox 已认领次数校验；
- 可选的决定绑定：request revision、resolution id 与决议 `context_digest`；
- 准确 `expected_sha`、`diff_digest` 与完整目标摘要 `target_digest`；
- 本次授权规则声明的 `required_checks` 快照；
- 环境、单调递增的 `fencing_token`、幂等键、签发/过期时间。

签发许可前，gateway 用 `FOR SHARE` 语义锁定授权策略并重新校验其项目、版本、
有效期、撤销/替代状态。实际动作开始前、`markActionExecuting`、permit 后以及 push
后创建 PR 前，都调用同一个 `managed_execution_permit_available()` 复核 permit、
策略、任务状态/控制代次、项目 epoch、决定 revision/决议与 authority refs。旧
worker、旧 fence、人工暂停/取消或授权撤销都会让许可失效；过期许可不能开始新动作。

## 4. 授权

gateway 读取项目内当前有效的 `managed_delegation_policy`，只接受同时满足以下条件的规则：

- `actions` 覆盖 `push_and_pr`；
- 环境、可逆性与资源选择器匹配；
- `impact_limits` 覆盖资源数量；
- 规则模式为 `delegated`；
- `required_evidence` 与 `max_attempts` / `max_tokens` / `max_cost_usd` 预算上限按持久化控制平面事实真实核验（缺失可信统计、证据缺失或超限时阻断，不静默放行）；
- `required_checks` 固化进 permit，并由 check gateway 执行。

`max_cost_usd` / `max_tokens` 汇总任务阶段持久化用量，`max_attempts` 使用 outbox 的真实认领次数校验，`required_evidence` 核对持久化 `diff` / `verify` / `review` / `checks` 证据。不可逆/部分可逆的高影响动作必须精确声明动作、环境与资源，任何包含 `*` 的 selector（包括 `foo*` 前缀通配）都不能自动许可。

多个匹配 delegated 规则的 `required_checks` 取并集；任一匹配规则要求更严格模式时，
仍按 `deny` > `owner_required` > `delegated` 阻断。

多个匹配规则取最严格处置：`deny` > `owner_required` > `delegated`。撤销、替代、
过期或没有匹配规则时，outbox 进入 `BLOCKED`，task 进入 `PAUSED`，不执行任何外部写。

## 5. 执行与回查

开始动作前 gateway 重新检查：

- task 仍是 `WAITING_GATEWAY`；
- repo remote 与 base branch 未变化；
- worktree 干净、HEAD 与 intent 完全一致、branch 一致；
- 重新计算的 diff 摘要与 intent 一致；
- 授权在签发许可时仍有效。

然后依次执行：

1. `git ls-remote` 确认远端 `ai/*` 分支不存在、已指向同一 SHA，或（CI/PR/采纳漂移后的返工重推）指向同一 `(task_id, head_branch)` 已知历史头集合（已成功或已记录推送回执的 `push_and_pr`、`ManagedHeadDriftAdopted` 采纳提交）中的某个提交且本地满足 `merge-base --is-ancestor`（严格单向 fast-forward；已证实非祖先或远端存在外部未知提交均拒绝并返回 `CONFLICT`）。祖先检查超时、对象不可读或浅历史不能证明非祖先时，不推送且保持 `UNCERTAIN`；只读回查用同一祖先检查，不能把未知证据当作分叉或重排许可；
2. `git push <sha>:refs/heads/<branch>`，绝不 `--force`；
3. `GitHubProvider.createPullRequest` 按来源仓库、head 分支、base 分支和 intent SHA 查找已有 PR。重试或回查时，若同一交付已合并且目标基线仍包含其合并提交，复用原 PR 编号。列表未查全或合并事实无法核实时保留错误。复用编号后仍按原门禁核验检查与归档证据；
4. 成功后 outbox `SUCCEEDED`、permit `CONSUMED`、task `PR_OPENED`，handoff 记录 PR；
   若人工已在执行期间暂停/取消，task 保持原控制状态，只记录
   `external_action_completed` 与 PR 事实，不自动恢复；
5. 同一事务创建 `managed_check_target`，绑定 intent、permit、repo/PR、准确
   `head_sha`、`diff_digest`、授权版本、`required_checks` 截止时间与 PR 编号。

push 或 PR 结果不确定时：

- outbox 进入 `UNCERTAIN`，task `PAUSED`；
- `action-reconcile` 对 `push_and_pr` 先只读调用 `findExistingPullRequest` 回查远端 PR 状态（即使 PR 合并后 `ai/*` 源分支已被删除也能直接找回并结算 `SUCCEEDED`，零重复推送或重复建 PR）；查不全或没有只读入口时保持 `UNCERTAIN`。明确无对应 PR 后才查分支：不存在、仍为已核实的前序提交、或已是意图的同一 SHA 时，只经现有控制护栏重排，不能在对账中创建 PR。不同 SHA 则触发 head drift 对账或失败；
- 若任务已人工暂停/取消，或关联 permit / 委托策略已撤销，回查不会把 `UNCERTAIN` 重新排入 `PENDING` 或自动唤醒任务；若远端已确认完成外部动作，仍如实写入 `external_action_completed` 并保持原控制状态；
- 普通执行网关重新认领并签发当前 permit；远端同头不会重复 push。GitHub 创建 PR 在已有 PR 回查与凭据解析之后、实际发送前复核 repo/base/HEAD/diff 与当前授权。等待锁定授权的查询结束后，再用当前时钟检查许可、签发策略与决议引用授权中的最早有效期；拒绝发送时不否认先前的 push，仍保留 UNCERTAIN。命名分支的创建请求不提供远端 SHA 的原子前置条件。对账不盲目重放 push，也不把数据库提交当成 GitHub exactly-once。

批量对账每轮最多取 20 条到期项，按本次未知或下一次允许观测的时间从早到晚选择。

- `push_and_pr` 遇到旧 PR head 不匹配的 `CONFLICT` 诊断时，即使诊断文本不含双 SHA，也通过 `pullRequestStates.getPullRequest` 实时回查远端 PR head，识别读写滞后后做短退避重试并保持 `UNCERTAIN`；Merge Queue 对账透传 `enqueuedAt` 过滤历史移出事件，仅对 allowlist 原因（`CHECKS_TIMED_OUT`、`QUEUE_CLEARED`、`MERGE_QUEUE_REMOVED` 或无原因）自动重新入队，显式人工移出或分支保护失败不误报缺少 `merge_group` 触发器；`PAUSED / PR_READY_STALLED` 下缺少 `remoteEffectUnknown=false` 的陈旧 `merge_pr` 经只读 PR 状态核验未合并后自动修复并恢复 `PR_READY`；`finalizeCheckReady` 在许可重绑时同步重算 `evidenceDigest` 与 `handoff.check_gate.permit_id`，`recoverStaleCheckTarget` 同时尊重 `active_deadline_at`。
若实际回查后仍是 `UNCERTAIN`，只把这条动作的 `next_attempt_at` 推迟到默认批量对账周期（60 秒）和有效 GitHub 限流时间下界中的较晚值，
不改原始错误、执行尝试数、许可或 `updated_at`，也不把未知写入当成未发生。
到期和选窗顺序以数据库为准，进程重启不重置；未观察项与未到期项仍然可见。同一 API 来源、仓库主机及凭据的只读对账共享进程内等待窗口，其他主机或凭据不受影响；命中等待窗口只读出限流提示，不是成功或新授权。
显式 `action-reconcile --id` 不受批量选窗限制，但仍遵守只读限流。监督器只报告同时匹配选中 task 与 outbox 的回查，不用别的动作替代；未观测的选中项保留等待，由动作网关按到期继续处理。

### 5.1 人工暂停、取消、覆盖与权限撤销

`ticket-pause` / `ticket-cancel` 先锁任务与 outbox，把 `PENDING` / `LEASED`
动作立即置为 `BLOCKED`，撤销该任务所有 `VALID` permit，递增 `control_generation`，
并取消仍在等待的 decision request。已经 `EXECUTING` 的动作不会被谎报为已撤销；
系统写入 `ManagedActionControlBoundary`，要求回查远端或执行补偿。

`ticket-resume` 只接受 `PAUSED` ticket，并再次递增控制代次。存在 check target 时通常仍须只读对账；仅在人工显式指定 `--reset-worktree`、当前 `execute` 正返工最新的已失败检查（同 PR、同提交、无检查租约），且没有未决远端写动作或已合并回执时，允许备份并恢复本地返工。原检查、提交和权限证据保留；恢复不重跑远端 CI、不直接跳到交付。
已绑定 PR 的暂停 ticket 可通过 `action-checks --task <task-uuid>` 找到 target，
再用 `action-check-reconcile <target-uuid>` 只读对账。旧 permit、旧 worker 和旧决定
都不能恢复执行。`ticket-override` 在任务继续前创建 `revision + 1` 的人工决议，并
先阻断未执行动作。`policy-revoke` 会暂停仍指向该策略且处于 `WAITING_GATEWAY` 的
任务，撤销其 `VALID` permit；policy 发布/撤销只接受本机 CLI 显式 owner 身份与
`--confirm`，并写审计事件。天问和执行 worker 没有 policy 写入口。

## 6. required checks 与 `PR_READY`

`managed_check_target` 一个动作只允许一条，初始 `PENDING`。check gateway 认领后：

1. 重新检查 task 仍在 check 阶段、repo/base 未变化、授权策略仍有效；
2. 重新检查 worktree 干净、HEAD/branch/diff 与 intent/permit 完全一致；
3. 通过 GitHub API 读取**该 PR 编号**的当前 head，再按该完整 SHA 读取 check-runs
   与 commit statuses；两次读取之间 PR head 变化则整次证据作废。对已通过授权套件校验的
   `github-actions` 检查：同一 `workflow_id` 多轮运行（重跑或同一 SHA 多次触发）按
   `(workflow.id, workflow.run_attempt, check.id)` 自动折叠取最新轮次，已被新轮次取代的旧套件不会阻塞在途判定；
   不同 `workflow_id` 下的同名 job 共存并按 fail-closed 优先级聚合（任一失败或未完成均不会被另一工作流的 `success` 掩盖）；
   非 `github-actions` 第三方 App 跨套件同名检查继续按冲突拒绝；
4. 每个 required check 只接受 `success`。`missing`、`pending`、`neutral`、
   `skipped`、`cancelled`、`timed_out`、`failure` 均不能完成；
5. 缺失或仍在运行的 check 保持 `CHECKING` 并持久化观察。快照冲突或服务暂不可用时
   只记录诊断并退避重读。到截止时间仍未全绿则以观测超时结束。
6. 全部成功后 target `READY`、task `PR_READY`，handoff 写入 evidence digest；若 required check 明确失败（`CHECK_RED`），`check-gateway` 写入脱敏后的 `check_gate.failed_checks` 摘要（含 title/summary/excerpt/failedSteps），供后续 CI 自动返工或人工排查。
7. 当 Manager 判断交付目标为 merged 时，从持久 PR_READY 和当前检查证据选取待处理候选；CI 观察者只落证据，Outbox 只处理已登记的动作。监督的超时恢复使用同一受控判定。普通续办：
   - 核验最新 `READY` `managed_check_target`、干净工作树、`head_sha`/`diff_digest`，以及最新 `SUCCEEDED`/`REUSED` 独立 `review` 阶段（无开放 finding、精确匹配 `reviewed_commit` 与 `diff_digest`）；
   - 按 **`红线（redline）> 加审（elevated）> 普通（normal）`** 优先级调用 `evaluateMergeGovernance` 比对本地 `baseline..HEAD`（含 `merge_sync` 基线裁剪）与远端 PR `/files`（含 `filename` 与 `previous_filename` 改名路径）：
     - 命中红线或缺少合格 `review` 证据时，打开 `action_category = 'merge_pr.redline'` 的 `DecisionRequest`（`WAITING_HUMAN`），在 `handoff.redline_downgrade` 记录详情，将任务安全降级停在 `PR_READY + WAITING_HUMAN`，绝不入队 `merge_pr`；
     - 仓库 `elevated_review = 'on'` 且改动命中 `elevated_paths` 时，进一步核验 `evidence.elevated_review_gate` 与实时 `elevated_review_profile`、`elevated_review_passes`；缺失、陈旧或加审不可用时打开 `action_category = 'merge_pr.elevated_review'` 的 `DecisionRequest`（`WAITING_HUMAN`），在 `handoff.elevated_review_downgrade` 记录详情，安全停在 `PR_READY + WAITING_HUMAN`；
     - 未命中红线且全部门禁（含加审）齐全时，在同一控制事务中写入 `action = 'merge_pr'` 的意图（`environment = 'production'`、`reversibility = 'partially_reversible'`、精确 `review_evidence_digest` / `check_evidence_digest`、`merge_method`、`delete_branch`）并将任务推进到 `MERGING`。

检查恢复遇到落后基线或合并冲突时，先在现有工单事件中固定本轮检查、许可、控制代次与实际取得的基线 SHA，再尝试本地同步。若已完成 Git 合并但数据库结算暂时失败，下一次只接回父提交和结果树均通过纯机械证明的同一合并，且必须仍持有当前授权与检查租约。没有同轮计划、工作树另有改动或授权已失效时不自动接回。接回只回到 `verify`，不会消耗一次代码返工，不会沿用旧提交的检查结果或推送。

### 6.1 受控 `merge_pr` 网关、分支同步与回查

远端规则要求原生队列，不等于 Keel 已验证该主机的 GraphQL 入队端点。若适配器明确在发送前拒绝且没有远端副作用，结束本次动作并释放本地合并槽，不占着槽等待未知回执，也不退回直合绕过远端规则。若请求可能已发出或无可靠发送事实，仍由 Outbox 只读对账。

`action-gateway` 认领 `merge_pr` 后，先再次核验任务状态（`MERGING` / `WAITING_GATEWAY`）、工作树、持久 `review`/`check` 证据及实时仓库红线与加审配置（包括远端 PR `previous_filename`；若中途开启加审、收紧路径、提高遍数或红线收紧则直接阻塞 outbox 并降级为 `PR_READY + WAITING_HUMAN`），再按 `authorizeAction` 签发 `ExecutionPermit`（`managed_execution_permit_available()` 允许 `merge_pr` 在 `MERGING` 状态通行），之后：

1. 先经 `PullRequestStateGateway.getPullRequest` 只读核验远端 PR：同步直合路径下若写前读取遭遇超时/5xx/429 等非确定性暂态错误且尚未越过派发边界（`dispatch_phase` 未置为 `dispatch_started`），则在同一控制事务内经 `EXECUTING -> FAILED -> PENDING` 退避重排（记录 `dispatch_phase='not_dispatched'` 与 `remoteEffectUnknown=false`，撤销旧未用许可、续期槽位并保持任务 `MERGING`；撤权或受控则收口为 `FAILED` 并暂停任务），下次认领强制重跑完整授权、范围、head/base 与 required checks 校验并签发更高 fence 新许可；真正调用 `mergePullRequest` 紧前先复核许可有效性并持久化 `dispatch_phase='dispatch_started'`，此后任何异常或未记录阶段的历史/崩溃记录一律保守判为 `unknown` 并进入 `UNCERTAIN` 只读对账，绝不凭缺证推断未写入。若已合并则只按第 4 点的回执证据结算；若已关闭未合并则结算 `FAILED`；PR 仍开放时，先要求当前目标分支与意图精确匹配。明确不匹配结束该尝试，不做分支同步或发送；读取器或目标分支证据缺失则保留 `UNCERTAIN`，不推断为权限拒绝。目标匹配只是发送前观察，不是远端固定 base 的原子前置条件。若 PR 仍开放且 `headSha` 漂移，则不永久暂停，而是触发 `reconcileTicketHeadDrift` 做来源、范围、受保护路径与授权复核：
   - 校验通过时将变更同步到本地 worktree，撤销旧 `VALID` `ExecutionPermit` 并阻塞旧待发动作，失效 `verify`/`review`/`land`（含外部实质代码提交时追加不可变 `execute` 记录并失效旧 `execute`）后退回 `READY / verify` 重跑全量门禁，并复用同一 PR 继续交付；
   - `conservative` 模式或显式传入上限时使用独立于 `rework_count` / `ci_rework` 的头漂移预算（上限 `3` 次）与 `0s` / `15s` / `60s` 退避，不误扣普通返工次数；`high_autonomy` 且未显式设置上限时，在通过来源/范围/授权/`protected_paths`/fast-forward 与 `#505` 根预算核验、且非同提交/同 `baseSha` 回绕或历史已失败 `diff_digest` 震荡前提下允许超过 3 次合法漂移持续重验并顺延退避；
   - 未知作者、越界路径、非纯基线合并（evil merge）、非快进强推、无进展震荡、授权/策略失效或（`conservative`/显式）超限时 fail-closed 保留本地工作树 `HEAD` 不变、撤销有效许可并升 `WAITING_HUMAN`；
2. 若 `mergeableState === 'behind'` 或 `PUT .../merge` 返回 `out-of-date`/`behind` 冲突，调用 `syncTicketBranchWithBase` 在隔离本地 worktree 安全执行 `fetch + merge --no-edit --no-ff FETCH_HEAD`（绝不从网关直接向远端强推）：
   - 无冲突同步出新提交：标记旧 `merge_pr` 为 `FAILED`，退回 `READY / verify` 并记录 `handoff.merge_sync` 重跑 `verify → review → land → push_and_pr → checks`（`conservative` 保留 `8` 次纯基线同步与 `2` 次冲突同步上限；`high_autonomy` 下只要 `baseSha` 真实前移、未在已见 `base_sha`/`conflict_base_sha` 震荡且根工作流授权/预算有效，即允许继续并顺延内部切片）；
   - 存在合并冲突：`git merge --abort` 保留现场，退回 `READY / execute` 并附带 `handoff.merge_sync_conflict` 交由执行器解决冲突；
   - 外部受信 `review:v1 verdict=changes`（`pr-review-poller`）与规范补充在 `high_autonomy` 且未显式配置 `KEEL_REVIEW_MAX_ROUNDS` 时，对新提交上的实质新反馈允许超过 `DEFAULT_REVIEW_MAX_ROUNDS=2` 继续返工，仅在重复同意见/`diff_digest` 回滚、预算耗尽或撤权时停 `WAITING_HUMAN`，且**绝不自动批准或合并未解决的 `verdict=changes`**；
3. 调用 `PullRequestMergeGateway.mergePullRequest`（精确绑定 `expectedHeadSha`、`mergeMethod`，以及根据仓库 `merge_commit_title_template` / `merge_commit_body_template` / `commit_message_check` 渲染并校验后的 `commitTitle` / `commitMessage`，`high_autonomy` 与模板缺省分支均会先对可确定修复的 PR/提交标题做纯格式化规范化再校验；若规则相互矛盾或模板渲染/校验仍失败，网关绝不发起合并，而是阻塞 outbox 并按 `merge_pr.commit_policy` 降级为 `PR_READY + WAITING_HUMAN` 并回写失败原因）；成功且 `delete_branch = true` 时最佳努力调用 `deleteBranch`（硬护栏仅允许 `ai/*` 分支），写入 `handoff.merge_gate` 并将任务置为 `MERGED`（若人工已在执行中暂停/取消，则保持控制态并写 `ManagedActionSucceededWhileControlled`）；
4. 超时或 5xx 等 `HARNESS_UNAVAILABLE` 使 outbox 进入 `UNCERTAIN`、`task` 进入 `PAUSED`；失败与未知回执同时在 `managed_action_outbox.result.operational_fact` 记录脱敏后的 `ExternalOperationalFact`（HTTP 状态、分类、`rateLimit` / `retryNotBeforeMs`、方法、是否远端效果未知 `remoteEffectUnknown`），并对限流 `UNCERTAIN` 记录初始 `next_attempt_at`。`reconcileMergeClaim` 通过 `getPullRequest` 仅当已关闭且已合并、PR 编号与目标分支匹配、观测到准确的意图 head 与有效的合并 SHA，才幂等结算已有事实（撤权或人工控制时保留控制态）；GitHub 的仓库身份必须由响应中的目标仓库或 PR URL 支持；若提供两者则不得互相矛盾。同一仓库、PR 和目标分支已经按另一个有效 head 合并时，本意图结算为 FAILED；回执缺失、身份不匹配或自相矛盾时保留 UNCERTAIN。执行前或失败后读取已合并状态，也使用同一组精确回执条件。仅观察到合并不会重复执行合并或清理远端源分支；`branch_deleted: false` 不代表远端分支一定存在。当尝试模式为 `native_merge_queue`（#590 / #592 共享契约）时，`reconcileMergeClaim` 调用 `readPullRequestMergeQueue`：读到 `queued` 时写入 `queue_observation` 并持有可唤醒 `UNCERTAIN` 等待；读到 `not_queued` 时转为 `FAILED` 等待重评；`unavailable` 按结构化回调保留 `rate_limited` / `auth_denied` / `transient_unavailable` 语义，不用 HTTP 文本猜测。只有当次尝试已绑定为同步直合、确认仍未合并且观察到目标分支仍精确匹配，并通过现有控制护栏时，才重排 `PENDING` + `MERGING`；新执行在既有 outbox 的 `EXECUTING` 事务记录操作模式及 intent、permit 和 fence。旧版唯一合并操作是同步 PUT，历史空回执仅用于已有许可与 fence 的直合兼容。远端回查后的重新排队必须仍匹配同一 outbox 的意图、尝试次数、permit、fence 和模式封套。正常重新启用时旧模式仍保留，但只能经普通路径取得不同且更高 fence 的许可后执行；无法验证的封套或异步模式只继续观察，不能借 open 或同 head 补发。
5. `reconcileUncertainActionsDetailed` 提供每次批量对账的结构化指标（`attempted`、`settled`、`blocked`、`nextObservationAt`）；对于因监督器升代、检查超时暂停、缺失检查目标、网关技术前置阻断或 `PR_READY_STALLED` 而暂停的任务，只要现行委托策略与工作区现场有效且迁移 `0054` 允许在严格同 `(action_intent_id, project_id, repo_id, expected_sha, diff_digest)`、`fencing_token` 递增与当前 `task_control_generation` 匹配下将 `managed_check_target` 重绑至新签发的 `CONSUMED` 许可，即按事实恢复观测或交付；人工暂停、撤销策略或脏 WIP 一律 fail-closed 保留。

每次观察写入 `managed_check_observation`，保存 repo、PR 号、实际 PR head SHA、
head/base branch、PR 状态、check 名称、事实源、结论、外部 id 与观察时间。
观察表 append-only；SHA-A 的绿色结论无法挂到 SHA-B，因为查询路径和证据行都绑定
实际 head SHA，控制层还会比较 intent/permit/worktree 的完整 SHA。

required 列表是策略事实。缺失必需检查会在超时后失败，共用的 CI 观察路径保留该独立门禁。

### 6.2 Issue 增量规范补充与外部评审（R4 / #249）

> 注：外部机器 Bearer Token HTTP 通道 `/api/v1/automation/*`（`keel managed token-create`）与外部评审凭证表已依据 [ADR-0022](../../adr/0022-retire-ceremony-subsystems.md) 并在迁移 `043` 中正式退役。

- Issue 增量规范补充（R4 / #249）：通过 `keel register-repo --trusted-spec-authors <login,login|none>` 配置显式可信列表（留空默认信任 GitHub `OWNER`/`MEMBER`/`COLLABORATOR`）；不可信评论或带 `<!-- keel:` 机器标记的自回写不进入 `managed_spec_supplement`，也不触发返工。GitHub 已确认关单或 Issue 状态暂不可读时，不把评论当成新规范。
- 受控人工裁决与控制台/CLI 通道继续通过 `managed_decision_request` / `managed_decision_resolution` 与受保护控制面板提供。

## 7. 凭据

- GitHub API token 只存在于 gateway 进程；复用 `resolveGitHubToken` 的来源优先级。
- git HTTP 认证只为单次子进程注入 `GIT_CONFIG_*`，token 不进 URL、不进 argv、
  不进事件 payload 或错误文本；错误输出经 `redactSecrets` 脱敏。
- Harness 子进程环境经 `sanitizeHostExecutorEnv` 剥离数据库/控制面/GitHub 凭据与父会话变量（见 [ADR-0021](../../adr/0021-host-harness-execution-and-codex.md)）。

## 8. CLI

```bash
pnpm keel managed action-list --task <task-uuid>
pnpm keel managed action-gateway --once
pnpm keel managed action-gateway --interval 5000 --reconcile
pnpm keel managed action-reconcile --id <outbox-uuid>
pnpm keel managed action-retry <outbox-uuid>
pnpm keel managed action-check-gateway --once
pnpm keel managed action-check-gateway --interval 10000
pnpm keel managed action-checks --task <task-uuid>
pnpm keel managed action-check-reconcile <target-uuid>
pnpm keel managed action-check-reobserve <target-uuid>
pnpm keel managed action-check-reobserve <target-uuid> --request <request-uuid> --revision N --option option-1
pnpm keel managed ticket-pause <task-uuid> --reason '...'
pnpm keel managed ticket-cancel <task-uuid> --reason '...'
pnpm keel managed ticket-resume <task-uuid>
pnpm keel managed ticket-override <request-uuid> --revision N --option OPTION --reason '...'
pnpm keel managed ticket-pr-decide <task-uuid> --decision approve|reject|rework --head-sha <40-hex> [--feedback '...'] [--reason '...']
pnpm keel managed token-create --repo <repo-uuid> --name <name> --scopes read_pending,submit_evidence
pnpm keel managed token-list --repo <repo-uuid>
pnpm keel managed token-revoke <token-uuid> --reason '...'
pnpm keel managed policy-list --project <repo-uuid>
pnpm keel managed policy-publish <policy.json> --owner <owner> --confirm
pnpm keel managed policy-revoke <policy-uuid> --owner <owner> --reason '...' --confirm
```

`action-retry` 只允许对 `BLOCKED` / `FAILED` 使用；`UNCERTAIN` 必须先回查。
`action-gateway --check-timeout-ms` 设置新 check target 的等待上限；
同时支持在仓库级配置 `register-repo --check-timeout-minutes <1..360>`（或 `--check-timeout-ms` / `--clear-check-timeout`），优先级为 `repo.check_timeout_ms > KEEL_CHECK_TIMEOUT_MS > 默认 30 分钟`。当抵达 `deadline_at` 时若尚有 required check 处于 `queued` / `in_progress` 且无明确失败项，网关在有界活跃上限内自动延长 `active_deadline_at` 而不消耗一次性 `reobserve_deadline_at` 重观测额度。
远端 Git 传输（`clone` / `fetch` / `push` / `ls-remote`）超时同样支持在仓库级配置 `register-repo --git-timeout-minutes <1..60>`（或 `--git-timeout-seconds <10..3600>` / `--git-timeout-ms <10000..3600000>` / `--clear-git-timeout`），优先级为 `repo.git_remote_timeout_ms > KEEL_GIT_REMOTE_TIMEOUT_MS > 默认 10 分钟`，且 Outbox `EXECUTING` 租约与 `ExecutionPermit` 有效期同步按 `max(5m, gitRemoteTimeoutMs + 60s)` 派生。
`action-checks` 输出 target 与全部观察历史，供审计和 02F 验收引用。

`action-check-reconcile` 只读核对绑定的 PR。它可以在等待人工答复时执行，并区分
`OPEN`、`MERGED`、`CLOSED_UNMERGED` 和绑定漂移。`missingCheckEvidence` 为 `true`
表示缺少可用于交付的本地检查证据。若已合并的 PR 缺少归档证据，workflow 保留阻塞原因
`PR_MERGED_EVIDENCE_MISSING`。

检查红灯或观测超时后，运行 `action-check-reobserve <target-uuid>` 获取恢复请求。
使用返回的请求 ID、版本和选项答复。除 `PR_CHECKS_FAILED`（单目标保留一次独立重观测窗口）外，
当任务已进入同一干净提交上的 CI 返工或停滞状态（`PAUSED` / `WAITING_HUMAN` / `READY` 且工作树干净、`HEAD === target.head_sha`）时，
操作员或控制台 `/reobserve-checks` 同样可发起人工重观测：确认 `option-1` 后自动取消旧 CI 待决请求、刷新观测目标与当前代次许可、
恢复同一提交的阶段与工作流证据并将任务归位至 `CHECKING (current_stage='land')`。
`option-2` 关闭请求并保留当前状态。同一个请求只能结算一次。使用 `action-checks` 查看原失败和新观测。

## 9. 未完成

- 真实 GitHub Zero-Touch Merge 全链路集成与端到端验收将在后续阶段完成；部署与申请新凭据不在本路径内；未配置或禁用自动合并时，`PR_READY` 仍保持等待人工处理。

### 受控换证与因果合并队列分流（#686-3 / #686-4 / #686-9 / #686-10 / #687-3）

- **受控换证**：同一仓库、PR、目标分支和 head 的自主合并意图，在旧动作已明确 `BLOCKED` 或确认未合并的 `FAILED`（`remoteEffectUnknown !== true`）时，允许按新证据登记或重入新意图；已持 `PENDING`/`LEASED`/`EXECUTING`/`UNCERTAIN`/`SUCCEEDED` 或 `remoteEffectUnknown === true` 的旧意图仍严格阻断。`recoverPausedPrReadyStalled` 遇到 `UNCERTAIN` 旧 `merge_pr` 时先执行只读对账。
- **因果合并队列出队分流**：`PULL_REQUEST_MERGE_QUEUE_EXTENDED_QUERY` 同步读取 `timelineItems(last: 5, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT])` 暴露 `latestRemoval`（旧版 schema 回退基础查询）。`reconcileMergeClaim` 按四路处理：
  1. `FAILED_CHECKS` 或真实失败检查 → 直接进入 `PR_CHECKS_FAILED`（`CHECK_RED`），严禁 `requeue_pr_ready`；
  2. `MERGE_CONFLICT` / `UNMERGEABLE` / `dirty` → 走 `merge_conflict`（标记 `PR_CONFLICT`，不标 `CHECK_RED`、不消耗 `CI_REWORK_LIMIT`）；
  3. 仅当本地工作树 `.github/workflows/*.{yml,yaml}` 存在且全部缺少 `merge_group:` 时才诊断 `merge_group_trigger_missing`；
  4. 中性/超时/清空队列出队在 24h 滑动窗口内最多自动 `requeue_pr_ready` 2 次（60s / 180s 退避由 `listReadyMergeCandidates` 执行），第 3 次暂停为 `MERGE_QUEUE_REQUEUE_LIMIT:`。
- **`push_and_pr` 读写滞后一致性**：当 `CONFLICT` 报错中的 PR 旧 head 经本地 Git 确认是 `intent.head_sha` 的严格祖先时，短退避重试（默认 `[1000, 2000, 4000]` ms）；仍未追平时保持 `UNCERTAIN`（15s 后复查）而非确定 `FAILED`。
- **同代次策略轮换自动重绑（#686-14）**：迁移 `0063` 在保留 `0061` `active_deadline_at` 保护的前提下，允许同一 `task_control_generation` 下因委托策略版本轮换（`v1 -> v2`）重绑新的已消费 check permit（仍要求 `fencing_token` 严格递增、`memory_epoch` 一致、`intent/sha/diff/required_checks` 匹配且新策略有效）；`check-gateway` 在 `revalidateBinding` 与 `finalizeCheckReady` 中自动尝试重绑，若新策略变更了 `required_checks` 则重新计算观测结论，避免用旧检查清单误判 `READY`。
- **外部现实对账与终态检查卫生（#686-1 / #686-6 / #686-19 / #686-26）**：`pr-reality-reconciler` 在任意非终态（旁路预算/尝试耗尽）只读核验绑定 PR 的仓库、编号、源分支、目标默认分支与真实 40 位 `mergeSha`；确认已在外部合入默认分支后按 `ExternalMergeSettled`（`MT-073..MT-082` / `MW-036..MW-040`）收口为 `DONE`，写入不可变事件 `ManagedExternalMergeSettled`，关闭遗留检查目标与待决请求；全部工作流节点归档且仓库配置 `issue_writeback = 'comment_and_close'` 时自动收口原 Issue 并明确注明外部合并确认（非 Keel 网关直合）。提供 `ticket-reconcile-pr`、`workflow-reconcile`、`check-prune-terminal [--dry-run]` CLI，且 `health.ts` 的 `checks` 计数排除终态任务。
- **外部合并端到端闭环、多节点取消核对与单 PR 守卫补齐（#686-1 / #686-11 / #686-19 / #686-20 / #686-25 / #686-26 / #721-6 / #721-25 / #721-31 / #721-32）**：`drainIssueWriteback` 认可经完整校验的 `external_merge_settled` `DONE` 工作流（校验最新 `ManagedWorkflowStatusChanged`、`ARCHIVED` 节点全集与逐节点 `ManagedExternalMergeSettled`/`ManagedTicketExternalMergeSettled` 40 位 `mergeSha`），避免 `comment_and_close` 静默抑制；`pr-waiting-human-sync` Case 1C 与 `pr-reality-reconciler` 确认外部合入默认分支后统一结清同任务在途 `EXECUTING`/`UNCERTAIN` outbox、释放 `managed_merge_queue_slot` 并向 `ARCHIVED` 节点回填本地工作树可达的 40 位 `output_commit`（确保下游依赖节点正常物化）；Outbox 回查器遇到已达终态（`DONE`/`FAILED`/`CANCELLED`）任务遗留的 `UNCERTAIN` 记录时幂等结清动作与槽位而不改写终态任务行；`scanPausedTasksForExternalMerge` 同时覆盖 `PAUSED` 工作流下的归档卡死节点及父工作流取消后孤悬在 `MERGED` 的任务；GitHub Merge Queue `enqueuePullRequest` 因必需检查失败明确拒绝入队（`remoteEffectUnknown=false`）时直接结算 `FAILED`、释放合并槽位并经 `MT-069` 转入 `PR_CHECKS_FAILED`（不误落 `UNCERTAIN`）；`cancelManagedWorkflow` 支持逗号分隔多目标并按 `(task_id, pr_number)` 匹配历史返工 `push_and_pr`/`merge_pr` outbox；`issue-redrive`、`createManagedWorkflow` 与 `push_and_pr` 均拦截同原单跨工作流重复开放 PR（含历史 `CANCELLED`/`FAILED` 遗留远端 open PR 核验）；所有剩余任务终态转移入口均已接入 `closeOpenCheckTargetsOnTerminalInTx`（`ticket-store.ts` 内联等效 SQL 以避免循环依赖）。
