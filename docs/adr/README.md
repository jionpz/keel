# 架构决策记录（ADR）

每份 ADR 记录一个不可轻易推翻的选型，含 `Context / Options / Decision / Consequences / Status`。

## 索引

| ADR | 主题 | Status |
|---|---|---|
| [0001](./0001-record-architecture-decisions.md) | 采用 ADR 记录架构决策 | **Accepted** |
| [0002](./0002-implementation-language.md) | 实现语言与运行时 | **Accepted** — TypeScript / Node |
| [0003](./0003-workflow-engine.md) | Workflow engine 选型 | **Accepted**（2026-08-26 查证通过） |
| [0004](./0004-persistence.md) | 持久化与 Artifact 存储 | **Accepted** — 实现已交付并验证（2026-08-26 复核） |
| [0005](./0005-harness-support-tiers.md) | Harness 支持优先级与 capability 分级 | **Accepted** — Claude Code + OMP 首批（2026-08-23 修订） |
| [0006](./0006-session-recovery.md) | Session 恢复策略 | **Proposed** — restore 双路径未实现，刻意不转 Accepted（2026-08-26 复核） |
| [0007](./0007-migration-and-query-layer.md) | 迁移工具与查询层 | **Accepted** — node-pg-migrate + raw pg |
| [0008](./0008-wall-clock-semantics.md) | 墙钟语义：Run 级预算 | **Accepted** — 实现已落地，五连 5/5 验证（2026-10-25 追认） |
| [0009](./0009-liveness-by-progress.md) | 卡死判定按进展信号，而非总耗时 | **Accepted** — 2026-11-05，实现已落地并通过全量验证 |
| [0010](./0010-workflow-jstack.md) | 开发工作流全员迁移到 jstack，Trellis 退役 | **Accepted** — 2026-11-07 |
| [0011](./0011-jstack-tianwen-runtime.md) | jstack 为主工作流，天问作为项目用户代表 | **Accepted** — 产品方向与职责边界已采用；持续试运行与生产准入未完成 |
| [0012](./0012-pr-merge-completion.md) | S-DONE 以 PR 合并为准，未合并关闭可重驱动 | **Accepted** — 2026-11-12，issue #132 方案 A |
| [0013](./0013-console-work-item-projection.md) | 控制台唯一 WorkItem 投影，底层事实分离 | **Accepted** — 2026-11-14，消融实验后落地 |
| [0014](./0014-managed-private-git.md) | managed 私有 Git 副本与沙箱成员回收 | **Accepted** — 2026-11-17，issue #144 |
| [0015](./0015-console-react-spa.md) | 控制台前端升级为 React + Ant Design + Vite SPA | **Accepted** — 2026-11-28，owner 要求完全重构并选择 antd |
| [0016](./0016-managed-read-git-snapshot.md) | managed 调查与规划读取改为 Git 对象快照 | **Accepted** — 2026-12-03，owner 接受 RFC Q1 推荐（#207） |
| [0017](./0017-managed-ingress-baseline.md) | managed GitHub issue ingress 基线获取与本地工作区只读边界 | **Accepted** — 2026-12-03，owner 接受方案（c）（#215） |
| [0018](./0018-zero-touch-merge-autonomy.md) | Zero-Touch Merge 与红线分级自治 | **Accepted** — 2026-12-04，Spec #229，T1 #230 |
| [0019](./0019-post-zero-touch-governance-and-visibility.md) | Post-Zero-Touch 治理分级、受控介入通道与可见性增强 | **Accepted** — 2026-12-04，Spec #240，T1 #244 |
| [0020](./0020-remove-legacy-v01-and-linux-sandbox.md) | 清理 legacy-v01 工作线并接入 Linux bubblewrap 执行沙箱 | **Accepted**（沙箱条款已由 [0021](./0021-host-harness-execution-and-codex.md) 取代） |
| [0021](./0021-host-harness-execution-and-codex.md) | 退役执行器沙箱、归还用户 Harness 配置并接入 Codex | **Accepted** — 2026-12-05，Owner 明确授权 |
| [0022](./0022-retire-ceremony-subsystems.md) | 退役 JT-01 独立调查、JT-05 记忆摘要、JT-07 试运行账本与自动化令牌通道 | **Accepted** — 2026-12-06，架构收敛 `slim-50` |
| [0023](./0023-autonomy-first-runtime.md) | Autonomy First：从保守审批转向风险驱动的无人值守研发运行时 | **Proposed** — `#362` / `#363` 统一风险授权与高自治预设基线 |
| [0024](./0024-ai-native-autonomous-cycle.md) | AI Native 极简自治闭环：自主工作轮次、天问主动协调、前置集成与可解释预算账本 | **Accepted** — 2026-12-09，`#428` 与 `jstack#187` |
| [0025](./0025-read-only-work-inspection.md) | CLI 与 MCP 共享只读工作项查询 | **Accepted** · #433 |
| [0026](./0026-unattended-three-hard-lines.md) | 无人值守三条硬底线：取消固定回合/经验硬顶，预算按所有者显式配置 | **Accepted** · 2026-12-11，Spec #486 |
| [0027](./0027-one-durable-delivery-path.md) | GitHub 观察、交付决策与远端写入分离 | **Accepted** |
| [0028](./0028-protocol-ceiling-and-overridable-default-package.md) | 协议 2.x 解耦、控制面权限天花板与内置可覆盖默认路线包 | **Accepted** — 2026-12-25 |

## Status 语义

| Status | 含义 |
|---|---|
| `Proposed` | 已论证并给出推荐，**但未经 owner 拍板**。可指导开工，不可当作定论 |
| `Accepted` | 已拍板。推翻需要新的 ADR |
| `Superseded by NNNN` | 被后续决策取代，**保留不删** |

⚠️ 标记表示该 ADR 依赖的外部事实**尚未查证完成**（本次会话推理网关持续 429）。
待查证清单见各 ADR 的 Consequences 与 Git 标签 `archive/legacy-v01-final` 中的研究记录。
