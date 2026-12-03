# ADR-0016 · managed 调查与规划读取改为 Git 对象快照

**Status**: Accepted — 2026-12-03，owner 接受 RFC Q1 推荐。
**Date**: 2026-12-03
**Related**: ADR-0014；GitHub #207；[架构收敛 RFC](../plans/rfc-architecture-convergence.md)。

## Context

JT-01 的 `indexManagedWorkspace` 与 `readManagedFiles`（`src/fact/managed-files.ts`）依赖
Linux 专属 `/proc/self/fd/<fd>/<name>` 模拟 `openat` 来防御符号链接逃逸与 TOCTOU；而
managed 写执行沙箱（`src/execution/isolation/os-sandbox.ts`）只实现了 macOS `sandbox-exec`。
这导致 `keel doctor` 在默认 `full` 范围下没有任何单一操作系统就绪，同时 `workflow-runtime.ts`
的 `buildPlanContext` 在 macOS 上索引总是静默返回空列表。

## Options

1. **原生 `openat2` / `openat` 绑定**：引入 C++/Rust 原生模块，增加构建链与跨平台维护面，且 macOS `O_SYMLINK` 语义易出错。
2. **只读 OS 沙箱子进程**：每轮读取都拉起受限子进程，路径过滤与大小校验仍需跨进程传回父进程复核。
3. **Git 对象快照读取**：直接从受控 Git 调用（`ls-tree` + `cat-file`）读取已提交 commit 树中的普通 blob。树中符号链接（`120000`）与 gitlink（`160000`）直接跳过，从根源消除符号链接逃逸与 TOCTOU，无需原生扩展，Linux 与 macOS 行为一致，且观察结果锚定 40 位 commit SHA。

## Decision

采用 **方案 3（Git 对象快照读取）**：

1. 新增 `src/fact/git-snapshot.ts`（`indexCommittedFiles` / `readCommittedFiles`），强制校验完整 commit SHA，使用 `SAFE_GIT_ARGS`（关闭 `core.fsmonitor` 与 `core.hooksPath`）及受控环境变量（`GIT_CONFIG_GLOBAL=/dev/null`、`GIT_CONFIG_NOSYSTEM=1`、`GIT_NO_REPLACE_OBJECTS=1`、`GIT_LITERAL_PATHSPECS=1`）。
2. JT-01 绑定源必须是 Git 仓库。`createManagedInvestigation` 通过 `inspectRepositorySource` 解析 HEAD SHA 与 `clean` 状态，将 `baseline_commit` 写入 `managed_task`（expand-only 可空列，migration `1000000000027`），并在 `ManagedWorkflowBound` 事件记录 `baseline_commit` 与 `dirty: !clean`。未提交的工作树改动不可见。
3. `buildPlanContext` 改用 `indexCommittedFiles(repoPath, workflow.baseline_commit)`，消除 macOS 规划文件索引静默为空的问题。
4. `baseline_commit IS NULL` 的历史 `managed_task` 记录仍回退到 `readManagedFiles`，待存量清空后再执行收缩删除。
5. `keel doctor` 的 `managed_read` 改为探测 `git --version`，消除平台互斥警告，macOS 即可完整就绪运行 JT-07 试运行。

## Consequences

- **正面**：彻底消除 `/proc/self/fd` 对 macOS 的阻断，提高调查观察的可重放性（锚定 `baseline_commit`），无需原生构建依赖。
- **权衡**：JT-01 调查不再看到未提交的工作区改动；绑定非 Git 目录会被拒绝。
- **遗留**：Linux 写沙箱（`BubblewrapProvider`）与存量 `baseline_commit IS NULL` 清理留待后续阶段按需推进。
