# ADR-0023 · Autonomy First：从保守审批转向风险驱动的无人值守研发运行时

- **Status**: **Proposed** — 随 `#362` / `#363` 发布，确立风险驱动与仓库所有者可选开启的高自治策略基线（保守模式仍为新建仓库默认基线，待 `#364` / `#365` 完成真实试运行与生产评测后再决定是否转 `Accepted` 或调整默认预设）。
- **关联议题**: `#362`（总设计）、`#363`（Slice 2 统一风险授权与消除不必要审批）、`#361`（分支头漂移重验）、`#364`（Wave 2 天问主动监督与救援）、`#365`（Wave 2 99% 无人值守生产评测）、`ADR-0018`、`ADR-0019`、`ADR-0021`、`ADR-0022`。

---

## Context

`#169`、`#229`、`#233` 已为 Keel 建立确定性返工、Zero-Touch 自动合并红线与天问授权接纳基础。然而实际使用中，默认配置仍偏向保守拦截，导致常规可逆工程任务频繁停在 `PAUSED` 或 `WAITING_HUMAN`：

1. **路径与文件数红线过度保守**：修改 `migrations/**`、`.github/workflows/**`、`docs/schemas/**` 的 PR 与直接执行生产迁移被混为一谈，导致可经审查和测试验证的代码变更被直接降级等人。
2. **授权匹配粒度不足与固定审批项**：`scope_expansion`、`design`、`recovery` 与 `verify` 返工在许多可逆场景下无法通过 `DelegationPolicy` 委托放行；`policy-publish` 与 `register-repo` 也缺少开箱即用的高自治预设。
3. **瞬态观测失败缺少一次自动重观测**：PR checks 未触发或观测超时（`CHECK_NOT_TRIGGERED` / `CHECK_TIMEOUT`）在分支头与授权均有效时没有单次自动重观测窗口，加审在遇到短期 harness/超时抖动时也缺少退避重试。
4. **分支头变更导致永久暂停**：PR 分支头因外推、同步或 rebase 改变时，旧证据直接报 `HEAD_MISMATCH` 进入死等（已由 `#361` 作为基础缺陷独立修复）。

如果不在保持状态机唯一、三平面隔离与门禁完备性的前提下扭转“默认暂停等人”，后台研发的注意力成本将继续抵消自动化收益。

---

## Options

### Option A：复制第二套“高自治引擎 / 快速状态机”
- 为无人值守模式单独建状态机或跳过 `verify` / `review` / `required checks` / 精确 SHA 绑定。
- **拒绝**：违反唯一引擎原则、`C1–C4` 不变量与不可伪造证据底线，引入维护分裂与越权风险。

### Option B：保持保守默认，依靠人工逐条点击放行或散落特判
- 在各阶段打零散“跳过审批”开关，不统一风险边界。
- **拒绝**：无法审计授权范围、不可撤销，且注意力成本继续堆积。

### Option C：Autonomy First 统一风险授权与分波落地（选用）
- **单一状态机 + 统一授权源**：继续使用 `managed_workflow` / `managed_ticket_task` 与现有 `DelegationPolicy` + `repo` 配置，通过 `repo.autonomy_preset`（`conservative` | `high_autonomy`）与高自治 `DelegationPolicy` 预设（`autonomy-first-preset`）由所有者显式开启。
- **区分“修改敏感代码”与“执行生产副作用”**：在高自治预设下，`.github/workflows/**`、`migrations/**`、`docs/schemas/**` 不再作为默认阻断自动合并的硬红线，而是纳入强评审（`elevated_review` + 敏感代码评审清单）与 required checks 门禁；直接执行生产变更、未授权动作与越界改动仍严禁放行。
- **先调查与恢复、再可逆推进、最后升级人工**：
  - Wave 1（本 ADR 伴随交付）：`#361`（分支头漂移确定性重验）+ `#363`（停滞点盘点、高自治预设、等级式可逆性匹配、workflow 内 `scope_expansion` / `design` / `recovery` / `verify` 委托、`MT-059 AutoReobserve` 单次自动重观测、加审瞬态退避、调查先行指令）。
  - Wave 2（后续独立切片）：`#364`（天问主动自治监督与无 `DecisionRequest` 停滞救援）与 `#365`（99% 无人值守真实样本指标与生产评测；未完成真实运行观测前不宣称达成 99% 目标）。

---

## Decision

1. **Autonomy First 默认原则**：在所有者明确授予的风险边界内，运行时默认采用“确定性恢复 -> 授权内可逆推进与加强评审 -> 预算耗尽安全隔离/终结”的顺序处理异常；只有在触及 `must_stop` 动作、超出授权域（如跨出 workflow scope、不可逆审批缺精确规则、策略已撤销/过期）或业务歧义时才进入 `WAITING_HUMAN`。
2. **所有者显式启用高自治预设**：
   - `repo.autonomy_preset`（`conservative` 默认 / `high_autonomy` 高自治预设）由所有者通过 `keel register-repo --autonomy-preset high-autonomy --owner ... --confirm` 或 `keel managed policy-publish --preset high-autonomy --project ... --owner ... --confirm` 显式激活。
   - **不可静默扩大权限**：现有仓库与未传高自治预设的新建仓库保持 `conservative` 基线；所有者随时可通过 `policy-revoke` 秒级撤销。
3. **敏感代码变更与生产执行分离**：
   - `high-autonomy` 将 `.github/workflows/**`、`migrations/**`、`docs/schemas/**` 定义为**敏感代码路径**（`HIGH_AUTONOMY_SENSITIVE_CODE_PATHS`）：允许在 `required checks` 全绿与独立 `elevated_review` 0 findings 通过后按 `merged` 自动合并；
   - 任何涉及生产执行、密钥写入、禁用/跳过验证门禁、强制历史覆写（`must_stop`）或所有者显式配置的 `repo.protected_paths` 仍严格阻断。
4. **确定性单次自愈与预算硬顶**：
   - 新增 `MT-059`（`PR_CHECKS_FAILED` -> `AutoReobserve` -> `CHECKING`），当 `CHECK_NOT_TRIGGERED` / `CHECK_TIMEOUT` 发生且分支 head、PR 与授权未失效时自动消耗唯一 1 次无人类介入重观测机会，二次仍失败再升 `WAITING_HUMAN`。
   - `elevated_review` 遇 `HARNESS_UNAVAILABLE` / `RUN_TIMEOUT` 时与普通阶段一致走退避重跑，耗尽预算再安全降级为 `PR_READY + WAITING_HUMAN`。

---

## Consequences

- **正收益**：
  - 为 `must-stop` / `approval` / `PAUSED` / `WAITING_HUMAN` 建立可审计的全量台账与风险依据；
  - 开启高自治预设的仓库可在触及迁移 SQL、CI 工作流或 schema 的正常 PR 中实现零人工审批合并，同时维持 100% 精确 SHA 门禁、加强评审与预算硬顶；
  - 零新增数据库表（维持 27 张 `ACTIVE_TABLES`），零第二套状态机，完全符合 `C1–C4`。
- **边界与待办**：
  - `#364`（天问主动监督救援）与 `#365`（30 天 / `≥300` 任务真实观测窗的 99% 无人工交付率评测）仍待 Wave 2 交付；在真实运行统计完成前，本文不得作为“已达成 99% 指标”的依据。
