# jstack 单 ticket 工程包与阶段执行器

> 范围：JT-02C / JT-04。Keel 消费 jstack 导出的固定 ticket 包，按
> `execute → verify → review → land` 执行；阶段执行器本身不 push、不创建 PR。
> 已实现的 action gateway / check gateway 分别负责受控 push、PR 与准确 SHA 的
> `pr_ready`，见 [action-gateway.md](./action-gateway.md)。
> 多 ticket 路线由 [workflow-routing.md](./workflow-routing.md) 定义。

## 1. 固定包

默认由 Keel 内置 `config/default-route-package.json`（`advisory` + `pr_ready`）派生，也可由任意兼容 `protocol_version 2.x` 的外部路线包 JSON（含历史 JStack `3.x` `managed-export --protocol-version 2.0` 导出包或自定义 `2.x` 包）覆盖。包包含：

- `ticket`：稳定 ticket id、标题与可选正文（`description`，1..20000 字符）；
- `route`：`XS`/`S`/`M`/`L`/`XL` 与固定四阶段；route 图中的 managed 节点在 `strict` 模式下只取
  `XS`/`S`/`M`，整体 L/XL 由工作流拆成多个节点；
- `stages`：每个阶段的 provider 引用、`provider_path`、门禁、`tool_profile`（与 `tool_policy.stages` 一一对应，须满足控制面权限天花板）、完整 provider 指令与阶段内容摘要；
- `instructions`：route、阶段表，以及 `must_stop` 全文；
- `tool_policy`（必需，`harnesses` 可省略或为空）：控制面强制校验阶段与只读角色能力天花板（同时覆盖 `capabilities` 与 `optional_capabilities`），且已知内置 Harness（`opencode` / `omp` / `pi` / `claude-code` / `codex`）始终使用 Keel `BUILTIN_HARNESS_TOOL_MAPPINGS`；
- `must_stop`（必需）：动作表（允许 `actions` 为空数组；控制面额外内置不可削弱的 `sudo` / `rm-rf` / `force-push` 基线）、hook 名与全文摘要；
- `obligations`（必需）：声明 `author_turn`、`independent_gates` 和 `delivery_settlement`。`verify` 门禁必须完整声明 `XS`/`S`/`M`/`L`/`XL` 的 `required_reports_by_size`，且每档不得低于控制面下界（`1/1/1/2/2`，只允许调高）；
- `completion_target`：`branch_ready`、`pr_ready` 或 `merged`；后两者必须继续经过受控网关；
- `protocol_version`：匹配 `^2\.\d+$`（`execution_model="autonomous_cycle"`，非 `2.x` 包直接拒绝）；`source_commit` 与可选 `source_version` 仅作审计元数据记录；
- `sources`：所有固定来源的路径、SHA256 与字节数（路径无重复且覆盖 `instructions.route`、`stages` 及各阶段 `provider_path` 摘要，不硬编码 JStack 内部目录结构）；
- `content_digest`：对整个包（排除该字段本身）做 canonical JSON SHA256。

jstack 阶段表的 `Tier` 列不由 Keel 消费，语义见 jstack 的 `stages.md`。验证阶段检查本地 shell 能力时读取 `tool_policy.profiles[stage.tool_profile].capabilities` 是否包含 `bash`。

jstack 交互式 XS/S 默认路线没有 review；managed 写路径强制加入只读独立 review 安全门：上下文裁剪掉前序阶段的作者自报 `summary`/`error`，完成时向 `evidence.review_gate` 写入 `independent_context_id`、`reviewer_harness`、`author_harness`、`heterogeneous`、`reviewed_commit`、`diff_digest` 与零开放发现校验。
包和文档都明确这是 managed launcher 的安全覆盖，不声称与交互式 route 完全相同。

Keel 在绑定时读取一次包并保存到 `managed_package`；运行期只按
`managed_ticket_task.package_digest` 读取数据库中的固定 body，不读取 jstack 工作区。
后续导出新包不会改变已绑定任务。

## 2. 绑定与工作树

`createManagedTicketTask` 校验：

- 包 schema、阶段顺序、阶段/provider/tool profile 交叉引用、所有内容摘要；
- workspace 是真实路径、非符号链接、私有 git 顶层；`.git` 不外置，不共享
  commondir、alternates、符号链接或硬链接，旧 linked worktree 保留并拒绝绑定/执行；
- 复用 JT-02A 的 `inspectWorkspaceIsolation` 检查受保护路径与共享临时目录边界；
- worktree 干净；
- baseline commit 存在且精确等于绑定时的 HEAD。

任务永久保存 `package_digest`、`baseline_commit`、`worktree_path`、ticket id/title
与 `completion_target`；完整 ticket 正文随固定包保存在 `managed_package`。
数据库触发器禁止任务绑定字段被改写。

route 工作流还会把节点 `scope_paths` 与 `acceptance` 保存到
`managed_workflow_node`，并在阶段上下文里提供；ticket 任务本身的固定包摘要不变。

## 3. 阶段状态机

`managed_ticket_task.status`：

| 状态 | 含义 |
|---|---|
| `READY` | 可认领；按 `current_stage` 执行 |
| `RUNNING` | 已有 lease，worker 正在执行 |
| `WAITING_HUMAN` | 已生成 `DecisionRequest`，等待本机操作员 |
| `WAITING_GATEWAY` | `pr_ready` 的 land 已登记 action intent / outbox，等待受控 gateway |
| `PAUSED` | 缺包、协议不兼容、tool profile 缺失、工作树漂移、门禁失败、人工暂停或授权撤销 |
| `PR_OPENED` | gateway 已推送并创建/复用 PR，`handoff` 保存 PR 信息 |
| `CHECKING` | check gateway 正在按准确 PR head SHA 观测 required checks |
| `PR_READY` | PR 准确 head 的全部 required checks 显式成功，证据已持久化 |
| `PR_CHECKS_FAILED` | check 缺失/失败/超时，或 PR/worktree/permit/policy 证据不一致 |
| `MERGING` | `completion_target=merged` 通过独立 `review_gate` 且未命中红线，已入队受控 `merge_pr` 动作 |
| `MERGED` | 受控 `merge_pr` 网关已完成远端合并并记录 `handoff.merge_gate` |
| `DONE` | `branch_ready` 已写 branch/commit handoff；或 `merged` 经 `archiveNode` 核验后完成归档 |
| `FAILED` | 尝试预算耗尽等不可继续状态 |
| `CANCELLED` | 人工取消或决策明确选择停止；终态不可恢复 |

每次认领插入一条 `managed_ticket_stage`，保存 stage、attempt、package digest、
baseline、输入 commit、输入摘要、输出摘要、证据摘要、结构化 result/evidence 与 usage。
已结束的阶段行不可改写。 如果恢复的是已接纳提交的同头重入，
只有现行包、精确工作树和原执行证据仍吻合且没有新需求或返工时，现有恢复入口才把原提交送回验证。
它不补造 execute 提交，不沿用旧验证或评审。

managed 阶段、天问与路线规划的墙钟上限缺省为 15 分钟。`plan` / `execute` / `verify` /
`review` / `land` / `tianwen` 的上限均可在模型 profile 的阶段条目里用 `timeout_s` 调整
（60 到 14400 秒，见 [model-routing.md](./model-routing.md)）；只读调查走自己的 90 秒路径。
超时报告使用本次实际传入的阶段上限；执行器报告超时不等于已确认模型或供应商故障。
所有阶段（含天问）不再强加固定回合数上限（仅以墙钟作单次运行切片边界）；`execute` 阶段上下文直接注入控制面已核实的工作树根目录、当前分支名、HEAD 与干净状态，引导模型跳过首轮冗余目录探测并在读取后直接转入编辑。运行中若出现连续无进展只读探测（尚未编辑且连续 12 轮工作区确认或重复同一读取），适配器流式触发 `RUN_STALLED` 提前收束；超时或停滞后将工作轮次状态（含 `repeated_probe` 类别、轮次与耗时）写入 `work_turn_handoff`，同控制代次下同错误连续 2 次无新提交时标记 `repeated_failure` 优先交天问换策略，并在 `CAP-RESUME` 且工作区/指令版本未漂移时安全复用原生会话（无重复探测停滞前提下，单次平滑回退重建）。交给 Harness 的 `limits.wall_clock_s` 与本进程强制中断的计时器是同一个数。超时会调用 Harness 的 `interrupt(..., 'timeout')`，最多等待 5 秒收敛并保留已上报 usage，然后才清理执行环境。

ticket 与 workflow 的租约由 worker 的最长单次运行派生：
`max(各阶段上限, 天问的缺省上限) + 5 秒清理等待 + 60 秒余量`，缺省即 965 秒。租约必须
比运行本身活得久，否则超时处理恰好撞上租约失效而无法记录失败。workflow 认领时还
不知道本次会内联执行规划还是哪个 ticket 阶段，所以两种租约都按最长的那个上限取值，
不按阶段区分。代价是调大任一阶段的上限后，进程硬崩溃留下的 `RUNNING` 也要等同样
更久才会被重新认领。租约失效时，失败或暂停的落库返回 `CONFLICT`，
不能输出一个数据库中并不存在的 `READY` 或 `PAUSED`。

`execute` 是真实现场中唯一允许留下合法 WIP 的阶段。只有同时满足以下条件，Keel
才允许下一轮使用这份脏工作区继续：

- 最近一条 `execute` stage 记录是 `FAILED` / `RUN_TIMEOUT` 或 `FAILED` / `owner lease expired`（worker 崩溃或被杀死导致 lease 过期回收后，同样保留在节点 scope 内的已提交/WIP 工作现场）；
- 从该失败（锚定在 `ManagedTicketAttemptStarted` 与随后的 `ManagedTicketLeaseExpired` / 阶段失败）到本次认领之间没有进入另一阶段，只有 `ManagedTicketLeaseExpired`、pause/resume、attempt 记录、同决议授权的 `ManagedTicketDecisionOverridden`，以及不进入其他阶段且不改写 Git 的纯控制面审计事件（`ManagedSupervisorDeterministicRecovery`、`ManagedSupervisor*` 诊断与故障切换记录、`ManagedTicketTianwen*`、`ManagedSpecSupplementRecorded` 等）；pause/resume 不改写 Git，WIP 是否可续跑完全由下一条对 HEAD 和路径的独立校验决定；
- ticket 已绑定 workflow node，HEAD 等于 baseline/input commit，或是该 commit 的后代；
  worktree 仍通过路径与隔离检查；
- 从合法输入到当前工作树的全部已提交 / tracked / untracked 改动都在节点
  `scope_paths` 内。

续跑与 stage 启动在同一事务中写入 `ManagedTicketTimeoutRecovery`，记录保留路径、
attempt、恢复前后的 HEAD、`worktreeState` 与 `dirtyDigest`；上下文明确要求模型基于
恢复点继续而不是丢弃。即使超时发生在 agent 已提交但 stage 尚未确认时，也仍会把该
commit 当作未确认输入，而不是误判为 drift。续跑不会绕过完成门禁：`execute` 结束时
工作树必须干净，输出必须等于 HEAD 且为恢复输入的后代。恢复前已经干净且有范围内
已提交改动时，执行器可以确认该恢复 commit 完成，无须制造新提交，随后仍走正式
verify；恢复前有 WIP 则不能丢弃 WIP 后重复确认旧 HEAD。普通脏工作区、没有 scope、非绑定
输入后代的 HEAD、超时后出现其他阶段事件以及 scope 外改动都 fail-closed。

`execute` 在已提交且干净的恢复点返回 `blocked`、提出 `kind=recovery` 决策后，
相应决议被接纳时可以续跑该恢复点。控制层核对当前 handoff 的决议 ID、revision
与摘要，必须精确对应这次 stage 发出的 DecisionRequest 和固定包。决定必须属于
当前控制代次；委托决定还会重新使用确定性接纳器核验原提案与当前项目决定、委托
策略和有效期，撤销、替代或新增的限制规则都会阻止恢复。当前 HEAD、
分支、diff、baseline 必须与暂停时控制层记录的 Git evidence 完全相同，原始
result/evidence 摘要仍有效，全部改动仍在节点 scope 内。决定后的 WIP、新提交、
分支变更、其他种类的决定或 scope 外改动均拒绝恢复。续跑写入独立的
`ManagedTicketDecisionRecovery`，不把原 `MUST_STOP` 或 `FAILED` 改成成功，也不
复用其检查作为正式验证。执行器可确认完整恢复 commit，随后仍走 verify/review。
恢复后发生 `HARNESS_UNAVAILABLE` 或 `PROTOCOL_ERROR` 而未改变现场时，可在再次
核对相同授权、原恢复点和 scope 后重试，保留每次失败行。pause/resume 后的旧决定
不再适用；缺少控制代次的历史 handoff 也不能隐式授权恢复，需正常人工覆盖新决议。
恢复续跑再次 `RUN_TIMEOUT` 时，先核验原恢复证据、当前授权与分支，要求当前 HEAD
仍包含已批准提交，再交由上述超时恢复校验 WIP 和 scope；即使回退后的 HEAD 恰好
等于 baseline，也不能跳过这道检查。

同一 `blocked` / `kind=recovery` 结果若包含 `requested_action`，控制层保留
`UNAUTHORIZED_ACTION` 与仅人工可继续的请求。只有该请求精确版本的
`human_confirmed` 决议选择“批准本次继续（仅一次）”，才可在上述全部现场校验后
恢复 execute；委托决定不能启用此路径，`MUST_STOP` 也不纳入普通恢复。
这次批准只允许启动一次 execute，失败后不能因 Harness 错误或超时隐式重试，
必须重新确认。若批准后的 execute 再次超时，操作员须覆盖同一请求并生成新的
`human_confirmed` revision；控制层以该 revision 的覆盖事件序号晚于最新失败事件
作为重新授权依据，并只把精确绑定当前 handoff、resolution、context digest 与控制代次
的 `ManagedTicketDecisionOverridden` 纳入超时恢复事件。旧批准事件早于后续失败时仍
fail closed。恢复本身不执行请求动作、不增加工具权限。阶段上下文同步下发持久决议的
`rationale`，使人工覆盖的具体理由与限制不会只留在台账中；它不替代固定包、
scope、权限和阶段门禁。恢复阶段的 input digest 与事件还绑定精确的 request
revision、resolution id 与 context digest；即使恢复点没有 Git 改动，也必须先通过
同一控制代次、请求有效期与授权重检。无改动恢复还要求实时工作树干净、HEAD 精确
等于原输入且索引没有隐藏改动；批准后出现的同分支后代或 WIP 都按现场漂移拒绝。

结构化阶段结果通过 schema 校验后，先保留 result 与实际 git/检查 evidence，再做
阶段门禁。验证失败时仍可回查命令、退出码和输出摘要。失败行可携带 result 和 evidence
摘要用于恢复决策；verify 检查未通过时记为 `REWORK`，不提供 workflow 完成证据。
只有成功或复用的阶段才提供 workflow 完成证据。

阶段结果可额外携带可选 `claim`：执行者用一句话说明本阶段做了什么、为什么这样做、
给下一阶段留了什么。`claim` 只承载执行者独有的意图，不写“通过/失败/完成”、检查或
finding 数量、SHA、路径、文件清单、push/PR 状态或下一步由谁执行；这些结果由 Control
从结构化结果与门禁生成，供控制台投影成阶段收据。`claim` 不替代 `summary`：PR 正文、
阻塞升级与证据回查继续使用 `summary`。历史结果不重写；缺失 `claim` 时由前端按阶段
状态确定性回退，不能显示空白或把技术长文塞进一行摘要。

verify 的 `checks` 每项都是硬门禁，只包含当前阶段必需的验收检查，失败不能省略。
探索性环境诊断放在 `summary`；安全负例必须由断言预期拒绝的脚本给出真实成功结果，
不能把预期失败命令的非零退出码直接标成成功。

## 4. 阶段门禁

| 阶段 | 门禁 |
|---|---|
| `execute` | 输出等于 HEAD 且为输入后代，工作树干净。通常必须产生新 commit。已提交的完整恢复点，以及 verify 失败后经决议接纳的恢复决定，允许重新确认 |
| `verify` | 已注册的项目验证契约必须覆盖全部改动路径。Keel 执行所有适用的本地检查，并将适用的远端名称交给 PR 网关。无契约时沿用固定阶段的检查产物，仍要求至少一条 check。每条 check 都有 command、exit code、passed、输出摘要和摘录；`output_digest` 由 Keel 根据摘录重算。两条路径都核对 HEAD 和分支，保留失败检查证据，并按下述预算返工或暂停 |
| `review` | `reviewed_commit` 必须等于当前 HEAD；`diff_digest` 必须等于 Keel 重新计算的 baseline..HEAD diff；open finding 只能进入 rework |
| `land` | `land.commit` 必须等于当前 HEAD；branch 必须是 `ai/*` 且不等于 base；只登记 `push_and_pr` intent/outbox，不执行 push/PR |

本地分支头发生漂移时，Keel 先用已记录的同步基线判断合并来源。遇到来源尚未确认的合并，Keel 从注册仓库读取当前目标分支，在临时 Git 库中重算提交范围和机械合并证明。票分支独有的提交仍须逐个通过来源、范围及受保护路径检查。取证失败会返回错误，保留工作区供重试。

review 的 diff 摘要由 Control 运行 `git diff --binary baseline..HEAD` 计算；模型自报的
旧 SHA、旧 diff 或旧 verify 证据都会被拒绝。review 提出 open finding 时任务回到
`execute`，保留 findings 作为下一轮上下文。当仓库在工作流创建快照中开启了
`elevated_review = 'on'` 且最新改动（含改名前后路径）命中 `elevated_paths`、同时未命中更高优先级红线时，Keel 在普通 `review` 0 findings 之后按 `elevated_review_passes`（1..5）使用 `elevated_review_profile` 独立上下文执行加审并将 `elevated_review_gate` 写入 `evidence`；加审发现问题则带 findings 回 `execute` 返工，加审模型不可用或失败时记录 `handoff.elevated_review_unavailable` 并放行至 `land` 开 PR 跑 CI，由 `merge_pr` 门禁降级为 `PR_READY + WAITING_HUMAN`。

verify 检查未通过时仍输出 `completed` 并保留失败项与退出码。Keel 要求工作区干净，
HEAD 和分支与输入相同，自报的 `worktree_head` 也须一致。失败记录携带 result 与 evidence
摘要供恢复决策，但不作为成功阶段或可复用证明；缺少检查证据或绑定过期时直接暂停。

未配置项目验证契约、走独立 `verify` 时，独立模型报告数量由固定包的
`required_reports_by_size` 决定（控制面下界 `XS`/`S`/`M` 一份，`L`/`XL` 两份，允许外部包调高）。
受信包声明 `allow_deterministic_project_contract`、且管理员绑定了项目验证契约时，
由控制面在精确候选上隔离执行全部适用命令一次，生成一份机器验证证据；
不把相同命令复制成多份独立报告。契约内明确配置的多条命令（包括多环境或重复检查）
仍全部执行。检查之间核对 HEAD 和受 Git 跟踪的内容，允许普通未跟踪构建产物。
本地证据只在同一 Keel 运行进程和当前检查环境内复用；环境改变、进程更换或旧证据缺字段时，
原候选重新检查。不记录环境原文，不以宿主指纹代替上游依赖锁。
独立 `review` 与必需远端 CI 不受影响；已确认代码检查失败时，可以撤回尚未完成的同候选审查，
但已返回的审查可以一起反馈返工。外部撤回与命令超过原墙钟期限分别记录。

每次独立 QA 派发由 Keel 分配独立的临时只读工作树克隆、run 与 context ID（`evidence.reports` 记录各份报告的 `context_id`、`execution_id` 与 `output_digest`），共用阶段墙钟预算，使用同一候选及项目约束，且 QA 上下文省略作者阶段的自报摘要和错误。多份报告合并时任一报告不通过即阻断交付，且负面 `unsatisfied` `obligation_verifications` 结论不被另一份正面报告覆盖；全部报告通过且工作树分支与候选提交一致时，`verify` 才能推进。候选变更后重新派发。

- [`selectRecovery`](../../../src/control/recovery-policy.ts) 根据结构化失败、目标绑定、
  历史、各类别剩余额度和定向授权选择恢复动作。阶段记录保留失败检查、动作和指纹。
  隔离执行器报告的命令、退出码和摘录说明检查未通过。原因必须另有依据。
- 首次原因未明的 check 失败写入 `FAILED/VERIFICATION_FAILED`。成功的 `execute` 证据须
  匹配同一提交、包、分支和 diff。符合条件时，任务保持在 `verify` 并实跑一次完整检查，
  保留原 execute 证据。重验必须包含原失败检查的命令和结果，缺少时暂停为
  `VERIFICATION_EVIDENCE_MISSING`。重验通过只说明这次检查已恢复。
- 重验仍失败且仍有代码返工额度与尝试预算时，Keel 免人工审批自动将该 verify 阶段标为
  `REWORK`（保留结构化失败与恢复证据），在持有原租约的事务中登记
  `ManagedTicketReworkRequested`（`reason='reverify_failed_auto_rework'`）并将
  ticket 直接转回 `execute`（不生成 `ticket.verify.targeted-rework` 人工决策请求）。
  若代码返工额度耗尽则暂停为 `REWORK_LIMIT`；历史已存在的 `MUST_STOP` 定向返工决定
  仍保留原有复核恢复路径。
- 需要基线对照或确认为非代码环境因素时，execute 仍可输出 `status=blocked` 与
  `decision.kind=recovery` 申请环境恢复决定；缺少独立证据时，任务按约定暂停等待人工。
- verify 自动返工与定向返工均绑定同一恢复门禁，只允许带有实际代码改动的提交继续；
  确认原提交或空提交会停在 `STAGE_GATE_FAILED`。接纳真实修复时计一轮代码返工，
  随后在新提交上运行 verify。`conservative` 模式下 `rework_count` 与 review 共用三轮上限；
  `high_autonomy` 模式下按 `diff_digest` 变化与归一化故障签名（及 review 未见过 finding）判定实质进展并核对根工作流所有者硬预算，有新进展且未回滚到已失败快照时可跨过 3 轮上限继续（含独立 `verify` 与 `commit_policy`），同故障无进展或 `diff_digest` 震荡立即停止（`REWORK_LIMIT`），且同一提交与同一检查点的连续坏回执不重复自动恢复。
- `high_autonomy` 下若本地线性提交仅存在可确定规范化的作者身份、空白/全角冒号/大小写或单一可判定 `scope` 标题格式问题，`validateExecuteStageResult` / `verifyWorktreeCommitProvenance` 会通过 `tryAutoNormalizeBranchCommitsMetadata` 保持精确文件树摘要重放提交并记录 `ManagedTicketCommitMetadataNormalized`，随后把 `output_commit` 与下游 `verify`/`review`/`land`/PR 证据精确重绑到新 SHA（若规则相互矛盾或无法唯一确定则诚实失败，不伪造通过）；当 `review` 改动文件超过 20 个时，评审上下文额外生成覆盖 100% 文件的分片清单 `review_diff_segments` 以免大 diff 截断漏审。
- 暂时的 verify 执行基础设施故障只重试一次原阶段。权限和协议错误直接暂停。重验、
  基础设施重试和定向返工从不可变阶段记录和事件读取额度。重启、`resume`、过期租约
  和重复审批保留已用额度。
- 远端 PR required checks 明确失败（`PR_CHECKS_FAILED` 且 `failure_kind='CHECK_RED'`）时：
  - 进入返工前先实时复核同一提交远端检查：若已在外部转绿且无冲突则直接结算 `READY`、恢复同提交证据并推进至 `PR_READY (current_stage='land')`；若仍在运行则回到 `CHECKING`；
  - 若尚未消费单次重观测额度且失败特征命中偶发基础设施故障（`startup_failure` / `timed_out` / `cancelled` 或镜像拉取限流、网络超时、502-504、Runner 失联等），对首轮（`workflowRunAttempt === 1`）尝试调用 `rerunFailedCheckRun` 重跑失败工作流并带缓冲延迟进入 `MT-059` 自动重观测，仅真实代码/单测失败零延迟进入 `execute` 返工；
  - 自动进入 CI 返工时保留原 `head_sha` 的 `verify` / `review` / `land` 工作流证据，仅在 `execute` 真正产出新提交（`HEAD !== input_commit`）或人工显式选择代码返工时作废旧提交证据；`execute` 认领前及同提交无改动 `blocked` / `completed` 时若探测到远端同提交已转绿或正在重跑，零 LLM 直接收敛至 `PR_READY` 或 `CHECKING`，而干净同提交 CI 返工期间的 `blocked` 请求统一归一化为 `ci_check_reobservation`（标准 `reobserve_checks` / `rework_execute` / `stop_and_wait` 选项，支持项目决定升级与全通道原子兑现）；
  - 在 `conservative` 模式或显式传入 `ciReworkLimit` 时受 `MANAGED_TICKET_CI_REWORK_LIMIT`（默认 2 轮）约束；
  在 `high_autonomy` 且未显式覆盖上限时，按归一化 CI 故障签名、失败数量减少/集合缩小、未回滚 `diff_digest` 及根工作流所有者硬预算决定是否继续自动回流 `execute → verify → review → land`，基于新 `head_sha` 排队新一轮 `push_and_pr` 复用原 `ai/*` PR 进行 fast-forward 推送与新 `head_sha` check 观测，无进展/超预算/撤权时停在 `PAUSED`（保留诊断现场；`conservative` 升 `WAITING_HUMAN`）。
- `facts.verify_failure` 将失败事实交给同提交重验或定向返工。上下文最多带 8 条，
  每条命令保留开头 500 字符，摘录保留末尾 4000 字符，按转义后长度计数并先脱敏。
  阶段记录保留原始失败证据。

升级前已经进入 `execute` 的 verify `REWORK` 记录继续使用原恢复门禁。历史中已计费
的返工在接纳真实修复时沿用原计数，经已绑定决议确认原提交时扣回一轮。继续验证时
保留原有预算限制。

被 workflow 节点绑定的 ticket 还会在 execute 后检查 `baseline..HEAD` 的实际改动文件：
每个路径必须落在节点 `scope_paths` 内，否则阶段失败为 `SCOPE_VIOLATION`。
当阶段发起 `scope_paths` 扩圈类决策请求时：控制面先在外层 `workflow.scope_paths` 内核验目标相对路径；若可扩圈，生成绑定具体路径的批准选项，在 `answerManagedTicketDecision` / `overrideManagedTicketDecision` 同一事务内调用 `expandManagedTicketScopeInTx` 落盘 `ManagedTicketScopeExpanded` / `ManagedWorkflowNodeScopeExpanded` 事件后再恢复派发；若超出外层 `workflow.scope_paths` 或缺少可校验相对路径，禁止提供直接扩圈选项，转为引导调整仓库/工作流范围后重派（校验失败时原子回滚，不置回 `READY`）。

检查分工由 `autonomous_cycle` 阶段指令给出，只取决于阶段名，与仓库无关：

- `execute` 在单个连贯工作轮内自主完成调查、最小实现、按需运行受改动模块/契约的定向或本地检查、失败自修与干净提交。
- 独立 `verify` 与只读 `review` 随后在隔离上下文中并发复核同一提交；项目声明 `check:isolated` 时 `verify` 优先使用它，随后由确定性零 LLM `land` 结算交付。
- 任何阶段的检查都不能连接宿主开发库或测试库。

仓库规则、阶段模板与固定指令的边界：固定阶段指令明确规定 `execute` 与独立 `verify || review` 的分工，并由 `verify` 对同一提交的每条 check 保持硬门禁；`execute` 完成后无需等待人工，若 `verify` 或 `review` 发现问题则按上述规则自动回流 `execute` 返工并带上失败输出。

### 项目验证绑定

- 管理员通过 `register-repo --verification-contract` 注册检查 ID、本地 argv、远端
  检查名称和可选的仓库相对路径。仓库规则、CI 配置、脚本和 PR 文本可以提供检查
  候选。只有管理员注册可以把候选变成项目必要检查。JSON 格式、重复 ID、重复远端
  名称和非法路径在注册时报告。
- Keel 从绑定的 Git 基线读取已提交的 `AGENTS.md`。父目录规则适用于子目录，
  同一事项以更深目录的规则为准。规则以带路径、Git SHA 和摘要的 artifact 进入
  上下文。固定阶段指令、工具策略及管理员检查配置优先于仓库规则。
- managed ticket 包摘要包含规则和验证绑定。workflow 在创建时固定注册配置与规则
  基线，可在节点开工前通过 `--replan` 重新绑定。旧任务继续使用已有绑定。
- 配置生效时，Keel 以实际提交改动路径选择检查。在独立的只读检出中执行本地
  argv，并记录检查 ID、退出码、脱敏摘录与摘要。摘录标记为不可信数据。review
  和 land 核对当前提交、固定包与必要检查覆盖。只有模型自述、旧 SHA、旧包或
  缺检查的结果都无法通过。
- 适用的远端必要检查要求 `pr_ready`。PR 网关把项目所需名称与已有策略名称合并，
  对准确 PR head 验证成功。远端检查无法被文件内容或模型结果代替。
- legacy-v01 在 `develop` 绑定规则和检查，在 `qa` 执行本地检查，在 `review`
  核对 QA 证明，并在真实 PR 观察中核对当前 head 和远端检查。无契约仓库继续按
  既有阶段证据运行。已配置仓库的旧 legacy 任务如缺少绑定，需要回到 `develop`。

注册命令与混合栈示例见[项目验证接入](../guides/project-verification.md)。

## 5. 工具与隔离

阶段工具来自固定包的 `tool_policy`：

- `execute → developer`
- `verify → verifier`
- `review → reviewer`
- `land → releaser`

Keel 用当前 harness 的 `tool_inventory` 解析原生工具，只把解析结果放进
`permissions.allowed_tools`，模式固定 `deny_unlisted`。规划和 ticket 阶段缺少原生
搜索工具时，仅使用固定包声明且由该阶段另一项必需能力已授予的回退工具，并记录降级。
profile、harness 映射或仍无法满足的必需能力缺失时，任务进入 `PAUSED`。

工作区复用节点私有 Git 克隆与 `inspectWorkspaceIsolation` 路径边界（`src/shared/private-git.ts`）；
依据 [ADR-0021](../../adr/0021-host-harness-execution-and-codex.md)，OS 沙箱已退役，执行器在
宿主用户环境下运行，并通过 `sanitizeHostExecutorEnv` 剥离数据库/控制面/GitHub 凭据与
父会话嵌套变量。GitHub 写凭据不进入执行器。

## 6. must-stop、未授权动作与天问决策

任一阶段输出 `status=must_stop`、`status=blocked` 或 `requested_action` 时，阶段行
标记 `MUST_STOP`，并在一个 `keel_control` 事务中创建统一
`managed_decision_request`，绑定 `managed_ticket_task_id`、package digest、attempt
与 input digest。

受管执行不识别“Keel 自身仓库”。不得用 repo id、仓库名、remote URL 或本进程源码
路径判断宿主身份，也不得为 Keel 仓库设置特殊分支、权限、超时、验证或恢复路径。
Keel 仓库与其他项目一样，只按 repo 配置、固定工作流包、工作树状态、租约与
`control_generation`、Harness 能力契约推进。本机部署与重启属于 operator 运维动作，
不进入 managed ticket/workflow 的业务状态机。

决策身份是 `(id, revision)`；revision 只能在同一 id 内比较。新建请求必须精确回读
自身身份，天问领取、载入、落库及人工答复都要核对 ticket 的完整 pending 身份，
不能按 ticket 的历史 revision 排序猜测当前请求。

managed 模式的阶段记账由 Keel 维护；固定 provider 包中的源路径不构成执行环境路径
契约，不再要求执行器调用来源工作区的 `stage.sh`。阶段进展通过 adapter hook 交回
控制面，每十秒最多记录一次 `ManagedTicketProgress`，只保存阶段、事件种类与时间，
不保存模型文本、进程号或凭据；该遥测不作为完成证据。

- `must_stop` 或 `requested_action`：任务进入 `WAITING_HUMAN`，选项固定为
  “停止并等待人工处理（推荐）”与“批准本次继续（仅一次）”。请求与普通决策一样
  先进入天问；天问只有在精确委托范围内才能代批，否则返回 `owner_required` 并等待
  本机操作员。
- `blocked` 且带 `decision`：保留模型提出的选项，追加一个“停止并等待人工处理”
  选项；请求初始为 `PROCESSING`。worker 用默认 Harness 和天问的模型路由运行天问，
  产出 `TianwenProposal` 并交给确定性接纳器。只有 E3 项目决定或 E1 可逆委托默认
  支撑的 `delegated` 才把任务放回 `READY`；`owner_required`、`denied`、模型超时或
  协议错误都会升级为 `WAITING_HUMAN`，不会自动继续。

本机操作员可用 `managed ticket-answer <request-id> --revision N --option ...` 答复。
如果该 revision 已有 `owner_required` 等决议，store 会创建 `revision + 1`、把旧
revision 标为 `SUPERSEDED`，再写入 `human_confirmed` 决议。选项优先消费受信任请求选项上的 `control_effect`（`stop_and_wait` 一律转 `CANCELLED`；must-stop 仅在 `approve_once` 时回到 `READY`），仅旧记录缺少该字段时退回保守文案语义；无法识别时 fail closed，不会因为选项 ID 恰好是 `option-2` 就放行。人工
覆盖用 `managed ticket-override`，先阻断未开始动作再写新 revision。人工决议与天问
提案都写入现有 `managed_decision_resolution` 台账。

## 7. 人工控制

`managed ticket-pause/cancel` 在同一 `keel_control` 事务中：

- 把 `PENDING` / `LEASED` outbox 立即置为 `BLOCKED`，撤销该任务所有 `VALID` permit；
- 递增 `control_generation`，取消仍在 `OPEN` / `PROCESSING` / `WAITING_HUMAN` 的
  decision request，并释放 task lease；
- 对已经 `EXECUTING` 的动作只记录 `ManagedActionControlBoundary`，明确外部副作用
  可能已经开始，必须先回查/补偿；不能谎报已撤销。

`managed ticket-resume` 只接受 `PAUSED`，恢复时再次递增控制代次；旧 worker、旧
permit 和旧决定都因代次或权限校验失败而无法继续，同时按 worktree 现场分类护栏防止恢复后直接 `WORKTREE_DRIFT` 死循环：
- 若工作区干净且等于 `expectedInput`（或处于可自动继续的 timeout/lease-expired/commit-policy/decision 恢复点），默认模式正常放行至 `READY`；
- 若工作区领先 `expectedInput` 留下干净成品提交但缺少合法恢复点，默认模式拒绝恢复并明确指引 `--adopt-commit` 或 `--reset-worktree`；
- 存在未提交 WIP、祖先漂移或越界/策略失败残留时，默认模式拒绝并指引使用 `--reset-worktree`（不丢弃现场：先通过临时 index 将含 untracked 在内的 WIP 拍快照提交到可恢复引用 `refs/keel/backups/<task8>-<slug>`，记入 `ManagedTicketWorktreeCleaned`，再回到绑定输入与绑定 `ai/*` 分支后置为 `READY`；若工作树仅因处于 detached `HEAD` 偏离分支而目录干净且 `HEAD === expectedInput`，默认恢复与阶段进场/出场均按 `resolveExpectedTicketBranchInTx` 无损执行 `git checkout -B <expectedBranch> <headSha>` 自动归位，`#721-35`）；
- `ticket-resume <task-uuid> --adopt-commit` 对停在 `execute`、`verify`、`review` 或 `land` 阶段的 ticket 生效：先自动将游离 `HEAD` 归位回绑定 `ai/*` 分支，再严格复核工作区隔离、干净状态、后代关系、`scope_paths` 与 `commit_policy`，写入合法的 `execute` 阶段与 `workflow` 证据；若停在 `land` 且当前 `HEAD` 已具备同提交的有效 `verify` + `review` 证据则保持 `READY / land` 直接完成确定性交付，否则推进至 `READY / verify`（`execute` 提交列表基线也会回溯到恢复前原输入 `previousInputCommit`，避免遗漏早期提交的策略检查，`#721-35`）。
- `SCOPE_VIOLATION` 诊断与受审计扩圈（`--expand-scope`）：无论是 `RUN_TIMEOUT` / `owner lease expired` 后的 WIP 检查、`execute` 完成门禁还是 `--adopt-commit`，`SCOPE_VIOLATION` 都会同步给出完整的节点 `允许白名单`、越界文件清单、分级判断（`仅含测试/文档/配置支撑面` vs `含代码支撑面` vs `超出 workflow 外层 scope_paths`）与可直接复制的恢复命令。若越界文件路径全都在父 `workflow.scope_paths` 内且不包含通配符 `*`，运维可用 `ticket-resume <task-uuid> --expand-scope <path[,path...]> [--adopt-commit]` 发起事务级扩圈：不篡改不可变的 `managed_workflow_node.scope_paths` 列，而是写入 `ManagedTicketScopeExpanded` 与 `ManagedWorkflowNodeScopeExpanded` 审计事件（若后续校验失败则通过 `SAVEPOINT` 原子回滚，零副作用），在保留现场的同时放行续跑或直接推进至 `verify`。
当通过 `workflow-retry` 重试已暂停的 `FAILED` 节点且命中 `adoptable_commit` 或 `drifted` 现场时，控制面会自动执行同样的快照备份至 `refs/keel/backups/...` 并重置 worktree 回到绑定输入。已经 `EXECUTING` 的动作即使随后成功结算，任务仍保持 `PAUSED`/`CANCELLED`，只在 handoff 记录
`external_action_completed` 与 PR 事实，等待人工决定回查或补偿。`ticket-override`
用于在任务继续前改写决定：先阻断未执行动作，再创建 `revision + 1` 的
`human_confirmed` 决议。

## 8. CLI

```bash
pnpm keel work inspect ticket:<task-uuid>
pnpm keel managed ticket-worker --once --harness pi
pnpm keel managed ticket-answer <request-uuid> --revision 1 --option option-2
pnpm keel managed ticket-override <request-uuid> --revision 1 --option option-2 --reason '...'
pnpm keel managed ticket-pause <task-uuid> --reason '...'
pnpm keel managed ticket-cancel <task-uuid> --reason '...'
pnpm keel managed ticket-resume <task-uuid> [--adopt-commit | --reset-worktree] [--expand-scope <path[,path...]>]
pnpm keel managed policy-list --project <repo-uuid>
pnpm keel managed policy-publish <policy.json> --owner <owner> --confirm
pnpm keel managed policy-revoke <policy-uuid> --owner <owner> --reason '...' --confirm
pnpm keel work inspect workflow:<workflow-uuid>
pnpm keel managed workflow-list
pnpm keel managed workflow-retry --workflow <workflow-uuid> [--node <node-key>]
pnpm keel managed workflow-obligation-reassign --workflow <workflow-uuid> --obligation <obl-id> --mode node|root_only|waived [--nodes k1,k2] [--reason '...']
```

### 需求义务回执规范化与 `.gitignore` 门禁（#686-12 / #686-18 / #686-23）

- `validateStageObligationVerifications` 在校验前先执行 `sanitizeObligationVerifications`：仅当去掉 `-PLACEHOLDER` 后缀后的 ID 属于当前分派集合时自动规范化；若所有分派义务均已覆盖，则安全剔除额外的未分派 ID；仍有未知/未分派 ID 时按 `PROTOCOL_ERROR` 返回并列出允许的 ID 集合，`verify` 与 `review` 在同一 `(stage, input_commit)` 上允许自动进行 1 次格式重试。当 `verify` 或 `review` 结束且工作树干净、真实 Git `HEAD === input_commit`（零漂移）时，若模型回填的 `worktree_head` / `review.reviewed_commit` 为非 40 位残缺抄写（7..39 位前缀或编辑距离 `<= 3` 的漏字），控制面自动修正为已核实的 40 位 `input_commit` 并写入 `evidence.normalized_commit_refs` 放行；若 `review` 误填了不同的合法 40 位旧 SHA，则在同一 `(review, input_commit)` 上自动触发 1 次重审（`#721-42`）。
- `execute` 门禁（`validateExecuteStageResult`）与根验收（`workflow-root-verification.ts`）均调用 `addedFilesBetween` + `findGitIgnoredPaths`（`git check-ignore --no-index --stdin -z`，兼容 Git 2.34.1），禁止使用 `git add -f` 强行提交被 `.gitignore` 忽略的新增文件。
- `ticket-resume` 支持显式 `--extend-attempts <1..20>` 在不越过所有者硬上限的前提下放宽单轮 `max_attempts`；已绑定 PR 的任务除在最新 check target 为 `FAILED` 且处于 `execute`/`verify` 返工时放行窄范围 `--adopt-commit` / `--reset-worktree` 外，对处于 `PAUSED`、`WAITING_HUMAN` 或 `PR_CHECKS_FAILED`（无活跃处理租约时自动取消挂起待决请求并升代）、无在途/不确定外部写动作且本地已有完成 `execute` 校验提交（涵盖 `execute` / `verify` / `review` / `land` 各阶段）的任务，均支持 `ticket-resume --reverify` 自动清理同提交 `ci_rework` / `rework_envelope`、按需恢复同提交 `execute` 证据并失效旧 `verify`/`review`/`land` 证据后回到 `READY/verify` 重跑验证与评审（`#686-6` / `#686-21` / `#721-22` / `#721-41`）。同时 `ticket-recover [--task <id>] [--apply]` 支持只读探测同一干净提交远端必需检查：若已在外部转绿或重跑中，自动归类为 `tool_integration_fault` 并在 `--apply` 时一键恢复证据推进至 `PR_READY` 或 `CHECKING`。
- 并行写入范围冲突扫描（`findParallelActiveScopeConflictsInTx`）仅把真正处于 `READY` / `RUNNING` 的兄弟任务视为活跃写冲突，`PAUSED` / `WAITING_HUMAN` / `CHECKING` / `PR_READY` / `MERGING` 任务不再误阻断扩圈或就地拆分（#686-16）。
- `high_autonomy` 且未配置显式 `max_cost_usd` 时，预算不可观测下的默认救援上限从 `1` 放宽至 `3`（仍严格尊重 `zeroBudgetCap` 与显式 `maxUnobservableBudgetRescues: 0`）（#686-23）。
- **原单全文代码块透传、测试弱化上下文放宽、自动扩圈净路径/兄弟票隔离与 `review` 漏核自愈（#721 批次四：`#11, #24, #30, #34, #36, #38, #40`）**：
  - `buildTicketContext` 在 `execute` / `review` 阶段为拆分后的工作流子票（或正文已修订任务）按动态安全预算（上限 `48000` 字符，确保总 `total_tokens <= 60000`）注入独立 `workflow_source_request` section，超长时优先 100% 保留全部围栏代码块、验收章节与命中本票 `scope_paths` 的段落，并支持从 `ManagedWorkflowSourceChunk` 重装超长受信评论代码块（`#36, #39`）。
  - `isPullRequestMetadataOnlyObligation` 对仅要求填写 PR 标题/正文/模板/`Closes #N`/截图说明且不含源码交付路径的条目，在 `verify` / `review` 代码阶段若无代码类 open finding 自动豁免为 `pr_metadata_deferred_to_land`（`#30`）。
  - `validateReviewStageResult` 在零 open finding 通过且 reviewer 已提交部分核验回执或目标为 `merged` 时，对漏填义务先做交付文件存在性硬核验，文件齐备自动合成 `satisfied` 补齐账本；`merge-controller.ts` 对历史 `PR_READY` 漏核任务在已具备 0-finding `review` + `READY` checks 且不缺文件、无后发新补充时现场自动补齐合并，确需新增实现则经 `MT-020 (PrReviewRework)` 显式退回 `READY/execute`，杜绝静默 `SKIPPED` 与 `PR_READY_STALLED` 锁冲突循环（`#40`）。
  - `detectTestWeakeningInDiff` 支持可选 `requirementTexts` 上下文：放行配合正常测试的非恒真条件跳过（`@pytest.mark.skipif` / `skipIf`）、需求明确授权的条件跳过或删除/去重旧测试，以及未引入空壳 stub 的整段测试函数移除，同时对恒真断言替换与禁用测试脚本保持硬拦截（`#11`）。
  - `extractRelativePathsFromText`、`extractReviewFindingPaths` 与 `expandManagedTicketScopeInTx` 执行反引号/全套中英文标点切分、`:行号` 剥除及 `isCleanRepoPathCandidate` 字符集守卫（`#34`），并通过 `findSameWorkflowSiblingScopeConflictsInTx` 严禁自动扩圈侵入同工作流未归档兄弟节点（含串行 `PENDING` 节点）的专属 `scope_paths`（`#38`）；`collectActiveReworkNotes` 与 `pendingReviewRework` 截断在最近一次通过的 `review` 之后并剔除已改派给兄弟节点/`root_only`/`waived` 的旧义务（`#24`）。

## 9. 当前边界

- push、幂等创建 PR 与故障回查已在 JT-02D action gateway 中实现；
  required checks 与 `PR_READY` 已在 JT-02E check gateway 中实现，见
  [action-gateway.md](./action-gateway.md)。
- archive、多 ticket 图与证据复用已在 JT-04 实现，见
  [workflow-routing.md](./workflow-routing.md)。
- 真实模型端到端验收仍属 JT-02F；确定性测试和有限真实证据不能替代完整 Harness /
  生产验收。
- 自动 merge 与部署不在本路径内；`PR_READY` 只代表准确 PR head 的 required checks
  已通过，**不等于已合并**。

验证：`ticket-protocol.test.ts` 覆盖摘要与来源完整性；`ticket-runtime.test.ts`
覆盖正常四阶段、verify 缺证据、review 旧证据、must-stop 决策、天问按项目决定
解决偏好问题、天问委派到停止选项、天问不可用时升级人工、人工 revision+1 覆盖、
升级隔离、协议不兼容、tool profile 缺失与工作树绑定。
