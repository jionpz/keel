# Keel 工程规则
<!-- BEGIN jstack:route -->

## JStack workflow

For code changes, reviews, debugging, or questions about this repository, load its `route` skill first (or read `.jstack/vendor/plugins/flow/skills/route/SKILL.md`), then use the installed `spec` and `pstack` skills directly. If `.jstack/vendor/` is missing, run `jstack hydrate`; without `jstack`, reproduce/inspect tests, make the minimal change, verify checks, and stop at PR-ready.

Skip routing for ordinary conversation or an explicit other workflow entry, while always keeping the repo delivery boundary: verify on the real surface and never merge, enable auto-merge, or push to the default branch unless explicitly named in the current message.

<!-- END jstack:route -->


## 工作流路由

- **所有 harness**：使用 JStack v4 精简工作流。入口是 `route`（`.jstack/vendor/plugins/flow/skills/route/SKILL.md`），按需直接调用原生 `spec`（澄清、领域建模、拆票）与 `pstack`（调查、设计、实现、审查）skill，独立验收与收尾交给 `flow:verify` / `flow:archive`。
- **Claude Code / Pi / OMP / Cursor / Codex**：使用 `.jstack/vendor/` 只读水合与项目级入口（`.claude/skills/`、`.agents/skills/`、agents 与规则文件）；若 `.jstack/vendor/` 缺失，先运行 `jstack hydrate`，并通过 `.jstack/lock.json` 与 `jstack doctor` 核对安装状态。
- **DSH 或缺少安装的 harness**：读取 jstack 仓库（`jionpz/jstack`）的 `plugins/flow/skills/route/SKILL.md` 及对应 `spec`/`pstack` skill 正文，按同一流程与交付边界工作。
- 工程流程以核实过的 `.jstack/lock.json` 版本为准，不能把旧 checkout 或缓存称为“最新”；版本和实际验证写入交付证据。产品运行中的 managed 2.0 协议由 `config/jstack-tools.json` 与 `config/jstack-managed-verify.json` 独立固定，升级本仓研发工作流不改写它们。
- Trellis 已在本仓库退役，不运行 `trellis update`；`.agents/skills/`、`.omp/` 等可能是当前 jstack 安装产物，不能仅按目录名判定为 Trellis 残留。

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
