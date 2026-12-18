import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeEach, expect, it } from 'vitest'
import { asOwner, asOwnerTx, asRole, closePool } from '../../fact/db.js'
import { type EnqueueMergeActionInput, enqueueMergeActionIntent } from './action-store.js'

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo,managed_package RESTART IDENTITY CASCADE'))
})
afterAll(closePool)
async function fixture(): Promise<EnqueueMergeActionInput> {
  const repo = randomUUID(),
    task = randomUUID(),
    digest = 'd'.repeat(64)
  await asOwner(async (c) => {
    await c.query(
      "INSERT INTO repo(id,provider,remote_url,default_branch) VALUES($1,'local','file:///synthetic','main')",
      [repo],
    )
    await c.query("INSERT INTO managed_package(digest,body) VALUES($1,'{}')", [digest])
    await c.query(
      `INSERT INTO managed_ticket_task(id,repo_id,package_digest,ticket_id,ticket_title,baseline_commit,worktree_path,current_stage,status,completion_target)
       VALUES($1,$2,$3,'S-1','test','abcdef1','/tmp/fixture','land','PR_READY','merged')`,
      [task, repo, digest],
    )
  })
  return {
    task_id: task,
    repo_id: repo,
    project_id: repo,
    remote_url: 'file:///synthetic',
    base_branch: 'main',
    head_branch: 'ai/test',
    head_sha: 'a'.repeat(40),
    diff_digest: digest,
    environment: 'local',
    reversibility: 'reversible',
    affected_resources: ['branch'],
    pr_title: 'test',
    pr_body: 'test',
    pr_number: 1,
    merge_method: 'squash',
    delete_branch: false,
    review_evidence_digest: 'b'.repeat(64),
    check_evidence_digest: 'c'.repeat(64),
    created_at: new Date().toISOString(),
  }
}
const enqueue = (input: EnqueueMergeActionInput) =>
  asRole('keel_control', (c) => enqueueMergeActionIntent(c, input))
it('仅已阻塞且从未签发许可的同一合并目标可用新证据独立入队，重复或竞争不产生第二笔可发送动作', async () => {
  const input = await fixture()
  const first = await enqueue(input)
  // Exercise this specific migration rather than assuming it is still the latest one.
  const sql = await readFile(
    new URL('../../../migrations/1000000000055_unsent-merge-evidence.sql', import.meta.url),
    'utf8',
  )
  const [up, down] = sql.split('-- Down Migration')
  if (!up || !down) throw new Error('迁移缺少 Up/Down SQL')
  const snapshot = async () =>
    (
      await asOwner((c) =>
        c.query(
          'SELECT to_jsonb(i) AS intent,to_jsonb(o) AS receipt FROM managed_action_intent i JOIN managed_action_outbox o ON o.action_intent_id=i.id ORDER BY i.id',
        ),
      )
    ).rows
  const old = await snapshot()
  await asOwnerTx(async (c) => {
    await c.query(down)
    expect(
      (
        await c.query(
          "SELECT to_regclass('managed_action_intent_autonomous_task_action_head_idx') IS NOT NULL AS present",
        )
      ).rows[0].present,
    ).toBe(true)
    await c.query(up)
  })
  expect(await snapshot()).toEqual(old)
  const fresh = { ...input, check_evidence_digest: 'e'.repeat(64) }
  await expect(enqueue(fresh)).rejects.toMatchObject({ kind: 'STALE_EVIDENCE' })
  await asOwner(async (c) => {
    await c.query("UPDATE managed_action_outbox SET status='BLOCKED' WHERE id=$1", [first.outboxId])
    await c.query("UPDATE managed_ticket_task SET status='PR_READY' WHERE id=$1", [input.task_id])
  })
  await expect(enqueue({ ...fresh, remote_url: 'file:///changed' })).rejects.toMatchObject({
    kind: 'STALE_EVIDENCE',
  })
  const outcomes = await Promise.allSettled([
    enqueue(fresh),
    enqueue({ ...fresh, check_evidence_digest: 'f'.repeat(64) }),
  ])
  expect(outcomes.filter((x) => x.status === 'fulfilled')).toHaveLength(1)
  const rows = (
    await asRole('keel_control', (c) =>
      c.query(
        'SELECT o.status,o.permit_id,i.check_evidence_digest,o.id FROM managed_action_outbox o JOIN managed_action_intent i ON i.id=o.action_intent_id ORDER BY o.status',
      ),
    )
  ).rows
  expect(rows).toHaveLength(2)
  expect(rows[0]).toMatchObject({
    status: 'BLOCKED',
    id: first.outboxId,
    check_evidence_digest: input.check_evidence_digest,
  })
  expect(rows[1]).toMatchObject({ status: 'PENDING', permit_id: null })
  const versioned = await snapshot()
  await expect(asOwnerTx((c) => c.query(down))).rejects.toMatchObject({ code: '23505' })
  expect(await snapshot()).toEqual(versioned)
  expect(
    (
      await asOwner((c) =>
        c.query(
          "SELECT to_regclass('managed_intent_autonomous_merge_proof') IS NOT NULL AS present",
        ),
      )
    ).rows[0].present,
  ).toBe(true)
  expect(
    (await asRole('keel_control', (c) => c.query('SELECT id FROM managed_execution_permit'))).rows,
  ).toHaveLength(0)
})
