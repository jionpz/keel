/**
 * 确定性种子组合故障顺序生成器（#569）。
 *
 * 使用纯 SHA-256 计数器伪随机置换为验收矩阵生成可复现、可提前盲测并在验收后公开脱敏种子的事件序列。
 * 严格保持纯函数，不依赖外部状态或测试夹具。
 */

import { createHash } from 'node:crypto'

export interface SeededFaultEvent {
  readonly event_id: string
  readonly category: string
  readonly description: string
}

export interface SeededFaultSchedule {
  readonly seed_commitment: string
  readonly disclosed_seed?: string
  readonly event_order: readonly SeededFaultEvent[]
}

export interface SeededFaultScheduler {
  readonly seed_commitment: string
  nextUint32(): number
  permute<T>(items: readonly T[]): readonly T[]
  buildSchedule(
    events: readonly SeededFaultEvent[],
    options?: { readonly discloseSeed?: boolean },
  ): SeededFaultSchedule
}

export function computeFaultSeedCommitment(seed: string): string {
  return `sha256:${createHash('sha256').update(`keel-fault-seed:${seed}`, 'utf8').digest('hex')}`
}

export function createSeededFaultScheduler(seed: string): SeededFaultScheduler {
  if (seed.trim().length === 0) {
    throw new Error('faultSeed 不能为空字符串')
  }
  const seedCommitment = computeFaultSeedCommitment(seed)
  let counter = 0

  const nextUint32 = (): number => {
    const digest = createHash('sha256').update(`${seed}:${counter}`, 'utf8').digest()
    counter += 1
    return digest.readUInt32BE(0)
  }

  const permute = <T>(items: readonly T[]): readonly T[] => {
    const arr = [...items]
    for (let i = arr.length - 1; i > 0; i -= 1) {
      const j = nextUint32() % (i + 1)
      const tmp = arr[i]
      arr[i] = arr[j] as T
      arr[j] = tmp as T
    }
    return arr
  }

  const buildSchedule = (
    events: readonly SeededFaultEvent[],
    options: { readonly discloseSeed?: boolean } = {},
  ): SeededFaultSchedule => {
    const ordered = permute(events)
    return {
      seed_commitment: seedCommitment,
      ...(options.discloseSeed === true ? { disclosed_seed: seed } : {}),
      event_order: ordered,
    }
  }

  return {
    seed_commitment: seedCommitment,
    nextUint32,
    permute,
    buildSchedule,
  }
}

export const DEFAULT_BLIND_COMBINATION_EVENTS: readonly SeededFaultEvent[] = [
  {
    event_id: 'fault-hotspot-wait',
    category: 'scheduling',
    description: '同仓共享路径热点持有者长时间运行并跨越等待复查窗',
  },
  {
    event_id: 'fault-pr-comment-truncation',
    category: 'outbox',
    description: '外部评审仓评论分页返回 truncated=true 干扰出站轮询',
  },
  {
    event_id: 'fault-root-lease-expiry',
    category: 'settlement',
    description: '根组合验收期间 worker 租约到期，接班者重新验证当前候选',
  },
  {
    event_id: 'fault-trusted-supplement-late',
    category: 'obligations',
    description: '独立验证完成后收到受信规格补充，受影响义务与下游需重验',
  },
  {
    event_id: 'fault-owner-preference-tradeoff',
    category: 'decision',
    description: '真实业务取舍进入 AskFirst 卡片，一次答复后自动续跑',
  },
]
