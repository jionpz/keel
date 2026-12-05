# 执行边界与环境清理（Host Harness Execution）

> 状态：依据 [ADR-0021](../../adr/0021-host-harness-execution-and-codex.md)，Keel 已退役
> macOS `sandbox-exec`、Linux `bubblewrap`、`same-sandbox` 进程监督器、Docker 负例探针与合成
> `/tmp` `HOME` 机制，改为**宿主直连执行**：直接复用当前用户的 Harness 环境、登录态、skills、
> MCP、hooks 与模型配置。

Keel 是单用户本机运行层。无 OS 沙箱模式下，执行层（Execution Plane）仍严格遵守以下四道工程边界，确保不会意外越权触碰 Fact Plane、主工作区或远端 GitHub：

## 1. 控制面凭据与父会话变量剥离（`src/execution/host-env.ts`）

`sanitizeHostExecutorEnv(source, options)` 保留用户 `HOME`、`PATH`、`TMPDIR`、代理与用户模型凭据（`ANTHROPIC_*`、`OPENAI_*`、`CODEX_HOME`、`PI_AGENT_DIR`、`CLAUDE_CONFIG_DIR` 等），但显式剥离：

1. **数据库与控制面凭据**：`KEEL_DATABASE_URL`、`DATABASE_URL`、`PGPASSWORD`、`PGUSER`、`PGHOST`、`PGPORT`、`PGDATABASE`、`PGSSLMODE`、`PGPASSFILE`、`PGSERVICE`、`KEEL_CONSOLE_PASSWORD`、`KEEL_AUTOMATION_TOKEN`。
2. **GitHub 网关凭据**：`KEEL_GITHUB_TOKEN`、`GITHUB_TOKEN`、`GH_TOKEN`、`GITHUB_ENTERPRISE_TOKEN`、`GH_ENTERPRISE_TOKEN`。GitHub push / PR 仅由 Control Plane 的 Action Gateway 执行。
3. **父 Harness 嵌套会话变量**：`CLAUDECODE`、`CLAUDE_CODE_*`、`JSTACK_SESSION_ID`、`PI_SESSION_ID`、`CODEX_SESSION_ID`、`CODEX_THREAD_ID`、`CURSOR_CONVERSATION_ID`、`WORKLOOP_SESSION_ID`。
4. **Git 交互禁用与作者注入**：固定设置 `GIT_TERMINAL_PROMPT=0`；传入 `commitAuthor` 时注入 `GIT_AUTHOR_*` / `GIT_COMMITTER_*`。

`isControlPlaneSecretKey(key)` 供控制面在日志、项目检查输出脱敏（`src/control/project-verification.ts`）时统一使用。

## 2. 独立私有 Git 工作区（`src/shared/private-git.ts`）

- `inspectWorkspaceIsolation(workspace, policy)`：校验工作区为规范绝对路径，拒绝符号链接工作区、共享临时目录根、父仓库普通子目录，以及与 `~/.ssh` / `~/.config/gh` / Docker socket 等受保护目录的重叠。
- `assertPrivateGitDirectory(workspace)`：managed 写执行使用由 `git clone --no-local --no-checkout` 建立的节点私有仓库，拒绝 linked worktree、`commondir`、`alternates` 及 `.git` 内的符号链接/硬链接。

## 3. 进程组超时与中断回收

- 所有 Harness Adapter（`OmpAdapter`、`PiAdapter`、`ClaudeCodeAdapter`、`CodexAdapter`）及项目验证执行器（`src/execution/project-verification.ts`）均以 `detached: true` 启动独立进程组。
- 超时或人工中止时向 `-pid` 发送 `SIGTERM`，宽限到期后发送 `SIGKILL` 回收整组进程。
