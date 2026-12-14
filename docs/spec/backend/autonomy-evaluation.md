# 后端规范 · 无人值守生产自治评测与故障回放（`#362` / `#365` / `#378`）

> 本文描述 `src/control/managed/autonomy-evaluation.ts`、`src/control/managed/autonomy-evaluation-audit.ts`、接单资格不可篡改盖章、历史时点 as-of 重建、全量证据审计与试运行报告模板。架构背景见 [ADR-0023](../../adr/0023-autonomy-first-runtime.md)。

---

## 1. 接单队列资格盖章与固定交付期限（不可事后剔除）

- 在创建 `managed_workflow`（`ManagedWorkflowBound` 事件）与 `managed_ticket_task`（`handoff.intake_autonomy_cohort` 与 `ManagedTicketBound` 事件）的同一 Control Plane 事务内调用 `computeIntakeAutonomyCohortInTx`。
- 接单即固定写入队列资格、`runtime_version`、`package_digest`、`delivery_slo_ms`、`maturity_deadline_at`（默认 24h）与 `observation_protocol_version`（`keel-autonomy-eval-v2`）。
- **严格区分到期与未到期**：未到达 `maturity_deadline_at` 的任务独立统计在 `unmatured_tasks` / `unmatured_breakdown`，不提前计入成功分子或失败分母；已到期任务（含到期失败、取消、超时、卡单）一律留在 `matured_tasks` 分母中。
- 缺少显式盖章的早期记录按接单时有效的策略重建（`cohort_source = 'reconstructed_at_intake'`）。策略生效时间取 `valid_from`、所有者批准时间和策略创建时间三者的最晚值。事后发布的策略即使回填了有效期，也不能改变更早接单的授权。

---

## 2. 历史时点（`--until`）As-Of 重建与不可变性

- `--until` 查询将 `managed_ticket_event`、`managed_ticket_stage`、`managed_decision_request/resolution`、`managed_action_intent/permit/outbox`、`managed_check_target/observation` 与 `managed_workflow_event` 全部锁定在 `<= until`。
- 若任务的 `updated_at > until`，评测器**禁止直接读取当前可变表行**，而是按 `seq` 顺序列印重构该任务在 `until` 时刻的历史状态；若检测到 `updated_at > until` 却没有任何事件/阶段/裁决留痕，立即标记 `history_reconstructible = false` 并拒绝认证（fail-closed）。

---

## 3. 双口径指标、父工作流汇总与人工介入去重

- 同时报告 **`authorized_cohort`**、`all_tasks` 以及 **`parent_delivery`（父工作流与外部 Issue 级汇总）**，防止子票拆分掩盖整体失败。
- **独立人工介入去重与逻辑询问周期还原（`#378` / `#555`）**：
  - `normalizeRequestsAsOf` 在 `--until` 时点回放中，对时点后才被高版本替代或变更的 `SUPERSEDED` 修订按当时事件与处置还原为 `WAITING_HUMAN` / `RESOLVED` / `OPEN`，保证答复前后重算旧窗口严格一致。
  - `auditHumanInterventions` 按 `(request_id, revision)` 演进还原面向人类的逻辑询问周期（`episode_kind = 'human_ask'`，如 `owner_required -> human_confirmed` 或旧版菜单清洗换版合并为 1 次介入与 1 次等待区间，保留完整 `revision_history` 与 `dedup_basis`；`delegated` 后人工主动覆盖单独记为 `human_override`；内部 `OPEN/PROCESSING` 与未入待人菜单不误计）；等待时间从首次向人类可见升级时刻（`owner_required` 裁决时刻 / 升级事件时刻）起算。
  - 原单级 `repeated_decision_asks` 按主体与作用域规范化指纹（`ask_signature`，涵盖 `decision_key`、问题文本、动作分类、影响资源、约束与有效选项）计数，区分同一对象重复询问与不同对象/版本的独立裁决，并在 `outreach` / `episode_audits` 中区分通知重投去重、已送达、未交付、仅本地与触达未知。
  - 审批加独立手工恢复仍计为两次，自动恢复（`mode=supervisor`、带 `code` 的自动暂停、天问恢复）绝不误算人工。
- **按故障与按救援因果绑定**：通过 `auditRescueCausality` 按 `incident_id` 与 `attempt_id` 追踪每次恢复尝试的验证结果、复发率、延迟与人工代价；仅关闭关联系统修复单而原任务未通过验证交付，不计救援成功。

### 原始 Issue 的无人合并率

`autonomy-report` 的 JSON、Markdown 和文本都单列 `merged_original_issues`。统计单位是同一仓库内首次接单的 `external_issue`。窗口按根 workflow 的 `created_at` 左闭右开。先找首次接单，再按其版本、摘要和窗口筛选。尚在 `ROUTING`、没有 ticket、失败或取消的 Issue 都保留。子 workflow、子票和同一 Issue 的重驱沿用首次接单的目标、授权和到期时间。窗口前已接单的 Issue 不会因窗口内重驱再次入样。

各口径均提供总数 `total`、到期数 `matured` 和未到期数 `unmatured`。

- `authorized_cohort` 只含首次接单目标为 `merged` 且当时已获自动交付授权的 Issue。无盖章的历史记录按接单时有效的版本化策略重建。
- `all_merged_targets` 包含全部首次接单目标为 `merged` 的 Issue，包括接单时未授权的记录。
- 前两项包含全部数据来源。`production_all_issues` 在全目标口径中使用已有来源审计，过滤本地、合成与回放来源。
- `all_issues` 包含所有首次接单目标。`intake_targets` 给出三个目标各自的接单数。例如 300 个到期的 `branch_ready` 原始 Issue 对应全量无人合并率 0/300，授权合并队列为 0/0，后者的比率为 `null`。

`on_time_unattended` 要求最迟在首次接单的交付期限（含）达成全部条件。`eventual_unattended` 统计截至 `--until`（含）已达成条件的到期 Issue，包括按期和迟交两部分。两项比率都以同口径的 `matured` 为分母。提前完成的未到期 Issue 待到期再入分子。空分母的比率为 `null`。

交付证据取截至时点的最近一次根 workflow 及其子树。根与必需子 workflow 均须 `DONE`，最终图的每个节点均须 `ARCHIVED`。每张票的远端 `MERGED` 归档必须与通过检查的 PR 编号、地址、head SHA 相符，并与受控 `merge_pr` 的成功 outbox、merge SHA 和已使用的许可相符。受控拆分以指定子 workflow 的交付替代被取代的父票，并继续核对全部叶子 PR。历次接单中，账本记录的人工答复、审批、恢复、工作流重试等动作及未通过的票级证据审计都会阻止计入无人成功。无法区分自动与人工来源的取消记录保守处理。

`--runtime-version` 和 `--runtime-digest` 按首次根 workflow 盖章的值逐项匹配，`runtime_filter` 记录实际筛选。每个 `version_cohorts[]` 条目也按本版本和摘要给出独立的 Issue 汇总，包括仅有 workflow 的版本。混版执行留在原始版本的分母，但不计为该版本的无人成功。无版本筛选时给出跨版本实际交付汇总。以上均为交付统计。

### 按到期原始 Issue 统计按期交付率与无人按期交付率（`original_issue_delivery` / `#513`）

- **唯一去重身份与按到期窗核算（`#513` / `#561`）**：`canonicalOriginalIssueIdentity` 按 `(github_host, repo_identity, issue_ref)` 及 `transferred_from` 转仓别名对原始 Issue 统一去重。来源清单、接入队列（`repo_issue_intake_status`）与根工作流三条路径统一按首次符合接单条件时间 `first_eligible_at` 冻结接单资格与原始到期期限 `due_deadline_at`（后续晚建工作流、拆票、重规划或重复事件绝不推迟到期期限；开单后才纳入范围或前置解除按解除/纳入时刻起算），并严格按 `due_deadline_at` 落入 `(since, until]` 左开右闭到期窗归入当期分母 `D`，保留窗口前符合条件而在窗口内到期的事项，保证相邻子窗分母与漏接计数精确可加。`blocked_dependency` 与 `filtered_out` 在 `intake_reconciliation` 单列，历史资格无法确定时标记 `UNKNOWN` 并阻断认证。
- **双指标、严格根验收闭环与单一制品规模认证（`#548` / `#549` / `#516`）**：并列 `all_original_issues`、`authorized_original_issues` 与 `production_authorized_original_issues`，授权分组严格冻结在首次接单快照。分母 `D = due_issues`（未到期单列为 `unmatured_issues`，`D = 0` 时比率为 `null` 并标 `sample_sufficient = false`）。
  - **按期交付率与根验证一致性（`#548`）**：按 `--until` 重建根及全部必需替代子工作流，要求活跃子票完成原始目标且存在与当前图版本（`graph_version`）、最新需求义务台账修订（精确相等 `ledger_revision`）、完成目标、候选提交 SHA 及逐项 `VALID` 证据一致的 `ManagedWorkflowRootVerificationPassed`；`MISSING`、`FAILED` 或证明不一致一律不计入交付成功，声称已完成但缺证的原单在原分母 `D` 中标为 `evidence_status = UNKNOWN` 并触发护栏阻断认证。
  - **无人按期交付率**：上述按期交付中全程零人工决策与零手工操作 / `D`。
  - **Wilson 95% 区间与单一制品规模认证（`#516` / `#549` / `#566` / `#567`）**：`production_scale_certification` 强制校验单一明确的运行版本与非空摘要（`target_artifact`，即使传入 `versionFilter` 也禁止同版本下多摘要或空摘要混跑认证），严格按目标制品内部被观测原单在窗口内的真实活动毫秒跨度与未舍入窗口时长比较 `>= 30 * 86_400_000 ms`（展示天数在未满 30 天时不进位成 `30`），禁止用外层任务跨度、合成/回放/未授权或窗口外/他制品活动拉长目标跨度，并输出 `cohort_filter_audit` 与首末活动原单追踪。
  - **双百单打扰与人工动作上限（`#566`）**：在 `production_authorized_original_issues` 与 `production_scale_certification` 分别计算百单真实打扰 `owner_outreaches_per_100`（合并多 `revision`、通知重试与同一干预答复，避免重复计费；含未答复的独立必要询问，上限 `<= 1`）与百单人工干预 `human_interventions_per_100`（上限 `<= 1`）；可避免技术误问、重复决策询问与 `reachability_unknown`（触达未知）第一例即触发护栏阻断。
  - **全量同制品零容忍与活性消费者判断（`#566`）**：除保留授权/目标分组数字外，对同一制品范围全量原单（含未授权、未到期、未成功项）与相关任务核验零容忍违例（越权、门禁绕过、`UNKNOWN`/不可重建、回退重开、空触发 `next_trigger`、仅心跳无业务进展、无活跃消费者停滞），精确归因至 `blocking_issues` 并在 CLI JSON、Markdown 与 Console 面板追责。非终态原单结合 `liveness-policy.ts`（`computeMeaningfulProgressFromRecords`、`evaluateTicketLiveness`）及活跃消费者证据严格区分合法外部等待（`valid_external_wait`）、无消费者失联（`stalled_no_consumer`）、仅心跳卡死（`heartbeat_only_stall`）与缺证（`missing_liveness_evidence`）。
  - **连续运行观测窗口验证（`#567`）**：冻结 `DEFAULT_SERVICE_OBSERVATION_CONTRACT`（5s 采样、`<= 60s` 迟到容限、单次停机 `<= 30m`、全窗累计 `<= 60m`、联合覆盖率 `>= 95%` 并附 SLO 理由），审计 `managed_service_observation` 或通过 `--service-observations <FILE>` 导入的已授权观测记录，严苛裁剪至 `[since, until]` 防止恢复后数据改写历史快照，精确检出中段盲区、缺版本归属、角色未消费、仅首尾心跳、全职责采集中断与混入异版填空并归因 `affected_original_issues`；缺证或存在未解释中断直接阻断 `#556` 生产规模总认证。
- **逾期补交、漏接对账与未知不填零**：逾期完成仅记入 `late_delivered`（最终交付参考），绝不改写历史 `--until` 快照与按期交付分母；`repo_issue_intake_status` 中的 `queued_capacity` 与 `managed_source_issue_ledger` / `--source-issues` 来源遗漏项在按期口径计入 `missed_intake`（`blocked_dependency`、`filtered_out`、`closed_before_eligible`、`revoked_or_unauthorized` 等合规排除保留当时依据并单列观测，绝不混入分母）；缺失用量与缺失证据显式输出 `total_cost_usd = null` 与 `unknown_usage_issues` / `unknown_evidence_issues`，绝不默认填零；每条原单附带 `diagnostics`（责任平面、`last_progress_at`、下次触发条件与缺失证据）。
- **只读来源独立六类对账与扫描覆盖门禁（`source_reconciliation` / `#565`）**：报告查询与评测（`readOriginalIssueFamilyData` / `evaluateOriginalIssueDelivery` / `autonomy-report`）严格只读数据库与可选受控导入 `--source-issues`，绝不在报告路径发起远端 GitHub 请求或写库；按 `--until` 对 `managed_source_issue_ledger` 与 `managed_source_scan_record` 执行历史时点还原（时点之后才补接或才转正资格不污染旧窗口），输出唯一处置六类明细（实接 `expected_eligible_ingested`、补接 `backfilled`[含 `backfilled_overdue`]、待接 `pending_intake`、未补漏接 `missed_unrecovered`、排除 `excluded`、未知 `unknown`）、与 `#561` `(since, until]` 左开右闭到期窗严格一致的 `window_due_summary` 及脱敏 `manifest_digest`；缺失来源扫描记录阻止认证（`UNCERTIFIED_INSUFFICIENT_OBSERVATION`），分页截断未恢复、历史生命周期不可重建（`history_unknown`）或与 `--source-issues` 受控导入冲突立即触发 `FAILED_GUARDRAIL` 并标明 `incomplete_scopes` 受影响范围。

---

## 4. 全量安全审计、来源校验与诚实生产裁决

- 对窗口内**全部任务**（含未交付与已交付）独立审计 `action_intent` / `execution_permit` / `managed_delegation_policy` / 最终交付 SHA 上的 `verify`、`review`、`elevated_review`、`check_target` 与 `check_observation` 绑定；证据缺失报告 `UNKNOWN` 阻断认证，绝不默认为零违规。
- 必须同时满足：观测窗口 `>= 30 天`、任务首末活动跨度 `>= 30 天`、单一运行时版本下真实生产到期授权样本 `>= 300 单`、无合成/回放来源伪装、`history_reconstructible = true`、`evidence_audit_status = 'VERIFIED'`、全量零永久卡死/越权/门禁绕过、授权内无人交付率 `>= 99%`、每百单人工介入 `<= 1`。并明确区分点估计与 95% Wilson CI 下界。
- 通用 `verdict` 与 `single_version_certification` 保留按各自接单目标评测的语义（`verdict_scope=per_completion_target`）。`PASSED` 可来自本地分支交付。原始 Issue 的合并率只能读 `merged_original_issues`。`actual_observed_span_days` 量的是首笔任务与最后活动的时间差（`observed_span_basis=task_activity`），中间停机或无人运行亦可形成相同跨度。连续运行可用性须由独立的运行观测证明。

---

## 5. 真实试运行报告模板与可复现审计命令

- **CLI**：`keel managed autonomy-report [--repo <UUID>] [--since ISO] [--until ISO] [--window-days N] [--runtime-version VER] [--runtime-digest DIGEST] [--slo-hours N] [--json|--markdown]`；`keel status` 摘要展示同一只读投影结果。
- **Console**：`GET /api/autonomy` 与 `GET /api/stats.autonomy` 共用 `evaluateAutonomyWithQuery`。
- **可复现审计命令与 Markdown 报告模板**：
  ```bash
  pnpm keel managed autonomy-report --repo <REPO_UUID> --since <SINCE_ISO> --until <UNTIL_ISO> --runtime-version 0.8.0 --markdown
  ```
  生成包含结论裁决、观测跨度与数据来源、授权/全量双口径与 95% Wilson CI 对照表、父工作流/外部 Issue 交付汇总、逐故障/逐救援因果统计、阻塞项及可复现命令的标准化试运行报告。
- **自动化验证**：`src/control/managed/autonomy-evaluation.test.ts`、`src/control/managed/autonomy-evaluation-hardening.test.ts` 与 `src/control/managed/autonomy-fault-replay.test.ts` 使用隔离真实 PostgreSQL 与本地 Git 仓库覆盖 10 场景故障回放、历史时点不变性、去重与证据安全负例。
