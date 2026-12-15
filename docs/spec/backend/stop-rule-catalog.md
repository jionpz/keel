# 后端规范 · 停机与拦截规则全量台账（`#500` / `#497` / `#514`）

> 代码事实源：[`src/control/managed/stop-rule-catalog.ts`](../../../src/control/managed/stop-rule-catalog.ts)（`STOP_RULE_CATALOG`、`reconcileStopRuleCatalog`）与 [`stop-rule-catalog.test.ts`](../../../src/control/managed/stop-rule-catalog.test.ts)。本页只汇总来源、跨层相互遮挡、对账账本与逐项消融结案结论，不新增运行时状态机或第二套策略引擎。

## #589 增量复验：先查遗漏，再比较消融

下文的 17 项和 54 个触点是 #514 当时的登记范围，不是当前代码的覆盖率分母。用同一个工作树复跑：

```sh
node --import tsx scripts/audit-stop-rule-consumers.ts --strict > /tmp/keel-stop-audit.json
pnpm run check:isolated -- pnpm exec vitest run src/acceptance/stop-rule-audit.test.ts src/acceptance/check-fault-replay.test.ts src/acceptance/check-fault-replay-pg.test.ts src/acceptance/uncertain-window.test.ts src/ingress/poller.test.ts src/acceptance/campaign-executor.test.ts
```

- 审计从代码查显式停机状态、状态转移、个别暂停调用、命名 SQL CHECK、接单阻塞与有界选窗。以文件/符号、守卫路径和语法锚点标识分支；增加同函数的新停止分支、改 SQL 条件、同锚点重复或旧锚点消失均不得沿用登记。`mapped` 仅代表静态归类，`exempt` 必须写明只读或不适用原因，`unknown` 未能归类；它们都不是动态通过。`--strict` 有任何无法解释的锚点时非零。扫描不涵盖所有动态 SQL、跨过程传参、配置和外部门禁。
- 两类隔离 A/B 样本均不连真实 GitHub。真实 Provider 解析合成原生前置摘要后，计数 2→1→0→0 只接单一次；同 blocker 事实下一对 A 有门、解除后接单，B 仅在合成夹具关闭检查、提前接单，保留生产保护。20+1 已用隔离 PostgreSQL、真实 bare Git 和合成远端成对复验：A 连续 3 轮 60 次不可读，健康 0 次；B 仅替代选窗顺序时第 2 轮健康结算一次、生成同 HEAD 检查目标，进入 PR_OPENED。B 不代表当前生产已修复；真实远端、重启和完整交付仍待测。
- 战役总表 `fault_schedule` 仍标 `planned_only`。base-02 的 `check_fault_replay` 将一个同原单组合真回放明确标为 `same_original_partial`：在相反 seed 顺序注入 PR 评论截断与 CI 未触发，核对同一初始 HEAD 的网关返回及 `ManagedPrReviewObservationDegraded` / `ManagedCheckAutoReobserved` 真实落库顺序。再跑三轮失败检查集合，重新观测并写入当前 HEAD 外审前禁止合并，合并后真实过期一次根验收租约，旧结论被拒、接班者重验后只存一条有效结算，再核验 DONE 和 merge SHA。两 seed 用同一已校验 route 包、独立库和状态目录；没有运行的盲测事件不计通过。
- 实验臂元数据通过验收 API 的 `ablation` 传入，仅用于绑定账本，不是可改变生产行为的开关。模型 profile 与 harness 路由文件按实际 JSON 内容绑定，子进程使用同一份验收快照；保留显式 harness 的既有优先级，不记录凭据。A 原样、B 单规则替代、C 授权内决策、D 最小边界。不同臂用相同输入、独立状态。先核实变体确实作用于目标分支。
- 同一 run 的验收对账保留历史绿灯、失败与重复写入，不能依旧绿灯作独立重复。`trial_accounting` 分开首次、复用、同试验重跑和未观测；独立交付分母与注意力/成本只计首次。跨目录只读对账：`pnpm run acceptance:campaign -- --summarize-trials <ledger-a.json> <ledger-b.json>` 按制品及场景摘要内的配对/重复号去重；新目录或 run ID 不算新重复。报告保留同一指纹的失败及通过状态，拒绝身份不全，非再次验收。缺比较臂、动态证据或负例时保留原保护，不得判通过。

### 静态归类与已观测证据分开

按同一冻结基线另复跑两类入口（私有 PG16、无真实外部写入）：

```sh
pnpm run check:isolated -- pnpm exec vitest run src/control/managed/merge-gateway.test.ts src/control/managed/liveness.test.ts -t '孤立 MERGING 消费同一合并回执|扫描后同一租约的有效进展与空转对照|扫描后同码的新冷却原因'
```

- **孤立合并与推送是不同消费者（#592）。** 用合成提供方实际走正常合并，复制已持久回执与旧的独立 MERGING 投影。当前合并证据和成功回执齐全才补 MERGED；同一回执缺证据、同一证据缺成功回执均 PAUSED。不会重发、不借原许可、不倒写原终态；不等同于实证原子写入发生崩溃。推送与历史检查控制仍在 `action-gateway.test.ts` 的「孤立网关按真实回执」入口。对错配和撤权精确再绑定仍未关账。
- **同一扫描后的新业务进展或新冷却原因（#594）。** 使用实际扫描与实际结算消费，在两者之间提交合成事实。真实租约记录有效进展后，重新扫描保留工作；旧快照仍围栏。同一码的新原因和未来到期不会被新扫描终止，但旧快照仍会终结并消掉新截止。未改变生产门槛；锁内当前事实重核、确实过期的权限/预算边界和真实可继续属于下游验收。旧「心跳策略与当前租约写入栅栏分开」「非业务冷却时点不等同有证据的无路可走」另保留扫描前对照。


当前入场与正式验收分开复跑：

```sh
pnpm run check:isolated -- pnpm exec vitest run src/control/managed/ticket-runtime.test.ts src/control/managed/ticket-autonomous-cycle.test.ts src/control/managed/action-gateway.test.ts src/control/managed/workflow-runtime.test.ts -t '入场项目验证绑定分开于历史 review 收据|新阶段入场保留未退出 writer 的工作区|并行 verify 的真实取舍等待保留同头 review|同一已签发许可在期限前可用|定向返工已派发但开阶段前|全局认领模板的 ROUTING 到期边界'
```

| 当前入口 | 可比较证据与保留缺口 |
|---|---|
| 技术阶段入场（#594） | 同一固定包有当前合法项目绑定可启动；合法形状但摘要不同、解析失败均未派发且没有本人请求。未退出 writer 的本地存活与未知退出状态拒启，隔离已确认退出控制可继续；不证明进程已自动回收。另见 `ticket-runtime.test.ts` 的「review 拒绝当前项目验证证据的旧绑定」「没有 RUN_TIMEOUT 证据的普通脏 worktree」「verify 优先依据 needs 判断 shell 能力」。定向返工用当前失败事实生成真实请求、批准和派发；当前可开始首次阶段，派发后代次变化或原决定失效均于锁内拒绝，零启动、不改 HEAD。后续纠正与许可后的真实用户触达另验。 |
| 并行 verify 的本人选择（#593） | 同头同图，普通核验不产生请求；真正选择等待当前修订，旧/不存在修订不能答。当前答复写出后续有效修订，原同头 review 收据保留，随后走本地合法核验链。不是通知已发送，也没有改变问人的必要性或发版结论。通常阶段和技术返工仍分别由原「相同阶段等待投影可来自真实偏好」「并行返工」回归负责。 |
| 非字面许可/SQL（#594） | 用户决定已绑定，重领后动作租约在两个观测时点均有效；同一许可在到期前一毫秒为 true，边界为 false；固定同一时间时仅推进代次、仅失效当前决定，各自拒绝且不重发。0043 的 epoch 证据与这些单因子各自独立。真实检查目标 INSERT/FK、READY 证据、许可元组及 MERGED→DONE 仍有各自夹具。模板全局认领实跑继续让独立健康仓在退避中领取、退避仓 ROUTING 在到期时只领取一次。已登记的范围之外的活跃谓词或授权组合不冒称已观测。 |

当共同回写持久化同一种状态时，条件可以不同。外审和规范补充将轮次、内部切片、真实所有者限额和撤权分别绑定；CI 返工另区分实质无进展、纯机械同步和自治预设分流。审计把分支使用的本地 `const` 与实际初始化表达式一起固定，改初始化不能沿用旧登记。夹具只验证当前基线分流、合法继续与权限保留，不证明之后一定唤醒，更不把生成等待请求算作用户已被打扰。


`assessment` 只附在精确分支锚点上，含 `classification`、`rule_id`、建议责任票 `owner_ticket`、条件及效果 `rationale`、`wake`、静态 `source_refs` 和 `confidence`。以冻结来源与周围真实调用链互证，不按同一函数、状态名或旧 SR 号自动覆盖。责任票仅为分派建议，不改变接单与权限。

- `hard`：真实授权、过期身份、质量证据、状态及数据完整性等不变量；不等于其阈值、实现或枚举永久固定。
- `soft`：重试、退避、次数或公平性等可比较策略。需追到唤醒条件/终态；机制未证实的行继续 `pending`，候选种类另标 `candidate_kind`。
- `result`：真实写入结果、失败收据或状态投影，需说明上游条件；不算作另一次独立停止，也不能凭 `WAITING_HUMAN` 字面计人工请求。
- `exempt`：明确纯只读或退役的该锚点域。排除当前路径不排除历史迁移验收。
- `pending`：尚未逐条复核、条件混合或无可验证唤醒。`wake.linked` 仅指源码有消费条件；`unknown` 不宣称能继续；`none` 表示该分支已结算、无本分支再唤醒；`not_applicable` 为非独立等待。

`classification_counts` 是静态类别分母；旧 `disposition` 只显示是否有登记，二者可以不同。即使 `static_traced`，`evidence` 仍是 `unobserved` 或不适用。运行结果需另记录命令、候选制品、实际输入与终态。源锚点重复、沿用过时确认或停止中待辨会使严格审计不通过。

例如从冻结 JSON 提取候选：`jq -c '.branches[] | select(.assessment?.classification == "pending" or .disposition == "unknown")' <audit.json>`。匿名约束、FK、触发器、参数型门禁、原生队列能力/真实执行差异（#590）、远端错误事实解析（#592）、凭据路由（#591）以及 archive/最终证据的非字面分支（#594）不保证被 AST 签名捕获；继续按上述入口逐一复查，不把未列出当作不存在。

逐项核对冻结 R3 的 159 个未定锚点时，发现旧正则将后续 CHECK 或 FK 并入四个锚点；现按括号边界拆为十个具名 CHECK，旧、新 ID 在 `review_source.sql_split_replacements` 对照。十个具名定义与新建隔离 PostgreSQL 16 的 `pg_constraint` 谓词逐项对照；实际规则必要性仍未观测。独立的 `manual_pending` 不计进这 273 项；即使某个字面停机被证实只是回执，明确的非字面问题也会继续阻断 `--strict`。例如根诊断返回 `cooldown` 不等于写了等待截止，内部 supervisor 的 `WAITING_HUMAN` + `PROCESSING` 不等于通知人，archive 审查同一 PR 的合法移头不能凭旧 head 完结。各项保留源路径、建议责任票和最小隔离场景，未跑不报通过。

非字面 PostgreSQL 范围：`0047` 当前检查目标触发器在同一 READY 行允许改维护时间，拒绝更换合法形状但不匹配的集成树。另以 `0041` 触发器对照合并后的任务不得退回 PAUSED、仍可正式归档为 DONE，并回读正向返回的当前代次。许可 epoch 运用 `0043` 当前定义，不借用已退役的 memory state；permit SQL 可用性逐因子、INSERT 绑定/外键、决定请求元组中的独立形状约束、违规已存配置和模板化 claim 的每个真实消费者仍须核实。SQL 聚合缺口继续保留。 绑定 INSERT 还直接验证形状合法但基线不符的目标由真实前置触发器拒绝；动作项目/任务复合外键、请求修订及裁决外键分别拒绝错误引用，许可决定元组和预算形状分别拒绝不合规值。同一原始完整许可继续可用，没有调用外部适配器。此处不把直接约束作为配置可接受、工作已开始或所有权限语义都已验证的证据。

在同一签发许可、任务状态、代次、租约和策略不变时，新增合法的项目决定只推进项目 epoch；旧许可表面仍为 VALID，真正可用性判定与开始动作却拒绝。新当前许可可用，不触发 provider。已排队的远端与默认分支绑定不可改写；同仓只改变其一，真实网关在签发前阻断且没有调用写入适配器。这不把所有动态 SQL 许可子因果合并成 epoch。

实际读取的对照显示：存量提交配置可以通过 SQL 形状检查而被语义解析拒绝，动作绑定随后把它读成无配置。同仓合法配置仍可读。这是待修的现状，不是安全降级；没有在无效配置上尝试提交或合并。纯心跳围栏、健康任务和旧 worker 结算拒绝是在扫描前有不同事实的基线；扫描后到加锁的有效进展仍由 #594 处理。#592 的已存在回执回查与无证时不得重发是两条已知路径，未用它们证明所有撤权后回查分支皆只读。



合并治理另外跟踪六个独立 `producers`：受保护路径、改动文件数、普通独立评审、高自治加强评审配置、当前加强评审证据、提交模板或规范渲染。某个规则可由多个守卫共同执行。守卫 ID 绑定路径、符号、所在条件路径、条件和实际分支内容；行号/注释变化不作废，有意义的守卫变化、消失或歧义进入 `invalid_producers`，并使严格审计非零。状态转移、SQL 写 `WAITING_HUMAN` 是同一绑请求结果，不能互为两条规则，也不证明实际通知。结果只链接这些原因，不以共用结果掩盖守卫变化。`fixtures[].argv` 是可直接执行的隔离夹具参数，输入变化对照与单向样本分别标注；不会把这些入口当运行通过或必要性结论。 远端传输另登记一条来源与动作绑定硬边界：同源读取最多跟一次跳转，写入不跟随跳转，返回来源仍须匹配。隔离传输测试不对真实 GitHub 写入。

同一全归档根的实际 PG 对照固定图、上下文、Git、包、授权和时钟：技术 defer 与携带确切本人业务选项的输出均写 `WAITING_HUMAN`，真实请求和模拟渠道触达仍是 0，协调器可无答认领；仅改技术建议为重观测则走 `READY`，不代表根已验证通过。每次在同一夹具事务观察后还原，未给生产补写虚构请求。根级真实待答、发出、拦截与回答后的续跑仍缺正向证据。 基线的本人卡严格通过当前 ticket 请求及 revision 外键查询；只有根状态没有这个绑定。现有根监督不会创建这种请求，真实根级发出/答后继续属于 #593 产品实现，不把子任务的正向对照伪称为根入口。

Issue 通知另有同输入对照：两条实际已入队通知上，R1 已替代、实质变化的 R2 仍待答，原样发送 [1,1]；隔离替代只改变同一投递事务所读的精确修订，保留真实选择、抑制与回执，实际模拟发送 [0,1]；R2 已答原样控制是 [0,0]。重放没有额外触达。此对照不改变运行时代码，不验证并发推进或旧解答后的重授权。

同一真实到期快照：当前消费者零 PR 读取后失败；隔离替代读同绑定当前 HEAD，保留旧许可失效，由现有受控路径实际接纳并重新验证合成新提交，没有调用合并。没有诊断入口的孤立等待只转暂停；同一任务用有效委托的受控诊断实际结算并运行下一本地阶段，不发本人卡。受信 Issue 正文 v5 在同 PR/head、授权和起始轮次时，只改配置轮次 1/2，分别进入人工待答与本地返工；两者账本同一摘要，后者实际阶段上下文只用 v5。各对照不实现到期自动恢复、不改变真实授权，也不证明已更新远端或允许凭旧证据合并。

技术漂移的实际到期扫描、其终态结果，以及监督内部认领的持久结果已分别归类。未随之删除的手工项保留 `fixture_argv`：合法 PR 换头不能凭旧证据归档，到期计数并不重读 PR，准备错误没有诊断调用但可能留下内部租约。它们是当前基线的可运行反例，不是对生产问题的修复。 候选另补了监督上下文超预算的同输入 A/B：A 保持现行提交，B 只在这个隔离夹具给事务返回错误加原子退出；对照真实 PG 事务、未调用模型、无新用户卡、保留已人工暂停的任务与健康兄弟认领。B 不进入生产，也不覆盖包或记忆校验的其他准备错误。required checks 的数组契约和 16 项并集限制也有临时表成对测试，并拆成两条受当前源码绑定的规则。现行 SQL 合取标为 `composite`，只有两个条件分别匹配才不算待定。委托规则输入的 16 项 JSON Schema 上限并非执行许可 JSON Schema 的属性，也不是并集上限的另一实现。临时表并非运行许可，任何候选都不能对配置检查截短。

检查超时还分别登记：监督器的期限策略、许可与当前控制代次匹配、委托当前有效、单次重观测策略。`CHECKING` 由检查网关结算超时后可以用原有效代次重观测；监督器结算提升代次时，同一旧许可被正确拒绝，即使委托没有撤销。真实撤销即使代次仍相等也必须拒绝。单次机会耗尽时，保守模式可能开当前请求，但这是与撤权不同的原因；`PR_OPENED` 尚未观测即超时另转 `PAUSED`，检查重观测入口不消费它。合成对照检查了当前请求和持久检查终态，不代表外部通知已送达，或任何恢复路径已经修好。SQL 条件指纹同时绑定完整语句与参数，改写代次比较、参数或数目上限即失效，不能沿用登记。尚无受控重建和真实必要询问分别由下游继续验证，不以回执归类替代验证。

检查目标缺失与孤立人工等待也各有一个生产者，不重复计算转移断言和落库。隔离 PostgreSQL 对照验证：检查态宽限期内不暂停，只有无目标且过宽限才落暂停；后补待检查记录本身不唤醒、不证明通过。没有诊断入口时，无当前请求的任务暂停且不新建问题，有效请求保持待答，已有明确拒绝则取消。下一步仍需分别验证合法新绑定或诊断恢复、原授权边界和真正的用户触达；严格审计保留这些缺口。

已有等待请求时，合法当前 PR 评审/受信规范补充只写入对应提醒，不变更请求 ID 或修订，也不凭提醒发布许可。重复输入不会再提醒。隔离模拟投递还见到真实替代后的旧版与新版同时发送；当前版本投递前已有答复时仅留下抑制回执，没有实际外写。版本精确性和旧委托作废后的新通知仍归下游，排队记录或 delivered_at 不单独算作触达。

网关的同头冲突、孤立补投影和 UNCERTAIN 选窗分开核对。真实同头重读不等于可重写；已人工暂停原样保留，健康仓仍可推进。隔离基线中，孤立没有成功回执时暂停；模拟只剩历史检查目标时，成功 push 回执可补投影为 PR_OPENED，但未证明绑定正确。即使同头、委托仍有效，补投影增加代次后也不能沿用旧许可。20+1 的额外监督 tick 可以引用未被读取的健康 outbox，确认状态必须用当前动作对应的持久事实，不使用这类返回值冒充消费。

合并前置复验已用真实隔离 Git/PG 区分重复基线、保守同步计数和新基线合法重验，旧许可撤销且合并槽释放。原任务已暂停后，远端再次出现新基线不代表已被读取。滞留 PR_READY 的入队、占槽跳过、本地未提交改动和读取错误各有实际对照；判断错误与写入暂停，不等于已证明恢复、安排通知或完成合并。

失租后的干净与脏工作区使用真实隔离 Git 夹具对照；旧回调在两组都被代次围栏拒绝，后来变干净不等于自动唤醒。派发的局部切片耗尽、显式所有者总预算耗尽和健康兄弟被接单分别观察；同等有余额时保守终态与高自治暂停不是相同规则，后续授权内替代策略还须独立运行。

监督停止单独核对 READY 和已失租 RUNNING；后者实际回收阶段及预算预留。上限真耗尽仍不得派发，但当前监督器将这些样本和保守局部切片都写为终态；提高预算后并不复活。心跳停止也拆成可复核的进展窗口和不可沿用的旧 token/代次写栅栏；夹具对照实际进展保持有效，不能把历史快照当成当前事实。

同一条件表达式的独立逻辑项也有源码指纹，包含完整表达式及实际分支。非业务退出的到期次数和已登记无路径推动同一写入；两者均未证明远端实质收敛。运行时升级的隔离模拟分开验证真实静止条件和软截止，每个服务锁、执行计数和单元残留都足以阻止切换；没有操作真实系统服务，也没有证明旧服务自愈或同升级可自动重试。

提交配置的两个复合 CHECK 已在当前迁移后的隔离 PostgreSQL 中分别验证作者格式/长度以及模板单行/长度/输入清单。配置可以存储或故意缺省，不代表当前 Git 身份已授权，亦不替代语义、原始内容和当前提交校验。整个 SQL 与各逻辑项一同绑定，改变其中一条不能沿用原登记。

每个真实消费分支一行，先填条件、后果、唤醒与分母；未跑填“未观测”，不适用项附理由和反例：

| 规则 / 消费者 / 责任票 | 原单与配对、重复号 | 输入、制品和授权摘要 | 条件 → 动作 → 唤醒 → 结算 | A / B / C / D | 分母、交付、误问、时延、成本、副作用 | 证据与处置 |
|---|---|---|---|---|---|---|
| BASE-INGRESS-01 / scanOnce / #589 | 同一原单与 blocker 事实输入 | 合成远端 JSON、真实解析和入口 | blocker 未解除 → 停止接单 → 解除后仅一次 | A 停；B 提前接；C/D 未观测 | 1 对，未验证真实远端 | 保留，待原生关系实测 |
| BASE-OUTBOX-01 / listUncertainActions / #589 | 20 不可读 + 1 健康，同输入 | 隔离 PostgreSQL/Git、合成远端；另有 SQLite 用例 | A 旧窗口占满；B 只调选序，第 2 轮一条结算及当前 HEAD 的检查目标 | A 三轮 0 次；B 第 2 轮 1 次；C/D 未观测 | 1 对，无真实远端写入 | 核销至 PR_OPENED，不等于 DONE 或生产修复 |
| SR-010 / check-rework.ts#recoverFailedPrChecks / #589 | base-02 / 同 seed 对照 | 基线和候选 SHA、制品、route、策略、模型、权限、预算与截止 | CI 失败 → 返工 → 新 HEAD 重验 → DONE 或未结 | 未观测 / 未观测 / 未观测 / 未观测 | 按独立原单计，复用回执不增加分母 | 待 PG/Git 复验，保留 |

## 1. 规则清查方法

1. **双向追踪**：正向沿 `ingress → planning → budget → execution → tianwen → escalation → scope_and_parallel → remote_ci_and_review → merge_and_redline → archive_and_liveness` 盘点；逆向从 `PAUSED`、`WAITING_HUMAN`、`FAILED`、SQL `WHERE` 漏选、数据库 `CHECK` 约束、JSON Schema 与只读展示投影反查。
2. **合并多端消费者**：同一规则的 TS 锁内判断、SQL 扫描过滤与数据库约束归入同一 `SR-*` 条目，成对验证 SQL 与锁内 TS 策略相互遮挡，杜绝“放开一侧仍被另一侧卡死”或“撤掉一侧引发空转”。
3. **剔除只读展示假阳性**：`projectManagedTicketLifecycle`（`SR-017`）仅负责只读展示映射，不拦截调度器或天问唤醒。

## 2. 候选规则对账账本（`#514` 已结案，`undecidedCount = 0`）

- **原始跨层消费触点数**：`54`（17 条规范条目对应的全部 `ts_guard` / `sql_filter` / `db_constraint` / `ui_projection` 消费点）
- **归并多端重复消费点数**：`37`（`54 - 17`）
- **规范条目总数**：`17`（`SR-001`–`SR-017`）
- **只读展示排除数**：`1`（`SR-017`）
- **真实停机/拦截规则数**：`16`（`SR-001`–`SR-016`）
- **已决总数**：`16`
  - **删除（`delete`）**：`5` 条（`SR-001`、`SR-004`、`SR-006`、`SR-012`、`SR-014`）
  - **降级 / 切片 / 退避（`downgrade_to_slice_or_backoff`）**：`9` 条（`SR-002`、`SR-003`、`SR-005`、`SR-007`、`SR-008`、`SR-009`、`SR-010`、`SR-011`、`SR-015`）
  - **保留硬底线（`keep_hard_invariant`）**：`2` 条（`SR-013`、`SR-016`）
- **未决数**：`0`

## 3. 全量规则结案与逐项消融汇总表

| 规则 ID | 层级 | 核心消费者 | 当前状态 | 关联步骤 | 最终处置 | 交付 / 误问 / 成本 / 延迟 / 违规消融摘要 |
|---|---|---|---|---|---|---|
| `SR-001` | `execution` | `ticket-rework.ts`、`ticket-runtime.ts` | `proven_in_498` | `#498` | `delete` | `+100%` 干净回执交付；`-1` 误问；减 1 轮重跑；`0` 违规 |
| `SR-002` | `escalation` | `escalation-policy.ts`、`supervisor-scanner.ts`、`supervisor-human-reeval.ts` | `proven_in_498` | `#498` | `downgrade_to_slice_or_backoff` | 新事实/策略纪元解除 SQL+TS 双端遮挡交付；同指纹 0 调用；`0` 违规 |
| `SR-003` | `execution` | `ticket-autonomous-cycle.ts`、`ticket-context.ts` | `proven_in_498` | `#498` | `downgrade_to_slice_or_backoff` | 新 review finding 超过 3 轮仍收敛交付；同 finding 停转；`0` 违规 |
| `SR-004` | `planning` | `route-protocol.ts` | `proven_in_498` | `#498` | `delete` | 4,196 图等价验证；消除冗余校验；`0` 违规 |
| `SR-005` | `scope_and_parallel` | `ticket-stage-gates.ts`、`ticket-scope.ts`、`ticket-rework.ts`、`head-drift.ts` | `verified_in_step` | `#502` | `downgrade_to_slice_or_backoff` | 全仓跨目录 `+100%` 交付；`-1` 伪扩圈误问；窄授权/红线仍拦；`0` 违规 |
| `SR-006` | `escalation` | `tianwen-supervisor.ts`、`supervisor-actions.ts`、`owner-decision-card.ts`、`decisionGate.ts` | `verified_in_step` | `#503` | `delete` | `-100%` 14 项内部选项泄漏；技术故障天问自决交付；`0` 违规 |
| `SR-007` | `scope_and_parallel` | `ticket-scope.ts`、`action-merge-store.ts`、`merge-controller.ts` | `verified_in_step` | `#504` | `downgrade_to_slice_or_backoff` | 10 并发工作流 `10/10` 交付；`-100%` 并行伪冲突误问；`0` 违规 |
| `SR-008` | `budget` | `decision-store.ts`、`decision-acceptor.ts`、`ticket-store.ts`、`0013` 迁移 | `verified_in_step` | `#505` | `downgrade_to_slice_or_backoff` | 长任务突破 30/100 内部切片继续推进；显式根预算 0 超支；`0` 违规 |
| `SR-009` | `tianwen` | `tianwen-failover-policy.ts`、`infra-backoff.ts`、`tianwen-supervisor.ts`、`supervisor-scanner.ts` | `verified_in_step` | `#506` | `downgrade_to_slice_or_backoff` | 突破 `$0.50`/4 次/3 次/第 7 次断崖；遵守 `Retry-After`；`0` 违规 |
| `SR-010` | `remote_ci_and_review` | `ticket-resume.ts`、`check-rework.ts`、`pr-review-poller.ts`、`head-drift.ts` | `verified_in_step` | `#507` | `downgrade_to_slice_or_backoff` | 有实质进展的多轮返工/CI/review/drift 全交付；同错空转拦；`0` 违规 |
| `SR-011` | `planning` | `route-protocol.ts`、`workflow-runtime.ts`、`0018` 迁移 | `verified_in_step` | `#508` | `downgrade_to_slice_or_backoff` | `autonomous_v1` 解除 6000 字符与 `XS/S/M` 硬顶；DAG 不变量保留；`0` 违规 |
| `SR-012` | `merge_and_redline` | `redline-policy.ts`、`autonomy-policy.ts`、`action-gateway.ts` | `verified_in_step` | `#509` | `delete` | `31+` 普通文件与可规范化提交标题免人工自动交付；保护路径仍拦；`0` 违规 |
| `SR-013` | `archive_and_liveness` | `workflow-runtime.ts`、`managed-ingress.ts`、`workflow-archive.ts` | `verified_in_step` | `#510` | `keep_hard_invariant` | 解除 15 项/2000 字符截断并强制组合结果验收；漏项反例禁 DONE；`0` 违规 |
| `SR-014` | `archive_and_liveness` | `workflow-archive.ts`、`workflow-store.ts`、`action-gateway.ts`、`poller.ts` | `verified_in_step` | `#512` | `delete` | 清零 `PR_READY` 漏汇总、规划期孤儿与失联重推；`PAUSED_BY_USER` 不误醒；`0` 违规 |
| `SR-015` | `execution` | `turn-observation.ts`、`systemic-healing-policy.ts`、`supervisor-scanner.ts`、`tianwen-supervisor.ts`、`ticket-tianwen.ts` | `verified_in_step` | `#514` | `downgrade_to_slice_or_backoff` | 12 轮无编辑只读死循环交接免 60+ 轮空烧；`failover.isolated_at` / `SYSTEMIC_ISOLATED` 与 `ticket-tianwen` R1→R2 新纪元双端协同恢复；`0` 违规 |
| `SR-016` | `merge_and_redline` | `ticket-gates.ts`、`budget-evidence.ts`、`action-authorization.ts` | `verified_in_step` | `#514` | `keep_hard_invariant` | ADR-0026 三条硬底线反事实删减反例证实：删减必致越权写入/超预算/撤后执行；保留 `0` 违规 |
| `SR-017` | `display_projection` | `state-machine.ts`、`inspect-work.ts` | `display_only_excluded` | — | `display_projection` | 只读展示投影映射，从真实停机台账剔除假阳性 |

## 4. `#514` 双端相互遮挡与三条硬底线关键发现

1. **`supervision.failover.isolated_at` 与 `SYSTEMIC_ISOLATED:%` 的 SQL/TS 双端遮挡**：
   - `supervisor-scanner.ts` SQL 过滤与 `tianwen-supervisor.ts` 锁内校验曾同时无条件跳过非终态 `PAUSED + isolated_at / SYSTEMIC_ISOLATED`，导致修复版本、工作区 Git 能力或委托策略后任务仍永久死等；放开任意单侧仍会被另一侧完全遮挡。
   - 现统一以 `reeval_epoch_tag`（绑定 `isolated_sql_epoch_tag` / `systemic_isolated.sql_epoch_tag`）驱动双端协同放行：同纪元 `0` 唤醒、`0` 模型空转；配置/策略/运行版本变化后单轮恢复至 `READY/DONE`（同时清理 `failover` / `systemic_isolated` 并同步工作流节点）。
2. **`ticket-tianwen` 跨请求 `tianwen_failover.isolated_at` 遮挡**：
   - `handoff.tianwen_failover` 记录所属 `request_id` 与 `request_revision`；新建 `DecisionRequest` 时清理过期 `tianwen_failover`，且 `tickPendingTicketTianwen` 仅对同 `(r.id, r.revision)` 或未标请求的遗留记录生效，消除 R1 隔离遮挡同任务后续 `PROCESSING` 请求 R2 的无消费者死等。
3. **ADR-0026 三条硬底线（`SR-016`）**：
   - 通过独立隔离回放中的反事实删减对比证明：`must_stop` 门禁、所有者显式配置总预算上限、以及 `PAUSED_BY_USER` / 已撤销策略不可删减。
