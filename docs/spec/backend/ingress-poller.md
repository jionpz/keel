# GitHub 原单接入

`keel serve` 的 GitHub 读取机制负责观察源工单，Manager 推进已持久化的工作，Outbox 集中发送远端回写。没有第二个接单进程，也不把排队状态另发成 GitHub 评论。

## 接单与范围

- 只扫描已登记的 GitHub 仓库及其 `issue_label`（注册默认 `keel`）；PR 不作为 Issue。当前入口只驱动 managed 仓库。远端 URL、主机和凭据解析见 [GitHub Provider](./github-provider.md)。
- 认领前检查仓库许可、生效的 `2.x` route 包（优先级：`repo.route_package_path` > `KEEL_JSTACK_ROUTE_PACKAGE` > 内置 `config/default-route-package.json`；显式配置的外部包若缺失或损坏则 fail-closed 拒绝，不静默回退默认包）及 scope、原单与依赖状态；建单读取远端默认分支，确立 `remote_mirror` 基线。入口不把 Issue 或评论中的内容当作授权。
- 同一来源去重以数据库的工作流和占用为准：扫描阶段按仓批量查询既有工作流/活动占用（`workflowStatuses`）并批量清理已接单投影（`onAcceptedOrExistingBatch`），仅作快速筛选，实际建单仍在 `createManagedWorkflow` 事务内复核唯一占用、标签、依赖与授权。完整扫描才可以清理退出的队列投影；分页截断、权限或读取不确定时不把缺失当成关闭，也不做整仓投影删除。
- 首次接单若配置了评论读取但遇到读取失败或分页截断，会即时持久化 `spec_sync_status` 为 `failed` / `incomplete`，在后续需求同步补齐读全前阻断对应工作流的自动合并与最终结案。
- 按主机共享的 GitHub REST 配额在触及回执对账保留水位（默认 200，支持 `KEEL_GITHUB_RECONCILE_QUOTA_RESERVE`）时，低优先级 Issue 列表/正文/评论扫描会主动暂缓至配额重置，保留配额给 `UNCERTAIN` 回执对账、CI 检查观测与合并/回写外写动作。
- `--ingress-interval` 控制原单与在途规范补充的扫描间隔。`--ingress-concurrency` 控制接单准备的在途上限（1–64，默认 3）；`--workers` 单独约束实际 ticket 执行。`--no-ingress` 不接新单，但在途阶段、证据观察及 Outbox 仍继续。

## 状态和接续

- 缺凭据只跳过对应 host；GitHub 拒绝某仓库、分页截断或瞬态错误不抹去本地已有事实。查看 `service-status` 的 `missing_hosts`、`denied_repo_ids`、`unavailable_repo_ids`。
- 接单前的 `blocked_dependency`、`queued_capacity`、`filtered_out` 是本地投影。`keel status --repo <repo>` 与 Console 使用同一查询。入队后的正式里程碑仍按 [Issue 回写](./issue-writeback.md) 的权限可靠投递。
- **外部依赖死锁分类与提醒（#686-15）**：入口读取前置依赖详情（`listOpenBlockingIssues`）并结合仓库 `issue_label` 与未终态 `managed_workflow` 区分 `blocker_in_flight:`（前置已打标或在途）与 `blocker_unmanaged_deadlock:`（前置未打标且无活跃工作流，保持 `status='blocked_dependency'` 不变更表结构）。当仓库 `issue_writeback !== 'off'` 时，由 Outbox 组件（`drainDependencyDeadlockReminders`）按 `rendered_digest` 幂等投递/原地更新一条中文阻塞提醒（含 `<!-- keel:intake-deadlock -->` 标记，不写 `issue_delivery`），失败时按 `(repoId, issueNumber)` 退避 5 分钟避免热循环；`listOpenBlockingIssues` 解析 `repository_url` 提取 `repoFullName`，跨仓前置依赖不与本地工作流编号碰撞；`backfillDrives` 合并时透传 `driveVisibilityContext`；`keel status`、`service-status`、`service-health`（死锁 > 0 时追加 `dependency_deadlocks=<N>`）及 Console 均同步暴露死锁明细，但不因上游外部阻塞把守护进程本身判为 `degraded`。
- 原单关闭且无绑定 PR 时，可按现有控制契约收口；有绑定 PR 时不靠原单列表空缺推断远端交付。暂停、已结束、人为取消或被拒绝的工作流不会因 PR 未合并关闭就被重新开一张。需要新工作时使用 `managed workflow-retry` 或显式 `managed issue-redrive`，按各自权限边界操作。
- 已经记入台账的旧中断接续只补完已有工作：需要最新工作流的已登记自动取消事件，以及所有关联 PR 确认为未合并关闭。人工取消理由即便含相似文字也不构成接续资格。存量任务、占用、授权及证据不迁移或删除。
- 来源台账继续记录原始资格、已绑定工作流、可信的补接及不可确认范围。原单去重和补接不可绕开有效标签、仓库授权、依赖与现有保留结果。

## 代码与验证

`createIntakeDeps` 将 GitHub 读取、仓库预检、符合条件的工作流创建及本地观察接到 `observeIssueIntake`；常驻入口统一持有停止令牌。一个慢的镜像准备不占 ticket 槽；收到终止请求后不再接新单，由服务等当前操作收尾。只通过真实的 `serve` 路径及隔离的远端夹具验证主链；覆盖重启、重复扫描、分页截断、仓库拒绝访问和可恢复接续。
