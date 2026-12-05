# Keel — AI Engineering Runtime

> 龙骨：船的主心骨。承载状态 / 工作流 / 会话三层架构的基调。

**一句话**：让 AI、人工、多个 Agent、多个模型、多个 Harness 在同一套软件研发流程中长期协作的运行层。

## 定位

- 不是"又一个 Claude Code"——是编排层之上的 Runtime
- **Session inside, State outside**：Agent 会话是临时计算资源，结构化 State / RFC / Checkpoint 才是事实来源
- 人工与 AI 使用同一套工程规范，可随时 PAUSE → HUMAN_TAKEOVER → RESUME

## 📐 架构文档

**[`docs/`](./docs/README.md) 是文档导航与权威来源矩阵。** 工作流包、JSON Schema、SQL、运行时代码、测试与 ADR 各有其实际事实归属，不从目录名称推断所有语义都由 Markdown 定义。

赶时间就读这三篇：
[总览](./docs/01-overview.md) → [术语表](./docs/02-glossary.md) → [当前 managed 状态机](./docs/managed-state-machine.md)

| | |
|---|---|
| [`docs/README.md`](./docs/README.md) | 索引、阅读顺序、文档约定 |
| [`docs/05-contracts/`](./docs/05-contracts/) | 7 个核心接口契约 |
| [`docs/schemas/`](./docs/schemas/) | `managed` 固定包、决策、动作与验证的机器可读 JSON Schema |
| [`docs/adr/`](./docs/adr/) | 架构决策记录及其采用状态 |
| [`docs/managed-state-machine.md`](./docs/managed-state-machine.md) | 当前唯一产品路径的状态机与转移表 |
| [`docs/plans/jstack-tianwen/`](./docs/plans/jstack-tianwen/) | 当前 jstack + 天问路线（JT-01～JT-07）；进度见 [#85](https://github.com/jionpz/keel/issues/85) |
| [`docs/archive/`](./docs/archive/) | 历史与已退役 `legacy-v01` 文档归档（**请勿据其实现**） |

**产品状态**：`legacy-v01` 运行时与 OS 沙箱均已退役（[ADR-0020](./docs/adr/0020-remove-legacy-v01-and-linux-sandbox.md)、[ADR-0021](./docs/adr/0021-host-harness-execution-and-codex.md)），当前单一产品路径为 jstack `managed` + 天问。managed 调查读取基于 Git 对象快照，写执行采用宿主直连模式，完整支持 `omp`、`pi`、`claude`、`codex` 四类 Harness，保留用户环境中的 skills、MCP、hooks 与 extensions（同时保持独立私有 Git 克隆与控制面环境变量脱敏），macOS 与 Linux 上 `keel doctor --scope full` 均可就绪。进度与命令见 [`implementation.md`](./docs/plans/jstack-tianwen/implementation.md)。当前不部署生产服务。

## 中心不变量

> 事实必须持久化；Session 只是临时计算资源，不是事实来源。

由此推出三个平面，每个平面由它**不许做什么**定义：

| 平面 | 职责 | 硬约束 |
|---|---|---|
| Control | 决定下一步做什么 | 绝不直接调用 LLM；必须可确定性重放 |
| Fact | 唯一事实来源 | 只由 Control Plane 写入 |
| Execution | 干活 | 绝不直接写 Fact Plane；只能 emit 提案 |

Fact 与 Execution 之间只有两条单向通道：`Context` 下行、`Proposal` 上行。
这条边界靠**数据库授权**强制，不靠代码自觉。

## 核心原则

1. State 是事实（对话不是）
2. Session 是计算资源（可创建/暂停/恢复/销毁）
3. Workflow 决定流程（Agent 不自作主张）
4. Policy 决定权限（自动 vs 人工审核）
5. Context Builder 决定上下文（不每次从零读项目）
6. Harness 是执行层（能力分级 + 显式降级，L0 也能跑通闭环）
7. 人工与 AI 同一套规范（**人工被建模为一种 Harness**）

每条原则落成机制的位置见 [`docs/01-overview.md`](./docs/01-overview.md) §4。

## Legacy 完成判据

> 一条真实的用户反馈进入系统后，在无人干预的情况下走完 `S-NEW → S-DONE`，
> 产出一个已合并的 PR；且 `readEvents(task_id, 0)` 能完整重建这个 Task 的全过程。

这是 ADR-0012 后的 legacy 语义。managed 按固定 `branch_ready` / `pr_ready` 目标
验收并归档全部节点，不能用旧 `S-DONE` 推断其完成条件。

## 技术栈

**TypeScript / Node**（[`ADR-0002`](./docs/adr/0002-implementation-language.md)）。

选它的主要收益是 `docs/schemas/` 中的 JSON Schema 可以**直接生成类型** ——
让"文档里的 schema"与"代码里的类型"机械对齐，而不是靠人维护同步。
这一步必须纳入 CI，否则选 TS 与选任何语言就没区别了。

契约文档**刻意保持语言中立**，不改写成 TS 语法：它的读者不只是 Keel 的代码，
还有 Harness 实现者与人工操作者。

Workflow engine 推荐 v0.1 自研最小状态机（[`ADR-0003`](./docs/adr/0003-workflow-engine.md)，
Accepted —— 2026-08-26 查证：硬约束已自动化强制，迁移路径确证）。

## 一键安装

前置：Node 24+（见 `.nvmrc`）、PostgreSQL 16（运行时需要数据库连接）。无需提前安装 `pnpm` 或源码克隆。

```bash
curl -fsSL https://raw.githubusercontent.com/jionpz/keel/main/install.sh | sh
```

可选环境变量：

- `KEEL_VERSION=v0.1.0`：安装指定 Release 版本（默认 `latest`）
- `KEEL_INSTALL_DIR=~/.local/share/keel`：安装目录
- `KEEL_BIN_DIR=~/.local/bin`：可执行入口（`keel`、`keel-migrate`）安装目录

安装后可直接运行：

```bash
keel --version
keel --help
keel doctor
KEEL_DATABASE_URL=postgres://localhost/keel_dev keel-migrate
```

## 本地部署（源码开发）

前置：Node 24（见 `.nvmrc`）、pnpm 10、PostgreSQL 16。

```bash
# 1. 建库（一次）
createdb keel_dev

# 2. 安装依赖 + 迁移
pnpm install
KEEL_DATABASE_URL=postgres://localhost/keel_dev pnpm run db:migrate

# 3. 构建（可选；CLI 也可以直接用 tsx 跑源码）
pnpm run build

# 4. 启动控制台
pnpm run console     # http://127.0.0.1:4321（口令见启动终端）
```

迁移脚本与 CLI / 控制台共用同一优先级：`KEEL_DATABASE_URL` > `DATABASE_URL` > `postgres://localhost/keel_dev`。

## 本地项目绑定

当前 jstack managed 工作流要求注册本地源仓库；每个节点复制独立 Git 仓库执行，
不共享宿主 Git 管理目录，详见 [工作区规范](docs/spec/backend/workflow-routing.md)。
下面的 managed/attached 是 `legacy-v01` 的 Git 存储模式，供旧任务使用。

默认是 **managed** 模式：Keel 自己克隆裸仓库到 `$KEEL_HOME/repos/<repoId>.git`。
要把某个 repo 绑到你本机已有的项目目录（**attached** 模式），注册时给出路径：

```bash
# --local-path 必须是 git worktree，且 origin 与注册的 remote 一致
keel register-repo https://github.com/you/project --local-path ~/code/project
```

需要固定仓库检查时，按[项目验证接入](docs/spec/guides/project-verification.md)
使用 `--verification-contract` 注册本地命令与远端检查。

之后每个 Task 仍在 `$KEEL_HOME/worktrees/<taskId>/` 里跑（分支 `ai/task-<前 8 位>`），
只是对象库换成了你的工作树 —— Keel 只对它执行 `fetch` / `worktree add`，
不 commit、不 checkout、不改文件。

- `KEEL_HOME` 在进程启动时解析为绝对路径：显式设置时按当前目录解析；
  未设置时从 cwd 向上找最近的 `.keel` 目录，否则找最近的 `.git` 目录并在
  同层创建 `.keel`。项目树内从任意子目录启动都会命中同一个根；
  在项目树外启动请显式设置 `KEEL_HOME`。
- 默认 blob 根跟随 `KEEL_HOME`（`<KEEL_HOME>/blob`）；显式 `KEEL_BLOB_DIR` 仍然优先。
- 开工前会 fetch 一次基线分支，并把 **commit SHA** 记进 `CreateBranch` 事件；
  PR 从哪个 commit 长出来可以直接查。分支名变了不算数 —— 基线是 SHA。
- 到达终态（`S-DONE` / `S-REJECTED` / `S-ABANDONED`）会移除 worktree，
  **分支与提交历史保留**；`S-FAILED` 刻意保留现场供诊断。

查看绑定与基线：

```bash
keel status <taskId>
# workspace:
#   repo <id> (attached)
#   local_path /Users/you/code/project
#   base refs/remotes/origin/main@<40 hex> fetched=... (reused)
#   local dirty=no diverged=ahead 0 / behind 0
```

`local` 一行只在 attached 模式出现，且只读（`git status` / `git rev-list`）。

## 接入自动化（poller）

生产环境不需要人工反复跑 `run-issue`：`keel poller` 常驻扫描所有已注册的
github repo，把 open issue 自动 ingest 并驱动到当前可停处。

label 按**仓库**配置，不是全局开关（A/B/C 多个项目可以用不同 label）：

```bash
# 注册时指定扫描 label 与接入引擎；不传则默认 keel / legacy
keel register-repo https://github.com/you/project --issue-label keel \
  [--ingress-engine legacy|managed] [--route-package FILE] [--default-scope PATH[,PATH]|*]

# 常驻：缺省每 60s 一轮、同时最多 3 个驱动，
# 缺省 --ci real（需要 GitHub 凭据：KEEL_GITHUB_TOKEN / GITHUB_TOKEN / gh auth login）
KEEL_GITHUB_TOKEN="$(gh auth token)" keel poller --interval 60000 --concurrency 3 --ci real
```

行为约定：

- 每轮查 `repo WHERE provider = 'github'`，逐个仓库用**它自己的** `issue_label`
  拉 `state=open` 的 issue；PR 会被过滤（issues API 会把 PR 混进来）。
- 分页每页 100 条、单仓库单轮最多 10 页（1000 条）；触顶时日志出现
  `"truncated":true`，不静默截断。
- 新 issue → `runIssue`（ingest + 驱动）；已有 task 且非终态 → 继续驱动；
  终态 task → 跳过。去重复用 `feedback(source, external_ref)` 唯一键。
- **扫描节奏与单任务时长解耦**：一轮只扫描并调度，不再等每个 issue 驱动到停点；
  `--interval` 决定的是扫描间隔，不是「最慢 run 的时长」。
- **有界并发**：`--concurrency <n>`（缺省 3，支持 `1-64`；`serve` 中也可使用 `--ingress-concurrency <n>`）限制同时在途的接入驱动数。
  本轮排不下的 issue 记为 `deferred`，不排队、不丢弃，下一轮重新扫描时再试。
  同一 `external_ref` 在驱动未结束时（含跨轮）不会被再次驱动。
- 单个 issue / 仓库失败只记一行错误（`issue_error` / `repo_error`），下一轮重试，
  不影响其它在途驱动与后续轮次；不可预期异常先停止调度、等在途收尾，再抛出。
- 每轮输出一行结构化 JSON（`event:"poll"`，字段 `repos / scanned / skipped / errors /
  truncated / scheduled / deferred / inFlight / stopped`，`scheduled` 是**本轮启动**的
  驱动数，不承诺完成数）。驱动成功另有一行 `issue_driven`（`ref / created`）。
  错误 detail 经 `redactSecrets` 脱敏，不打印 issue body。
- `SIGTERM` / `SIGINT` 后不再调度新 issue，**所有在途驱动结束后**才退出。
  正在执行的 run 没有外部取消接口，因此不会强杀（强杀会留下 `RUNNING` run）。
- poller 只负责扫描与调度；到期收割仍归 `keel timer-worker`，两者不互相替代。

## 统一后台服务（JT-06）

生产常驻入口是 `keel serve`，它默认把接入、managed 决策/执行、摘要草稿、
timer/巡检、outbox 和 required checks 放在同一进程中；每个角色独立心跳、
独立退避重启，任一角色异常不会拖垮其他角色。

```bash
# 默认运行 ingress、1 条编排协调协程与 1 条内置 ticket worker（可通过 --workers 0-64 或 KEEL_TICKET_WORKERS 调整；--ingress-concurrency 1-64 调整接入并发）
# 需要明确只处理已持久化 managed 工作时才用 --no-ingress
keel serve --harness pi --model your-model-id --workers 1

# 如需以 --workers 0 运行并由 systemd 挂载多实例独立 ticket worker，可参考 deploy/systemd/keel-serve.service 与 deploy/systemd/keel-ticket-worker@.service

# 只读观察
keel service-status
keel service-health --json

# 一致性备份与隔离恢复校验
keel backup --out /tmp/keel-backup
keel restore-verify --backup /tmp/keel-backup
```

`SIGTERM` / `SIGINT` 会停止新认领，等待当前 tick 或 ingress 在途驱动收尾，
不会在模型调用或外部动作中途强杀。`restore-verify` 只做数据恢复校验，不会
自动 replay push/PR；存在 `UNCERTAIN` 外部动作时先回查，缺凭据时明确标记
`BLOCKED_CREDENTIALS`。详细边界见
[`service-runtime.md`](./docs/spec/backend/service-runtime.md)。

## 开发

```bash
pnpm install
pnpm run check     # CI 跑的就是这一条 —— 与本地完全一致
```

`check` 聚合了 lint / typecheck / 架构边界 / 类型同步 / 转移表比对 / 纯度 / 确定性测试 / **构建与 CLI 烟测**。

CI 在 PR 上同时执行 `check` 与 `pnpm run check:package` 两道门：从源码编译，在临时目录**只安装生产依赖**后实际启动 CLI。仅已整合到 `main` 且两道门都通过的提交会生成带 SHA-256 的**候选制品**；打 `v*` 标签并推送至 `main` 时通过 Release 工作流构建并发布 GitHub Release。完整约束见 [CI / 候选交付契约](./docs/spec/backend/ci-cd.md)。

### AI 工作流

所有 harness 从 jstack `flow:route` 开始；阶段表选择 `spec`、`flow:execute` 或
`pstack:poteto-mode`。Codex 已有项目级 skills/agents/hooks，DSH 按同一入口文档工作，
接线与核验见 `AGENTS.md`。当前产品职责与状态见
[`managed-state-machine.md`](./docs/managed-state-machine.md)，项目编码规范在 `docs/spec/`。

### 控制台（口令登录）

```bash
pnpm run console     # http://127.0.0.1:4321
```

一屏看 task 列表、状态机位置、run、产物与完整事件时间线。
控制台是 Fact Plane 的**消费者**：读路径只发 `SELECT`，写路径只有人工闸门的
`POST /api/tasks/:id/decide|answer`（转调与 CLI 相同的 driver）。

**登录**：除登录页与 `/healthz` 外，所有页面和 API 都要求会话。

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `KEEL_CONSOLE_PORT` | `4321` | 端口 |
| `KEEL_CONSOLE_HOST` | `127.0.0.1` | 监听地址；`0.0.0.0` 对外提供服务 |
| `KEEL_CONSOLE_PASSWORD` | 未设置 | 访问口令；未设置时每次启动随机生成并打印到终端 |
| `KEEL_CONSOLE_SECURE_COOKIE` | 未设置 | 设为 `1` 时会话 Cookie 加 `Secure`（建议由反向代理终止 TLS） |

会话保存在进程内存里（默认 12 小时，勾选「保持登录」7 天），控制台重启后需要重新登录。
数据库沿用 `KEEL_DATABASE_URL` / `DATABASE_URL`（默认 `postgres://localhost/keel_dev`）。


### 四条被机械化的架构约束

骨架的价值不在于「能 build」，而在于把架构约束变成 **CI 会失败的东西**：

| 约束 | 说的是 | 违反时 |
|---|---|---|
| `C1` | `docs/schemas/` 是产物类型的唯一事实来源，TS 类型由其生成、不手改 | `check:generated` 红 |
| `C2` | Execution Plane 不得写 Fact Plane | `boundaries` 红 |
| `C3` | 状态转移必须是纯函数（`ADR-0003`） | `boundaries` + `check:purity` 红 |
| `C4` | 代码转移表必须与 `docs/04-state-machine.md` 一致 | `check:transitions` 红 |

每条都经过**反例验证** —— 逐条制造违规确认检查真的会红，
而不是只看 CI 是绿的（一个什么都不检查的 CI 也是绿的）。

> 改 `docs/04-state-machine.md` §2 的转移表后，必须同步
> `src/control/transition/table.ts`，否则 CI 不过。这是刻意的。

要放宽任何一条约束，**走 ADR**，不要在配置里临时注释掉。

## Legacy 验收历史

以下是当时完成条件下的历史记录；2026-11-12 起 `S-DONE` 必须有 PR merge 事实。
历史 CI 验收不证明现行 merge 收口或 managed 生产准入已完成。

**架构框架 + 仓库骨架已完成。** v0.1 最小闭环已跑通：真实反馈在本地 worktree 中无人干预走完 `S-NEW → S-DONE`，事件流可完整重建；回归测试全绿。

**v0.1「进入」环节已闭合**（2026-08-28）：真实 GitHub Issue → `keel run-issue --ci real` → S-DONE + 通过 CI 的真实 PR（`issue-e2e` 验收，路径 T-001→T-024，263s，[PR #45](https://github.com/jionpz/keel/pull/45)）。T-024 经远端核对：真实 Actions check 跑完 `success` 之后才流转，不是「读不到就算过」。同轮验收抓出并修掉一个 T-024 假绿（`unreported` 与 `passed` 同数据形态），详见任务 `08-27-github-issue-automation` 的 `prd.md`。

GitHub PR / CI 集成已完成**真实验收**(2026-08-24,`jionpz/keel`):
真实 push → 真实创建 PR(幂等复用)→ 真实 GitHub Actions 跑完 → CI 状态回读 `passed`,
全链路 77.6s。验收抓出并修复三个真 bug(head 过滤器编码、Actions-only 仓库的
pending 归并、runner 无 omp),记录见任务 `prd.md`。

运行真实验收:`KEEL_GITHUB_TOKEN="$(gh auth token)" KEEL_TEST_REMOTE_REPO=<url> pnpm run test:acceptance`
(缺凭据时明确失败,不静默跳过)。未注入 provider 时系统如实记录 `SideEffectIntent`,不假装成功。
换模型:`KEEL_MODEL=<id>` 或 `keel run-issue <url> --model <id>`;未指定时不传 `--model`,由 harness 自己的配置决定(项目不预设模型;空白拒绝)。
按部署配置路由:`KEEL_MODEL_PROFILES_FILE` 指向 profile JSON,`KEEL_MODEL_PROFILE` 选择其中一个 profile;
配置按 harness 的 stage / role 指定模型与可选 thinking,示例见 `docs/examples/model-profiles.example.json`。
managed 工作流可设置 `KEEL_MANAGED_HARNESS_ROUTING_FILE` 为规划、实现、验证、评审或交付选择 Harness。
参见 [配置示例与优先级](docs/spec/backend/model-routing.md#managed-阶段的-harness)。
managed 的 `plan` / `execute` / `verify` / `review` / `land` 阶段条目还可以用 `timeout_s` 调整墙钟上限(60 到 14400 秒,缺省 900);
写在其他位置会在启动时拒绝,规则见 `docs/spec/backend/model-routing.md`。
`KEEL_MODEL_ALLOWLIST=<id,...>` 可限制允许的最终模型;启动时按选中 profile 的全部条目预检,清单外直接拒绝(不会先 ingest 再失败)。
legacy `run.requested_model` 记录每次 run 实际请求的模型,与 spawn 的 `--model` 同源;未指定模型时为 `NULL`。

阶段/角色工具策略由 jstack 发布,Keel 不再硬编码 `read`/`write`:
`jstack tools export > config/jstack-tools.json`(或设置 `KEEL_TOOL_POLICY` 指向该文件)。
启动时校验协议与 `content_digest`,再按适配器的真实 `tool_inventory` 解析原生工具名;
缺必需工具会在 spawn 前拒绝。只读 profile 默认不允许 Bash 回退搜索,确需回退时显式设置
`KEEL_TOOL_SHELL_FALLBACK=1`,启动日志会列出降级项。
各 Harness（OMP / Pi / Claude Code / Codex）均在宿主直连模式下保留用户在 `~/.omp`、`~/.pi/agent`、`~/.claude` 与 `~/.codex` 中配置的 skills、MCP、hooks、rules 与 extensions（[ADR-0021](./docs/adr/0021-host-harness-execution-and-codex.md)），仅在子进程环境剔除 Keel 控制面/数据库/GitHub 秘钥及嵌套会话变量；可通过 `keel doctor` 或控制台总览查看本机四类 Harness 的可用状态与配置完善提示。
