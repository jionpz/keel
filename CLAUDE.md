@AGENTS.md

## Agent skills

### Issue tracker

Issues and specs live as GitHub issues in `jionpz/keel`. See `docs/agents/issue-tracker.md`.

### Domain docs

Single-context: `docs/02-glossary.md` + `docs/adr/`. See `docs/agents/domain.md`.

## 工作流

- 本仓研发规则自足（无项目级 `.jstack/` 锁）；若个人端已安装 JStack v5，入口为 `/flow:route`，独立验收与归档为 `/flow:verify`、`/flow:archive`。
- 需求不清：`/spec:grill-with-docs`；拆票：`/spec:to-tickets`；需要地图：`/spec:wayfinder`；多独立 ticket 或复杂实现可配合 `/pstack:poteto-mode`。未安装个人插件时直接按 `AGENTS.md` 与 `pnpm run check` 推进。
- Trellis 已退役。
- 项目规范读 `docs/spec/`。
- managed 产品状态与边界读 `docs/managed-state-machine.md`。
