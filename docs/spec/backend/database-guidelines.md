# PostgreSQL 16 事实层与数据库约定

> 选型与历史演进见 [ADR-0007](../../adr/0007-migration-and-query-layer.md)、[ADR-0020](../../adr/0020-remove-legacy-v01-and-linux-sandbox.md) 与 [ADR-0022](../../adr/0022-retire-ceremony-subsystems.md)。
> PostgreSQL 16 是 Keel 唯一的生产事实存储。

---

## 事实来源是 SQL，不是 TypeScript

`migrations/*.sql` 是 schema 的唯一事实来源，**包括角色 `GRANT` 与只增防线触发器**。

不用 ORM 也不用查询构建器，核心理由是直接用 PostgreSQL 角色授权、行级约束、`pg_advisory_xact_lock`、`FOR UPDATE SKIP LOCKED` 与触发器保障控制/执行隔离。

TS 侧手写行类型，Schema 与权限一致性由 [invariants.test.ts](../../../src/fact/invariants.test.ts) 持续校验：
从 `information_schema` / `pg_proc` / `pg_constraint` 读取实际定义并执行主动越权负例，确保当前 31 张活跃核心表（含 `managed_service_observation`、`managed_source_issue_ledger` 与 `managed_source_scan_record`，迁移 `058` 退役跨项目系统自愈与运行时自升级 3 张表）及 `keel_control` / `keel_execution` 权限边界不漂移。

---

## 一切写入以角色身份进行

```ts
await asRole('keel_control', async (c) => { /* ... */ })
```

**永远不要用 `asOwner` 写生产运行数据。** `asOwner` / `asOwnerTx` 仅用于 CLI 管理员操作（如 `keel register-repo`、`migrate`）与测试装置。

`asRole` 在单事务内通过 `SET LOCAL ROLE <role>` 切换权限，保证角色权限不会泄漏到连接池的下一个借用者。

### 现行角色边界

| 角色 | 职责与权限边界 |
|---|---|
| `keel_control` | Control Plane 唯一运行写入角色；可按状态机与并发锁序读写 workflow/ticket/decision/action/outbox/check 及来源对账台账 `managed_source_issue_ledger`（受不可变触发器约束）与只增表 `managed_source_scan_record`，不可修改只增事件/证据日志，不可写 `repo` 表 |
| `keel_execution` | **对全部核心业务表零 INSERT/UPDATE/DELETE 权限**，且不可读取敏感控制/决策表 |

已退役的历史角色 `keel_ingress` 与 `repo.ingress_engine` 列已由 Contract 迁移 `057` 撤销本库权限并收缩移除，`asRole` 运行入口仅保留 `keel_control` 与 `keel_execution`。

---

## `asRole` 只在**抛错**时回滚 —— `return err` 照样 COMMIT

`asRole` 的形状是 `BEGIN → SET LOCAL ROLE → fn(c) → COMMIT`（`src/fact/db.ts`），
`fn` 里**正常返回就提交**，不管返回的是 `ok` 还是 `err`。于是：

- 想在事务内「撤销刚才那步」→ 必须 `throw`（或使用 SQL `SAVEPOINT` 回滚局部子步骤），不能写完后 `return err`；
- 禁止吞掉已执行 SQL 的异常导致事务进入 aborted state（`25P02`）后再继续查询。

---

## 错误映射

| Postgres | 映射为 |
|---|---|
| `23505` unique_violation | `CONFLICT`（幂等/并发冲突，可安全收敛） |
| `40001` serialization_failure / `40P01` deadlock_detected | `CONFLICT`（或由严格全局锁序消除死锁） |
| `08*` / `53*` / `57P*` | 数据库基础设施/连接故障（`DB_UNAVAILABLE`，不得误判为代码返工） |
| 查询无结果 | `NOT_FOUND` |

---

## 迁移与连接运维纪律

- **已发布 `migrations/*.sql` 不可就地改写或删除**；任何必要的 schema 收缩须通过新增 forward migration 提交并经过升级验证。
- 迁移与运行时**只读取显式非空的 `KEEL_DATABASE_URL`**，绝不回退到通用 `DATABASE_URL` 或本地开发库 `keel_dev`；所有写操作、常驻锁与迁移在首个 DDL/DML 前均须在同一实际连接上通过只读 Keel 数据库身份预检（首次空库初始化需显式传入 `--allow-empty-init` 或 `KEEL_DB_INIT_ALLOW_EMPTY=1`）。受控迁移包装器仅向子进程 `node-pg-migrate` 传入经校验的目标串。
- CLI、Console、健康检查与错误日志输出数据库连接串时必须通过 `src/shared/redact.ts` 脱敏，绝不回显用户名、密码或查询串凭据。
- PostgreSQL 16 实例支持一致性备份（`pg_dump` / `pg_restore`）与在途 `managed_workflow` / `managed_ticket_task` / `managed_action_outbox` / 证据日志保留。

---

## 测试

| 项 | 做法 |
|---|---|
| 测试库 | `vitest.db.ts`（`KEEL_TEST_BASE_DATABASE_URL` / `KEEL_DATABASE_URL`）隔离按 worker 分库 |
| 迁移 | `vitest.globalSetup.ts` 自动运行 |
| 用例隔离 | `beforeEach` 里 `TRUNCATE repo, managed_package RESTART IDENTITY CASCADE` |
| 角色测试 | `SET LOCAL ROLE`，即使连接用户为 superuser 同样降权 |

### 不做「数据库不可用则跳过」

不做假绿：数据库连接不可用或缺少测试依赖时直接失败，不允许静默 skip 不变量测试。

### `repo.local_path` 规范化

`migrations/1000000000005_repo_local_path.sql` 通过 `CHECK (local_path IS NULL OR local_path LIKE '/%')` 与部分唯一索引兜底，`keel register-repo` 在写库前强制 `realpathSync` 规范化。
