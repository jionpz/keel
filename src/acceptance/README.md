# Acceptance & Fault-Replay Suites

本目录保留面向真实 PostgreSQL 16、Git 工作区与远端/受控门禁的核心验收与故障回放回归测试：

- `uncertain-window.test.ts`：`action_outbox` `EXECUTING` / `UNCERTAIN` 崩溃窗口对账与幂等恢复。
- `zero-touch-merge.acceptance.test.ts`：端到端零人工触碰合并与受控门禁回归。
- `github-pr.acceptance.test.ts`：显式授权下的真实 GitHub PR 集成验证。
- `check-fault-replay.ts` / `check-fault-replay.test.ts` / `check-fault-replay-pg.test.ts`：`required checks` 故障注入与可重复回放验证。
- `delivery-step.ts`：交付观察辅助函数（供多套集成测试共用）。

运行方式：

```bash
pnpm run test:acceptance
pnpm run check:isolated
```
