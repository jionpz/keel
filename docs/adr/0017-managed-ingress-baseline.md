# ADR-0017 · managed GitHub issue ingress 基线获取与本地工作区只读边界

**Status**: Accepted — 2026-12-03，owner 接受推荐方案（c）
**Date**: 2026-12-03
**Related**: ADR-0014；ADR-0016；GitHub #213、#215。

## Context

`managed` workflow 目前只面向人工/本地绑定入口（`keel managed workflow-start`），依赖 `repo.local_path`：

1. `createManagedWorkflow` 通过 `inspectRepositorySource(repo.local_path)` 读取本地 `HEAD` 作为 `baseline_commit`，并用 `repoConfigDigest(repo.local_path)` 读取 `.jstack/config.json`，要求本地工作区匹配当前 `HEAD`。
2. `buildPlanContext` 调用 `indexCommittedFiles(repo.local_path, workflow.baseline_commit)` 索引基线树；随后调用 `worker.plan`（经 `isolated-ticket-worker.ts` 以 `readOnlyWorkspace = true` 启动 OS 沙箱）。
3. `materializeWorkflowNode` 通过 `nodeBaseCommit` / `createTicketRepository` 从 `repo.local_path` 克隆私有仓库（`git clone --no-local --no-checkout`）。

当 GitHub issue 经 poller 自动进入 `managed` 引擎（#213）时，基线必须锚定 **remote 默认分支最新 commit**（`origin/<default_branch>`，如本地未跟踪的新提交 `C2`），而非用户本地 checkout 此时恰好停在的旧 commit 或开发分支（甚至 dirty WIP）：

- 用户可能在主 checkout 正在开发（dirty 或处于特性分支），不能因本地非干净状态阻断 GitHub issue 的 ingress；
- 若只把 remote URL 传给节点克隆或直接写回宿主仓库，会触碰宿主 refs / objects，或绕过受控 Git 传输与 ADR-0014 的只读边界。

## Options

在 `git version 2.39.5 (Apple Git-154)` 上于 `/tmp` 对以下三种基线对象获取方式做了实测验证：

### 方案 (a)：通过 `GIT_OBJECT_DIRECTORY` 把 remote 对象写入宿主 `local_path/.git/objects`（不写 refs）

使用 `withTrustedGitDirectory` + `GIT_OBJECT_DIRECTORY=<local>/.git/objects` 把 `C2` 拉入宿主对象库而不新增任何 ref，再在执行阶段从 `<local>` 克隆到节点私有仓库：

- **实测失败 1（clone 丢对象）**：`git clone --no-local --no-checkout <local> <copy>` 不传输未被任何 ref 引用的孤立 commit `C2`（`git cat-file` 报错对象不存在）。
- **实测失败 2（protocol v0 拒绝）**：在 `-c protocol.version=0` 下事后 `git fetch <local> <C2>` 报 `error: Server does not allow request for unadvertised object <C2>`（仅在协议 v2 且本地默认配置下偶然成功，升级/兼容环境不可靠）。
- **实测失败 3（GC 回收）**：一旦宿主执行 `git -C <local> gc --prune=now`，未挂 ref 的 `C2` 立刻被清理，后续 `nodeBaseCommit` / 下游重试无法复现基线。
- **边界冲突**：向用户本地 `.git/objects` 写入松散对象/pack 文件，违背“宿主工作树与 Git 元数据只读”的精神。

### 方案 (b)：在宿主 `local_path` 创建内部 ref（如 `refs/keel/ingress/<branch>`）

直接把远端默认分支 fetch 到用户本地仓库的 `refs/keel/...`：

- 直接修改宿主仓库 refs，触发用户可见的 ref 噪音、GC 生命周期耦合与外部工具/IDE 干扰；
- 违反 ADR-0014（Decision 1 & 3）“宿主源仓库严格只读，Control Plane 不写回宿主 refs 或对象”的设计原则。

### 方案 (c)：Keel 自有 bare mirror（采用）

由 Keel 在受控目录维护每个 `repoId` 的 bare mirror，按需通过受控 Git 传输（`authEnvFor(remoteUrl)`，禁止工作区 hooks / fsmonitor / 外部 diff / replace objects / URL 重写）同步 `origin/<default_branch>`，解析出 40 位 `baseline_commit` SHA 并作为对象源：

- **实测通过**：从 bare mirror 执行 `git clone --no-local --no-checkout <mirror.git> <copy>` 后可直接按 `<baseline_commit>` 检出节点分支，不依赖 protocol v2 unadvertised object，不受宿主 `gc` 或本地分支切换影响。
- 用户 `local_path` 全程严格只读（Zero Write）。

## Decision

采用 **方案 (c)（Keel 自有 bare mirror）**，明确如下 4 项实现约束：

1. **复用 `$KEEL_HOME/repos/<repoId>.git` 与 `per-repo` 锁**
   - 复用 `GitWorkspace`（`src/fact/git-workspace.ts`）既有的 `bareRepoPath(repoId)`（`$KEEL_HOME/repos/<repoId>.git`），并共用同一把 `locks/repo-<repoId>.lock` 序列化所有 `clone` / `fetch` / `update-ref` / `worktree` 操作，避免同仓库双份对象库与并发竞态，`keel unlock <repoId>` 保持统一运维。
   - `legacy-v01` 的 `managed` / `attached` 存储模式及原有行为完全不受影响。

2. **在镜像中按 workflow 固定基线引用（`refs/heads/keel-baseline/<workflowId>`）**
   - `prepareManagedBaseline` 同步远端 `baseBranch` 后，立即在 `repos/<repoId>.git` 内创建 `refs/heads/keel-baseline/<workflowId>` 指向 `baseSha`。
   - **放在 `refs/heads/` 下**：使 `createTicketRepository` 可以通过 `git clone --no-local --no-checkout --single-branch --branch keel-baseline/<workflowId>` 精准拉取目标提交历史，不携带同一镜像内其他工作流的引用或对象。
   - **选用 `keel-baseline/` 前缀**：避开远端存在名为 `keel` 分支时的 ref 路径 D/F 冲突，同时防止远端默认分支强推（force-push）后 `git gc` 回收正在执行中工作流的基线对象。
   - 若绑定前置校验失败或数据库 `INSERT` 事务回滚，在错误处理路径中调用 `releaseManagedBaseline` 尽力移除该 pin 引用；已进入终态的历史 workflow 的 pin 引用清理留作后续（T5 或独立清理任务）处理。

3. **规划阶段从镜像检出临时只读基线工作区**
   - 原因：`isolated-ticket-worker.ts` 调 `worker.plan` 时开启 `readOnlyWorkspace = true`，OS 沙箱检查（`resolveReadOnlyGitDirs`）要求 `<workspace>/.git` 存在；直接传 bare mirror 会失败，直接传 `repo.local_path` 又会让 Planner 读到用户当前特性分支或未提交改动。
   - 做法：`remote_mirror` 工作流进入规划（`current_graph_version === 0`）时，在 `<worktree_root>/.plan-<workflowId前8位>` 从 bare mirror 通过 `createTicketRepository(..., sourceBranch)` 检出独立只读基线副本，对 `buildPlanContext` 与 `worker.plan` 统一传递该路径，在 `finally` 中无条件清理；失败时将错误映射为 `PAUSED / workspace_error`。

4. **持久化 `managed_workflow.baseline_source` 与双源隔离**
   - 新增扩展列 `managed_workflow.baseline_source`（`'local' | 'remote_mirror'`，默认值 `'local'`，见迁移 `1000000000030`），并配独立只读触发器 `managed_workflow_baseline_source_guard` 禁止更新篡改；保证进程重启恢复或下游节点物化时始终找回正确对象源。
   - **`remote_mirror` 路径**：`repo.local_path` 仍作为启用门槛与 `worktree_root` 防包含锚点（缺失时返回 `WORKSPACE_ERROR`），但不再检查 `local_path` 的 `HEAD`/clean 状态，且拒绝传入 `baselineCommit`（`SCHEMA_VIOLATION`）；`.jstack/config.json` 摘要通过 `committedRepoConfigDigest(mirrorPath, baseSha)` 直接从提交树读取。
   - **`local` 路径**：手动入口（`keel managed workflow-start`，默认 `baselineSource: 'local'`）的 `repoConfigDigest(local_path)`、严格本地 `HEAD` 校验与既有一切行为保持原样不变。

## Consequences

- **正面**：`managed` ingress 彻底与本地 checkout 状态解耦（不惧宿主 dirty、分支切换、`git gc` 或远端强推），严格维持 ADR-0014 的只读宿主边界与 ADR-0016 的 commit SHA 可重放性；Planner 磁盘读取与 `file_index` 100% 锚定同一 `baseline_commit`。
- **权衡**：每次 `remote_mirror` workflow 初始化需承担 `per-repo` 同步锁与一次规划临时克隆/清理开销；历史终态 workflow 的 `keel-baseline/*` 引用在后续清理机制落地前会保留在 `$KEEL_HOME/repos/<repoId>.git` 中。
- **回退方案**：若镜像同步异常或需临时回退，可将对应仓库的 `repo.ingress_engine` 切回 `'legacy'`；`baseline_source` 默认值为 `'local'`，手工工作流不受影响，bare mirror 目录可按需重建。
