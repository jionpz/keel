# 后端规范 · 无人值守生产自治评测与故障回放（`#362` / `#365` / `#378`）

> 本文描述 `src/control/managed/autonomy-evaluation.ts`、`src/control/managed/autonomy-evaluation-audit.ts`、接单资格不可篡改盖章、历史时点 as-of 重建、全量证据审计与试运行报告模板。架构背景见 [ADR-0023](../../adr/0023-autonomy-first-runtime.md)。

---

## 1. 接单队列资格盖章与固定交付期限（不可事后剔除）

- 在创建 `managed_workflow`（`ManagedWorkflowBound` 事件）与 `managed_ticket_task`（`handoff.intake_autonomy_cohort` 与 `ManagedTicketBound` 事件）的同一 Control Plane 事务内调用 `computeIntakeAutonomyCohortInTx`。
- 接单即固定写入队列资格、`runtime_version`、`package_digest`、`delivery_slo_ms`、`maturity_deadline_at`（默认 24h）与 `observation_protocol_version`（`keel-autonomy-eval-v2`）。
- **严格区分到期与未到期**：未到达 `maturity_deadline_at` 的任务独立统计在 `unmatured_tasks` / `unmatured_breakdown`，不提前计入成功分子或失败分母；已到期任务（含到期失败、取消、超时、卡单）一律留在 `matured_tasks` 分母中。
- 缺少显式盖章的早期记录由评测器按 `created_at` 时刻有效策略（且尊重后继策略生效时间 `valid_from`）进行时间旅行重建（`cohort_source = 'reconstructed_at_intake'`）。

---

## 2. 历史时点（`--until`）As-Of 重建与不可变性

- `--until` 查询将 `managed_ticket_event`、`managed_ticket_stage`、`managed_decision_request/resolution`、`managed_action_intent/permit/outbox`、`managed_check_target/observation` 与 `managed_workflow_event` 全部锁定在 `<= until`。
- 若任务的 `updated_at > until`，评测器**禁止直接读取当前可变表行**，而是按 `seq` 顺序列印重构该任务在 `until` 时刻的历史状态；若检测到 `updated_at > until` 却没有任何事件/阶段/裁决留痕，立即标记 `history_reconstructible = false` 并拒绝认证（fail-closed）。

---

## 3. 双口径指标、父工作流汇总与人工介入去重

- 同时报告 **`authorized_cohort`**、`all_tasks` 以及 **`parent_delivery`（父工作流与外部 Issue 级汇总）**，防止子票拆分掩盖整体失败。
- **独立人工介入去重**：按稳定 `intervention_id`（`decision:<request_id>:<revision>` 与 `manual:<operation_id>`）合并审计记录，区分发起请求（`human_requests_opened`）、人工动作（`human_actions_completed`）与真实等待区间；审批加独立手工恢复计为两次，同操作重复审计仅计一次，自动恢复（`mode=supervisor`、带 `code` 的自动暂停、天问恢复）绝不误算人工。
- **按故障与按救援因果绑定**：通过 `auditRescueCausality` 按 `incident_id` 与 `attempt_id` 追踪每次恢复尝试的验证结果、复发率、延迟与人工代价；仅关闭关联系统修复单而原任务未通过验证交付，不计救援成功。

---

## 4. 全量安全审计、来源校验与诚实生产裁决

- 对窗口内**全部任务**（含未交付与已交付）独立审计 `action_intent` / `execution_permit` / `managed_delegation_policy` / 最终交付 SHA 上的 `verify`、`review`、`elevated_review`、`check_target` 与 `check_observation` 绑定；证据缺失报告 `UNKNOWN` 阻断认证，绝不默认为零违规。
- 必须同时满足：观测窗口 `>= 30 天`、实际连续观测跨度 `>= 30 天`、单一运行时版本下真实生产到期授权样本 `>= 300 单`、无合成/回放来源伪装、`history_reconstructible = true`、`evidence_audit_status = 'VERIFIED'`、全量零永久卡死/越权/门禁绕过、授权内无人交付率 `>= 99%`、每百单人工介入 `<= 1`。并明确区分点估计与 95% Wilson CI 下界。

---

## 5. 真实试运行报告模板与可复现审计命令

- **CLI**：`keel managed autonomy-report [--repo <UUID>] [--since ISO] [--until ISO] [--window-days N] [--runtime-version VER] [--slo-hours N] [--json|--markdown]`；`keel status` 摘要展示同一只读投影结果。
- **Console**：`GET /api/autonomy` 与 `GET /api/stats.autonomy` 共用 `evaluateAutonomyWithQuery`。
- **可复现审计命令与 Markdown 报告模板**：
  ```bash
  pnpm keel -- managed autonomy-report --repo <REPO_UUID> --since <SINCE_ISO> --until <UNTIL_ISO> --runtime-version 0.8.0 --markdown
  ```
  生成包含结论裁决、观测跨度与数据来源、授权/全量双口径与 95% Wilson CI 对照表、父工作流/外部 Issue 交付汇总、逐故障/逐救援因果统计、阻塞项及可复现命令的标准化试运行报告。
- **自动化验证**：`src/control/managed/autonomy-evaluation.test.ts`、`src/control/managed/autonomy-evaluation-hardening.test.ts` 与 `src/control/managed/autonomy-fault-replay.test.ts` 使用隔离真实 PostgreSQL 与本地 Git 仓库覆盖 10 场景故障回放、历史时点不变性、去重与证据安全负例。
