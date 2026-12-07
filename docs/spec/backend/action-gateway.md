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

## 2. 绑定与状态

`managed_action_intent` 不可变；单 ticket 可按 `(task_id, action, head_sha)` 记录多轮
`push_and_pr`（CI 失败自动返工后对新提交重推）及后续 `merge_pr` 意图。每条 intent 固定：

- `project_id` / `repo_id` / `task_id`；
- `remote_url`、`base_branch`、`head_branch`（只允许 `ai/*`）；
- 完整 `head_sha` 与 `baseline..HEAD` 的 `diff_digest`；
- PR 标题/正文与幂等键。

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

1. `git ls-remote` 确认远端 `ai/*` 分支不存在、已指向同一 SHA，或（CI 返工重推）仍指向同一 ticket 前序成功 `push_and_pr` 的提交且本地满足 `merge-base --is-ancestor`（fast-forward）；
2. `git push <sha>:refs/heads/<branch>`，绝不 `--force`；
3. `GitHubProvider.createPullRequest`，按 head 分支幂等复用已有 PR；
4. 成功后 outbox `SUCCEEDED`、permit `CONSUMED`、task `PR_OPENED`，handoff 记录 PR；
   若人工已在执行期间暂停/取消，task 保持原控制状态，只记录
   `external_action_completed` 与 PR 事实，不自动恢复；
5. 同一事务创建 `managed_check_target`，绑定 intent、permit、repo/PR、准确
   `head_sha`、`diff_digest`、授权版本、`required_checks` 截止时间与 PR 编号。

push 或 PR 结果不确定时：

- outbox 进入 `UNCERTAIN`，task `PAUSED`；
- `action-reconcile` 先查远端分支：不存在则确认无副作用并安全重排；同一 SHA
  则复用/创建 PR；不同 SHA 则失败；
- 不盲目重放 push，也不把数据库提交当成 GitHub exactly-once。

### 5.1 人工暂停、取消、覆盖与权限撤销

`ticket-pause` / `ticket-cancel` 先锁任务与 outbox，把 `PENDING` / `LEASED`
动作立即置为 `BLOCKED`，撤销该任务所有 `VALID` permit，递增 `control_generation`，
并取消仍在等待的 decision request。已经 `EXECUTING` 的动作不会被谎报为已撤销；
系统写入 `ManagedActionControlBoundary`，要求回查远端或执行补偿。

`ticket-resume` 只接受未绑定 check target 的 `PAUSED` ticket，并再次递增控制代次。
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
   与 commit statuses；两次读取之间 PR head 变化则整次证据作废；
4. 每个 required check 只接受 `success`。`missing`、`pending`、`neutral`、
   `skipped`、`cancelled`、`timed_out`、`failure` 均不能完成；
5. 缺失或仍在运行的 check 保持 `CHECKING` 并持久化观察。快照冲突或服务暂不可用时
   只记录诊断并退避重读。到截止时间仍未全绿则以观测超时结束。
6. 全部成功后 target `READY`、task `PR_READY`，handoff 写入 evidence digest；若 required check 明确失败（`CHECK_RED`），`check-gateway` 写入脱敏后的 `check_gate.failed_checks` 摘要（含 title/summary/excerpt/failedSteps），供后续 CI 自动返工或人工排查。
7. 当 `task.completion_target = 'merged'` 时，`check-gateway` 在 `finalizeCheckReady` 后即时调用 `evaluateAndQueueMergeForReadyTicket`（同时 `outbox` 组件每轮也会兜底扫描 `PR_READY` 待评估任务）：
   - 核验最新 `READY` `managed_check_target`、干净工作树、`head_sha`/`diff_digest`，以及最新 `SUCCEEDED`/`REUSED` 独立 `review` 阶段（无开放 finding、精确匹配 `reviewed_commit` 与 `diff_digest`）；
   - 按 **`红线（redline）> 加审（elevated）> 普通（normal）`** 优先级调用 `evaluateMergeGovernance` 比对本地 `baseline..HEAD`（含 `merge_sync` 基线裁剪）与远端 PR `/files`（含 `filename` 与 `previous_filename` 改名路径）：
     - 命中红线或缺少合格 `review` 证据时，打开 `action_category = 'merge_pr.redline'` 的 `DecisionRequest`（`WAITING_HUMAN`），在 `handoff.redline_downgrade` 记录详情，将任务安全降级停在 `PR_READY + WAITING_HUMAN`，绝不入队 `merge_pr`；
     - 仓库 `elevated_review = 'on'` 且改动命中 `elevated_paths` 时，进一步核验 `evidence.elevated_review_gate` 与实时 `elevated_review_profile`、`elevated_review_passes`；缺失、陈旧或加审不可用时打开 `action_category = 'merge_pr.elevated_review'` 的 `DecisionRequest`（`WAITING_HUMAN`），在 `handoff.elevated_review_downgrade` 记录详情，安全停在 `PR_READY + WAITING_HUMAN`；
     - 未命中红线且全部门禁（含加审）齐全时，在同一控制事务中写入 `action = 'merge_pr'` 的意图（`environment = 'production'`、`reversibility = 'partially_reversible'`、精确 `review_evidence_digest` / `check_evidence_digest`、`merge_method`、`delete_branch`）并将任务推进到 `MERGING`。

### 6.1 受控 `merge_pr` 网关、分支同步与回查

`action-gateway` 认领 `merge_pr` 后，先再次核验任务状态（`MERGING` / `WAITING_GATEWAY`）、工作树、持久 `review`/`check` 证据及实时仓库红线与加审配置（包括远端 PR `previous_filename`；若中途开启加审、收紧路径、提高遍数或红线收紧则直接阻塞 outbox 并降级为 `PR_READY + WAITING_HUMAN`），再按 `authorizeAction` 签发 `ExecutionPermit`（`managed_execution_permit_available()` 允许 `merge_pr` 在 `MERGING` 状态通行），之后：

1. 先经 `PullRequestStateGateway.getPullRequest` 只读核验远端 PR：若已合并且含 40 位 `mergeSha` 则幂等结算 `MERGED`（必要时最佳努力清理源分支）；若已关闭未合并则结算 `FAILED`；若 PR 仍开放且 `headSha` 漂移，则不永久暂停，而是触发 `reconcileTicketHeadDrift` 做来源、范围、受保护路径与授权复核：
   - 校验通过时将变更同步到本地 worktree，撤销旧 `VALID` `ExecutionPermit` 并阻塞旧待发动作，失效 `verify`/`review`/`land`（含外部实质代码提交时追加不可变 `execute` 记录并失效旧 `execute`）后退回 `READY / verify` 重跑全量门禁，并复用同一 PR 继续交付；
   - 使用独立于 `rework_count` / `ci_rework` 的头漂移预算（上限 `3` 次）与 `0s` / `15s` / `60s` 退避，不误扣普通返工次数；
   - 未知作者、越界路径、非纯基线合并（evil merge）、非快进强推、授权/策略失效或超限时 fail-closed 保留本地工作树 `HEAD` 不变、撤销有效许可并升 `WAITING_HUMAN`；
2. 若 `mergeableState === 'behind'` 或 `PUT .../merge` 返回 `out-of-date`/`behind` 冲突，调用 `syncTicketBranchWithBase` 在隔离本地 worktree 安全执行 `fetch + merge --no-edit --no-ff FETCH_HEAD`（绝不从网关直接向远端强推）：
   - 无冲突同步出新提交：标记旧 `merge_pr` 为 `FAILED`，退回 `READY / verify` 并记录 `handoff.merge_sync` 重跑 `verify → review → land → push_and_pr → checks`（上限 2 次，超限转 `PAUSED`）；
   - 存在合并冲突：`git merge --abort` 保留现场，退回 `READY / execute` 并附带 `handoff.merge_sync_conflict` 交由执行器解决冲突；
3. 调用 `PullRequestMergeGateway.mergePullRequest`（精确绑定 `expectedHeadSha`、`mergeMethod`，以及根据仓库 `merge_commit_title_template` / `merge_commit_body_template` / `commit_message_check` 渲染并校验后的 `commitTitle` / `commitMessage`；若合并前模板渲染或校验失败，网关绝不发起合并，而是阻塞 outbox 并按 `merge_pr.commit_policy` 降级为 `PR_READY + WAITING_HUMAN` 并回写失败原因）；成功且 `delete_branch = true` 时最佳努力调用 `deleteBranch`（硬护栏仅允许 `ai/*` 分支），写入 `handoff.merge_gate` 并将任务置为 `MERGED`（若人工已在执行中暂停/取消，则保持控制态并写 `ManagedActionSucceededWhileControlled`）；
4. 超时或 5xx 等 `HARNESS_UNAVAILABLE` 使 outbox 进入 `UNCERTAIN`、`task` 进入 `PAUSED`；`reconcileMergeClaim` 通过 `getPullRequest` 确认远端已合并则直接幂等结算 `MERGED`（不重复发起 merge），确认仍未合并则安全重排 `PENDING` + `MERGING`。

每次观察写入 `managed_check_observation`，保存 repo、PR 号、实际 PR head SHA、
head/base branch、PR 状态、check 名称、事实源、结论、外部 id 与观察时间。
观察表 append-only；SHA-A 的绿色结论无法挂到 SHA-B，因为查询路径和证据行都绑定
实际 head SHA，控制层还会比较 intent/permit/worktree 的完整 SHA。

required 列表是策略事实。缺失必需检查会在超时后失败，共用的 CI 观察路径保留该独立门禁。

### 6.2 受限自动化机器通道 `/api/v1/automation/*`（R2 / #246）

控制台进程在浏览器 Cookie + 4 道 CSRF 防护路径之外，提供独立的受限自动化控制通道 `/api/v1/automation/*`：

- 通过 `keel managed token-create --repo <uuid> --name <name> --scopes <csv> [--expires-in-hours N]`、`token-list` 与 `token-revoke` 管理按仓库绑定的 `keel_at_...` 令牌；数据库 `managed_automation_token` 仅存储 prefix 与 SHA-256 摘要。
- 请求只认 `Authorization: Bearer keel_at_...`，彻底忽略控制台会话 Cookie，且拒绝携带浏览器 `Origin` 头的请求；支持的作用域包括 `read_pending`、`decide:approve`、`decide:reject`、`decide:rework`、`submit_evidence`。
- `GET /api/v1/automation/repos/:repoId/pending-decisions`（`read_pending`）：只读返回该仓库当前处于 `WAITING_HUMAN` 的 PR 决策项（含 PR 链接、`head_sha`、降级理由与命中路径）。
- `GET /api/v1/automation/repos/:repoId/queue-status`（`read_pending`）：只读返回该仓库当前运行中、等人工及尚未建单的排队（`queued_capacity`）、前置阻塞（`blocked_dependency`）与过滤（`filtered_out`）摘要与明细。
- Issue 增量规范补充（R4 / #249）：通过 `keel register-repo --trusted-spec-authors <login,login|none>` 配置显式可信列表（留空默认信任 GitHub `OWNER`/`MEMBER`/`COLLABORATOR`）；不可信评论或带 `<!-- keel:` 机器标记的自回写不进入 `managed_spec_supplement`，也不触发返工。
- `POST /api/v1/automation/repos/:repoId/decisions/:requestId/resolve`（`decide:approve|reject|rework`）：绑定 `head_sha` 与可选 `evidence_id` 后调用 `resolveManagedPrDecision` 执行受控裁决。
- `POST /api/v1/automation/repos/:repoId/tickets/:taskId/review-evidence`（`submit_evidence`）：校验 `head_sha` / `diff_digest` / `pr_number` 后写入只增不改的 `managed_external_review_evidence`；`verdict = changes` 触发受控返工，`verdict = pass` 可在满足 `repo.elevated_review_passes` 时解除 `merge_pr.elevated_review` 降级等待并重新评估 `merge_pr`，但**绝不能**绕过 `merge_pr.redline`。
- 所有接受与拒绝访问（包括 `401` / `403` / `409`）均追加写入只增不改 `managed_automation_audit` 表。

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
`action-checks` 输出 target 与全部观察历史，供审计和 02F 验收引用。

`action-check-reconcile` 只读核对绑定的 PR。它可以在等待人工答复时执行，并区分
`OPEN`、`MERGED`、`CLOSED_UNMERGED` 和绑定漂移。`missingCheckEvidence` 为 `true`
表示缺少可用于交付的本地检查证据。若已合并的 PR 缺少归档证据，workflow 保留阻塞原因
`PR_MERGED_EVIDENCE_MISSING`。

检查红灯或观测超时后，运行 `action-check-reobserve <target-uuid>` 获取恢复请求。
使用返回的请求 ID、版本和选项答复。`option-1` 在原 PR 仍开放且绑定复核通过时，
排队同一 SHA 的新观测。每个 target 有一次独立窗口，时长等于原观测窗口。
`option-2` 关闭请求并保留失败。该命令只读远端，不启动 CI，不重跑 ticket 阶段。
同一个请求只能结算一次。使用 `action-checks` 查看原失败和新观测。

## 9. 未完成

- 真实 GitHub Zero-Touch Merge 全链路集成与端到端验收将在后续阶段完成；部署与申请新凭据不在本路径内；未配置或禁用自动合并时，`PR_READY` 仍保持等待人工处理。
