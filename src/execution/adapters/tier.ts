/**
 * 由 capability 集合推导 tier。
 *
 * `ADR-0005`（2026-08-23 修订）：
 *
 * > 阶梯只是给人看的摘要，**不参与决策**。
 * > 驱动运行时行为的是降级矩阵，它本来就是按能力逐条的。
 *
 * 修订前的定义把 CAP-STRUCTURED_OUTPUT 放进 L1，
 * 结果接入 OMP 时发现它具备 RESUME/STREAM/COST/PERMISSION 却没有结构化输出 ——
 * 按旧定义只能标 L0，而 L0 意味着「每轮重新物化上下文」，
 * 对一个 resume 省两个数量级 token 的 harness 是完全错误的描述。
 *
 * 根因：线性阶梯假设能力是**嵌套**的，实际它们是**正交**的。
 */

import type { HarnessDescriptor } from '../../contracts/harness-adapter.js'
import type { CapabilityId, HarnessTier } from '../../shared/ids.js'
import { TIER_REQUIREMENTS } from '../../shared/ids.js'

export interface HarnessGateCapabilitySpec {
  readonly harnessId: 'omp' | 'claude' | 'pi' | 'codex' | 'opencode'
  readonly tier: HarnessTier
  readonly supportsUntrustedWorkspace: boolean
  readonly supportsStreamProgress: boolean
  readonly supportsNativeResume: boolean
  readonly nativeSessionOptionalForKeelGates: boolean
  readonly abortPreservesSessionRef: boolean
  readonly verifiedMode: 'live_probe_and_replay' | 'fixture_replay'
  readonly notes: string
}

/**
 * omp / pi / claude / codex 的门禁与身份支持矩阵（单一事实源）。
 * Keel 的阶段门禁由 Control Plane 基于 canonical execution identity 与工作树 SHA 强制执行，
 * 不依赖上游 CLI 是否发射原生 Session ID；缺少 CAP-HEADLESS 或 CAP-UNTRUSTED_WORKSPACE 时拒绝降级交付。
 */
export const HARNESS_GATE_SUPPORT_MATRIX: Readonly<Record<string, HarnessGateCapabilitySpec>> = {
  omp: {
    harnessId: 'omp',
    tier: 'L2',
    supportsUntrustedWorkspace: true,
    supportsStreamProgress: true,
    supportsNativeResume: true,
    nativeSessionOptionalForKeelGates: true,
    abortPreservesSessionRef: true,
    verifiedMode: 'fixture_replay',
    notes:
      'OMP --mode=json 发射 session/message_end/agent_end；缺失 session 事件时由 Keel execution_id 兜底门禁。',
  },
  claude: {
    harnessId: 'claude',
    tier: 'L2',
    supportsUntrustedWorkspace: true,
    supportsStreamProgress: true,
    supportsNativeResume: true,
    nativeSessionOptionalForKeelGates: true,
    abortPreservesSessionRef: true,
    verifiedMode: 'fixture_replay',
    notes:
      'Claude --output-format stream-json 增量解析，保留 system/result session_id；缺失时仍强制 Keel 门禁。',
  },
  'claude-code': {
    harnessId: 'claude',
    tier: 'L2',
    supportsUntrustedWorkspace: true,
    supportsStreamProgress: true,
    supportsNativeResume: true,
    nativeSessionOptionalForKeelGates: true,
    abortPreservesSessionRef: true,
    verifiedMode: 'fixture_replay',
    notes: 'claude-code 为 claude 别名；与 claude 共用门禁支持契约。',
  },
  pi: {
    harnessId: 'pi',
    tier: 'L0',
    supportsUntrustedWorkspace: true,
    supportsStreamProgress: true,
    supportsNativeResume: false,
    nativeSessionOptionalForKeelGates: true,
    abortPreservesSessionRef: true,
    verifiedMode: 'fixture_replay',
    notes: 'Pi 无 CAP-RESUME；仍强制 Keel canonical execution identity 与阶段/提交门禁。',
  },
  opencode: {
    harnessId: 'opencode',
    tier: 'L0',
    supportsUntrustedWorkspace: true,
    supportsStreamProgress: true,
    supportsNativeResume: false,
    nativeSessionOptionalForKeelGates: true,
    abortPreservesSessionRef: false,
    verifiedMode: 'live_probe_and_replay',
    notes: '独立 OpenCode 2 进程仅接受本阶段工具，不恢复未验证的原生会话。',
  },
  codex: {
    harnessId: 'codex',
    tier: 'L1',
    supportsUntrustedWorkspace: true,
    supportsStreamProgress: true,
    supportsNativeResume: true,
    nativeSessionOptionalForKeelGates: true,
    abortPreservesSessionRef: true,
    verifiedMode: 'fixture_replay',
    notes:
      'Codex --json 从 thread.started 获取 thread_id；在无 CODEX_SESSION_ID 子壳中仍由 Keel 门禁强制生效。',
  },
}

export interface HarnessGateCompatibilityResult {
  readonly compatible: boolean
  readonly harnessId: string
  readonly enforcementMode: 'keel_canonical_enforced' | 'unsupported_gate'
  readonly missingRequiredCapabilities: readonly CapabilityId[]
  readonly nativeSessionRequired: false
  readonly spec: HarnessGateCapabilitySpec | null
  readonly reason: string
}

/** 评估给定适配器描述符是否具备 Keel 托管阶段门禁与隔离所需的最低硬件/协议能力。 */
export function assessHarnessGateCompatibility(
  descriptor: Pick<HarnessDescriptor, 'harness_id' | 'capabilities'>,
): HarnessGateCompatibilityResult {
  const normalized = descriptor.harness_id.trim().toLowerCase()
  const spec = HARNESS_GATE_SUPPORT_MATRIX[normalized] ?? null
  const missing: CapabilityId[] = []
  if (!descriptor.capabilities.includes('CAP-HEADLESS')) {
    missing.push('CAP-HEADLESS')
  }
  if (!descriptor.capabilities.includes('CAP-UNTRUSTED_WORKSPACE')) {
    missing.push('CAP-UNTRUSTED_WORKSPACE')
  }
  if (missing.length > 0 || spec === null) {
    return {
      compatible: false,
      harnessId: descriptor.harness_id,
      enforcementMode: 'unsupported_gate',
      missingRequiredCapabilities: missing,
      nativeSessionRequired: false,
      spec,
      reason:
        spec === null
          ? `未在 HARNESS_GATE_SUPPORT_MATRIX 注册的 harness=${descriptor.harness_id}，拒绝在未验证门禁兼容性的适配器上交付`
          : `harness=${descriptor.harness_id} 缺少托管门禁必需能力：${missing.join(', ')}`,
    }
  }
  return {
    compatible: true,
    harnessId: descriptor.harness_id,
    enforcementMode: 'keel_canonical_enforced',
    missingRequiredCapabilities: [],
    nativeSessionRequired: false,
    spec,
    reason: `harness=${descriptor.harness_id} 通过托管门禁支持矩阵校验（原生 Session ID 可选，门禁由 Keel execution_id 强制实施）`,
  }
}

/**
 * L0 = CAP-HEADLESS
 * L1 = L0 + CAP-RESUME                会话可恢复（最大的 token 杠杆）
 * L2 = L1 + CAP-STREAM + CAP-COST     中途可观测、可按预算熔断
 *
 * CAP-STRUCTURED_OUTPUT / CAP-PERMISSION / CAP-UNTRUSTED_WORKSPACE
 * 等**不在阶梯内** —— 它们是正交能力。
 *
 * R10(issue #23):阶梯要求**唯一事实源**是 TIER_REQUIREMENTS(ids.ts),
 * 这里只做「满足哪档」判断,不再内联重实现阶梯内容。
 */
export function tierOf(caps: readonly CapabilityId[]): HarnessTier {
  const has = (c: CapabilityId): boolean => caps.includes(c)
  if (!has('CAP-HEADLESS')) {
    throw new Error('CAP-HEADLESS 是最低门槛，不具备则无法接入')
  }
  if (TIER_REQUIREMENTS.L2.every(has)) return 'L2'
  if (TIER_REQUIREMENTS.L1.every(has)) return 'L1'
  return 'L0'
}
