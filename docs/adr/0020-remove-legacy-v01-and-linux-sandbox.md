# ADR-0020 · 清理 legacy-v01 工作线并接入 Linux bubblewrap 执行沙箱

- **Status**：Accepted（2026-12-04；§1 移除 `legacy-v01` 保留，§2 Linux `bubblewrap` 沙箱条款已由 [ADR-0021](./0021-host-harness-execution-and-codex.md) 取代）
- **关联**：[ADR-0011](./0011-jstack-tianwen-runtime.md)、[ADR-0014](./0014-managed-private-git.md)、[ADR-0016](./0016-managed-read-git-snapshot.md)、[managed 状态机](../managed-state-machine.md)、[执行器隔离规范](../spec/backend/executor-isolation.md)

## Context

1. Keel 历史上存在两套工作线：`legacy-v01`（`task`/`run`/`artifact`/`event`/`timer` 单人状态机）与当前 jstack `managed`（`managed_workflow`/`managed_ticket_task` + 天问/Outbox/Checks）。`legacy-v01` 已于 ADR-0019 冻结，继续保留其运行时、CLI、API 与控制台前端双轨投影带来持续的维护、构建与测试负担。
2. `managed` 只读读取已通过 Git 对象快照支持 macOS 与 Linux（ADR-0016），但 `managed` 写执行沙箱此前仅支持 macOS `/usr/bin/sandbox-exec`，Linux 上 `keel doctor` 与写阶段执行会阻断。

## Decision

1. **移除 legacy-v01 代码与运行入口（保留历史库表）**：
   - 删除 `legacy-v01` 引擎、timer/patrol 巡检、session 提取、旧 CLI（`run-task`、`run-issue`、`ingest-issue`、`decide`、`task-control`、`task-driver`、`task-workspace`、`timer-worker`、`human-review-ttl`、`migrate-repo`、`timeline`）、旧 HTTP `/api/tasks*` 端点与前端双轨投影、`docs/schemas/*.schema.json` 旧根产物及 `src/generated/{artifacts,schemas}.ts`。
   - PostgreSQL 中既有历史表（`task`、`run`、`artifact`、`event`、`timer`、`feedback`）通过迁移保留不删表，避免破坏已有数据库数据。
   - 保留 JT-01 只读调查（`managed_task` / `managed_question`）作为 `managed` 体系的一部分。
   - 将架构不变量 C1、C3、C4 重新绑定到 `managed`：`docs/schemas/managed/*.schema.json` → `src/generated/managed.ts`（C1）；纯模块 `src/control/managed/state-machine.ts`（C3）；与 `docs/managed-state-machine.md` 双向对齐校验（C4）。
2. **接入 Linux `bubblewrap`（`bwrap`）写执行沙箱与本地回环桥接**：
   - 新增 `src/execution/isolation/linux-bwrap.ts`：采用 `--unshare-user --unshare-pid --unshare-net --unshare-ipc --unshare-uts --die-with-parent --new-session`，隔离 `/proc`/`/dev`/`/tmp`，兼容 Debian/Ubuntu usr-merge 布局，只挂载安全的 `/etc` 白名单、非敏感运行时路径与目标 workspace/sandbox `HOME`/`TMPDIR`，彻底屏蔽宿主 `$HOME`、`~/.ssh`、`~/.aws`、`~/.config/gh` 等凭据。
   - 针对 `--unshare-net` 环境下需要访问宿主本机模型网关端口（默认 `3425`）的 Harness，使用宿主机 Unix Domain Socket（`<root>/sockets/port-<P>.sock`，权限 `0600`）与沙箱内 `sandbox-entry.cjs` 的回环 TCP 双向透明代理桥接，无需任何特权或 `slirp4netns`。
   - `process-supervisor.ts` 为 Linux `bwrap` 提供 PID 命名空间 `/proc` 枚举与两阶段（`SIGSTOP` -> `SIGKILL`）子进程树回收。
   - `keel doctor` 在 Linux 实跑 `bwrap` 探针，区分缺失 `bubblewrap` 与内核/AppArmor 非特权 userns 限制。

## Consequences

- `legacy-v01` 最终快照保留在 Git annotated tag `archive/legacy-v01-final` 与归档文档 `docs/archive/04-state-machine-legacy-v01.md`。
- macOS 继续使用既有 `macos-sandbox-exec` 后端，零行为回退；Linux 使用 `linux-bwrap` 后端达到同等文件/网络/进程树隔离等级（仍属单机单用户 OS 沙箱，非多租户容器）。
- CI 在 `ubuntu-24.04` 安装 `bubblewrap`，并在内核允许非特权 user namespace 时运行真实沙箱测试；静态 `buildLinuxBwrapArgs` 与 Unix socket ↔ TCP 桥接单测同时在 macOS 与 Linux 上运行。
