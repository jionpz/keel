/**
 * #589 v0.13.0 基线：内存 SQL 仅执行生产的 UNCERTAIN 选窗语句，透传真实对账循环。
 * 其余事实与收据均为注入的合成数据，既不连 PostgreSQL，也不写 GitHub。
 */
import { DatabaseSync } from 'node:sqlite'
import type { PoolClient } from 'pg'
import { afterEach, expect, it, vi } from 'vitest'
import { err, makeError, ok } from '../contracts/errors.js'
import { reconcileUncertainActions } from '../control/managed/action-gateway.js'
import * as store from '../control/managed/action-store.js'
import * as db from '../fact/db.js'

afterEach(() => vi.restoreAllMocks())

async function observeWindow(unreadable: number, syntheticRotate = false) {
  const sql = new DatabaseSync(':memory:')
  const visits: Array<{ readonly repo: string; readonly round: number }> = []
  const forbidden = async (): Promise<never> => {
    throw new Error('基线只读查证，不允许远端写入或重推')
  }
  try {
    sql.exec(`CREATE TABLE managed_action_outbox (
      id INTEGER PRIMARY KEY, action_intent_id TEXT, status TEXT, updated_at INTEGER
    )`)
    const put = sql.prepare("INSERT INTO managed_action_outbox VALUES (?,?, 'UNCERTAIN',?)")
    for (let n = 1; n <= unreadable + 1; n++) put.run(n, String(n), n)
    const client = {
      async query(query: string, [param]: [number | string]) {
        if (query.includes('FROM managed_action_outbox')) {
          return { rows: sql.prepare(query).all({ '1': param }) }
        }
        if (query.includes('FROM managed_action_intent')) {
          const repo = Number(param) > unreadable ? 'healthy' : 'unreadable'
          return {
            rows: [
              {
                body: {
                  id: param,
                  task_id: `task-${param}`,
                  action: 'push_and_pr',
                  repo_id: repo,
                  remote_url: `file:///fixture/${repo}`,
                  head_branch: `ai/${param}`,
                  base_branch: 'main',
                  head_sha: 'e'.repeat(40),
                  pr_title: 'synthetic',
                  pr_body: '',
                },
              },
            ],
          }
        }
        if (query.includes('FROM managed_ticket_task')) return { rows: [{ id: param }] }
        if (query.includes('FROM repo WHERE')) return { rows: [] }
        throw new Error('意外的 SQL：隔离回放不允许写库')
      },
    } as unknown as PoolClient
    vi.spyOn(db, 'asRole').mockImplementation(async (_role, run) => run(client))
    vi.spyOn(store, 'markReconciledSuccess').mockImplementation(async ({ outbox }) => {
      sql.prepare("UPDATE managed_action_outbox SET status='SUCCEEDED' WHERE id=?").run(outbox.id)
      return ok({ ...outbox, status: 'SUCCEEDED' })
    })
    const rotate = sql.prepare('UPDATE managed_action_outbox SET updated_at=? WHERE id=?')
    for (let round = 1; round <= 3; round++) {
      const result = await reconcileUncertainActions({
        now: () => `2026-12-15T00:0${round}:00Z`,
        push: { push: forbidden, inspect: forbidden },
        pullRequests: {
          createPullRequest: forbidden,
          async findExistingPullRequest({ repoId, headBranch }) {
            visits.push({ repo: repoId, round })
            if (repoId === 'healthy')
              return ok({ created: false, number: 21, url: 'file:///fixture/healthy/21' })
            // B 臂只在合成数据库移动已观测、仍不可读的动作，未改变事实、凭证或解决状态。
            if (syntheticRotate) rotate.run(10_000 + round, Number(headBranch.split('/')[1]))
            return err(makeError('HARNESS_UNAVAILABLE', 'synthetic unavailable observation'))
          },
        },
      })
      if (!result.ok) throw new Error(result.error.detail)
    }
    return visits
  } finally {
    sql.close()
  }
}

it('#589 对照：19 个不可读动作 + 1 个健康动作，健康仓被观测且仅结算一次', async () => {
  const visits = await observeWindow(19)
  expect(visits.filter(({ repo }) => repo === 'healthy')).toHaveLength(1)
})

it('#589 v0.13.0 反例：20 个不可读动作连续占满三轮窗口，第 21 个健康仓尚未被观测', async () => {
  // 这是缺陷复现，不是公平性通过；修复票须将预期改为有界推进并复验 PG 现场。
  const visits = await observeWindow(20)
  expect(visits).toHaveLength(60)
  expect(visits.every(({ repo }) => repo === 'unreadable')).toBe(true)
})

it('#589 BASE-OUTBOX-01 A/B：不可读观测仅转到窗口后方，独立健康仓第二轮被查且只结算一次', async () => {
  const baseline = await observeWindow(20)
  const candidate = await observeWindow(20, true)
  expect(baseline.filter(({ repo }) => repo === 'healthy')).toEqual([])
  expect(candidate.filter(({ repo }) => repo === 'healthy')).toEqual([
    { repo: 'healthy', round: 2 },
  ])
  expect(candidate.filter(({ repo }) => repo === 'unreadable')).toHaveLength(59)
})
