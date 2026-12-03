/**
 * Fact Plane —— 唯一事实来源。
 *
 * 硬约束：只由 Control Plane 写入。Execution Plane 对本层无写权限，
 * 其产出必须走 Proposal 通道由 Control Plane 校验后代为落盘。
 * 见 docs/03-domain-model.md §4 写权限矩阵、不变量 I5。
 *
 * 代码层面由 .dependency-cruiser.cjs 的 execution-must-not-write-fact 规则强制；
 * 外部 Harness 进程由执行器环境变量 allowlist（无 DB 连接串）与 OS 沙箱网络拒绝隔离；
 * Keel 进程内模块的写入纪律由数据库 GRANT（migrations/1000000000000_initial-schema.sql：
 * keel_execution 对 artifact / event / feedback / task 一律无权限,
 * 写 artifact 的唯一通道 keel_commit_artifact 也只授 keel_control）约束，
 * 反例固化在 src/fact/invariants.test.ts。
 *
 * blob 大 body 落库见 src/fact/blob.ts（ADR-0004,256 KB 阈值）。
 * ⚠️ blob 是**进程存储**(不经 DB 授权),I5 的 DB 平面强制不覆盖它 ——
 * 见 blob.ts 头注(R13,issue #23)。
 */
export const PLANE = 'fact' as const
