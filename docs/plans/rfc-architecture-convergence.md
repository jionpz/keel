# RFC: Keel 架构收敛（修订版，回应 Gemini Carbon 审核）

- **状态**：Proposed（2026-12-03 Phase 0/1 已合并 [#208](https://github.com/jionpz/keel/pull/208)、[#209](https://github.com/jionpz/keel/pull/209)；[#206](https://github.com/jionpz/keel/issues/206)、[#207](https://github.com/jionpz/keel/issues/207) 已关闭；owner 已决 Q1–Q4）
- **日期**：2026-12-03
- **关联**：[ADR-0004](../adr/0004-persistence.md)、[ADR-0011](../adr/0011-jstack-tianwen-runtime.md)、[ADR-0014](../adr/0014-managed-private-git.md)、GitHub #85、#95、#144
- **输入**：Gemini Carbon《RFC: Keel 架构诊断与收敛重构方案》（下称“原审核”）

---

## 1. 结论摘要

原审核找对了大部分问题，但多项方案与代码事实或已接受的 ADR 冲突，且把“对称跨平台抽象”当作解除 P0 的唯一路径。本修订遵循同一个奥卡姆剃刀原则，但先删除问题类别，而不是给每个平台各补一套防御。

| 原审核论点 | 判定 | 证据 | 本 RFC 处置 |
|---|---|---|---|
| P0：读取限 Linux、写沙箱限 macOS，无完整就绪平台 | **成立** | [doctor.ts](../../src/cli/doctor.ts#L415-L423)、[managed-files.ts](../../src/fact/managed-files.ts#L36-L47)、[os-sandbox.ts](../../src/execution/isolation/os-sandbox.ts#L79-L88) | 改为 Git 对象快照读取，macOS 即达完整范围（§4.1） |
| 读取用 N-API/Rust + `openat2` / `O_SYMLINK` | **方案不成立** | Node 无 `openat`，需原生构建链；`O_SYMLINK` 会打开链接本身，与目标相反 | 不采用 |
| 写沙箱必须双平台对称 | **部分成立** | 写沙箱只有 macOS；但 owner 当前运行平台为 macOS | Linux 写沙箱改为按需触发（§4.2） |
| 用 PG RBAC 隔离 Execution，子进程仍可接触 DB 端口 | **不成立** | 沙箱 `deny network*` 仅放行模型网关端口（[os-sandbox.ts](../../src/execution/isolation/os-sandbox.ts#L188-L194)）；执行器环境变量为 allowlist（[executor-env.ts](../../src/execution/isolation/executor-env.ts#L3-L12)）；`keel_execution` 角色只出现在测试中 | 修正文档表述，补一条端口负例测试（§4.3） |
| PGlite “100% 兼容、零重写” | **不成立** | PGlite 为进程内单连接；Keel 是多进程（service / console / CLI / timer）共享库，并依赖 `SKIP LOCKED`、advisory lock、`pg_dump` 备份 | JT-07 前不换存储（§4.3） |
| 迁移到 `node:sqlite` | **代价被低估** | 迁移含 41 个函数、21 个 trigger、60 条授权 | 不采用 |
| `DATABASE_URL` / `KEEL_DATABASE_URL` 分裂 | **成立** | [db.ts](../../src/fact/db.ts#L17-L21)、README 已有警告 | 统一解析（§4.3） |
| 折叠 21 个迁移为 1 个 | **不建议** | 实为 27 个迁移；本地库含真实任务与证据，node-pg-migrate 按名称追踪已执行迁移 | 不采用 |
| 试运行账本脱库化 | **前提不成立** | `managed_trial` 只记录观察窗口与项目，指标已从真实代决/完成任务推导 | 不采用 |
| 每节点私有仓库导致磁盘放大 | **成立（量级待测）** | ADR-0014 Consequences 已承认 | 先度量，再按阈值引入 CoW（§4.4） |
| Tier 2：`git clone --shared`（alternates） | **与 ADR-0014 冲突** | ADR-0014 决策 3 明确拒绝 alternates 与硬链接 | 不采用 |
| 删除 legacy-v01 双轨（1–2 天） | **方向成立，前提缺失** | `keel serve` 的 ingress 仍只驱动 legacy-v01（[service.ts](../../src/cli/service.ts#L126)） | 作为 ADR-0011 的 contract 阶段，先迁 ingress（§4.5） |

---

## 2. 核心不变量（修订表述）

沿用原审核 INV-1～INV-4，修正 INV-3 的实际强制层次：

| 编号 | 不变量 | 当前实际强制机制 |
|---|---|---|
| INV-1 | 事实唯一且可重放，基线锚定 40 位 commit SHA | 事件流 + artifact；本 RFC §4.1 使调查观察也锚定到 SHA |
| INV-2 | Control Plane 不调用 LLM，转移函数纯函数 | `check:purity`、`check:transitions` |
| INV-3 | Execution 无法写 Fact | **外部 Harness**：执行器环境变量 allowlist（无 DB 连接串）+ OS 沙箱网络拒绝；**Keel 进程内模块**：PG 角色授权（`keel_control` / `keel_execution` / `keel_ingress`）由 `invariants.test.ts` 持续验证，约束的是代码纪律，不是对不可信进程的运行时边界 |
| INV-4 | Schema 机械生成类型 + 依赖方向锁定 | `check:generated`、`depcruise` |

---

## 3. 核实后的问题清单

1. **[P0] 无完整范围就绪平台**：受控读取依赖 `/proc/self/fd/<fd>/<name>` 模拟 `openat`（Node 不提供 `openat`），写沙箱仅 `sandbox-exec`。
2. **[P1] 配置分裂**：迁移读 `DATABASE_URL`，运行时读 `KEEL_DATABASE_URL ?? DATABASE_URL`；两者指向不同库时会迁错库。
3. **[P1] 隔离表述与测试缺口**：文档把 DB 授权写成 Execution 的“硬”边界（`src/contracts/session-manager.ts` 注释），实际边界是 env allowlist + 沙箱；且没有“沙箱内无法连接 PG 端口”的负例测试。
4. **[P2] 工作区磁盘开销**：每节点 `git clone --no-local`，量级未度量。
5. **[P2] 双轨负担**：legacy 相关模块（orchestrator / transition / driver / proposal / context / policy / liveness / timer / ingress / session / adapters）源码约 1.2 万行、测试约 1.4 万行（粗略统计，删除范围需以 depcruise 确认共享依赖）；AGENTS.md 的 C4 规则与 `check:transitions` 仍绑定 legacy 状态机。
6. **[P2] 本地前置依赖重**：PostgreSQL 16 + `pg_dump`。对单用户偏重，但深度嵌入（函数、trigger、授权、队列、备份）。

---

## 4. 方案

### 4.1 [P0] 调查读取改为 Git 对象快照读取（GitSnapshotReader）

**思路**：调查与规划读取的是“某个 commit 的内容”，而不是“某个目录此刻的样子”。直接从 Git 对象库读取，文件系统的符号链接逃逸与 TOCTOU 问题整体不存在：树里的符号链接只是 mode `120000` 的条目，直接跳过即可。不需要原生代码，Linux 与 macOS 行为一致，且观察结果可由 SHA 确定性重放（加强 INV-1）。

**设计要点**：
- 输入：已绑定仓库路径 + 40 位 commit SHA。输出与现有 `FileObservation` 兼容。
- 索引：`git ls-tree -r -l -z <sha>`，只保留 mode `100644` / `100755`；跳过 `120000`（符号链接）与 `160000`（gitlink）；沿用现有 `safeSegment` 过滤、64 KB 单文件、256 KB 总量、1000 文件上限。
- 内容：`git cat-file blob <oid>`，先按 `ls-tree -l` 的大小拒绝超限 blob，不使用 `--textconv`。
- Git 调用安全：沿用 `src/control/managed/ticket-workspace.ts` 中 `committedAgentRules` 的模式（`git -c core.fsmonitor=false -c core.hooksPath=/dev/null -C <repo>`，并设置 `GIT_CONFIG_GLOBAL=/dev/null`、`GIT_CONFIG_NOSYSTEM=1`、`GIT_NO_REPLACE_OBJECTS=1`、`GIT_OPTIONAL_LOCKS=0`、`GIT_TERMINAL_PROMPT=0`），不加载工作区配置（fsmonitor、hooks、include、textconv）。
- 基线来源：
  - workflow 路径（`buildPlanContext`）已有 `workflow.baseline_commit`，直接使用。
  - JT-01 路径（`src/control/managed/runtime.ts`）绑定时通过 `inspectRepositorySource` 获取 `HEAD` SHA 与 `dirty` 状态：新增可空列 `managed_task.baseline_commit`（expand-only 迁移）；`file_index` 与后续 `readManagedFiles` 都从该 SHA 读取。旧行无 SHA 时保持现有 Linux 读取器或报 `CAPABILITY_UNSUPPORTED`。
- `keel doctor`：`managed_read` 改为探测 git 可用性，macOS 与 Linux 均可通过；`--scope ticket` 保留兼容。
- contract：旧行清空后，删除 `/proc/self/fd` 读取器。

**语义变化（需 owner 决定，见 Q1）**：JT-01 目前读取宿主工作树，能看到未提交改动；改为快照后只能看到已提交内容。建议默认采用快照，绑定时如果工作树是脏的，就在 `ManagedWorkflowBound` 事件中记录 `dirty: true`（记录在事件中）。

**备选**：
- B. 若必须读取未提交改动：macOS 下用现有 `prepareManagedOsSandbox({ readOnlyWorkspace: true })` 启动一个只读子进程读文件，由内核沙箱拒绝越界的符号链接目标；结果在父进程重新校验大小与路径。
- C. 原审核的原生 `openat` 绑定：引入原生构建链，不采用。

**验收**：
- 单测覆盖：树内符号链接（指向树外 / `~/.ssh`）被跳过；gitlink 被跳过；超限 blob 被拒绝；源仓库 `.git/config` 写入恶意 `core.fsmonitor` 不会被执行；linked worktree 作为源可读。
- `doctor` 测试：`platform=darwin` + `scope=full` 时 `managed_read.supported=true`，没有平台互斥警告。
- 重放：同一 SHA 两次读取，`digest` 一致。
- `pnpm run check` 通过；macOS 真机跑一次 JT-01 调查。

### 4.2 [按需] Linux 写沙箱（BubblewrapProvider）

只有 Linux 主机部署成为真实需求时才启动（见 Q2）。设计约束先记下，避免低估：
- `bwrap --unshare-net` 后 `localhost:3425` 不可达，模型网关要改为绑定挂载 Unix socket 转发。
- `--unshare-pid --die-with-parent`：PID 命名空间整体回收，可替代 macOS 上“同沙箱 SIG0 + pgrep”的 supervisor 逻辑。
- Ubuntu 24.04 默认用 AppArmor 限制非特权 user namespace，`doctor` 必须真实启动一次 `bwrap`，不能只检查二进制存在。
- 必须移植 `os-sandbox.isolation.test.ts` 与 `process-supervisor.isolation.test.ts` 的全部负例，工作量远大于原审核估计的 2–3 天。

### 4.3 [P1] 存储：JT-07 前不换引擎，只收敛配置与修正隔离表述

**现在做**：
1. 统一连接解析：`KEEL_DATABASE_URL` > `DATABASE_URL`（打印弃用提示）> 默认值，集中在 `src/fact/db.ts` 的 `connectionString()`。
2. 新增 `scripts/db-migrate.sh` 包装脚本（优先级 `KEEL_DATABASE_URL` > `DATABASE_URL` > `postgres://localhost/keel_dev`），`package.json` 的 `db:migrate` / `db:reset` 改为调用它；同步修正 `install.sh` 的 `keel-migrate` 包装；删除 `README.md` 与 `scripts/jt01/console-real.md` 中的分裂警告。
3. 补隔离负例：沙箱内进程无法连接 `127.0.0.1:5432`，环境中不存在任何 `*DATABASE_URL*`。
4. 修正 `src/contracts/session-manager.ts` 与 `src/fact/index.ts` 注释中关于“DB 授权为 Execution 硬边界”的表述，与 §2 的 INV-3 一致。
5. `doctor` 在 PG 未就绪时给出可执行的初始化指引。

**JT-07 后重估**（见 Q4）：嵌入式存储（PGlite）的真实代价不是换驱动，而是架构变更——service 成为唯一 DB 持有者，CLI 与 console 改走 service 的本地 socket。到时据此写新 ADR。SQLite 与迁移折叠不采用。

### 4.4 [P2] 工作区：先度量，再按阈值引入 CoW

1. 度量：在节点工作区准备完成时记录耗时与磁盘字节数（若写入事件 payload，按 C1 先改 `docs/schemas/` 再生成类型）。
2. 触发阈值（建议）：单 workflow 工作区总量 p95 > 1 GB，或单节点准备 p95 > 30 s。
3. 达到阈值后：由 Control Plane 维护一个 Keel 私有的种子仓库（`git clone --no-local` 生成，从不暴露给沙箱），每个节点用 `cp -cR`（APFS clonefile）或 `cp -a --reflink=always`（Btrfs/XFS）复制，再按准确 commit `fetch` 前驱输出；不支持 CoW 时回退到现有路径。复制结果必须再过一遍 `assertPrivateGitDirectory`（clonefile 产生新 inode，不应出现硬链接）。
4. 不采用 alternates / `--shared`（ADR-0014 决策 3）。

### 4.5 [P2] legacy-v01 收敛（ADR-0011 的 contract 阶段）

前置条件，按顺序：
1. **managed ingress**：GitHub issue 接入改为创建 managed workflow，而不是 legacy Task（需新 ADR，见 Q3）。
2. **清空存量任务**：所有 legacy Task 进入终态或被显式取消（console 已把弃置的 legacy 任务投影为“已取消”）。
3. 打标签 `archive/legacy-v01-final`。
4. 用 depcruise 确认删除范围后，移除 legacy 模块与 `v01-*` 验收测试。
5. 更新 AGENTS.md 的 C3/C4 与 `check:transitions`，绑定 managed 状态机（AGENTS.md 是规则源，需 owner 批准）；`docs/04-state-machine.md` 转为归档文档。

---

## 5. 路线图

```mermaid
flowchart LR
  P0["Phase 0：配置统一 + 端口负例 + 表述修正（已合并 #208）"] --> P1["Phase 1：GitSnapshotReader，macOS 完整范围（已合并 #209）"]
  P1 --> I["前置：managed GitHub ingress（Q3 已决）"]
  I --> T["启动 JT-07 试运行（macOS）"]
  T --> P2["Phase 2（试运行期间）：工作区度量"]
  P2 --> P3["Phase 3（JT-07 后）：legacy contract / 存储重估 / 按需 Linux 沙箱与 CoW"]
```

| 阶段 | 内容 | 规模 | 退出条件 |
|---|---|---|---|
| Phase 0 | §4.3 第 1–5 项 | 小 | 已合并 #208 / 关闭 #206 |
| Phase 1 | §4.1 | 中 | 已合并 #209 / 关闭 #207，macOS `keel doctor` 默认 full 就绪 |
| 前置（JT-07 前） | §4.5 前置 1：managed GitHub ingress | L | 自动从 GitHub issue 创建并驱动 managed workflow |
| JT-07 | 2–3 个项目、7 天、30 次代决、5 个完成任务 | — | #95 验收 |
| Phase 2 | §4.4 工作区度量 | 小 | 有数据 |
| Phase 3 | §4.5、§4.3 重估、§4.2、§4.4 第 3 步 | 大，按需 | 各自 ADR 与负例测试 |

---

## 6. 验收矩阵

| 维度 | 现状 | Phase 1 后 | Phase 3 后（按需） |
|---|---|---|---|
| 完整范围就绪平台 | 无 | macOS（已达成，#209） | macOS + Linux |
| 调查观察可重放性 | 依赖读取时刻的工作树 | 锚定 baseline commit SHA | 同左 |
| 外部 Harness 与 Fact 隔离 | env allowlist + 沙箱（未覆盖 PG 端口负例） | 同左 + 端口负例 | 同左 |
| 数据库配置入口 | 两个变量、两套解析 | 单一解析器 | 视存储重估结果 |
| 工作区开销 | 未度量 | 未变 | 有数据；超阈值则 CoW |
| 状态机轨道 | 双轨 | 双轨 | 单轨（managed） |

---

## 7. 决策记录（原待决定事项）

- **Q1（已决）**：JT-01 调查只读已提交内容，脏工作树仅记录 `dirty: true`（owner 2026-12-03 接受推荐，已在 #209 / ADR-0016 落地）。
- **Q2（已决）**：JT-07 前不做 Linux 写沙箱（owner 2026-12-03 接受推荐）。
- **Q3（已决）**：owner 2026-12-03：任务来源需自动接入 GitHub → managed issue ingress 在 JT-07 之前完成；设计见后续 spec issue。
- **Q4（已决）**：存储引擎重估推迟到 JT-07 之后（owner 2026-12-03 接受推荐）。

---

## 附录 A：原审核的事实性偏差

1. 迁移数量为 27（`1000000000000`–`1000000000026`），不是 21。
2. 外部 Harness 子进程拿不到 DB 连接串，且沙箱拒绝除模型网关外的网络连接；“仍可接触 DB 端口”不成立。
3. `keel_execution` 角色未在生产代码中使用，DB 授权并非对外部进程的运行时边界。
4. PGlite 为进程内单连接，不能直接服务 Keel 的多进程拓扑。
5. macOS `O_SYMLINK` 语义与目标相反；Node 没有 `openat`。
6. `git clone --shared` 依赖 alternates，被 ADR-0014 明确拒绝。
7. 试运行账本只存窗口，指标本来就从真实数据推导。
8. legacy 删除忽略了 ingress 目前只驱动 legacy-v01。
