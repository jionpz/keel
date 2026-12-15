import { beforeEach, expect, it, vi } from 'vitest'
import { executionPermitCanDispatch } from './action-store.js'

const db = vi.hoisted(() => ({ asRole: vi.fn(), query: vi.fn() }))
vi.mock('../../fact/db.js', () => ({ asRole: db.asRole }))

const sampledAt = '2026-11-11T00:00:00.000Z'
const deadline = '2026-11-11T00:00:01.000Z'
const justBefore = '2026-11-11T00:00:00.999Z'

beforeEach(() => {
  vi.resetAllMocks()
})

it.each([
  { completedAt: justBefore, expected: true },
  { completedAt: deadline, expected: false },
  { completedAt: '2026-11-11T00:00:02.000Z', expected: false },
])(
  '授权查询和事务都结束时才比较实际剩余有效期：$completedAt',
  async ({ completedAt, expected }) => {
    let now = sampledAt
    db.query
      .mockResolvedValueOnce({ rows: [{ available: true }] })
      .mockResolvedValueOnce({ rows: [{ deadline: new Date(deadline) }] })
    db.asRole.mockImplementation(async (_role, work) => {
      const value = await work({ query: db.query })
      now = completedAt
      return value
    })

    expect(await executionPermitCanDispatch('permit-fixture', () => now)).toBe(expected)
    expect(db.asRole).toHaveBeenCalledExactlyOnceWith('keel_control', expect.any(Function))
    expect(db.query).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('managed_execution_permit_available'),
      ['permit-fixture', sampledAt],
    )
    expect(db.query).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('LEAST(p.expires_at, policy.valid_until, refs.deadline)'),
      ['permit-fixture'],
    )
    expect(db.query).toHaveBeenCalledTimes(2)
  },
)

it.each([
  { available: false, deadlineRows: [], calls: 1 },
  { available: true, deadlineRows: [], calls: 2 },
  { available: true, deadlineRows: [{ deadline: null }], calls: 2 },
])(
  '拒绝未验证或无法读取边界的授权：$available/$deadlineRows',
  async ({ available, deadlineRows, calls }) => {
    db.query
      .mockResolvedValueOnce({ rows: [{ available }] })
      .mockResolvedValueOnce({ rows: deadlineRows })
    db.asRole.mockImplementation(async (_role, work) => work({ query: db.query }))
    expect(await executionPermitCanDispatch('permit-fixture', () => sampledAt)).toBe(false)
    expect(db.query).toHaveBeenCalledTimes(calls)
  },
)
