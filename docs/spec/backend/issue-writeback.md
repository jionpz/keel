# GitHub Issue 回写与外部审核标记

## 授权与入口

管理员通过 `pnpm keel register-repo <remote> --issue-writeback off|comment|comment_and_close` 设置仓库开关；默认 `off`，重复注册不传此参数时保留已有值。`off` 不入回写队列，也不调用评论或关闭 API。

`IssueGateway` 描述创建评论、关闭 Issue、分页读取评论与当前凭据身份。`GitHubProvider` 负责实现，复用既有 host、GHES API root、token 解析与错误映射，请求有超时；凭据不进入正文、事件或日志。

## managed 工作流回写

`issue_delivery` 承接全部 `managed_workflow` 的持久化回写意图（`keel_control` 仅可 `SELECT` / `INSERT` / `UPDATE`，不可删除）。

### 触发节点与标记格式

仅当 `managed_workflow.external_issue` 匹配 `owner/repo#n` 且 `repo.issue_writeback <> 'off'` 时在状态变更同一数据库事务内纯 SQL 入队（`enqueueManagedWorkflowWriteback` / `enqueueManagedTicketWriteback`）：

- `accepted`（`ROUTING`）：`createManagedWorkflow` 绑定入库后入队，附带 Workflow ID。
- `waiting_human`（`WAITING_HUMAN`）：`openDecisionRequestForTicket`、`acceptProposalInTx` 与 `escalateDecisionRequestInTx` 真正落入 `WAITING_HUMAN` 时入队，包含 `question`、编号列出的 `options`、可选 `rationale` 与 `requestId`。处于 `PROCESSING` 等待天问自动代决时不提前入队打扰。`dedupe_key` 改用不依赖 `revision` 的 `computeWaitingHumanMaterialDigest`（`m-<16位hex>`）绑定逻辑决策与实质授权边界：同义换版（如旧菜单清洗或无实质变更的重评）、网络丢回执重试或服务重启只产生一次有效打扰，同原单/工作流上尚在等待中的等价逻辑询问同步合并并记录 `suppressed_duplicate_logical_decision`；若后续修订发生 `headSha`、选项或影响范围等实质变更，则生成新摘要并显式提示“决策事项发生实质变更，需要重新确认”。同义换版尚无评论回执时，按同一个查重键精确找到并更新待发正文到当前修订，不受最近 20 条兄弟查重范围限制；已经确认的评论不重发。
- `pr_opened`（`WAITING_GATEWAY`）：`insertCheckTarget` 创建并绑定 PR 后入队，包含 PR 编号与链接。对 `merged`、多节点及子工作流中的根 Issue 引用在 PR 正文与合并提交消息中使用 `Refs #n`，仅独立子单（`node.external_issue`）与顶层单节点 `pr_ready` 保留 `Closes #n`。
- `checks_passed`（`PR_READY`）：`finalizeCheckReady` 确认 required checks 全部通过后入队，包含 PR 编号、链接与 7 位提交短 SHA。
- `merged`（`DONE`）：仅当根工作流全部叶子满足原单义务、完成根验证并权威结算为 `DONE` 时唯一入队（节点单独归档不触发 `merged` 关单）；`comment_and_close` 仓库附带 `close_reason='completed'`。投递前再次核验工作流仍处于 `DONE` 且最近 `ManagedWorkflowRootVerificationPassed` 与当前 `graph_version` / 义务账本 `ledger_revision` 一致，否则抑制外写；若前次关单已成功但网络回执丢失，重启后先检查远端 Issue 状态为 `closed` 时跳过重复 `closeIssue`。
- `paused`（`PAUSED`）：`tickManagedWorkflow` 暂停时入队（含 `attempt` 与原因摘要去重键，避免同原因重复刷屏）。
- `failed`（`FAILED`）：`tickManagedWorkflow` 失败或 `claimManagedWorkflow` 耗尽 `max_attempts` 时入队。
- `cancelled`（`CANCELLED`）：`cancelManagedWorkflow` 取消工作流时入队。

评论末尾两行固定为：

```text
<!-- keel:delivery=<dedupe_key> -->
<!-- keel:v1 event=<event> workflow=<workflowId> state=<ManagedWorkflowStatus> -->
```

仅在根工作流 `completion_target='merged'` 权威结算 `DONE` 且仓库为 `comment_and_close` 时才带 `close_reason='completed'`，单节点 `pr_ready` 则继续由 PR `Closes #n` 在合入后关闭远端 issue。

### 幂等、投递解耦与审计事件

常驻 `serve` 只有 Outbox 消费 `issue_delivery`。接单、关闭对账、检查、评审和规范补充只登记事实及必要的投递意图，不自行调用 GitHub 写接口。未接单的排队或阻塞信息是本地投影，不自动写状态评论。

`drainIssueWriteback`（支持可选 `workflowId` 过滤）在独立事务中执行外网评论与远端 `<!-- keel:delivery=... -->` 防重恢复；发送失败不回滚任何工作流状态转移，并在单轮内按仓库公平轮转跳过本轮已失败条目（及同域 429 限流主机），避免单仓截断或瞬态故障阻塞其他仓库的回写投递。评论与关闭分开保存回执，关闭失败不重发评论；每次投递重新读取开关，改回 `off` 后不继续发送；评论分页被截断时拒绝发送并留证。

`waiting_human` 新写入前核验队列明确绑定的 `request_id + revision`，不拿同一请求的最新状态替旧正文背书。该修订必须未回答、未到期，并且还是当前工作流图中在等本人的任务所绑定的修订。`PROCESSING`、已替代、已回答、已取消、到期或无法证明绑定的行只作抑制审计，不计外部触达。评论判重和最后一次数据库读取完成后，用当下时钟核验有效期；GitHub 适配器在异步准备凭据后、发起 POST 前再次检查发起期限。两次检查都不把已过期的等待当成待回答，也不会撤回已经存在的评论；数据库与远端写入并不是原子事务。之前尝试可能已发送但丢回执时，只读查询匹配同一查重键的真实评论即可补录，不会重新发送失效的请求。

成功与失败分别在 `managed_workflow_event` 记录 `ManagedWorkflowWritebackApplied` 与 `ManagedWorkflowWritebackFailed`（保留 `error_kind` 与 `http_status`）。

---

## PR 外部审核标记（默认关闭）

支持读取受信外部审核者在 open PR 上留下的机器可读结论评论，并在原分支触发返工或升级人工。

### 配置项

| 环境变量 | 默认值 | 语义 |
|---|---|---|
| `KEEL_REVIEW_TRUSTED_REVIEWERS` | 空（`""`） | 逗号分隔的 GitHub 用户名名单（忽略大小写）；为空时**整个外部审核返工功能关闭**，现有行为完全不变 |
| `KEEL_REVIEW_HMAC_SECRET` | 空（`""`） | 共享密钥；非空时要求审核标记必须携带合法 `sig=<hex>` |
| `KEEL_REVIEW_MAX_ROUNDS` | `2` | 每个 PR 允许的外部审核返工轮数上限（非负整数） |

### 标记格式与 HMAC 签名算法

外部审核评论的最后一个非空行必须严格匹配：

```text
<!-- review:v1 verdict=<pass|changes> sha=<40位小写提交> -->
<!-- review:v1 verdict=<pass|changes> sha=<40位小写提交> sig=<64位小写hex> -->
```

- `sha` 必须等于 PR 当前 `head` 提交，旧提交上的审核结论一律忽略。
- 排除 Keel 自己发出的评论：同时按 `issue_delivery` 记录的 `comment_id` 与 `<!-- keel:delivery=... -->` / `<!-- keel:v1 ... -->` 标记过滤，即使 Keel 与外部审核共用同一 GitHub 账号也不会误认。
- 若配置了 `KEEL_REVIEW_HMAC_SECRET`，`sig` 必须等于 `HMAC-SHA256(secret, "<owner>/<repo>#<pr_number>:<verdict>:<sha>")` 的小写十六进制摘要，使用常量时间比对。
- 在同时满足全部条件的评论中取最新一条：`verdict=pass` 持久化 `handoff.external_pr_review`（`status=clean` 且绑定当前 `head_sha`）；`verdict=changes` 按 `managed_pr_review_revision` 去重（同评论 ID 或同 PR+SHA 重启后也不重复返工）。开启外部评审开关时，单 PR 分页截断/读取失败/429 域退避写入 `status=incomplete` 仅阻断该 PR 当前 `head_sha` 的 `merge_pr`（且旧 SHA 的 `clean` 不会放行新提交），不阻塞其他 PR 或仓库轮询、`action gateway` 或 `issue_delivery` 投递；恢复后仅消费一次 `verdict=changes` 或清理 `clean` 状态。
