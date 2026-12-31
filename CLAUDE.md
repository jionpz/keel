@AGENTS.md

## Agent skills

### Issue tracker

Issues and specs live as GitHub issues in `jionpz/keel`. See `docs/agents/issue-tracker.md`.

### Domain docs

Single-context: `docs/02-glossary.md` + `docs/adr/`. See `docs/agents/domain.md`.

## 工作流

- 本仓研发规则自足（无项目级 `.jstack/`、`.claude/jstack.lock.json` 或 `.agents/skills/` 技能软链投影）；若个人端已安装 JStack v7（含 `v7.4+` `--harness agents` 与 `v7.6+` 62 技能精选集），日常查询、走读、排障与工程修改直接按 `AGENTS.md` 完成，已知目标技能时可直接调用 `pstack` 或 `matt` 技能，独立设计、评审、核验、带教、正式写作或点名编排需按交付物单入口分流时直接读取已装 `route/SKILL.md` 中投影的目标路径（按需查同目录 `harness/<宿主>.md`）。验证、交付与合并门禁以 `AGENTS.md` 与 `pnpm run check` 为准。
- 常用上游技能：`matt`（`grill-with-docs`、`to-spec`、`to-tickets`、`code-review`、`triage`、`writing-for-agents`、`retro`、`wayfinder`、`domain-modeling`、`handoff`）与 `pstack`（`poteto-mode`、`teach`、`architect`、`blast-radius`、`interrogate`、`unslop`、`technical-writing`、`principle-prove-it-works`）。未安装个人插件时直接按 `AGENTS.md` 与 `pnpm run check` 推进。
- Trellis 已退役。
- 项目规范读 `docs/spec/`。
- managed 产品状态与边界读 `docs/managed-state-machine.md`。
