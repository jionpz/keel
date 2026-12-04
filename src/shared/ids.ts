/**
 * 跨平面共享的标识符类型。
 *
 * 供 Execution Plane（adapters / model-routing / tool-policy）、Control Plane（managed）
 * 与 CLI 共用的能力/角色/阶段/默认值定义。
 */

// ─────────────────────────────── Stage / Role ───────────────────────────────

export const STAGES = [
  'pm',
  'brainstorm',
  'critic',
  'rfc_draft',
  'develop',
  'qa',
  'review',
  'revise',
] as const
export type Stage = (typeof STAGES)[number]

/** 每个 PR 外部审核返工的默认轮数上限 */
export const DEFAULT_REVIEW_MAX_ROUNDS = 2

export const ROLES = [
  'PM',
  'Critic',
  'Developer',
  'QA',
  'Reviewer',
  'Architect',
  'Security',
] as const
export type RoleId = (typeof ROLES)[number]

// ───────────────────────────── Harness 能力 ─────────────────────────────
// 定义处：docs/05-contracts/harness-adapter.md §1.1

export const CAPABILITIES = [
  'CAP-HEADLESS',
  'CAP-UNTRUSTED_WORKSPACE',
  'CAP-STRUCTURED_OUTPUT',
  'CAP-RESUME',
  'CAP-STREAM',
  'CAP-COST',
  'CAP-PERMISSION',
  'CAP-INTERRUPT',
  'CAP-PROBE',
  'CAP-MODEL_OVERRIDE',
] as const
export type CapabilityId = (typeof CAPABILITIES)[number]

/** 能力级别。注意 CAP-UNTRUSTED_WORKSPACE 不在分级内 —— 它是准入条件而非档次 */
export const HARNESS_TIERS = ['L0', 'L1', 'L2'] as const
export type HarnessTier = (typeof HARNESS_TIERS)[number]

/** 各级别的必备能力（docs/05-contracts/harness-adapter.md §1.2，与 tierOf 一致） */
export const TIER_REQUIREMENTS: Readonly<Record<HarnessTier, readonly CapabilityId[]>> = {
  L0: ['CAP-HEADLESS'],
  L1: ['CAP-HEADLESS', 'CAP-RESUME'],
  L2: ['CAP-HEADLESS', 'CAP-RESUME', 'CAP-STREAM', 'CAP-COST'],
}
