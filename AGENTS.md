# Keel 工程规则

## 工作流路由

- **仓库工作流自足**：本仓研发规则与验证门禁（`pnpm run check`、C1–C4、`PR-ready` 交付边界）在 `AGENTS.md` 与 `docs/` 中完整自足，不再维护项目级 `.jstack/` 锁、`.jstack/vendor/` 水合或仓内技能软链。
- **个人按需插件（Claude Code / Pi / OMP / Cursor / Codex）**：若开发者在个人端按需安装了 JStack v5（`jstack install --harness <harness>`，默认装 `flow` 的 `route` / `verify` / `archive`，可选装 `spec` / `pstack`），可先调用 `route` 并按任务复杂度配合 `spec`（澄清、领域建模、拆票）与 `pstack`（调查、设计、实现、审查）。
- **无插件环境（含 DSH / CI / 洁净工作树）**：直接依据本文件、`docs/spec/`、GitHub Issues 与 `pnpm run check` 推进；自动交付止步于 `PR-ready`（除非当前消息明确授权，绝不合并、开启 auto-merge 或直推默认分支）。
- **研发工作流与产品运行时解耦**：产品运行中的 managed 2.0 协议由 `config/jstack-tools.json` 与 `config/jstack-managed-verify.json` 独立固定，本仓研发工作流变更不改写它们。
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
