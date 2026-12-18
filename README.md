# Keel

Keel 在你自己的机器上运行，把 GitHub Issue 交给已配置的 AI 开发工具，并把工作持续推进到交付目标。你可以随时查看它在等哪项检查、哪次授权，或者是否已确认合并。

[快速开始](#快速开始) · [接入第一个仓库](#接入第一个仓库) · [查看进度](#查看进度) · [文档](#文档) · [版本下载](https://github.com/jionpz/keel/releases)

## 适合用来做什么

例如，给测试仓库里一张「修正 CLI 帮助文字」的 Issue 加上 `keel` 标签。Keel 接单后，按绑定的 JStack 工作流执行。若交付目标是 `pr_ready`，它会打开 PR，并等待当前提交的必需检查通过；最后由你决定是否合并。

- 有几张独立的 Issue 要并行推进时，可以给开发执行设置并发上限。等待 CI 的工作不会占用开发槽。
- 服务重启时，Keel 从已有记录继续。若远端写入结果不明确，它先查实际结果，再决定是否需要重试。
- 如果要让 Keel 自动合并，交付目标必须允许，且仓库授权、当前提交、检查与 GitHub 保护规则都要满足。它不会因为 Issue 内容要求合并就放行。

Keel 当前是单机、单所有者的研发运行服务。它不提供模型、不替代 GitHub CI，也不把一次安装或绿灯当作生产认证。

## 快速开始

准备 Node.js 24 或以上版本、已启动的 PostgreSQL 16 和 Git。安装脚本从 [GitHub Releases](https://github.com/jionpz/keel/releases) 下载已公开的 0.x 发行包，校验 SHA-256 和发布清单。发行包仍需要本机 Node.js，不需要先克隆仓库。

```sh
curl -fsSL https://raw.githubusercontent.com/jionpz/keel/main/install.sh -o keel-install.sh
KEEL_REQUIRE_MANIFEST=1 sh keel-install.sh
export PATH="$HOME/.local/bin:$PATH"
keel --version
```

在**专用的本地 PostgreSQL 空库**里初始化 Keel。下面的 URL 假设 PostgreSQL 允许当前用户连接；请按你的配置调整。不使用业务库。Keel 只接受显式的 `KEEL_DATABASE_URL`，不会回退到 `DATABASE_URL`。

```sh
createdb keel_demo
export KEEL_DATABASE_URL=postgres://localhost/keel_demo
keel-migrate up --allow-empty-init
keel doctor --scope full
```

`doctor` 显示运行前还缺哪些配置。这里只初始化本地状态，没有接入 GitHub Issue。

## 接入第一个仓库

先选一个你有权限开 PR 的测试仓库，准备本地 Git 工作树、[GitHub 凭据](./docs/spec/backend/github-provider.md)和一个已配置的开发工具。以下用 Pi 举例。[JStack 3.1.0](https://github.com/jionpz/jstack/releases/tag/v3.1.0) 导出 managed 2.0 包；兼容范围以[流程包协议](./docs/spec/backend/workflow-routing.md)为准。

```sh
REPO_URL=https://github.com/YOUR_OWNER/YOUR_TEST_REPO
REPO_DIR="$HOME/code/YOUR_TEST_REPO"
jstack managed-export --route --protocol-version 2.0 --completion-target pr_ready > ./keel-route.json
keel register-repo "$REPO_URL" --local-path "$REPO_DIR" --issue-label keel --route-package ./keel-route.json
keel serve --harness pi
```

在仓库里创建 `keel` 标签，把它加到一张准备好的 Issue。建议先给出一条可验证的验收条件。上面导出的 `pr_ready` 流程以「PR 已创建且必需检查通过」为终点，不让 Keel 合并。

## 查看进度

在另一个终端设置同一个 `KEEL_DATABASE_URL`，再查询仓库或打开控制台。控制台默认只监听 `127.0.0.1:4321`，入口和口令见启动输出。

```sh
keel status --repo https://github.com/YOUR_OWNER/YOUR_TEST_REPO
keel service-status
keel console
```

### 查询单个工作项

把 `PR_URL` 设为已登记仓库的实际 PR 地址：

```sh
PR_URL=https://github.com/YOUR_OWNER/YOUR_TEST_REPO/pull/1
keel work inspect "$PR_URL" --view checks
```

若要看 GitHub 合并队列，把 `--view checks` 改为 `--view queue`。这类查询不改变 PR 或授权。MCP 客户端也可以通过 `keel mcp` 使用同一项查询。

## 三层分工

| 组件 | 负责什么 |
| --- | --- |
| JStack | 定义任务阶段、工作规则及交付条件。 |
| Keel | 接单、分配开发槽、记录进度与检查证据，只按授权发送远端动作。 |
| GitHub | 保存 Issue 和 PR，执行 CI，应用分支保护与已配置的合并队列。 |

Keel 如何分开状态、控制和执行，见[架构总览](./docs/01-overview.md)。

## 版本与升级

以 `keel --version` 和对应 [Release](https://github.com/jionpz/keel/releases) 确认实际安装的版本。0.x 发行包不是 1.0 稳定版，也不代表生产认证。

从 **v0.16.0** 起，只用 `keel serve` 运行。不再保留独立接单入口。如果服务配置还用 `--concurrency N` 表示接单并发，换成 `--ingress-concurrency N`；开发并行用 `--workers N`。只想推进已接单的工作时，用 `keel serve --no-ingress`。

普通 PR 未合并关闭不再重开暂停或已结束的工作流。需要重试时，可按原权限使用 `keel managed workflow-retry --workflow UUID` 或 `keel managed issue-redrive --issue 'OWNER/REPO#N'`。

## 文档

- [文档导航](./docs/README.md)：从哪里找规范、决策和测试。
- [服务与恢复](./docs/spec/backend/service-runtime.md)：如何启动、观察、停止和恢复。
- [交付状态](./docs/managed-state-machine.md)：什么时候算 PR 就绪，什么时候算已合并。
- [执行隔离](./docs/spec/backend/executor-isolation.md)和[远端动作授权](./docs/spec/backend/action-gateway.md)：Keel 能做什么、不能做什么。
- [CI 与发行包](./docs/spec/backend/ci-cd.md)：测试、版本来源、安装校验和生产边界。

## 开发与反馈

先读 [AGENTS.md](./AGENTS.md)。按 `package.json` 使用指定的 pnpm 版本，并将 PostgreSQL 命令行工具加入 PATH。隔离检查只用临时 PostgreSQL 实例，不连接你的工作库。

```sh
pnpm install --frozen-lockfile
pnpm run check:isolated
```

报告问题时，请在 [GitHub Issues](https://github.com/jionpz/keel/issues) 附上 Keel 版本、可复现的命令、期望与实际结果。删除日志中的凭据和内部路径。
