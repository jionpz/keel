# Keel — AI Engineering Runtime

> 龙骨：船的主心骨。把 GitHub Issue 经 jstack 阶段持久推进为受控 PR/合并，并在控制台可观测、可人工拍板。

## 定位与三平面

Keel 是编排层之上的单机研发运行层（[总览](./docs/01-overview.md) · [术语表](./docs/02-glossary.md) · [managed 状态机](./docs/managed-state-machine.md) · [文档导航](./docs/README.md)）：

| 平面 | 职责 | 硬约束 |
|---|---|---|
| Control | 推进工作流图、阶段门禁与决策接纳 | 不直接调用 LLM；状态转移可确定性重放 |
| Fact | PostgreSQL 唯一事实来源与私有 Git 镜像 | 只由 Control Plane 写入 |
| Execution | 宿主直连 `omp` / `pi` / `claude` / `codex` / `opencode`（[ADR-0021](./docs/adr/0021-host-harness-execution-and-codex.md)） | 不直接写 Fact Plane；只返回结构化结果 |

## 四条机械化约束（`pnpm run check`）

| 约束 | 含义 | 门禁 |
|---|---|---|
| `C1` | `docs/schemas/managed/` 是产物类型唯一事实源，不手改 `src/generated/managed.ts` | `check:generated` |
| `C2` | Execution Plane 不得依赖或写入 Fact Plane | `boundaries` |
| `C3` | `src/control/managed/state-machine.ts` 保持纯函数 | `boundaries` + `check:purity` |
| `C4` | `docs/managed-state-machine.md` 转移表与 `state-machine.ts` 双向同步 | `check:transitions` |

## 快速开始

前置：Node 24+（`.nvmrc`）、PostgreSQL 16。

```bash
# 一键安装二进制与迁移脚本
curl -fsSL https://raw.githubusercontent.com/jionpz/keel/main/install.sh | sh
createdb keel_dev
KEEL_DATABASE_URL=postgres://localhost/keel_dev keel-migrate up --allow-empty-init
KEEL_DATABASE_URL=postgres://localhost/keel_dev keel doctor
```

源码开发：

```bash
createdb keel_dev
pnpm install
KEEL_DATABASE_URL=postgres://localhost/keel_dev pnpm run db:migrate -- --allow-empty-init
pnpm run check
```

数据库连接规则：运行与迁移**只读取显式 `KEEL_DATABASE_URL`**，绝不回退到通用 `DATABASE_URL` 或 `postgres://localhost/keel_dev`；首次初始化空库需显式传入 `--allow-empty-init`（或 `KEEL_DB_INIT_ALLOW_EMPTY=1`），并在写入前通过只读 Keel 数据库身份预检。
以前依赖隐式 `DATABASE_URL` 或默认本地库的用户：请在 `/etc/keel/keel.env` 或进程环境中显式配置 `KEEL_DATABASE_URL`（勿把通用业务 `DATABASE_URL` 复制为 `KEEL_DATABASE_URL`）。

OpenCode 2 的宿主标识为 `opencode`，不是 Pi 的 `opencode-go` 供应商。每次启动独立服务，不读取工作树里的 OpenCode 配置或插件；阶段工具只能缩减，不能突破宿主权限。仅支持阶段白名单（`deny_unlisted`）；要求逐次人工批准（`manual`）时不启动。没有原生续跑或美元成本承诺；账号与真实模型可用性须另行验证。

## 常用运维命令

```bash
# 1. 注册项目并设置扫描 label 与交付目标
keel register-repo https://github.com/you/project --local-path ~/code/project --issue-label keel

# 2. 启动常驻守护服务（GitHub Issue 接入 + managed 调度 + outbox + checks）
keel serve --harness pi --model your-model-id
# 或：使用 OpenCode 2（已验证 2.5.0、2.6.4）
keel serve --harness opencode --model provider/model

# 3. 启动 Web 控制台（默认 http://127.0.0.1:4321，口令见终端输出）
pnpm run console

# 4. 只读状态与环境诊断
keel status --repo https://github.com/you/project
keel service-status
keel service-health --json
keel doctor --scope full
keel managed --help
```

## 查询单个工作项

CLI 与 stdio MCP 共享一个只读查询。可传 `ticket:<UUID>`、`workflow:<UUID>` 或已登记仓库的 Issue、PR URL。省略视图时返回关联工作的交付目标、生命周期、责任方、下一步和证据。若同一 URL 对应多个工作项，用返回的带类型引用消歧。

```sh
keel work inspect "$PR_URL" --view state
keel work inspect "$PR_URL" --view checks
keel work inspect "$PR_URL" --view queue
keel work inspect "ticket:$TICKET_ID" --json
```

`state` 给出 PR 是打开、关闭还是已合并。`checks` 一次返回上述状态、当前 head SHA，以及该提交上配置的必需检查和来源 ID。空检查集表示未配置必需检查。同名冲突、缺失、过期及读取失败各有独立状态。

`queue` 区分 GitHub 目标分支是否启用原生队列、当前打开的 PR 是否在队列里，以及队列条目是否在等检查；不会把 PR head 或队列条目当作 merge group。服务未给出可核验对应关系时，group 一律显示 `group_unknown`。已确认受限时显示 `rate_limited`；提供方给出有效时间才显示 `retryNotBefore`，不表示已安排重试。仅在已注册仓库使用已配置凭据，不改变授权、检查或合并状态。详见 [查询边界](./docs/spec/backend/github-provider.md#原生-merge-queue-只读查询)。

MCP 客户端以 `keel mcp` 启动 stdio 服务，并传入与 CLI 相同的运行环境。调用 `keel_inspect_work` 时传 `{"ref":"<PR URL>","view":"checks"}`。支持结构化工具结果的客户端可直接读取 `structuredContent`，内容与 CLI 的 JSON 一致。业务错误带有 `error.reason` 和 `error.retryable`。[配对评测与复现](./scripts/inspect-eval/README.md)

## 控制台环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `KEEL_CONSOLE_PORT` | `4321` | 监听端口 |
| `KEEL_CONSOLE_HOST` | `127.0.0.1` | 监听地址（`0.0.0.0` 对外提供） |
| `KEEL_CONSOLE_PASSWORD` | 随机生成 | 访问口令 |
| `KEEL_CONSOLE_SECURE_COOKIE` | 未设置 | 设为 `1` 时 Cookie 附加 `Secure` |

## 开发与校验

```bash
pnpm run check          # lint / typecheck / boundaries / C1-C4 / 单测 / build / CLI 烟测
pnpm run check:package  # 生产依赖隔离打包与 CLI 启动校验
```

工程流程规范见 [AGENTS.md](./AGENTS.md) 与 [后端规范](./docs/spec/backend/index.md) / [控制台规范](./docs/spec/frontend/index.md)。
