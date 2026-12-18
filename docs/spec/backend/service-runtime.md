# 统一后台服务、恢复与备份

**状态**：JT-06 实现。产品范围是**单用户、单 owner、单 PostgreSQL**；不包含多租户、账号体系或 HTTP 多用户认证。

## 1. 单一入口

`keel serve` 运行一条持久交付链：**观察原单 → 推进 JStack → 受控外写 → 取得精确远端证据 → 交付收口**。按事实归属分工：

| 职责 | 正常路径 |
|---|---|
| GitHub 观察 | 接单和关闭对账；在途 CI、受信 PR 审查及需求补充各自在到期后读取。共用已授权的 GitHub Provider，不单独启动一个接单进程。 |
| Manager | 决策、监督、工作流编排和合并续办各自推进。N 个 ticket 槽独立，等 GitHub 或等合并不占编码槽。 |
| Outbox | 发送持久待办中的 Git/PR 动作和 Issue 投递，负责过期执行和未知回执的对账，未知不盲重试。监督器不另扫未知回执，Outbox 不选取合并目标。 |

`--no-ingress` 只停新原单/原单关闭对账；已有任务仍观测检查、审查、需求补充和外部投递。`--workers 0` 只运行协调，ticket 由已有外部 worker 认领。接入的 I/O 并发是 `--ingress-concurrency`（默认 3，1–64），不是执行槽上限。

`PR_READY` 连同当前检查证据本身是合并续办事实；目标为 `merged` 才进入 Manager 的续办选择。重启后从仍然满足条件的记录继续，不依赖 CI 返回后再发一个进程内通知。外写仍须核对精确候选、有效权限和 GitHub 事实。详细约束见[动作网关](./action-gateway.md)。

接单规则、确认边界、本地队列投影见[GitHub 原单接入](./ingress-poller.md)。没有后台 Memory 角色；任务恢复及授权读取权威事实，不使用摘要。

## 2. 进程与锁

每个数据库同一时刻只有一个持有 `keel-service` 的服务。锁绑定专用 PostgreSQL 会话；崩溃后连接释放锁。业务认领仍使用数据库租约和 fencing token，不能用进程锁代替。

失去会话锁会立即停止新认领，即使没报告断线也按心跳核验（间隔最长 10 秒，单次核验超时 10 秒）。记录 `RESIDENT_LOCK_LOST`；获知失锁后不能用旧实例健康记录覆盖接班实例。在途动作最多 30 秒到达安全边界，然后非零退出；重启按持久待办、许可和对账状态继续。正常信号仍等待在途动作收口。

## 3. 健康与退避

`service-status` / `service-health` 只读，不认领、调模型或访问 GitHub。运行观测中 `ingress` 是可选接单覆盖，`checks` 的消费证据只来自真正的 CI 观察；读到了 PR 评论不等于 CI 已采样。`service`、`managed`、`outbox`、`checks` 是常规角色。可选接单按当前实例声明判断，关闭后不拿过去的行算故障。

检查、PR 评论和 Issue 规范补充的在途读取独立调度。同一域的限流或输入故障记录为可解释的退避；读取不完整不能为相关 PR 放行，也不能挡住其他角色的回写和 ticket。心跳与实际消费分开；写健康记录失败不改变实际业务结果。Manager 的普通合并续办不由检查或 Outbox 调用；监督器的超时/故障恢复仍受同一控制门禁。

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
