import { describe, expect, it } from 'vitest'
import {
  isProcessAlive,
  parseRunPid,
  workerDatabaseName,
  worktreeDatabasePrefix,
} from '../../vitest.db.js'

describe('vitest worker 库命名 (#452)', () => {
  it('同一工作树、不同运行 PID 得到不同库名', () => {
    const a = workerDatabaseName('keel_test', 1, 111, 'abcd1234')
    const b = workerDatabaseName('keel_test', 1, 222, 'abcd1234')
    expect(a).toBe('keel_test_abcd1234_p111_w1')
    expect(a).not.toBe(b)
  })

  it('库名能反解出运行 PID，非本工作树或格式不符返回 null', () => {
    const name = workerDatabaseName('keel_test', 3, 4242, 'abcd1234')
    expect(parseRunPid(name, 'keel_test', 'abcd1234')).toBe(4242)
    expect(parseRunPid(name, 'keel_test', 'ffff0000')).toBeNull()
    expect(
      parseRunPid(
        `${worktreeDatabasePrefix('keel_test', 'abcd1234')}x_w1`,
        'keel_test',
        'abcd1234',
      ),
    ).toBeNull()
    expect(parseRunPid('keel_test', 'keel_test', 'abcd1234')).toBeNull()
  })

  it('非法 poolId / PID 与超长库名 fail-closed', () => {
    expect(() => workerDatabaseName('keel_test', 0, 1, 'abcd1234')).toThrow()
    expect(() => workerDatabaseName('keel_test', 1, 'x', 'abcd1234')).toThrow()
    expect(() => workerDatabaseName('k'.repeat(60), 1, 1, 'abcd1234')).toThrow(/63/)
  })

  it('isProcessAlive 识别当前进程存活', () => {
    expect(isProcessAlive(process.pid)).toBe(true)
  })
})
