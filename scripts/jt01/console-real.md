# 真实控制台（jstack-managed）本地联调与验证说明

> 本文档说明如何使用 `scripts/jt01/console-fixture.ts` 在隔离 PostgreSQL 数据库中注入全量 managed 场景样本并验证 Console UI / API。fixture 仅写入隔离测试快照，不改写线上或默认开发库。

## 边界

- 只允许 `KEEL_DATABASE_URL` 指向 `localhost` / `127.0.0.1` / `::1` 上的 `keel_jt01_console_*` 专用库；脚本会拒绝 `keel_dev`、`keel_test` 与非专用库。
- `console-fixture.ts` 对只读元数据表使用幂等写入，每次运行创建独立 `repo`、6 个 `managed_ticket_task` 与 2 条 `managed_workflow`，不清理、不截断其他样本；可在同一专用库中连续执行两次。
- 若需验证远端 PR 对账，仅在确认需要时配置测试 Token；默认验收覆盖登录、人工裁决、PR 红线裁决、检查复测、工作流重试与统计总览。

## 前置准备

需要 Node 24、pnpm 与本地 PostgreSQL。在工作区根目录执行：

```bash
DB="keel_jt01_console_$(date +%Y%m%d_%H%M%S)"
export KEEL_DATABASE_URL="postgres://localhost/$DB"
export DATABASE_URL="$KEEL_DATABASE_URL"
createdb "$DB"
pnpm run db:migrate
```

## 注入 fixture（支持幂等连续执行）

```bash
pnpm exec tsx scripts/jt01/console-fixture.ts
```

成功时输出 `database=`、`repo_id=`、`workflow_id=`、`paused_workflow_id=` 及 6 个托管工作项 ID（涵盖进行中 `T-101`、含 `managed_tianwen_proposal` 建议的 `T-102`、PR 红线待裁决 `T-103`、已绑定 PR 的暂停/失败恢复项 `T-104`/`T-105`、以及 `completion_target=merged` 且已到达 `PR_READY` 的 `T-106`）。

可再运行一次 `pnpm exec tsx scripts/jt01/console-fixture.ts` 确认不触发主键或唯一约束冲突。

## 启动控制台

```bash
export KEEL_HOME="$PWD/.keel"
export KEEL_CONSOLE_PORT=4322
export KEEL_CONSOLE_PASSWORD='jt01-console-local'
pnpm run console
```

预期输出包含 `http://127.0.0.1:4322`；不要监听 `0.0.0.0`。

## 浏览器与接口检查清单

1. 打开 `http://127.0.0.1:4322/login` 登录，确认进入翡翠绿三栏工作台。
2. **`T-101`（进行中）**：点击阶段进度条可展开/收回对应阶段卡，再点击同节点可收回；5s 后台轮询期间保持当前收起/展开状态；`变更 Diff` 与 `CLI 命令` 预览完整。
3. **`T-102`（待你处理）**：查看天问建议与选项说明，选择并提交决定后，顶栏 `待你处理` 计数递减、状态及时更新。
4. **`T-103`（PR 红线待合并）**：红线决定不默认预选「批准合并」，点击「退回返工」后理由输入框自动聚焦，再切选项不清空已输入文字。
5. **`T-104` / `T-105`（已绑定 PR 暂停 / 失败检查）**：右栏只显示语义匹配的「核对远端 PR 状态」与可复测 Check Target 的「重新检查 CI」入口，不出现会导致误判的通用「恢复」按钮。
6. **`T-106`（`completion_target=merged` 的 `PR_READY`）**：状态显示「待自动合并」且不误计为已完成或自动过滤；总览页统计排除已合并/已归档项。
7. **工作流图谱**：切换到 `T-104` 所属暂停工作流，点击「重试工作流」或「重试节点」返回 200 并更新节点为 `READY`；不可重试节点（如已绑定 PR 的失败节点）展示明确阻塞原因而非可点按钮。

## 数据库核查 SQL

```bash
psql "$KEEL_DATABASE_URL" -c "SELECT current_database();"
psql "$KEEL_DATABASE_URL" -c "SELECT ticket_id, status, completion_target, current_stage, attempts, max_attempts FROM managed_ticket_task ORDER BY created_at;"
psql "$KEEL_DATABASE_URL" -c "SELECT status, action_category, decision_key FROM managed_decision_request ORDER BY created_at;"
psql "$KEEL_DATABASE_URL" -c "SELECT id, status, current_graph_version FROM managed_workflow ORDER BY created_at;"
psql "$KEEL_DATABASE_URL" -c "SELECT node_key, status, ticket_task_id FROM managed_workflow_node ORDER BY created_at;"
psql "$KEEL_DATABASE_URL" -c "SELECT status, COUNT(*) FROM managed_ticket_task GROUP BY status;"
```

验收完成后删除临时隔离库：

```bash
dropdb --if-exists "$DB"
```
