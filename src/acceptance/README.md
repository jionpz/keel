# Keel 验证与验收分层（jstack managed）

Keel 将工程验证分为四个严格区分的状态层级——**前一层通过绝不等于后一层已达成**：

| 层级 | 触发入口 | 证明内容 | **不能**证明 |
|---|---|---|---|
| 1. `deterministic_ci` | `pnpm run check`、`pnpm run test:git234`、`pnpm run check:package` | 静态边界 C1–C4、PG 16 隔离集成、Git 2.34.1 + 新版兼容、仅生产依赖包启动 | 真实模型、真实 GitHub 交互、连续 30 天生产表现 |
| 2. `isolated_real_acceptance` | `pnpm run acceptance:campaign`、`pnpm run test:acceptance` | 正式安装包 `keel serve` + 隔离 PG 16 + 专用验收仓 + 真实 Harness 的端到端交付与故障恢复 | `#362` 真实生产 30 天 / ≥300 单认证 |
| 3. `trial_canary` | 0.x Tag Release（`.github/workflows/release.yml`） | 不可变制品校验、小范围受控试用 | 1.0 稳定版就绪或 99% 生产达标 |
| 4. `production_99_certified` | `keel managed autonomy-report --runtime-version <v> --runtime-digest <d>` | 同一明确版本与摘要、连续 ≥30 天、≥300 到期真实生产授权任务、≥99% 无人交付、零永久卡死/越权/门禁绕过 | — |

## 现有真实/隔离验收测试套件

- [github-pr.acceptance.test.ts](./github-pr.acceptance.test.ts)：验证 `GitCliPushGateway` 与 `GitHubProvider` 的 PR 创建、幂等复用、CI 等待与清理。
- [zero-touch-merge.acceptance.test.ts](./zero-touch-merge.acceptance.test.ts)：验证真实 `GitHubProvider` 下的正常 Issue→PR→Merge 交付与 `.github/workflows/**` 红线停靠。
- [campaign-runner.ts](./campaign-runner.ts) + [scripts/acceptance-campaign.ts](../../scripts/acceptance-campaign.ts)：受控预算/并发/隔离仓库保护的无人值守验收战役编排器，固定打标 `data_provenance: 'synthetic'`，绝不污染 `#362` 生产样本。

## 可复跑命令

### 1. 确定性 CI 与真实 Git 2.34.1 回归

```bash
# 全量检查（C1-C4、PG16、Vitest、tsc/vite build、CLI smoke）
pnpm run check

# 真实 Git 2.34.1 确定性回归（CI 在 ubuntu:22.04 容器中以 KEEL_REQUIRE_GIT_234=1 运行）
pnpm run test:git234

# 仅生产依赖候选包检查
pnpm run check:package
```

### #589 原生前置与 20+1 对照

```bash
pnpm run check:isolated -- pnpm exec vitest run \
  src/ingress/poller.test.ts src/control/managed/action-gateway.test.ts \
  -t '#589'
```

前置样本在合成 GitHub 响应上运行实际 Provider；2→1→0→0 只驱动一次。20+1 样本在隔离迁移库和本地 bare Git 产生实际 outbox 与续接证据；A 原调度三轮未看到健康仓，B 仅改变试验排序并仅核销一次，没有实际 GitHub 写入。对照展示现有缺陷和隔离替代，不证明最终交付或整个盲测的五类事件已运行。

同原单组合回放：`pnpm run check:isolated -- pnpm exec vitest run src/acceptance/check-fault-replay-pg.test.ts`。两 seed 对调实际 PR 评论截断、CI 未触发的发生顺序并核实独立数据库事件、当前 HEAD 门禁与真实 Git merge；合并后对照旧根租约拒绝和新验收一次结算。合并前，同一原单还要消费晚到的受信规范：阻止旧合并待办，拒绝旧验证账本，在同一个 PR 对新提交重新检查并核对真实合并制品。同一原单首次认领前也会遇到同路径持有者，使用逻辑时钟跨过 15 分钟等待窗，观察有效进展重查、零尝试、零询问和持有者退出后恰好一次唤醒；退出的是无原单的合成持有者。无人组覆盖热点等待、评论截断、规格补充、根租约过期，以及额外 CI 故障。单独的本人组在两 seed 的同原单注入第五类业务取舍，经过实际卡片、模拟渠道实投、版本拒绝、真实接纳和内容交付；明确记一次本人干预、不计无人交付。回答者和 GitHub 渠道均为合成；只证明本地两种被验证路径，不能将全局盲测 `fault_schedule` 升为已运行，也不是生产 SLA。

### 2. 隔离环境无人值守验收战役

下面的 CLI 校验隔离验收仓、安装目录中的 `RELEASE_MANIFEST.json`、GitHub 写凭据、真实 Harness 与可用数据库，并在已安装候选制品上执行全部 8 个战役场景（其中 3 个场景走真实隔离 GitHub + Claude CLI + Postgres，5 个高故障率/并发/回滚场景走真实候选制品 `dist/` + 隔离 Postgres + 本地 bare Git 仓库确定性重放），同时记录 `execution_mode`、模拟边界、冻结对照样本 `base-01`..`base-09` 对比与 `residual_resources`。

```bash
export KEEL_GITHUB_TOKEN="$(gh auth token)"
export KEEL_ACCEPTANCE_REPO="https://github.com/your-org/keel-acceptance-sandbox.git"
export KEEL_HARNESS="claude"

pnpm run acceptance:campaign -- \
  --install-dir "<install-dir>" \
  --repo "$KEEL_ACCEPTANCE_REPO" \
  --authorized-repo "github.com/your-org/keel-acceptance-sandbox" \
  --harness "$KEEL_HARNESS" \
  --allow-upgrade-scenario \
  --run-id "acc-run-01" \
  --state-dir "<state-dir>" \
  --max-tasks 16 \
  --max-cost-usd 5 \
  --out-json "<state-dir>/campaign-report.json" \
  --out-md "<state-dir>/campaign-report.md"
```

使用相同 `--run-id` 与 `--state-dir` 重复执行同一命令时，执行器从账本对账已终结场景并返回幂等结果（`duplicate_actions: 0`）。若仅需校验前置条件而不触发真实执行，可追加 `--preflight-only`（此时输出 `NOT_RUN`）。

实机分支的账本还记录有效仓库规则摘要。仅从已授权目标只读取得仓库合并设置、有效 Rulesets 和已启用的经典分支保护；只保留规范化摘要，不把响应原文或凭据写到账本。规则行或 JSON 键换序不改变摘要；审批、队列等规则内容变化不能继承同 run 的旧结果。接口无权限、缺页、字段不全或结算时规则改变，不计通过；旧实机账本无规则摘要时保留原来的身份和结论，不改写为新证据。`--preflight-only` 未观测实机规则，不是规则证明。纯本地 PG/Git 回放不依赖真实仓库规则，仍只证明隔离现象。以上只读路径有合成对照，不是 GitHub 实测，也不证明远端规则全程未变。

复制、移动或重跑到另一目录的确定性账本可用
`pnpm run acceptance:campaign -- --summarize-trials <ledger-a.json> <ledger-b.json>`
只读去重。输出保留同指纹失败、中断、通过的记录，不连接数据库、不运行场景、不把重复回执变成独立试验；未知或旧账本会列为排除。此报告不代表新的真实验收或生产资格。

### 诚实状态说明

只有所选场景全部通过才汇总为 `PASSED`。全部未运行时返回 `NOT_RUN`；部分通过但仍有未运行或样本不足的场景时返回 `INSUFFICIENT_SAMPLE`。如本轮只验收部分场景，通过 `--scenarios` 明确指定范围。显式选择升级场景仍需独立的升级授权。

- 若缺少隔离验收仓、GitHub 凭据、真实 Harness 凭据或已安装发行清单，战役固定返回 `BLOCKED_MISSING_PREREQ` 或 `NOT_RUN`（非 `PASSED`），严禁以 stub 结果冒充真实验收。
- 所有战役指标同时记录打断次数、人工实际处置时间（`human_action_ms`，区别于等待人工耗时 `human_wait_ms`）、恢复延迟与交付成本；若未提供基线采样方法，`attention_savings_methodology` 保持 `null`。
- **真实原单七源交叉核验（#563）**：实机样本严格绑定原单、根工作流、有效需求版本、目标、候选提交与原到期时间，必须同时核对事实库根验收（`ManagedWorkflowRootVerificationPassed`）、检查观测、动作 outbox/回写、安装版 `managed autonomy-report --json`、实际 Git 树内容/手工提交、远端 PR 关联时间线（关闭早于结算或查询失败立即阻断）与人工事件分类；`base-07` 通过真实业务偏好请求与 `managed ticket-answer` 自动续跑，PR `approve` / `reject` / 陈旧 SHA 拒绝（`STALE_EVIDENCE`）由 `base-08` 独立提供可核验证据，保护组样本绝不计入交付成功分子。
