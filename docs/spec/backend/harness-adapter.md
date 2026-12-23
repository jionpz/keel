# Harness Adapter（Execution → 真实 CLI）

> 记录**实际**做法与踩过的坑。来源：`10-25-claude-auth-config` 任务的真机跑通
> （2026-10-25，本机 claude 2.1.300 + magpie 网关）。
> 2026-11-10 用 claude 2.1.314 复核了工具清单与授权参数
> （证据：`.keel/coordination/2026-11-10/full-delivery/claude-tools-{probe,functional}.jsonl`，
> 只取 `system.init.tools` 与 tool_result 成功字段）。
> 代码在 `src/execution/adapters/{claude-code,omp,human}.ts`。

---

## Scope / Trigger

Adapter 是 Keel 唯一**真正起子进程**的地方。三条契约在这里最容易破：

| 契约 | 破了会怎样 |
|---|---|
| 子进程必须看到**用户配置**，不能看到**父会话运行时** | 同一条本机能跑的配置，经 Keel 跑就失败（实测：`unrecognized_model`，退出码 1） |
| 同一 Run 的多轮必须互不串状态 | 第 2 轮 `awaitResult` 拿第 1 轮结果，墙钟 watchdog 打空，Run 无上限地跑 |
| argv 必须对得上**当前版本**的 CLI | 静默降级（把不存在的工具名塞进 `--tools`，CLI 不报错但列表为空）或直接报错 |

---

## 契约 1：子进程环境隔离

```ts
// src/execution/adapters/claude-code.ts
const p = spawnFn(bin, [...args], {
  cwd,
  stdio: ['ignore', 'pipe', 'pipe'],
  detached: true,
  env: sanitizeClaudeEnv(process.env),   // 剔除宿主运行时变量
})
```

**剔除的是「宿主托管信号」，不是凭据**：

- `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST` / `CLAUDE_CODE_MODEL_CATALOG` —— 子 claude
  会以为 provider 由宿主托管，于是拒绝 `~/.claude/settings.json` 里的模型
- `CLAUDE_CODE_MESSAGING_SOCKET` / `_TOKEN` —— 子进程可反向连回父会话 IPC
- `CLAUDECODE`、`CLAUDE_CODE_SESSION_ID` / `_HOST_SESSION_ID` / `_ENTRYPOINT` /
  `_EXECPATH` / `_CHILD_SESSION` / `_HOST_AUTH_ENV_VAR` / `_SDK_HAS_HOST_AUTH_REFRESH`

**保留**：`ANTHROPIC_*`（凭据与网关地址）、`CLAUDE_CONFIG_DIR`、`PATH`、代理与证书类。
用**显式黑名单**而不是白名单：白名单会顺手删掉用户合法的运行前提。

> 这里的黑名单只解决本机 adapter 的宿主兼容问题，不是 managed 写执行器的安全边界。
> JT-02A 的门禁用显式 allowlist，见 [Executor Isolation](./executor-isolation.md)；
> 它尚未接入现有 adapter 或 managed runtime。

实测对照（同一条命令、同一个 argv）：

| 环境 | 结果 |
|---|---|
| 干净环境（`env -i PATH HOME USER`） | 退出码 0，真实返回 |
| 父会话环境原样传递（Keel 在 Claude Code 里被调用） | 退出码 1，stderr `[claude-code:unrecognized_model]` |
| 网关直连 `/v1/messages`（含 `<model>[1m]`） | 200 —— 模型名本身没问题 |

即：**失败点是环境泄漏，不是模型名、不是认证**。认证门禁放行之后仍然会栽在这里。

## 契约 2：一个 Run 的多轮，状态按 handle 身份定位

R-007 的回灌重试发生在**同一个 Run 内**：`HarnessSessionManager.advance` 每轮都用
同一 `run.run_id`，只把幂等键改成 `...#turn<N>`。所以 `run_id` **不能**唯一定位 state：

```ts
// 身份命中：调用方原样传回 startRun 的 handle
const exact = this.byHandle.get(handle)
if (exact !== undefined) return exact
// 退化为「该 run_id 最近的那个」——SessionManager.interrupt 传的是同形副本
let latest: RunState | undefined
for (const v of this.runs.values()) if (v.handle.run_id === handle.run_id) latest = v
return latest
```

轮次是**串行**的，所以「最近插入」就是当前轮。写成「命中第一个就返回」的后果：

- 第 2 轮 `awaitResult` 立刻返回第 1 轮的 promise（实测 12ms "完成"，真实进程还在后台跑）
- `interrupt` 打到已结束的 state 上，`state.proc === null` → 什么都没杀 →
  Run 级墙钟（方案 B）形同虚设，`develop` 实测跑了 24 分钟

## 契约 3：argv 以**当前版本** `--help` / `system.init` 为准

**长 prompt 传输防 `spawn E2BIG`**：所有 CLI 适配器共享 `CLI_ARGV_PROMPT_MAX_BYTES = 32 KiB` 阈值——短 prompt 维持原 inline argv 兼容旧契约；超过 32 KiB 时，`claude`（`-p` 无位置参数）与 `codex`（`-` 标志）改为经 `stdin` 管道写入并立即 `end()`，`omp` / `pi`（`@${tmpFile}`）与 `opencode`（`-f ${tmpFile}`）改为经 `0600` 临时提示文件交付并在退出 `finally` 清理，避免长上下文 `review`/`verify` 触发 `spawn E2BIG`。

`RunSpec.limits.max_turns` 为可选正整数：显式指定时传给原生 `--max-turns`（并在 `<= 0` / 非整数时返回 `CONFIG_INVALID`）；未设置（托管阶段与天问默认路径）时不传 `--max-turns`，仅以按阶段可配置的墙钟作为单次运行切片边界。当运行因外部 CLI `result.subtype=error_max_turns` 终止时，适配器回执保留本次会话标识和已报告的用量，managed 阶段记为 `RUN_TURN_LIMIT`；无论超时、回合结束还是失败，均提取 `TurnObservation` 供上层沉淀交接。

> **行为变更说明**：自 `v0.11.3` 起生效的托管阶段固定 `max_turns=40` 与天问固定 `max_turns=20` 回合上限已移除（见 [ADR-0026](../../adr/0026-unattended-three-hard-lines.md)）。

Claude Code 使用 `--include-partial-messages` 输出消息用量。适配器按会话和父工具调用关联 `message_start`、`message_delta` 与 `message_stop`，按原生消息 ID 汇总累计快照。阶段结算对每个维度优先使用终态聚合值，其次使用能归属到具体消息的计数。未报告的费用保持未知。原生费用限额以 `BUDGET_EXCEEDED` 入账。

当运行超时、用完轮数或无进展探测流式触发停滞中断（`RUN_STALLED`）时，失败详情会列出最长的一段连续成功只读探测（至少三轮）及其持续时间（`elapsed_ms`）。探测覆盖根会话中单独执行且归一化后的工作区查询命令（兼容命令段换序、空段、尾随重定向及常见 Git 只读查询）、相同 `Grep`/`Glob` 或对已读取同一文件范围（含相对/绝对路径归一化与单文件只读 Shell 查看）的连续无新信息访问，并可在尚未产生编辑写入且连续无进展达到 12 轮时流式提前中断；持续读取不同新文件或运行测试/构建验证会立即重置连续无进展计数。诊断只包含类别、轮次与时间（不保存命令正文或会话原文），任务按已有 `work_turn_handoff` 与天问监督策略恢复。

claude 2.1.300 → 2.1.314 的实测漂移：

| 事实 | 记法 |
|---|---|
| prompt 必须**紧跟** `-p` | 放 argv 末位报 `Input must be provided either through stdin or as a prompt argument` |
| `--print` + `stream-json` 必须带 `--verbose` | 否则直接报错 |
| `--permission-mode dontAsk` 会**拒绝** Edit | headless 无人可问 → `auto` 映射到 `acceptEdits` |
| `Write` 在 2.1.314 里**存在且可用** | 2.1.300 曾实测 `--tools Write` 得到空工具列表；那是**该版本 / 该环境**的现象，不是稳定结论。2.1.314 的 `system.init.tools` 含 `Write`，`--tools Bash,Edit,Read,Write` 下 Write 新建文件成功。旧笔记「Write 已不存在」作废，不再作为映射依据 |
| 2.1.314 的清单里**没有** `Grep` / `Glob` / `Agent` | 不要按名字假定只读工具存在；见 §3.1 |

改 Adapter 时先核 `claude --help` 与一次真实 `system.init.tools`，不要照抄 research 或旧任务的版本快照。

### 3.1 工具清单（toolInventory）与别名

2026-11-10 在 claude 2.1.314 实测到的 `system.init.tools`：

```
Task,Bash,CronCreate,CronDelete,CronList,DesignSync,Edit,EnterWorktree,ExitWorktree,
ListAgents,LSP,Monitor,NotebookEdit,PushNotification,Read,ReportFindings,ScheduleWakeup,
SendMessage,Skill,TaskStop,ToolSearch,WebFetch,WebSearch,Workflow,Write
```

| 传入值 | argv 实际值 | 说明 |
|---|---|---|
| `read` / `write` / `edit` / `bash` | `Read` / `Write` / `Edit` / `Bash` | Keel 内部名 |
| `Read` / `Edit` / `Write` / `Bash` / `Task` 等原生名 | 原样 | 必须出现在清单里，否则拒绝 |
| `grep` / `find` / `ls` | `2.1.337` 清单原样使用原生 `Grep` / `Glob`（`ls` 通过 `['LS', 'Glob']` 映射到 `Glob`）；若运行环境使用旧版 `2.1.314` 清单则默认拒绝或经显式 `allowShellFallback` 回退 `Bash` | 优先使用原生只读检索工具，不静默下发 shell |
| `delegate` | `Task`；清单有 `Agent` 时 `Agent` | 两者都没有 → 拒绝 |

- 清单由构造参数 `toolInventory` 给出，缺省为 `CLAUDE_TOOL_INVENTORY_2_1_337`（同时保留 `CLAUDE_TOOL_INVENTORY_2_1_314` 兼容旧版固定运行时）。
  未来 harness 用 `Task` 还是 `Agent` 由这个参数显式选择，不靠猜。
- 任意未知值、或清单里不存在的原生名，在 `startRun` **之前**返回
  `CAPABILITY_UNSUPPORTED`：不 spawn、不传 CLI、不静默变空清单。
- 去重按解析后的真实名做，保留首次出现顺序（`['read','Read']` → `Read`）。
- `buildClaudeArgv` 保持 `string[]` 返回；已解析的清单经 `opts.tools` 传入，
  适配器内不走抛异常路径。
- `allowShellFallback` 缺省 `false`。未来清单里出现原生 `Grep`/`Glob`/`LS` 时优先原生；
  当前 2.1.314 没有，只读 profile 会明确失败，不会悄悄拿到 Bash。

### 3.2 `--tools` 与 `--allowedTools` 不是一回事

| 参数 | 语义 |
|---|---|
| `--tools` | 本次可用的工具**全集**（精确清单）。始终传；空清单传 `--tools ''`（help：禁用全部工具） |
| `--allowedTools` | **预授权**（不弹权限请求），不是可用清单；不会把清单外的工具加进来 |

所以 `deny_unlisted` **必须两者同传**：只传 `--allowedTools` 是「自动授权已列工具」，
`--tools` 里的全集仍然存在，并不是白名单。

| mode | `--permission-mode` | `--tools` | `--allowedTools` |
|---|---|---|---|
| `manual` | `manual` | 清单 | 不传 —— headless 里需要审批的调用被拒绝，这是 manual 的诚实语义 |
| `accept_edits` | `acceptEdits` | 清单 | 仅当清单含 `Bash` 时传同清单（编辑由 mode 自动接受） |
| `auto` | `acceptEdits` | 清单 | 传同清单 —— headless 无人可问，不传就是「Bash 实际会被拒」而不是已授权 |
| `deny_unlisted` | `manual` | 清单 | 传同清单 |

`auto` 映射 `acceptEdits` 只解决 Edit 的自动接受（`dontAsk` 会拒绝 Edit）；
Bash 的自动执行必须靠同清单 `--allowedTools` 兑现，不能假定 mode 已经授权。

### 3.3 宿主直连配置保留（Claude Code / OMP / Pi / Codex）

按 `ADR-0021`，Keel 退役 OS 沙箱与 `--bare` / `--no-*` 剥离参数，不再截断用户在宿主的 skill、MCP、hook、rule、extension 与登录凭据：

- **Claude Code**：不再传 `--bare`，保留用户 `~/.claude/settings.json`、`mcpServers`、hooks 与 OAuth/API key；仍通过 `sanitizeHostExecutorEnv` 剥离父会话 `CLAUDE_CODE_*` 嵌套变量与 Keel 控制面秘密。
- **OMP**：保留用户 `~/.omp/` 下的扩展、skills 与 rules，仍保留 `--mode=json` 与工具白名单。
- **Pi 1.5.1**：`pi --print --mode json` 不再传 `--no-extensions`、`--no-skills`、`--no-prompt-templates`、`--no-context-files`、`--no-mcp`，仅保留 `--no-approve` 与用户扩展生态。
  - 若显式传入 `extensions` 与 `trustedTools`，`trustedTools` 才纳入 `describe().tool_inventory`；没有显式 `extensions` 时也可按策略使用用户已有扩展工具名，不强制要求由 Keel 自动注入 `-e`。
  - Pi 没有 `CAP-RESUME`，也不宣称原生结构化输出；能力级别为 `L0`。
  - 完成判定要求 `agent_settled` 且 `aborted=false`、末条 assistant `stopReason=stop`、没有未配对工具调用、没有未结束自动重试；只有 `agent_end` 不算完成。

### 3.5 Codex CLI（`codex-cli 0.173.0`）

`CodexAdapter` 走原生 headless 事件流：

- 新会话：`codex exec --json --skip-git-repo-check -C <workspace> [权限参数] [-m <model>] [-c model_reasoning_effort="<thinking>"] <prompt>`。
- 恢复会话（`opts.sessionRef`）：`codex exec resume --json --skip-git-repo-check [权限参数] [-m <model>] [-c model_reasoning_effort="<thinking>"] <session_ref> <prompt>`（`resume` 子命令不接受 `-C` 或 `-s`）。
- 权限映射：`allowed_tools` 为空时新会话使用 `-s read-only`；工具阶段使用 `--dangerously-bypass-approvals-and-sandbox`；`manual` 模式明确拒绝（`CAPABILITY_UNSUPPORTED`）。
- 进程 spawn 必须显式传 `stdio: ['ignore', 'pipe', 'pipe']`，否则 `codex exec` 会阻塞等待 stdin；`prompt` 统一加 `'任务上下文如下：\n\n'` 前缀，避免 `-` 开头被误解析为选项。
- 能力集：`CAP-HEADLESS`、`CAP-UNTRUSTED_WORKSPACE`、`CAP-RESUME`、`CAP-STREAM`、`CAP-PERMISSION`、`CAP-INTERRUPT`、`CAP-MODEL_OVERRIDE`（`L1`，无 `CAP-COST` 与 `CAP-STRUCTURED_OUTPUT`）；事件流 `item.type === 'error'` 在 `turn.started` 前仅作配置告警收集，不误判为失败。

## 契约 4：中断 / 失败也要上报**已见到**的 usage

`awaitResult` 的非 `SUCCEEDED` 分支（`TIMEOUT` / `CANCELLED`）**不是**「没花钱」：

| Adapter | 已经能拿到的用量 | 取法 |
|---|---|---|
| omp | 增量解析器里的 `turn_end` / `message_end` | `parser.end().usage`（与 SUCCEEDED 同口径） |
| claude | `assistant` 事件的 `message.usage` | 按 `message.id` 去重累加；有 `result` 时用 result 聚合值 |
| human | 无 token 概念 | 保持 `null` + `unavailable` |

硬编码全 `null` 的 abort 分支会让六次 `TIMEOUT` 的 tokens 全空，
C-002 对最烧钱的重试失明（issue #74）。从未上报时才允许 `null`；
**任何时候都不补 0**（`docs/08-cross-cutting.md` §3.1）。

<!-- 反例：把 omp abort 的 usage 改回硬编码 null → adapters.test.ts「中断前的 usage 入账」变红 -->

---

## 失败模式与测试锚点

| 失败模式 | 守它的测试 | 反例验证 |
|---|---|---|
| 宿主运行时变量泄漏给子进程 | `claude-code.test.ts` ·「spawn cwd … env 已剔除宿主运行时变量」+「sanitizeClaudeEnv」 | 去掉 `env:` → 红（`PROVIDER_MANAGED_BY_HOST` 出现） |
| 多轮串 state | `claude-code.test.ts` ·「同 run_id 多轮 —— 不得串到上一轮」 | `find` 改回「命中第一个」→ 红（第 2 轮拿到「第一轮」） |
| 墙钟打到陈旧 state | 同上 ·「interrupt 打到**当前轮**的进程」 | 同上 → `killSpy` 命中的是 `procs[0]` 的 pid → 红 |
| argv 与 CLI 版本不符 | `buildClaudeArgv` 各条（prompt 位置 / `--verbose` / 工具与权限映射） | 把 `write` 重新映射回 `Edit` →「Keel 工具名映射…」红 |
| 未知工具被静默传到 CLI 后丢失 | 「未知值在 startRun 前拒绝」+「原生名不在清单里也拒绝」 | 去掉 `startRun` 的 `resolveClaudeTools` → `spawn` 被调用 → 红 |
| `deny_unlisted` 只靠 `--allowedTools`（自动授权而非白名单） | 「deny_unlisted → `--tools` 精确清单 + `--allowedTools` 同清单」+「`--allowedTools` 不会把清单外工具带进来」 | 改回只 push `--allowedTools` → 无 `--tools` → 红 |
| `auto` 实际只是 prompt，Bash 未预授权 | 「auto 用同清单 `--allowedTools` 预授权」 | 删掉 `auto` 分支 → 无 `--allowedTools` → 红 |
| `grep` / `find` / `ls` 被当成只读工具 | 「grep / find / ls 默认拒绝，必须显式允许 Bash 回退」+ 清单缺 Bash 时拒绝 | 默认改回 Bash → 只读用例拿到 shell → 红 |
| `Task` / `Agent` 由版本猜测 | 「delegate 按清单选 Task 或 Agent」+「构造参数 toolInventory 选择」 | 写死 `Task` → `Agent` 清单用例红 |
| `Write` 能力被旧结论掩盖 | 单测「Write 在当前清单里是真实工具」；真实集成在 `KEEL_REQUIRE_CLAUDE=1` 下用 `--tools Write` 新建文件并断言内容 | 改回映射 `Edit` → 单测红；真机下文件不会出现 |

**env 隔离必须用注入的 `spawnFn` 断言 `opts.env`**，不要起真进程：
断言对象是「子进程实际收到什么」，不是「我以为传了什么」。

## 托管阶段的模型调用观测（#626）

观察的是 **CLI 实际交付的原生输出流**，不是模型厂商的 HTTP 连接。OMP、Pi 和 Claude Code 的根调用分开记录流开始、首个 / 最近非空输出分片、实际分片数和原生累计输出 token 数。原生未上报的计数、HTTP 请求发出时间一律为未知；思考、文本、工具参数原文不入事件表。进程存活、空帧、子 agent 的流和重复的用量通知都不是根模型输出。没有这些协议的 harness（例如仅传递轮次与 item 事件的 Codex）沿用原业务进展 / 租约保障，不猜测提供方挂死。

execute、独立 verify（含双 verifier）、并行 review 采用同一入口。每个执行、调用和控制代次独立；常规分片最多每 10 秒落库一次，首输出与调用边界马上记录。控制面按仓库 × 阶段 × harness × 原生协议 / 已报 provider × 已报模型从事件主键逆序的最近 8,192 条记录中取最多 256 个有明确正常结束原因的完整样本：首输出延迟和每个调用内的最大输出间隔分别计算，窗口繁忙或低频模型可能没有足量数据，不向更早的历史扩扫。各自至少 100 个有效样本后采用 P99 × 3、最短 3 分钟的静默复核期限。样本不足、不透明、历史读失败或归属不明，不缩短原任务无进展期限（默认 30 分钟）。90 分钟只是合法长生成的例子，不是静默阈值。

观察到持续输出便刷新当前调用；已超过校准期限也须复核当前租约、阶段和本次调用，才撤回该次执行并交现有有界重试策略。静默是资源回收策略，不是网络或提供方故障证明。列表、详情使用控制面的任务结论；调用摘要写明观测与兜底，浏览器打开或离开的时间不影响结论。

采集写入有队列上限（每个执行最多 12 条待写），过旧数据直接丢弃。遥测 SQL 有 1 秒上限，模型历史读取和阶段结束时排空队列各最多等待 1.5 秒；不可观测时退回原保障，不用迟到的数据续命。
