@AGENTS.md

## Agent skills

### Issue tracker

Issues and specs live as GitHub issues in `jionpz/keel`. See `docs/agents/issue-tracker.md`.

### Domain docs

Single-context: `docs/02-glossary.md` + `docs/adr/`. See `docs/agents/domain.md`.

## 工作流

- 本仓研发规则自足（无项目级 `.jstack/` 锁）；若个人端已安装 JStack v6，统一从 `route` 技能进入，经同目录 `here.md` 按任务阶段读取 `matt` 或 `pstack` 方法文件，验证/交付/收尾遵循 `route` 第 4–6 节与 `AGENTS.md`。
- 常用上游方法：`matt`（`grill-with-docs`、`to-spec`、`to-tickets`、`wayfinder`、`domain-modeling`、`handoff`）与 `pstack`（`architect`、`blast-radius`、`interrogate`、`poteto-mode` 剧本）。未安装个人插件时直接按 `AGENTS.md` 与 `pnpm run check` 推进。
- Trellis 已退役。
- 项目规范读 `docs/spec/`。
- managed 产品状态与边界读 `docs/managed-state-machine.md`。
