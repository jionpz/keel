# Keel 工程规则

## 工作流路由

- **仓库工作流自足**：本仓研发规则与验证门禁（`pnpm run check`、C1–C4、`PR-ready` 交付边界）在 `AGENTS.md` 与 `docs/` 中完整自足，不在本仓提交项目级技能目录或锁文件（`.claude/jstack.lock.json`、旧版 `.jstack/`、`.jstack/vendor/` 或仓内技能软链）。
- **个人按需插件（JStack v7）**：若开发者在个人端按需安装了 JStack v7（支持 `Claude Code / Codex / Pi / OMP / Cursor / OpenCode 2 / agents` 及 `generic --dest <dir>`，其中 `v7.4+` `--harness agents` 在 `~/.agents/skills/` 下建立平铺技能软链；通过 `./jstack install --harness <harness>` 安装、`./jstack update` 更新），日常查询、代码走读、排障、工程变更（含重构与一行权限判断）、PR 操作及既定分工的受派任务直接按本仓约定完成；已知目标技能时可直接调用 `pstack`（`poteto-mode`、`teach`、`architect`、`blast-radius`、`interrogate`、`unslop`、`technical-writing`、`principle-prove-it-works` 等）或 `matt`（`grill-with-docs`、`domain-modeling`、`wayfinder`、`prototype`、`to-spec`、`to-tickets`、`code-review`、`triage`、`writing-for-agents`、`retro`、`handoff` 等），独立历史追溯、机制带教、架构设计、影响评估、评审挑刺、基准核验、多轮推敲、领域建模、专项写作或显式点名重型编排（如 `/poteto-mode`、`/setup-pstack`）需按交付物选路时再查已装 `route/SKILL.md` 中直接投影的目标技能路径（按需读同目录 `harness/<宿主>.md`）。JStack `v7.6+` 维持 62 个精选技能（47 `pstack` + 14 `matt` + `route`），将日常工程默认收归项目自身约定（19 个专项方法按交付物单入口直达、10 个显式入口仅点名触发，实施中的同类内部步骤不触发查表，仓库分支/提交/PR 规则与当轮授权优先于上游剧本末尾交付步骤），并在安装期直接向已装 `route/SKILL.md` 投影具体技能路径；其 `--project <仓库> [--harnesses <宿主列表|all>]` 安装（`v7.6+` 全宿主为 158 个普通受管文件、63 个 `.agents` 相对软链，停止生成项目级 `here.md` 并自动清理未改动的旧文件、剥离 `.claude/agents/*.md` 中 Cursor 专属 `model:`/`is_background:` 字段、拦截被 `.gitignore` 忽略的受管路径）会在启用宿主对应的 `AGENTS.md` 受管块与 `.claude/rules/jstack.md`（含 Claude Code 项目裸名布局补充）写入同源分流规则（支持“这次不用 jstack”/“本次会话不用 jstack”跳过；个人安装不写全局说明，保留个人端 `here.md` 供运行时体检）。JStack `v7.1+` 提供面向业务仓的可选项目级安装（`./jstack install|update|doctor|uninstall --project <仓库>`，以 `.claude/` 为单份普通文件主目录，`v7.3+` 支持 `--harnesses` 按宿主裁剪，`v7.4+` 在启用任一非 `claude-code` 宿主时同步建立 `.agents/skills/<name>` 与 `.agents/docs` 相对软链），但本仓保持自足不启用项目级安装。验证、交付与合并门槛由本仓下文「仓库自足门禁口径」与 CI 规定。
- **仓库自足门禁口径**：
  - **先问再做**：权限/隔离边界、数据库迁移与持久化契约、对外 CLI/MCP/Schema 破坏性变更、推翻已采纳 ADR 等未决问题必须先停手提问，不擅自拍板。
  - **必过门禁**：提交前必跑 `pnpm run check`（含 lint / typecheck / boundaries / C1–C4 / 单测 / build / CLI 烟测）；涉及依赖、打包或发行流程时加跑 `pnpm run check:package`。
  - **连续两轮失败停手**：同一验证或复核连续两轮未过时先停手检验共同假设，再继续修改。
  - **合并边界**：默认止步于 `PR-ready`；仅在当前消息明确授权且 CI 必需检查全绿时按 `--match-head-commit` 合并，绝不直推默认分支。
- **无插件环境（含 DSH / CI / 洁净工作树）**：直接依据本文件、`docs/spec/`、GitHub Issues 与 `pnpm run check` 推进；自动交付止步于 `PR-ready`（除非当前消息明确授权，绝不合并、开启 auto-merge 或直推默认分支）。
- **研发工作流与产品运行时解耦**：产品运行侧采用协议 `2.x`（`autonomous_cycle`）+ 控制面权限天花板与内置默认 `pr_ready` 路线包（`config/default-route-package.json`），不再锁死单个 JStack 历史提交；外部兼容 `2.x` 包可按仓库或 `KEEL_JSTACK_ROUTE_PACKAGE` 覆盖，详见 [ADR-0028](./docs/adr/0028-protocol-ceiling-and-overridable-default-package.md)。此外，Keel 无人值守受管会话在顶层角色提示词自动声明“本次会话不用 jstack”（`src/shared/jstack-session-directive.ts`），确保启用 JStack `v7.2+` `--project` 默认路由的业务仓在受管执行时不误入交互式 `route`/`poteto-mode`。
- Trellis 已在本仓库退役，不运行 `trellis update`。

## 项目规范（所有 harness）

- 写代码前先读 `docs/spec/backend/index.md` 或 `docs/spec/frontend/index.md` 指向的相关规范；这是项目的编码约定。
- 先读 `docs/README.md` 的**权威来源矩阵**；当前架构与产品状态机读 `docs/01-overview.md`、`docs/02-glossary.md`、`docs/managed-state-machine.md`。`legacy-v01` 引擎与旧归档已固化至 Git 历史与 `archive/legacy-v01-final` 标签，仅作历史参考，不作为功能设计源。
- 提交前必须 `pnpm run check`；CI 跑同一条。
- 遵守 C1–C4：`docs/schemas/managed/` 是生成源（生成 `src/generated/managed.ts`）；Execution Plane 不写 Fact Plane；`managed` 状态转移函数与转移表（`src/control/managed/state-machine.ts`）必须是纯函数；转移表必须与 `docs/managed-state-machine.md` 同步。
- 代码注释与文档用中文；标识符、类型名、命令用英文。

## 任务与 issue

- 所有 harness：用 GitHub Issues（`jionpz/keel`）。约定见 `docs/agents/issue-tracker.md`。
- 提 issue 前必须过正文自检：`sh scripts/lint-issue-body.sh <body-file>`。正文不得含内部协作备注（"待提""正文已备好""用某人的账号提"）、真实主机名或生产机标识、私有仓库名、本机绝对路径、任何凭据与凭据存在性描述。反例与替换写法见 `docs/agents/issue-tracker.md` 的「Issue 正文卫生」。
- 历史任务、旧归档与 journal 已固化至 Git 历史与 `archive/legacy-v01-final` 标签，不在 HEAD 中新建。
