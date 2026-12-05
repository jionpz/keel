/**
 * Execution Plane —— 干活的地方，产生非确定性结果。
 *
 * 硬约束：绝不直接写 Fact Plane，只能 emit Proposal。
 * 读取也不直接进行 —— 它看到的一切都经由 Context Builder 构造。
 * 见 docs/02-glossary.md §1 三平面、docs/05-contracts/session-manager.md §3。
 */
export const PLANE = 'execution' as const

export {
  type HostExecutorEnvOptions,
  isControlPlaneSecretKey,
  sanitizeHostExecutorEnv,
} from './host-env.js'
export type { ManagedHarness } from './isolated-ticket-worker.js'
