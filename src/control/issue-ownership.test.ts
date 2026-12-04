import { randomUUID } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { asOwner, asRole, closePool } from '../fact/db.js'
import { claimIssue } from './managed/workflow-store.js'

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo RESTART IDENTITY CASCADE'))
})
afterAll(closePool)

async function seedRepo(): Promise<string> {
  const repoId = randomUUID()
  await asOwner((c) =>
    c.query(
      `INSERT INTO repo(id,provider,remote_url,default_branch,ingress_engine)
       VALUES($1,'github','https://github.com/acme/widget','main','managed')`,
      [repoId],
    ),
  )
  return repoId
}

describe('managed Issue 所有权边界', () => {
  it('同一 issue 并发认领时只有一个 owner 成功，另一个收到 CONFLICT', async () => {
    const repoId = await seedRepo()
    const issueRef = 'acme/widget#42'
    const claim = () =>
      asRole('keel_control', (c) =>
        claimIssue(c, {
          repo_id: repoId,
          issue_ref: issueRef,
          owner_kind: 'managed_workflow',
          owner_id: randomUUID(),
        }),
      )

    const results = await Promise.all([claim(), claim()])
    expect(results.filter((r) => r.ok)).toHaveLength(1)
    const loser = results.find((r) => !r.ok)
    expect(loser?.ok).toBe(false)
    if (loser?.ok === false) expect(loser.error.kind).toBe('CONFLICT')

    const counts = await asOwner((c) =>
      c.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM managed_issue_claim WHERE status='ACTIVE'`,
      ),
    )
    expect(counts.rows[0]?.count).toBe('1')
  })

  it('释放 ACTIVE claim 后允许新 owner 重新认领同一 issue', async () => {
    const repoId = await seedRepo()
    const issueRef = 'acme/widget#43'
    const first = await asRole('keel_control', (c) =>
      claimIssue(c, {
        repo_id: repoId,
        issue_ref: issueRef,
        owner_kind: 'managed_workflow',
        owner_id: randomUUID(),
      }),
    )
    expect(first.ok).toBe(true)

    await asOwner((c) =>
      c.query(
        `UPDATE managed_issue_claim SET status='RELEASED', released_at=now() WHERE repo_id=$1`,
        [repoId],
      ),
    )

    const second = await asRole('keel_control', (c) =>
      claimIssue(c, {
        repo_id: repoId,
        issue_ref: issueRef,
        owner_kind: 'managed_workflow',
        owner_id: randomUUID(),
      }),
    )
    expect(second.ok).toBe(true)
  })
})
