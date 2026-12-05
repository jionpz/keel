# ADR-0021 · 退役执行器沙箱、归还用户 Harness 配置并接入 Codex

- **Status**：Accepted（2026-12-05，Owner 明确决定取消 OS 沙箱、归还用户 Harness 配置，并支持 OMP / Pi / Claude Code / Codex 四大 Harness 与控制台诊断）
- **Supersedes（沙箱与隔离 HOME 部分）**：[ADR-0014](./0014-managed-private-git.md) §4–5（`same-sandbox` 进程监督器条款）、[ADR-0020](./0020-remove-legacy-v01-and-linux-sandbox.md) §2（Linux `bubblewrap` 沙箱条款）
- **关联**：[ADR-0005](./0005-harness-support-tiers.md)、[ADR-0011](./0011-jstack-tianwen-runtime.md)、[执行器隔离规范](../spec/backend/executor-isolation.md)

## Context

1. Keel 定位为个人单机研发运行层。此前为 `managed` 执行引入了 macOS `sandbox-exec`、Linux `bubblewrap`（`bwrap`）、`same-sandbox` 监督器、合成 `/tmp/keel-exec-*` `HOME` 与「只允许本机回环网关」限制，同时在启动各 CLI 时传递 `--bare`、`--no-extensions`、`--no-skills`、`--no-mcp`、`--no-rules` 等屏蔽参数。
2. 实践证明：在 Linux 与复杂多 Harness 环境下，沙箱与合成 `HOME` 导致用户原本已配好的 OAuth 登录态、外部推理 API、skills、MCP server、hooks 与项目规则无法复用，部署与排障成本远高于单机运行层的收益。
3. 同时，Owner 需要原生支持 OpenAI `codex` CLI（与 `omp`、`pi`、`claude` 并列），并在 `keel doctor` 与 Web 控制台中直观看到已检测到的 Harness 状态及配置完善提示。

## Decision

1. **退役 OS 沙箱与合成 `HOME`，改为宿主直连执行**：
   - 删除 `src/execution/isolation/`（`os-sandbox.ts`、`linux-bwrap.ts`、`process-supervisor.ts`、`managed-env.ts`、`executor-env.ts`、`container-spec.ts`）、`scripts/jt02a/`、`vitest.isolation.config.ts`、`check:isolation` / `check:agents` 脚本及 CI `isolation` job。
   - 新增 `src/execution/host-env.ts`（`sanitizeHostExecutorEnv`、`isControlPlaneSecretKey`）：直接继承宿主 `HOME`、`PATH`、代理与用户模型凭据（如 `ANTHROPIC_*`、`OPENAI_*`），仅从子进程 `env` 中剥离 Keel 控制面/数据库/GitHub 网关凭据（`KEEL_DATABASE_URL`、`DATABASE_URL`、`PG*`、`KEEL_CONSOLE_PASSWORD`、`KEEL_AUTOMATION_TOKEN`、`KEEL_GITHUB_TOKEN`、`GITHUB_TOKEN`、`GH_TOKEN` 等）与父 Harness 嵌套会话变量（`CLAUDECODE`、`CLAUDE_CODE_*`、`JSTACK_SESSION_ID`、`CODEX_*` 等），并统一设置 `GIT_TERMINAL_PROMPT=0` 与按需注入 `GIT_AUTHOR_*`/`GIT_COMMITTER_*`。
   - 保留节点独立私有 Git 克隆（`src/shared/private-git.ts` 中的 `assertPrivateGitDirectory` 与 `inspectWorkspaceIsolation`）与进程组 `SIGTERM -> SIGKILL` 超时回收；push/PR 仍只通过受控 Action Gateway 完成，不把 GitHub token 暴露给执行器。
2. **归还用户 Harness 配置**：
   - `ClaudeCodeAdapter` 不再传 `--bare`；`PiAdapter` 不再传 `--no-extensions` / `--no-skills` / `--no-prompt-templates` / `--no-context-files` / `--no-mcp`；`OmpAdapter` 不再传 `--no-extensions` / `--no-skills` / `--no-rules`。各 Harness 直接消费用户环境下的登录态、skills、MCP、hooks 与扩展。
3. **接入 `CodexAdapter`（`codex exec --json`）**：
   - 新增 `CodexAdapter` 与 `CodexStreamParser`（支持 `CAP-HEADLESS`、`CAP-UNTRUSTED_WORKSPACE`、`CAP-STREAM`、`CAP-RESUME`、`CAP-PERMISSION`、`CAP-MODEL_OVERRIDE`，等级 `L1`）。
   - 无沙箱写阶段使用 `--dangerously-bypass-approvals-and-sandbox`，纯只读阶段使用 `-s read-only`；`thinking` 映射为 `-c model_reasoning_effort=...`；始终以 `stdio: ['ignore', 'pipe', 'pipe']` 启动避免等待 stdin EOF 挂起。
   - 全链路支持 `omp` / `pi` / `claude` / `codex` 四类 Harness（`MODEL_HARNESSES`、`BUILTIN_HARNESS_TOOL_MAPPINGS`、`config/jstack-tools.json`、CLI 与 `doctor`）。
4. **`doctor` 与控制台可视诊断**：
   - `keel doctor` 统一报告四大 Harness 的二进制版本、凭据状态、用户配置概况（配置文件、skills、MCP、hooks、扩展）与可操作提示，绝不读取或输出任何凭据原文。
   - 控制台暴露 `GET /api/doctor`（15 秒缓存，支持 `?refresh=1`），并在 `OverviewView` 与 `TopBar` 展示检测到哪些 Harness、状态与配置提示。

## Consequences

- **单机信任边界**：执行器以当前宿主用户权限运行且复用用户配置，不再提供进程级文件系统/网络隔离；三平面边界（C2）通过 PostgreSQL 角色授权、子进程环境剥离（不含 DB/GitHub token）、私有 Git 副本与 Action Gateway 维持。
- **跨平台一致性**：Linux 与 macOS 均直接以 `backend: 'host'` 运行，不再受 `bwrap` user namespace 或 `sandbox-exec` 限制。
- **可观测性提升**：用户可在命令行（`keel doctor`）与 Web 控制台一站式检查本地 Harness 与配置完整性。
