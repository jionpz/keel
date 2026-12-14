# 统一后台服务、恢复与备份

**状态**：JT-06 实现。产品范围是**单用户、单 owner、单 PostgreSQL**；不包含多租户、账号体系或 HTTP 多用户认证。

## 1. 单一入口

`keel serve` 是唯一常驻入口，默认同时运行：

| 角色 | 职责 |
|---|---|
| `ingress` | 扫描已注册 GitHub repo 的 open issue，创建 `remote_mirror` 基线的 `managed_workflow`，并执行关闭对账与 PR 未合并重驱动；`--no-ingress` 关闭，`--ingress-concurrency <n>`（兼容别名 `--concurrency`，默认 3，范围 1–64）控制接入在途驱动并发 |
| `managed` | 解耦式执行池（`createManagedPoolComponent`）：1 条编排协调协程（`decision` / `investigation` / `workflow`，`inlineTicket=false` 不内联跑 ticket）与 N 条并发 `ticket` 执行协程（`--workers <n>` / `KEEL_TICKET_WORKERS`，默认 1，范围 0–64） |
| `memory` | 只生成项目摘要 DRAFT，不自动发布 |
| `outbox` | 回查 `UNCERTAIN` 动作、按 PR/仓库/限流域隔离轮询外部 PR `review:v1` 并持久化 `head_sha` 绑定观测状态、执行 `head_sha` 对齐的 `merge_pr` 门禁评估、运行受控 action gateway（`push_and_pr` / `merge_pr`），并跨仓非阻塞投递 `issue_delivery` 回写评论 |
| `checks` | required checks 轮询 |
| `service` | 统一生命周期与自身心跳，不是业务组件 |

在 `keel serve` 中启用 `ingress`（缺省启用）时，`ingress`、`managed`、`outbox` 与 `checks` 协同完成 `managed` 仓库的端到端闭环：`ingress` 按仓库 `issue_label` 认领 open issue，基于远端默认分支（`remote_mirror`）与 `pr_ready` route 包创建 `managed_workflow`（`ROUTING`）；`managed` 轮转完成路线图提交、节点物化与阶段执行；`outbox` 受控执行 `push_and_pr` 并持续排出 `issue_delivery` 队列中的状态评论回写（`accepted`、`waiting_human`、`pr_opened`、`checks_passed`、`paused`、`failed`、`cancelled`）；`checks` 监测精确 SHA 的必需检查后推进节点进入 `PR_READY` 并由 `managed` 归档收口（`DONE`）。当源 issue 在未绑定 PR 时关闭，`ingress` 触发工作流安全取消；当绑定 PR 未合并即被关闭且源 issue 仍 open 时，`ingress` 在下一轮自动重驱动新工作流。

`--no-ingress` 适用于只处理已持久化 managed 工作的场景。默认 ingress 每轮从已注册仓库的 remote 解析 GitHub host，按 host（含非默认 HTTPS 端口）重新读取凭据。缺凭据或解析凭据失败时，跳过该 host 的 issue 扫描、认领和关闭对账。凭据存在但 GitHub 拒绝列举某个仓库的 issue 时，只暂停该仓库的接入与对账。同一 host 的其他可访问仓库和其他服务角色继续工作。

每轮完整扫描后，`worker_health` 的 ingress 行记录本轮结果：

- 缺凭据的 host 列在 `checkpoint.missing_hosts`，拒绝访问的仓库列在 `checkpoint.denied_repo_ids`。任一项非空时，状态为 `DEGRADED/AUTH_FAILED`。
- 其他 Issue 列表读取错误的仓库列在 `checkpoint.unavailable_repo_ids`。无认证故障时，状态为 `DEGRADED`，原因码取本轮首个列表错误。其他可读仓库继续接单。
- 三项记录均为空时，ingress 回到 `RUNNING`。成功返回空 Issue 列表也算读取成功。

独立 poller 保留启动前全量凭据预检，与启用 ingress 的 `serve` 通过会话锁互斥。

针对尚未建单的 open issue，`ingress` 在发现 `blocked_dependency`（未关闭前置依 `#N`）、`queued_capacity`（并发槽位已满）或 `filtered_out`（规则过滤）时持久化 `repo_issue_intake_status`，并通过 `<!-- keel:v1 kind=intake_status ... -->` 摘要对比原地 `PATCH` 更新单条 GitHub 评论（状态与参数未变化时零写请求；接单后更新为已接单并清理队列行）。运维人员与自动化系统可通过 `keel status --repo <repoId|remoteUrl> [--json]`、Console `GET /api/repos/:repoId/queue-status` 及自动化通道 `GET /api/v1/automation/repos/:repoId/queue-status`（`read_pending` 作用域）只读查询运行中、等人工与待接入队列详情。

在 `serve` 中，`outbox` 每轮投递已排队的回写，启动时扫描一次在途 Issue 的规范补充，之后每次扫描结束到下一次扫描至少间隔 `--ingress-interval`（默认 60 秒）。`--no-ingress` 下同样扫描已接入的 Issue。独立 poller 在自己的扫描轮次执行维护。

对于已接入的 `managed_workflow`，维护通道扫描源 Issue 评论并经受信任作者边界（`repo.trusted_spec_authors` 或默认 `OWNER/MEMBER/COLLABORATOR`）写入只增不改的 `managed_spec_supplement` 表：建单期注入 `request`（`intake`）、PR 前注入规划/执行上下文并在阶段就绪态回拨 `execute`（`pre_pr`）、PR 开放后取消旧决策/校验并触发受控返工重新推送（`post_pr_rework`）；同时澄清收集 `collectIssueClarifications` 改用 `<!-- keel:` 与持久化评论 ID 过滤机器自身评论，兼容同 GitHub 账号/PAT 下的维护者本人回复。

（说明：历史 `legacy-v01` 运行时与 `migrate-repo` 已按 [ADR-0020](../../adr/0020-remove-legacy-v01-and-linux-sandbox.md) 移除；现役服务仅保留 `managed` 单一引擎，无 `maintenance` 组件与 `timer-worker` 锁。）

## 2. 进程与锁

`serve` 使用 PostgreSQL 会话级 advisory lock：

- `keel-service`：同一数据库只允许一个统一服务；
- `poller`：仅在 ingress 启用时持有，避免与独立 poller 竞争。

锁绑定专用数据库连接，进程崩溃或 `kill -9` 后由 PostgreSQL 在连接断开时释放。
锁不替代队列租约；业务 claim 仍使用数据库租约和 fencing token。

任一必需锁的连接意外断开时，`serve` 立即停止各角色的新认领。即使连接未报告断开，服务也按心跳间隔核验每把锁，核验间隔最长 10 秒，单次核验超时 10 秒。失锁从取锁期间一直监测到该锁开始主动释放。服务记录 `RESIDENT_LOCK_LOST` 和锁角色，数据库可用时将本实例的服务健康行置为 `BLOCKED`。竞争锁失败的进程和已失锁的旧实例都不能覆盖接班实例的健康记录。

失锁后的在途动作最多有 30 秒到达安全边界。服务以退出码 1 结束，由配置了 `Restart=on-failure` 的进程管理器拉起。超时退出后，未完成的动作按原有租约、许可和 `UNCERTAIN` 对账规则接续。正常 `SIGTERM` 仍等待在途动作收尾。

## 3. 健康与退避

`worker_health` 在 JT-06 增量扩列：`instance_id`、`pid`、`status`、
`reason_code`、`detail`、`checkpoint`、`started_at`、`last_success_at`。

状态为 `STARTING / RUNNING / DEGRADED / STOPPING / STOPPED / BLOCKED`。
每类组件独立运行：

- 一个组件异常只把自己写成 `DEGRADED`，附稳定原因码和截断后的 detail；
- `outbox` 内 `reconcileUncertainActions`、`pollManagedPrReviewReworkDetailedOnce`、`evaluateAndQueueMergeForReadyTicket`、`runActionGatewayOnce`、`drainIssueWriteback` 与 `syncManagedSpecSupplements` 按子阶段隔离：单个仓库或单个 PR 评论分页截断/读取失败/限流仅标为局部退避（将 `external_pr_review` 标为 `incomplete` 并记录 `pr_review_failed_count` / `pr_review_retry_at`），同步通过 `DEGRADED` 上报但**不中止后续阶段与其他域/仓库的交付与回写**，待故障消除后恢复 `RUNNING`；
- 指数退避有上限，空闲轮询和成功 tick 会清零失败计数；
- 长 tick 期间由 `withPeriodicHeartbeat` 刷新该组件心跳；
- `service` 自身另有周期心跳，避免它的长时间运行被误判为 `STALE`；
- 健康写入失败只记日志，不改变已开始的业务 tick。

`serve` 使用 `createManagedPoolComponent` 将编排协调（`decision` / `investigation` / `workflow`）与 `ticket` 阶段执行解耦：
- 协调协程以 `inlineTicket=false` 调度工作流：仅执行图规划、同步节点、归档 `PR_READY`、物化所有已解除阻塞的节点并重算工作流状态，不等待已物化 `READY` ticket 执行，避免单张慢票对其他 `READY` / `ROUTING` 工作流造成队头阻塞；
- N 条 `ticket` 协程并发通过 `SKIP LOCKED` 认领并推进 `READY` ticket；设置 `--workers 0` 或 `KEEL_TICKET_WORKERS=0` 时仅运行协调协程，由外部 `keel managed ticket-worker`（模板见 `deploy/systemd/keel-serve.service` 与 `deploy/systemd/keel-ticket-worker@.service`）横向分担执行。
单次 `createManagedComponent`（四队列顺序轮转 `tick`）仍保留给单轮确定性测试与单次调度调用。
可预期的单队列错误保留在 `failed_phases`，其余协程继续推进队列，未预期异常按组件退避恢复。

`keel service-status` / `keel service-health` 只读 `worker_health` 与队列表；
查询本身不认领、不调用模型、不访问 GitHub。必需组件为 `service/managed/memory/outbox/checks`，`ingress` 是可选组件。
是否存在可选组件从 `service` checkpoint 的 `components` 读取，因此
`--no-ingress` 后遗留的旧 `ingress=STOPPED` 行不会把服务判成不健康。

升级执行器的默认健康探测要求 `keel-service` 锁仍被持有，`service` 心跳在
最近 30 秒内且处于未排空的 `RUNNING` 状态。升级与重启对账还要核对实载制品
的 digest 和 commit。

`keel managed upgrade-status --id <id>` 的升级台账在
`verification_evidence.fault_probe` 记录 `passed`、`failed` 或 `not_configured`。
`APPLIED` 表示目标制品已实载并通过服务健康探测。原工单恢复仍须满足
[系统级自愈的四道门禁](./tianwen-supervisor.md#7-跨项目系统级自愈闭环与证据驱动恢复)。

## 4. 信号与安全边界

`SIGTERM` / `SIGINT` 的处理顺序：

1. 置停止令牌，组件不再开始新 tick；
2. 当前 tick 或长驻扫描自然收尾，不中断正在进行的模型调用或外部动作；
3. ingress 等待所有在途驱动结束；
4. 写入各组件 `STOPPED` 与最终 `service=STOPPED`；
5. 释放锁并关闭连接池。

预授权升级在 systemd 下只向 serve 主进程发送 `SIGTERM`。正在执行任务的子进程可以继续收尾。执行器在排空期限内核对服务锁、ticket 和 workflow 租约、在途 outbox，并等旧单元进入 `inactive` 或 `failed` 才安装候选。超时保留当前安装与在途工作。回滚时停止已确认失效的新版仍由 systemd 管理。

进程被 `SIGKILL` 时没有机会执行 2–5 步；数据库租约、持久 outbox 和
`UNCERTAIN` 回查负责恢复。不得用进程内状态假装已提交。

## 5. 公平调度与 fencing

ticket、workflow 和 outbox 的 claim 都按项目先取最久未推进的一条，再在
这些项目候选中取最旧的一条。这样单个项目不能连续占满所有认领机会。
claim 仍在数据库事务中使用 `FOR UPDATE SKIP LOCKED`；实际阶段提交必须
携带当前租约 token 或 fence。旧 worker 的迟到结果不会覆盖新认领者。

已在 `READY/execute` 排队的 ticket 收到 pre-PR 规范补充时保留排队时间。补充账本和
handoff 记录接收时间，下一次执行可读到新规格。从后续阶段回拨到 execute 时重新排队。

失败重试、租约过期与死信状态沿用既有契约：

- ticket/workflow 的 attempt 有上限，耗尽后 `FAILED`；
- outbox 的 `EXECUTING` 结果未知时转 `UNCERTAIN`，先回查远端；
- `PENDING/LEASED/EXECUTING/UNCERTAIN/BLOCKED` 都是健康快照中的待恢复工作。

## 6. 备份

```bash
keel backup --out /path/to/backup \
  [--blob-dir /path/to/blob]
```

备份流程：

1. 在 `REPEATABLE READ READ ONLY` 事务中 `pg_export_snapshot()`；
2. 用 `pg_dump --snapshot` 生成 custom dump（保留权限，省略 owner）；
3. 从同一快照读取队列、待答问题、工作流包摘要与外部关联 ID；
4. 复制被 artifact、ticket stage、workflow evidence 引用的内容寻址 blob；
5. 写 `manifest.json` 与 `manifest.sha256`，以原子 rename 发布目录。

备份目录不允许覆盖。manifest、DB dump、blob 任一摘要不一致即 fail-closed。
凭据不进入备份正文；连接串只拆成 libpq 环境变量，不放进子进程 argv。
URL 查询参数中的 `host`（含 Unix socket 目录）、`port`、`user`、`password`
优先于 authority；`pg_dump` 和 `pg_restore` 必须与应用连接同一数据库。

工作流包的 `digest` 按其协议计算：ticket/route 排除自身 `content_digest` 字段，
调查包使用整包摘要。manifest 另存完整正文的 `body_sha256`，两者不能混用。
ticket/route 同时校验 schema、来源和内嵌内容摘要；正文或内嵌摘要被篡改时拒绝备份，
不能退回整包摘要绕过协议校验。

## 7. 隔离恢复校验

```bash
keel restore-verify --backup /path/to/backup [--keep-database]
```

恢复校验：

1. 校验 manifest 签名、DB dump 与全部 blob；
2. 创建独立临时数据库并 `pg_restore`；
3. 重新计算表计数、状态分布、待答/待处理队列、`managed_package` body 摘要、
   blob 引用和外部关联；
4. 与备份 manifest 逐项比较；成功默认删除临时库，失败保留现场。

`resume` 结论不是“自动重放许可”：

- `EXECUTING/UNCERTAIN` → `BLOCKED_UNTIL_RECONCILE`，先回查远端；
- 有外部动作且缺少 GitHub 凭据 → `BLOCKED_CREDENTIALS`；
- 有待答问题或决定 → `WAITING_HUMAN`；
- 否则 `READY`，启动前仍须通过 harness/凭据预检。

恢复只保证数据库、工作流包摘要、checkpoint/blob 和外部 ID 一致；不会自动
创建 PR、重发 push、替用户回答问题或把 `uncertain` 改成成功。

## 7.5 连续运行观测台账（`#567`）

`managed_service_observation`（迁移 `052`）按「启用职责（`service` / `ingress` / `managed` / `outbox` / `checks` / `ticket_worker`）+ 实例 + 观测类型 + 状态 + 部署制品（`runtime_version` / `runtime_digest`）」记录连续运行分段，用于 30 天自治认证核查：

1. **严格区分存活心跳与真实扫描/消费**：纯 `heartbeat()` 写入 `heartbeat_only`（`scan_completed=false`），仅用于证明进程未卡死；各组件完成一轮真实轮询/扫描/出站/检查/认领后写入 `running_scan`（繁忙时 `work_performed=true, consume_completed=true`，队列空闲正常完成轮询时 `idle_scan=true, scan_completed=true`）。
2. **可追溯停机与恢复补扫**：`SIGTERM`/`SIGINT` 退出与故障退避分别记入 `shutdown_downtime`（`source_origin='service_shutdown'`）与 `degraded`；恢复后的补扫记为 `recovery_backfill`。
3. **只增与历史快照不可篡改**：由 `ServiceObservationRecorder` 对同状态连续采样按单调向前分段合批（单段最长 1 小时切段），数据库触发器 `managed_service_observation_guard()` 禁止回退 `segment_ended_at`、减少计数或篡改既有非空 `runtime_version`/`runtime_digest`；`keel_control` 仅具 `SELECT/INSERT/UPDATE` 权限（无 `DELETE`），`keel_execution` 零读写权限。支持通过 `importAuthorizedServiceObservations` 幂等导入已授权外部运维观测证据。

## 8. 验收命令

```bash
pnpm run check
pnpm run build

# 变更迁移后，使用全新库：
KEEL_DATABASE_URL=postgres://localhost/<fresh-db> pnpm run db:migrate -- up --allow-empty-init
KEEL_DATABASE_URL=postgres://localhost/<fresh-db> pnpm run db:migrate -- down 1
KEEL_DATABASE_URL=postgres://localhost/<fresh-db> pnpm run db:migrate -- up
```

确定性回归覆盖：

- 组件故障隔离、指数退避、SIGTERM 收尾、`service` 长任务心跳；
- 健康查询无副作用、缺失/陈旧/降级、队列与待答统计；
- ticket/workflow/outbox 跨项目公平认领；
- 真实 PostgreSQL 备份、隔离恢复、manifest/DB/blob 篡改、缺凭据与
  `UNCERTAIN` 恢复阻塞。
