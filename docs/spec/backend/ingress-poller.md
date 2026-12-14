# 接入自动化 Poller（`keel serve` / `keel poller`）

> 来源：`08-29-ingress-poller`（issue #70 §2）、issue 关闭对账（issue #82）、
> 前置依赖检查（issue #210）。代码：
> `src/cli/service.ts`（统一常驻服务）、`src/cli/poller.ts`（独立 poller 接线）、
> `src/cli/managed-ingress.ts`（managed 预检与建单）、`src/ingress/poller.ts`（轮询核心）、
> `src/ingress/reconcile.ts`（issue 关闭对账）、`src/fact/github-provider.ts`（`listOpenIssues` / `getIssue`）。
> 目标：7×24 无人值守接入与对账。

---

## 当前运维入口与职责速查

- **同时接单并推进工作流（推荐常驻命令）**：运行 `keel serve`（默认启用 ingress；详见 `service-runtime.md`）。若只推进数据库中已存在的工作流、不做 GitHub issue 扫描，使用 `keel serve --no-ingress`。
  ```bash
  keel serve [--harness omp|claude|pi|codex] [--model <id>] [--no-ingress] \
             [--workers <n>] [--ingress-concurrency <n>] [--ingress-interval <ms>]
  ```
- **独立 `keel poller` 的职责与选项**：`keel poller` **仅负责**扫描已注册 GitHub 仓库的 open issue、创建 `managed_workflow`、执行 issue 关闭对账与 PR 未合并关闭重驱动，**不推进**已创建 workflow 的阶段执行（需由 `keel serve` 或 `keel serve --no-ingress` 推进）：
  ```bash
  keel poller [--interval <ms>] [--concurrency <n>] [--model <id>] [--harness omp|claude|pi|codex]
  ```
- **确认与配置仓库实际监听的 label**：每个仓库使用各自的 `repo.issue_label`（`poller` 与 `serve` 均不提供全局 `--label`）。通过 `keel status [--repo <id|url>]` 只读查看 `label=...` 与 `dep_check=...`；通过 `keel register-repo` 配置仓库接入参数（`--ingress-engine` 仅接受 `managed`，`legacy-v01` 已移除）：
  ```bash
  keel status [--repo <id|url>] [--json]
  keel register-repo <remoteUrl> [--default-branch <name>] [--local-path <dir>] \
    [--issue-label <name>] [--issue-writeback off|comment|comment_and_close] \
    [--issue-dependency-check on|off] [--ingress-engine managed] \
    [--route-package FILE] [--default-scope PATH[,PATH]|*]
  ```

---

## Scenario: 常驻扫描多仓库 issue

### 1. Scope / Trigger

- 触发：生产环境需要自动发现并接入带目标标签的 GitHub issue。
- 影响面：常驻接入循环、`repo.issue_label` 与 `repo.issue_dependency_check` 列、provider 列表能力、退出排空行为。
- 风险：label 读错会跨仓库误 ingest；常驻进程的监听泄漏 / 不退出只能靠运维重启发现。

### 2. Signatures

```bash
keel poller [--interval <ms>] [--concurrency <n>]
            [--model <id>] [--harness omp|claude|pi|codex]
# 没有 --label：label 的唯一事实源是 repo.issue_label
# --concurrency 缺省 = 3（DEFAULT_MAX_RUNNING_RUNS），允许范围 1-64；serve 中推荐使用 --ingress-concurrency <n>
```

```ts
// migrations/1000000000006_repo_issue_label.sql
ALTER TABLE repo ADD COLUMN issue_label text NOT NULL DEFAULT 'keel';
ALTER TABLE repo ADD CONSTRAINT repo_issue_label_nonempty CHECK (btrim(issue_label) <> '');

// migrations/1000000000028_repo-issue-dependency-check.sql
ALTER TABLE repo ADD COLUMN issue_dependency_check text NOT NULL DEFAULT 'on'
  CHECK (issue_dependency_check IN ('on', 'off'));

// src/cli/register-repo.ts（--ingress-engine 仅支持 managed；传入 legacy 会以退出码 1 拒绝）
keel register-repo <remoteUrl> --local-path <dir> --issue-label <name>
  --issue-dependency-check on|off --ingress-engine managed --route-package FILE --default-scope PATH[,PATH]|*

// src/fact/github-provider.ts
export interface ListedIssue { number; title; state; isPullRequest; labels; openBlockers?: number | null }
export interface IssueList { issues: readonly ListedIssue[]; truncated: boolean }
listOpenIssues(remoteUrl: string, label: string, opts?: { maxPages?: number; startPage?: number }): Promise<Result<IssueList>>
export function issueUrlFor(parsed: ParsedRemote, number: number): string

// src/ingress/poller.ts
export interface PollIssueOutcome { readonly created: boolean; readonly openBlockers?: number }
export interface ScanStats { repos; scanned; skipped; blocked; prOpen; errors; truncated }
export interface PollerDeps {
  listRepos(); listIssues(repo); taskStatus(externalRef)
  runIssue(input: { issueUrl; repoId; label: string }): Promise<Result<PollIssueOutcome>>
  reconcile: ReconcileDeps                          // issue 关闭对账（见下）
  now(); log(line: Record<string, unknown>)
}
export function createStopToken(): StopToken          // requested / listenerCount / subscribe / request
export type DrivePriority = 'work' | 'wait'
export function drivePriorityForStatus(status: TaskStatus | undefined): DrivePriority
export function orderDrivesForRound(drives: readonly DriveRequest[], lastScheduledRound: ReadonlyMap<string, number>): DriveRequest[]
export function scanOnce(deps, opts?): Promise<{ stats: ScanStats; drives: DriveRequest[]; openRefs: ReadonlySet<string>; stopped }>
export function createDriveScheduler(deps, opts: {
  concurrency: number; shouldStop?; onFatal?
}): DriveScheduler                                   // schedule / inFlight / drain / takeFatal
export type ScheduleOutcome = 'scheduled' | 'in_flight' | 'at_capacity' | 'stopped'
export interface DriveFatal { readonly value: unknown }
// takeFatal(): DriveFatal | undefined
// 包装对象而非直接返回 unknown：`throw undefined` 也是合法抛出值，
// 否则「没有 fatal」与「fatal 是 undefined」无法区分，异常会被静默吞掉。
export const DEFAULT_DRIVE_CONCURRENCY = 3           // 与 N4 全局上限一致
export function pollOnce(deps, opts?): Promise<PollRoundResult>   // 一次性同步语义（测试 / 脚本）
export function runPollerForever(deps, opts?): Promise<void>      // opts.concurrency

// src/ingress/reconcile.ts
export interface IngestedTask { taskId; status; externalRef; remoteUrl }
export interface IssueState { state: 'open' | 'closed'; closedAt: string | null }
export interface ReconcileDeps {
  listIngestedTasks(); issueState(remoteUrl, issueNumber)
  cancelTask(task, issue, now); redactDetail(detail); now(); log(line)
}
export function cancellationApplies(status: TaskStatus): boolean   // T-040 的显式守卫
export function reconcileClosedIssues(deps, openRefs, opts?): Promise<ReconcileStats>
export function parseIssueNumber(externalRef): number | undefined

// src/cli/poller.ts
export function parseConcurrency(raw: unknown): Result<number>    // 缺省 DEFAULT_MAX_RUNNING_RUNS
export function loadIngestedGithubTasks(): Promise<readonly IngestedTask[]>
export function cancelClosedIssue(task, issue, now): Promise<Result<CancelOutcome>>
```

### 3. Contracts

**扫描范围与 label**

- 每轮 `SELECT id, remote_url, default_branch, issue_label, issue_dependency_check FROM repo WHERE provider='github'`。
- 每个仓库用**自己的** `issue_label` 拉 issue；`--label` 不存在，传了要明确拒绝。
- 不提供全局 `--issue-dependency-check`；传了明确拒绝，并指向 `repo.issue_dependency_check`。
- `ingestIssue` 的 label 闸门用它，所以 `runIssue` 必须收到该仓库的 label。

**前置依赖检查（issue #210）**

- 仅针对**尚未建单**的 issue（`taskStatus === undefined` 或 `S-ABANDONED + pr_closed_unmerged` 即将重驱动新建 Task 前），在 `repo.issue_dependency_check === 'on'`（默认）时检查 `openBlockers`（来自 `issue_dependencies_summary.blocked_by`）：
  - `poller` 扫描阶段直接消费 `listOpenIssues` 返回的 `openBlockers`，零额外请求；
  - `ingestIssue`（含 `run-issue`）在 `getIssue` 闸门处、**写入 `feedback` 与 `ensureRedriveFeedback` 之前**复核同一规则，保证阻塞期零写库（保持 `feedback` 不可变），并拦截扫描到认领窗口内新挂上的前置。
- `openBlockers > 0`：本轮跳过，不建单、不评论、不改标签；`poll` 汇总行计入 `blocked`，并打单条 `issue_blocked` 日志。被阻塞的 open issue 仍保留在 `openRefs` 中，避免关闭对账触发额外 `getIssue` 回查。
- `openBlockers === 0` 或字段缺失（`null`，旧版 GHES）：正常放行；前置关闭后的下一轮扫描自动建单。
- **已有非终态 Task**（含 `S-PR_OPEN`）继续按既有逻辑驱动与对账，不受事后补挂依赖影响。

**`listOpenIssues`**

- `GET /repos/<slug>/issues?state=open&labels=<label>&sort=created&direction=asc&per_page=100&page=<n>`，
  按创建时间升序扫描（老单优先，避免新开 issue 把早期单长期压在队尾或挤出分页上限），一并过滤 `pull_request !== undefined`。
- 既无 `Link: rel="next"` 又不足 100 条即停；每次调用最多 `maxPages`（默认 10）页、支持 `startPage` 续扫；触顶且仍有下一页或末页仍满 → `truncated: true`。`scanOnce` 遇 `truncated: true` 会自动续扫后续分页窗口（最多 10 个窗口，跨页按 `number` 去重），避免早期未接单因分页上限饥饿漏接。
- 跨页按 `number` 去重；label 用 `URLSearchParams` 编码，不手拼 query。
- **空 label 直接拒绝**：GitHub 在 `labels=` 为空时会列出全部 open issue，等于跨过闸门。

**扫描与驱动解耦（常驻路径）**

- `runPollerForever` 每轮只 `scanOnce` + 调度，**不 await 驱动完成**；下一轮按
  `--interval` 照常开始。一个顶满墙钟的 `develop` 不再让同轮其余 issue 与后续轮次等待。
- `scanOnce` 返回的 `drives` 按双桶优先级排序：活跃推进（`work`：无 task、`S-NEW`、`S-RFC_READY`、各阶段态、重驱动与 managed 新建）严格优先于外部等待关口态（`wait`：`S-PR_OPEN`、`S-HUMAN_REVIEW`、`S-NEED_CLARIFICATION`），防止只读观察在同步分发循环里抢占并发槽位、饿死待开发单。
- `runPollerForever` 在同优先级桶内按进程内易失的 `lastScheduledRound` 轮转（从未调度或最久未调度的 `externalRef` 优先，仅在真正 `scheduled` 时更新，每轮剪枝已离开 `drives` 的 ref；进程重启归零，不构成第二份待办状态），避免等待态数量 ≥ 并发上限时固定头部相互饿死。
- 并发上限 `--concurrency`（`serve` 中推荐使用 `--ingress-concurrency`，`--concurrency` 为兼容别名；缺省 `DEFAULT_DRIVE_CONCURRENCY = 3`，支持 `1-64`）。`inFlight.size >= concurrency` 时返回
  `at_capacity`，本轮记为 `deferred`，**不排队**：下一轮重新扫描时再试。
- `createDriveScheduler` 只做进程内节流，不读数据库；真正的并发事实仍是
  claim 的 N3 乐观锁 + N4 上限 + `run_one_running_per_task` 唯一索引。
- `pollOnce` 保留「扫描 + 顺序驱动」的一次性语义（测试 / 脚本 / 诊断），
  聚合行字段不变；常驻路径不再使用它。

**幂等**

- 事实来源是 `feedback(source='github', external_ref)` 唯一键 + `driver.intake`。
- 终态（`TERMINAL_STATUSES`）跳过；非终态继续驱动；无 task 才新建。
- 同一轮内按 `external_ref` 去重：`repo.remote_url` 没有唯一索引，两条 repo 行
  指向同一 remote 时不能在一轮里驱动两次。
- 跨轮：调度器的 `inFlight` 集合以 `external_ref` 为键；驱动未结束时再次调度返回
  `in_flight`，计入 `skipped`，不会并发双跑。驱动结束（成功 / 可预期失败）后
  才从集合摘除，下一轮可再次驱动。

**issue 关闭对账（历史 `legacy-v01` 背景与当前对账语义）**

> 以下 `S-*` / `T-040` 状态名为已移除的 `legacy-v01` 引擎历史记录；当前仅运行 `managed` 引擎（具体关闭对账与 PR 未合并重驱动规则见下文「[managed 关闭对账与重驱动（T5 / #218）](#managed-关闭对账与重驱动t5--218)」），但「不重 ingest 已关闭 issue、已开 PR 不因关闭误撤单」边界保持一致。

- 每轮扫描之后、调度驱动之前跑一次 `reconcileClosedIssues`。
- **历史 `legacy-v01` 语义（已退役）**：候选集来自 `task ⋈ task_feedback`；本轮 `openRefs` 见过的零请求跳过，未见过则查 `getIssue`：读到 `state=closed` 触发 `T-040`（`S-PR_OPEN` 例外不撤单），已放弃 `S-ABANDONED` 且 `pr_closed_unmerged` 可重驱动。当前线上仅使用下文 `managed` 对账路径。

**信号与退出**

- SIGTERM / SIGINT：不再调度新 issue；**所有在途驱动**（`scheduler.drain()`）结束后退出。
  **不杀**进行中的 run（强杀会留下 RUNNING run）。
- `drain()` 在 `finally`：扫描 / 日志抛错也不留下未收尾的驱动 promise。
- 驱动抛异常（编程错误 / 基础设施故障）：记首个 fatal → `onFatal()` 请求停止 →
  在途收尾后把该异常抛出进程；**不打** `poller stopped` 行。
  抛出值原样传播：`throw undefined` / `Promise.reject()` 也照抛，不当成「没有 fatal」。
- sleep 必须能被信号立刻打断（`StopToken` 订阅制），否则要挂满一个 interval。
- `pollerMain` 在 `finally` 里关闭连接池 —— 否则 `pg` 的 idle socket 让进程打印完不退出。

**日志**（单行 JSON）

```json
{"ts":"...","event":"poll","repos":2,"scanned":5,"skipped":3,"blocked":1,"prOpen":1,"errors":0,"truncated":false,"scheduled":2,"deferred":1,"inFlight":3,"reconcile":{"checked":1,"cancelled":1,"skipped":0,"errors":0},"stopped":false}
{"ts":"...","event":"issue_blocked","ref":"o/r#15","openBlockers":2}
{"ts":"...","event":"issue_driven","ref":"o/r#12","created":true}
{"ts":"...","event":"reconcile_cancelled","ref":"o/r#12","task":"<uuid>","from":"S-HUMAN_REVIEW","transition":"T-040","closed_at":"2026-11-07T12:34:56Z"}
{"ts":"...","event":"reconcile_skipped","ref":"o/r#12","task":"<uuid>","status":"S-PR_OPEN","reason":"pr_open"}
{"ts":"...","event":"reconcile_error","ref":"o/r#12","kind":"...","detail":"..."}
{"ts":"...","event":"reconcile_noop","ref":"o/r#12","task":"<uuid>","reason":"..."}
{"ts":"...","event":"repo_error","repo":"o/r","label":"keel","kind":"...","detail":"..."}
{"ts":"...","event":"issue_error","ref":"o/r#12","kind":"...","detail":"..."}
{"ts":"...","event":"poller","state":"stopped"}
```

- 常驻 `poll` 行：`blocked` 是本轮因前置未关闭跳过的新接单/重驱动数（与终态 `skipped` 分离）；
  `scheduled` 是本轮**启动**的驱动数，不承诺完成数；
  `deferred` 是本轮因并发上限未启动的请求数；`inFlight` 是打印时的在途数；
  `reconcile` 是本轮 issue 关闭对账的四项计数。
- `pollOnce` 的聚合行仍为 `repos / scanned / ingested / driven / skipped / blocked / errors /
  truncated / stopped`（兼容保留）。

- `detail` 过 `redactSecrets`，并额外 `stripUserinfo`：remote 里自带的
  `https://user:token@host` 不是环境 token，`redactSecrets` 认不出来。
- 不打印 issue body。

### 4. Validation & Error Matrix

| 条件 | 结果 |
|---|---|
| `--interval` 非正整数 / 只写标志 | 返回 `CONFIG_INVALID` 拒绝，不静默回退 60000 |
| `--concurrency` 0 / 负数 / 小数 / 非数字 / 只写标志 | 返回 `CONFIG_INVALID` 拒绝，不静默回退缺省值；启动期退出码 1 |
| `--concurrency` 超过 64 | 返回 `CONFIG_INVALID` 拒绝，说明允许范围 1-64 |
| `register-repo --ingress-engine legacy` | 以退出码 1 拒绝（`legacy-v01` 引擎已移除，仅接受 `managed`） |
| 历史数据库行 `repo.ingress_engine = 'legacy'` | `poller` / `serve` 扫描时记 `repo_error`（`CAPABILITY_UNSUPPORTED`）并跳过 |
| 传 `--label` | 拒绝，并指向 `repo.issue_label` |
| 传 `--issue-dependency-check` | 拒绝，并指向 `repo.issue_dependency_check` |
| `--issue-label` 空白 | 写库前拒绝；零写入 |
| `--issue-dependency-check` 非 `on` / `off`（含只写标志） | 写库前拒绝；零写入 |
| 未建单（或即将重驱动）且 `openBlockers > 0`（开关 `on`） | poller 跳过并记 `blocked` + `issue_blocked`；不触发建单 |
| `issue_dependencies_summary` 缺失（旧版 GHES） | `openBlockers = null`，正常放行 |
| `issue_dependencies_summary` 存在但结构畸形 | `PROTOCOL_ERROR`（不静默放行） |
| 缺少 GitHub token | 进入循环前失败（否则每轮每仓库一条 `AUTH_FAILED` 空转） |
| 单个 repo 列出或 preflight 失败 | `repo_error` 日志，`errors += 1`，继续下一个 repo |
| 单个 issue 驱动返回 `err` | `issue_error` 日志（活跃基线锁等待记 `issue_waiting_baseline_lock`），不影响其它驱动 |
| 驱动数已达并发上限 | `deferred += 1`，不排队；下一轮重扫 |
| 同一 `external_ref` 已在途 | `in_flight`，计入 `skipped`，不重复驱动 |
| 驱动抛异常（DB 连接丢失等） | 记首个 fatal → 停止调度 → 在途收尾后抛出，不吞 |
| issue 状态查询失败 | `reconcile_error`，`errors += 1`，继续下一条 |
| issue 已关闭且已绑定 PR（`hasBoundPr`） | 不取消（显式守卫），`reconcile.skipped += 1`，打 `reconcile_skipped` |
| 最新 workflow `PAUSED` / `DONE` 且全部绑定 PR `CLOSED_UNMERGED` | 带重驱动候选调 `runIssue`；其余终态跳过 |
| issue 不在 open 列表但状态仍 open（label 被摘） | 不做任何动作 |
| 取消因并发未推进 | `reconcile_noop`，不计入 `cancelled` |
| `external_ref` 形状不对 | `reconcile_error`，不发请求、不取消 |
| `listOpenIssues` 非数组 / 元素形状不对 | `PROTOCOL_ERROR`（不静默跳过） |

### 5. Good / Base / Bad Cases

- **Good**：repo A 用 `keel`、repo B 用 `bug`，同一轮各自按自己的 label 扫描；
  日志里 `label` 字段能区分。
- **Base**：没有 task 的 issue → `runIssue` → 新建并驱动；下一轮看到非终态 → 继续驱动。
- **Bad**：给 poller 加一个全局 `--label`，覆盖各仓库配置 —— 多项目场景无法表达，
  且会与 `repo.issue_label` 漂移。

### 6. Tests Required

`src/ingress/poller.test.ts`（注入 deps，不碰数据库）：

- 每个仓库用自己的 label 调 `runIssue`；label 透传
- 新 issue 驱动 / 终态跳过 / 非终态继续
- 单条失败隔离；错误日志脱敏
- issue 已关闭但 Task `S-PR_OPEN` 仍被纳入观察；同一轮不重复驱动
- `S-ABANDONED + pr_closed_unmerged` 进入重驱动；其它终态/理由跳过
- 同一轮同一 `external_ref` 只驱动一次
- `scanOnce` 只返回待驱动请求，不调用 `runIssue`
- 调度器：`N+1` 个请求时最多 `N` 个在途、其余 `at_capacity`；同一 ref 在途时
  `in_flight` 不双跑；`drain()` 等在途收尾；首个 fatal 记录 + `onFatal` 只调一次，
  `drain()` 仍能 resolve
- 常驻循环：一个永不返回的驱动不阻塞后续轮扫描与调度；同一 ref 跨轮不双跑；
  SIGTERM 后不再调度新 issue、在途驱动结束后才退出；失败隔离；fatal 在收尾后抛出
  （含 `throw undefined`：仍以抛出结束，不打 `poller stopped`）
- `StopToken.listenerCount` 不随轮次增长（50 轮后为 0）；信号叫醒后清空
- 优先级分桶与桶内防饿死调度：`scanOnce` 将 `S-PR_OPEN` / `S-HUMAN_REVIEW` / `S-NEED_CLARIFICATION` 排在活跃推进之后；`runPollerForever` 在等待态占满前置列表时优先调度新/活跃单，同桶 `wait` 单跨轮轮转观察且新 `work` 单始终优于从未调度的 `wait` 单

`src/cli/poller.test.ts`：

- `--interval` / `--ci` / `--label` / `--concurrency` 的拒绝路径
  （`--concurrency` 覆盖 0 / 负数 / 小数 / 非数字 / 只写标志 / 超上限）
- `--concurrency` 缺省 = 全局上限；显式值透传到常驻循环（在途数随之变化）
- `DEFAULT_DRIVE_CONCURRENCY` 与全局 `DEFAULT_MAX_RUNNING_RUNS` 不漂移（数值断言）
- 缺 token 前置失败；非法 `--concurrency` 不读 repo、不取锁、不解析 token
- 循环抛错时连接池仍被关闭
- `listPrOpenTasks` / `redriveCandidate` 接到 `runIssue`，重驱动候选映射为
  `redrive: true`

`src/ingress/reconcile.test.ts`（注入 deps，不碰数据库与 GitHub）：

- closed → `cancelTask` 带 `closed_at`；`closed_at` 缺失保持 `null`
- 本轮 `openRefs` 里见过 → 零请求；issue 仍 open（label 被摘）→ 不撤单
- `S-PR_OPEN` 显式放行：不查 issue、不取消、计入 `skipped`
- 状态查询失败 / 取消失败 / `external_ref` 形状不对 → 错误隔离
- 取消未推进 → `reconcile_noop`，不计入 `cancelled`
- 停止信号 → 不再发起新对账
- `cancellationApplies` 只对 `S-PR_OPEN` 为 false

`src/fact/github-provider.test.ts`：

- PR 过滤、两页拼接、触顶 `truncated`、label 编码（空格 / 斜杠 / 中文）、`sort=created&direction=asc` 老单优先
- 空 label 不发请求
- `getIssue` 原样带出 `closed_at`（缺失为 `null`）

### 7. Wrong vs Correct

**Wrong**：把「停止」做成一个永不 resolve 的 promise，每轮 `sleep` 都挂 `.then`

```ts
const stopped = new Promise<void>((r) => (wake = r))
await Promise.race([sleep(ms), stopped])   // 每轮多一个永久 reaction
```

**Correct**：订阅制，等待者在结束（超时 / 被叫醒）时自己反注册

```ts
const token = createStopToken()
await sleepInterruptibly(ms, token)   // 结束后 unsubscribe
token.request()                        // 只置位一次并清空订阅者
```

---

## 运行前提与已知边界

- **GitHub token 必填**：poller 用 provider 列 issue，无 token 直接失败。
- **硬取消未实现**：正在跑的 `run` 没有外部取消接口；SIGTERM 只保证不再调度新 issue，
  并等所有在途驱动自然收尾。这是 PRD 里明确记录的 AC 偏离，硬取消留给后续任务。
  因此一个永不返回的驱动会让进程停在 drain —— 这是刻意的，不是挂死。
- **deferred 不是队列**：本轮排不下的 issue 只计数、不保存；下一轮重新扫描时再试。
  调度器里唯一的状态是 `inFlight` 集合，进程重启即清空，不构成第二份待办事实。
- **closed issue 只允许已 ingest 的 `S-PR_OPEN` 继续收口**：独立任务列表观察 PR
  合并/关闭；其它状态会被对账取消，且不会重新 ingest。重驱动只服务于
  `pr_closed_unmerged`，并要求 issue 仍 open 且带注册 label。
- **扫描先于驱动**：一轮会先扫描完所有仓库再调度，所以停止信号只影响「是否继续调度」，
  不会回滚已经完成的扫描（`pollOnce` 的 `scanned` 因此可能多于旧版）。
- **与 timer-worker 分工**：poller 管扫描与驱动，timer 管到期收割；poller 不处理 wall-clock timer。
- **前置依赖检查边界（issue #210）**：只消费 GitHub 原生 `issue_dependencies_summary.blocked_by`（仅统计 `open` 状态前置，天然覆盖跨仓依赖），不解析正文 `Blocked by: #a, #b` 文本，不区分前置关闭原因是 `completed` 还是 `not_planned`，也不校验前置关联 PR 是否已合并；不自动修改标签，不改变同轮多个可接单 issue 的调度顺序。
- **单进程**：不引入队列 / 并发框架；多实例调度 / 分池不在范围。
  同一数据库上的 poller 单实例由 CLI 启动期的 PostgreSQL advisory lock 强制
  （见 `cli-lifecycle.md` §常驻进程单实例），不会出现两个 poller 扫同一仓库。
  并发上限只在本进程内计数；多实例时的硬约束仍是 N4。
- **连接池与信号**：poller 自己 `finally { closeDb() }` 只是兜底；CLI 统一在
  `runCli` 的 `finally` 关池（所有碰库子命令共用）。`timer-worker` 的 SIGTERM
  退出同样已收口 —— 两者规则见 `cli-lifecycle.md`。

---

## managed 引擎配置（T1 / #214）

`migrations/1000000000029_repo-managed-ingress.sql` 在 `repo` 表新增三列，表级 `SELECT` 授权与既有行为不变：

- `ingress_engine`：决定 poller 接入目标。`register-repo --ingress-engine` 当前仅接受 `managed`（传入 `legacy` 以退出码 1 拒绝）；若历史数据库保留 `legacy` 行，poller 扫描时记 `repo_error`（`CAPABILITY_UNSUPPORTED`）并跳过。设为 `managed` 时须配合 `--local-path` 绑定本地项目目录；未绑定时 `register-repo` 打印警告，实际扫描在 `managedIngressPreflight` 记 `repo_error`。
- `route_package_path`（可空 `text`，绝对路径且 ≤ 4096 字符）：单仓库覆盖 jstack route 包 JSON 文件；`--route-package` 写入前校验为常规文件、≤ 2 MiB 且通过 `validateRoutePackage`。未设置时运行期回退全局 `KEEL_JSTACK_ROUTE_PACKAGE`。
- `default_scope_paths`（可空 `jsonb`，1..50 项相对规范路径）：`--default-scope` 校验与 `normalizedScopePaths` 共用同一实现（允许 `'*'` 全仓通配，拒绝 `.`、`..`、绝对路径与反斜杠）。未设置时运行期默认全仓 `['*']`。
- 三个参数均遵循 `register-repo` 既有语义：重复注册不传即保留原值，传入且变化时才更新，非法值写库前拒绝。分派落地见下文「[managed 引擎分派（T3 / #216）](#managed-引擎分派t3--216)」。

---

## managed 引擎分派（T3 / #216）

`src/ingress/poller.ts`（扫描/调度层）与 `src/cli/managed-ingress.ts`（CLI 控制面接入适配器）共同实现 `managed` 引擎接入：

1. **重复与占用判定**：同一 issue（`repo_id + external_issue`）只要已有任何 `managed_workflow` 记录（不论活跃或 `DONE` / `FAILED` / `CANCELLED` / `PAUSED` 等状态）、`ACTIVE` 的 `managed_issue_claim`，或历史上遗留的非终态绑定记录，均返回非空状态字串并由 `scanOnce` 跳过（`skipped += 1`），不重复创建。PR 未合并关闭后的重驱动与 issue 关闭对账见下文「[managed 关闭对账与重驱动（T5 / #218）](#managed-关闭对账与重驱动t5--218)」。
2. **暂停与人工等待交由托管组件推进**：`WAITING_HUMAN`、`PAUSED` 等工作流由 `serve` 的 `managed` 组件（`src/control/service/components.ts`）或人工恢复推进，poller 只负责首次建单，不推进、不重建。
3. **配置预检 fail-closed**：`managedIngressPreflight` 在列出 issue 前依次检查（任一失败记 `repo_error` 并跳过该仓库，不影响同轮其他仓库）：
   - `repo.local_path` 已绑定绝对路径且目录可用；
   - route 包可用（≤ 2 MiB、合法 JSON、通过 `validateRoutePackage`）；
   - route 包的 `completion_target` 必须为 `'pr_ready'` 或 `'merged'`；
   - `worktree_root` 位于绑定仓库工作树外（仓内启动且未设 `KEEL_HOME` 时自动回退至外部状态目录，显式设置落在仓内的 `KEEL_HOME` 直接在此阶段报错）。
4. **route 包与 scope 优先级**：`repo.route_package_path` 优先；为空时回退读取 `KEEL_JSTACK_ROUTE_PACKAGE`（trim 后非空有效）。默认 scope 取 `repo.default_scope_paths ?? ['*']`。
5. **工作区根路径**：传入 `createManagedWorkflow` 的 `worktreeRoot` 由 `resolveManagedWorktreeRoot` 解析（外部 `KEEL_HOME` 下 `workflows/<repoId>`，或仓库工作树外状态目录），基线来源为 `baselineSource: 'remote_mirror'`（详见 ADR-0017）。
6. **request 文本格式**：组装为 ``GitHub issue ${externalRef}：${title}\n\n${body}\n\n来源：${issueUrl}``，按 Unicode 字符截断至最多 16000 个字符；并发碰撞返回 `CONFLICT` 时视为已认领（`created: false`）。
7. **前置依赖检查**：`managed` 仓库在未已有 workflow 时沿用同一 `repo.issue_dependency_check` 门禁（`openBlockers > 0` 记 `issue_blocked` 并跳过）。
8. **分层约束与统一接线**：`src/ingress/` 不直接依赖控制平面，具体实现由 `src/cli/managed-ingress.ts` 经 `createPollerDeps` 注入 `PollerDeps.managed` 与 `runIssue` 分支。独立 poller 的 `buildPollerRuntime` 执行启动前全量凭据预检，`serve` 在每轮扫描时按 host 检查凭据；`serve` 端到端接线与验收见下文「[serve 统一接线与端到端闭环（T6 / #219）](#serve-统一接线与端到端闭环t6--219)」。

---

## managed 关闭对账与重驱动（T5 / #218）

`src/ingress/reconcile.ts`、`src/ingress/poller.ts`、`src/cli/managed-ingress.ts` 与 `src/control/managed/workflow-control.ts` 共同提供关闭对账与 PR 未合并重驱动：

1. **issue 关闭对账**：`loadIngestedManagedWorkflows` 每轮列出带 `external_issue`、所属仓库 `provider = 'github'` 且非终态（不在 `DONE | FAILED | CANCELLED`）的 `managed_workflow`，喂入 `reconcileClosedIssues`。
   - 已有 `managed_check_target`（`hasBoundPr = true`）时由 `cancellationApplies` 跳过，记 `reconcile_skipped`（`engine: 'managed'`、`reason: 'bound_pr'`），由 PR 合并/关闭事实收口；
   - 无绑定 PR 且源 issue 在 GitHub 上已关闭时，调用 `cancelManagedIssueWorkflow`（内部走 `cancelManagedWorkflow`）安全取消并释放 `managed_issue_claim`；返回 `CONFLICT`（例如仍有 `RUNNING` ticket/stage 或在途动作）映射为 `advanced: false` 记 `reconcile_noop`，留待下一轮重试。
2. **PR 未合并关闭重驱动条件**：对同一 issue 最新 workflow 状态为 `PAUSED` 或 `DONE` 且 issue 仍 `open` 带目标 label 时，调用 `findManagedRedriveCandidate`；仅当当前图至少有 1 个绑定 PR 且所有绑定 PR 通过 `observeBoundPullRequest` 均实测为 `CLOSED_UNMERGED` 时允许重驱动。`FAILED`、`CANCELLED`、任一 PR 仍 `OPEN` / `MERGED` 或观测失败，均不触发重驱动。
3. **重驱动前的占用释放（含 `DONE` claim 释放方式）**：
   - 前序为 `PAUSED`：`runManagedIssue` 调用 `cancelManagedWorkflow(..., { allowSucceededActions: true })` 安全取消并释放 claim（此时 PR 已实测未合并关闭，放行已完成的 `SUCCEEDED` push/PR 动作，仍拒绝 `EXECUTING` / `UNCERTAIN`）；
   - 前序为 `DONE`：受数据库不可变触发器保护，不修改 `managed_workflow` 行字段；调用 `releaseDoneWorkflowIssueClaims` 在 `FOR UPDATE NOWAIT` 事务内锁住 `repo_id + issue_ref` 并将该 workflow 及当前图节点名下全部 `ACTIVE` 的 `managed_issue_claim` 置为 `RELEASED`，同时写入 `ManagedWorkflowIssueReleased` 审计事件。
4. **重驱动上下文注入**：新创建的 `managed_workflow` 保留原有标题行，在其后、issue 正文前插入 ``前序 workflow ${previousWorkflowId} 的 PR #${prNumber}（${prUrl}）已关闭且未合并，本次为重驱动。``，再整体截断至 16000 字符，避免长正文挤掉重驱动背景。
5. **分层与复用**：`src/ingress/` 仅依赖 `src/contracts/`（`ManagedWorkflowStatus`），全部数据库查询、取消与占用释放适配保留在 `src/cli/managed-ingress.ts` 与 `src/control/managed/workflow-control.ts`。

---

## serve 统一接线与端到端闭环（T6 / #219）

`src/cli/service.ts`、`src/control/service/components.ts` 与 `src/cli/poller.ts` 将上述分派、回写、对账与重驱动接入统一常驻服务：

1. **统一提供者与回写投递通道**：`serveMain`（`src/cli/service.ts`）把共享 `GitHubProvider` 同时注入 `createPollerDeps`、`managed` worker 的 `pullRequests` 对账、受控 `outbox` 的 `createPullRequest` / `issues` 回写通道以及 `checks` 网关。`createOutboxComponent` 在每轮 action outbox 之后调用 `drainIssueWriteback`（基于 `FOR UPDATE OF d SKIP LOCKED` 并发安全），即使配置 `--no-ingress` 不启动 `ingress` 组件，已入队的 `managed` 状态评论仍持续异步送达（详见 [issue-writeback.md](./issue-writeback.md)）。
2. **`ingress` 即时回写排空**：`createPollerDeps` 在 `managed` 引擎新建 workflow（`accepted`）或因源 issue 外部关闭取消 workflow（`cancelled`）后立即排空 `drainIssueWriteback`，缩短用户打 label 后在 GitHub issue 看到接手确认的延迟。
3. **帮助与职责一致**：`keel serve --help`（同时运行 ingress 接单与工作流推进，可用 `--no-ingress` 禁用接单）、`keel poller --help`（纯托管接入轮询与对账，不推进阶段）与总帮助（`src/cli/run.ts`）均按纯 managed 路径及 `KEEL_JSTACK_ROUTE_PACKAGE` 全局回退对齐；角色职责与健康语义见 [service-runtime.md](./service-runtime.md)。
4. **端到端闭环路径**：启用 ingress 运行 `keel serve` 时，仓库打上目标 label → `ingress` 拉取远端默认分支基线创建 `managed_workflow`（`accepted` 回写）→ `managed` 规划并完成 `execute → verify → review → land` → `outbox` 推送并开 PR（`pr_opened` 回写）→ `checks` 监测必需检查通过进入 `PR_READY`（`checks_passed` 回写）；若目标为 `merged` 则等待合并且对账确认已合并后节点归档至 `DONE`。

## 来源独立对账与有界自动补接（#565）

`src/control/source-intake-reconciliation.ts`、`src/fact/github-provider.ts`、`src/ingress/poller.ts` 与 `src/cli/managed-ingress.ts` 在保留 `repo_issue_intake_status` 实时排队视图的同时，建立从 GitHub 源端到所有处置结果的独立可审计台账：

1. **全态分页拉取与生命周期还原**：每轮通过 `listIssuesForReconciliation`（`state=all`、`sort=created`、`direction=asc`，过滤 PR 并跨页去重）扫描已注册仓库，按需调用 `listIssueLifecycleEvents` 获取 `labeled`/`unlabeled`/`closed`/`reopened`/`transferred`/`blocked`/`unblocked` 事件；纯函数 `reconstructSourceIssueEligibility` 精确还原每张原单首次同时满足 `open + 目标标签 + 无阻塞` 的 `first_eligible_at`、`original_due_deadline_at`（默认 +24h）、当时生效策略的授权快照与排除依据。
2. **持久台账与只增覆盖边界**：`managed_source_issue_ledger` 通过数据库触发器 `managed_source_issue_ledger_guard()` 强制锁定 `first_seen_at`、`first_eligible_at`、`original_due_deadline_at`、`was_missed` 与 `missed_detected_at` 只前移不回退、不抹除；`managed_source_scan_record` 为只增表，记录每次扫描的页数、观察数量、`truncated`/`coverage_complete`、受影响范围与脱敏 `manifest_digest`。
3. **有界自动补接与安全性守卫**：对本地既无 `managed_workflow` 也无 `ACTIVE managed_issue_claim` 的漏接原单，仅在当前仍为 `open`、携带目标标签、`openBlockers = 0` 且仓库当前委托授权策略有效（`!revokedNow`）时生成 `maxBackfillPerRound` 限流内的补接驱动，并复用 `runIssue` 与数据库唯一 `managed_issue_claim` 保证多 worker/重启/重投幂等不重复建单，同时在 `ManagedWorkflowBound.intakeAutonomyCohort` 冻结保留原始 `first_eligible_at`、`maturity_deadline_at` 与 `backfill_of_missed_intake: true`。已关闭、已移除目标标签或委托策略已撤销/过期的原单仅保留台账记录，绝不误建单或执行；分页截断或事件拉取失败记 `coverage_complete = false` / `history_unknown`，后续成功完整扫描自动回补。
