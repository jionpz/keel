import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import {
  discoverManifestSubappDirs,
  extractExplicitRepoFilePaths,
  findGitIgnoredPaths,
  findMissingDeliverableFiles,
  initializeWorkflowObligationLedgerInTx,
  readLatestObligationLedgerInTx,
  reassignManagedWorkflowObligations,
  sanitizeObligationVerifications,
  validateStageObligationVerifications,
} from './requirement-obligations.js'

const tempDirs: string[] = []

function makeGitRepo(files: Readonly<Record<string, string>>): {
  readonly dir: string
  readonly headSha: string
} {
  const dir = mkdtempSync(join(tmpdir(), 'keel-obl-guard-'))
  tempDirs.push(dir)
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Keel Test',
        GIT_AUTHOR_EMAIL: 'keel@example.com',
        GIT_COMMITTER_NAME: 'Keel Test',
        GIT_COMMITTER_EMAIL: 'keel@example.com',
      },
    }).trim()
  git('init', '-b', 'main')
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content, 'utf8')
  }
  git('add', '.')
  git('commit', '-m', 'chore: fixture')
  return { dir, headSha: git('rev-parse', 'HEAD') }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

afterAll(closePool)

describe('PR 3: 需求义务范围、交付路径提取、.gitignore 拦截与回执规范化', () => {
  it('不把内联 shell 命令参数误提取为仓库根交付文件（#686-18 / #687-2）', () => {
    const text = [
      '验收前执行 `node scripts/ux-guard.mjs --verbose`，',
      '并运行 `pnpm vitest run src/pages/xxx/tests/yyy.test.tsx`，',
      '以及 cd apps/web && node scripts/check-i18n.mjs。',
      '实际交付文件：`apps/web/src/components/Banner.tsx`。',
    ].join('\n')
    expect(extractExplicitRepoFilePaths(text)).toEqual(['apps/web/src/components/Banner.tsx'])

    const extended = [
      '执行 `CI=1 pnpm dlx tsx scripts/check.ts`，',
      '运行 `yarn workspace web test src/foo.test.ts`，',
      '运行 `./scripts/smoke.sh src/bar.ts`，',
      '以及 `make test`、`cargo test`、`go test ./pkg/...`。',
      '交付文件：`backend/manage.py`。',
    ].join('\n')
    expect(extractExplicitRepoFilePaths(extended)).toEqual(['backend/manage.py'])

    const zeroAssigned = sanitizeObligationVerifications(
      [{ obligation_id: 'OBL-extra-0', status: 'satisfied', basis: 'none' }],
      new Set(),
    )
    expect(zeroAssigned.unknownIds).toEqual([])
    expect(zeroAssigned.droppedExtraIds).toEqual(['OBL-extra-0'])

    const djangoDirs = discoverManifestSubappDirs(
      new Set(['backend/manage.py', 'backend/requirements.txt', 'README.md']),
    )
    expect(djangoDirs).toEqual(['backend'])
  })

  it('findGitIgnoredPaths 精确识别被 .gitignore 忽略的 /src/ 路径，findMissingDeliverableFiles 自动跳过被忽略路径', async () => {
    const { dir } = makeGitRepo({
      '.gitignore': '/src/\n',
      'apps/web/package.json': '{"name":"web"}\n',
      'apps/web/src/App.tsx': 'export const App = () => null\n',
    })
    const ignoredRes = await findGitIgnoredPaths(dir, ['src/fake-stub.ts', 'apps/web/src/App.tsx'])
    expect(ignoredRes.ok).toBe(true)
    if (!ignoredRes.ok) return
    expect(ignoredRes.value.has('src/fake-stub.ts')).toBe(true)
    expect(ignoredRes.value.has('apps/web/src/App.tsx')).toBe(false)

    // 被忽略路径不会触发缺失交付文件报错；未锁定具体 scope 时裸路径也能匹配真实子应用 apps/web/
    expect(
      findMissingDeliverableFiles({
        requiredFiles: ['src/fake-stub.ts', 'src/App.tsx'],
        treeFiles: new Set(['.gitignore', 'apps/web/package.json', 'apps/web/src/App.tsx']),
        ignoredPaths: ignoredRes.value,
      }),
    ).toEqual([])
  })

  it('sanitizeObligationVerifications 规范化 -PLACEHOLDER、剔除多余未分派 ID，并对真实未知 ID 返回 PROTOCOL_ERROR（#686-23）', async () => {
    const { dir, headSha } = makeGitRepo({ 'src/a.ts': 'export const a = 1\n' })
    const sanitized = sanitizeObligationVerifications(
      [
        { obligation_id: 'OBL-abc-PLACEHOLDER', status: 'satisfied', basis: 'ok' },
        { obligation_id: 'OBL-extra-999', status: 'satisfied', basis: 'extra' },
      ],
      new Set(['OBL-abc']),
    )
    expect(sanitized.unknownIds).toEqual([])
    expect(sanitized.normalizedIds).toEqual([{ from: 'OBL-abc-PLACEHOLDER', to: 'OBL-abc' }])
    expect(sanitized.droppedExtraIds).toEqual(['OBL-extra-999'])
    expect(sanitized.entries).toEqual([
      { obligation_id: 'OBL-abc', status: 'satisfied', basis: 'ok' },
    ])

    const unknownRes = await validateStageObligationVerifications({
      stage: 'review',
      result: {
        schema_version: '1.0',
        stage: 'review',
        status: 'completed',
        summary: 'bad id',
        review: { reviewed_commit: headSha, diff_digest: 'a'.repeat(64), findings: [] },
        obligation_verifications: [
          { obligation_id: 'OBL-UNKNOWN-1', status: 'satisfied', basis: 'oops' },
        ],
      },
      afterHead: headSha,
      worktreePath: dir,
      projectResults: null,
      snapshot: {
        ledgerRevision: 1,
        obligations: [
          { obligation_id: 'OBL-real-1', text: '实现功能', min_valid_ledger_revision: 1 },
        ],
      },
    })
    expect(unknownRes.ok).toBe(false)
    if (!unknownRes.ok) {
      expect(unknownRes.error.kind).toBe('PROTOCOL_ERROR')
      expect(unknownRes.error.detail).toContain('OBL-real-1')
    }
  })

  it('reassignManagedWorkflowObligations 支持 waived/root_only 并写不可变审计事件（#686-12）', async () => {
    await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
    const repoId = randomUUID()
    const workflowId = randomUUID()
    const pkgDigest = 'a'.repeat(64)
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO repo(id, provider, remote_url, default_branch, deliverable_path_gate)
         VALUES($1, 'github', $2, 'main', 'escalate_human')`,
        [repoId, `https://example.test/acme/${repoId}.git`],
      )
      await c.query(
        `INSERT INTO managed_package(digest, body)
         VALUES($1, '{}'::jsonb)`,
        [pkgDigest],
      )
      await c.query(
        `INSERT INTO managed_workflow(
           id, repo_id, package_digest, repo_config_digest, baseline_commit, baseline_source,
           worktree_root, request, scope_paths, completion_target, status, current_graph_version
         ) VALUES($1, $2, $3, $4, $5, 'local', '/tmp/keel-obl-guard', '## 验收标准\n- 实现 A\n- 实现 B', '["*"]'::jsonb, 'pr_ready', 'PAUSED', 1)`,
        [workflowId, repoId, pkgDigest, 'b'.repeat(64), 'c'.repeat(40)],
      )
    })
    const ledger = await asRole('keel_control', (c) =>
      initializeWorkflowObligationLedgerInTx(c, {
        workflowId,
        fullRequest: '## 验收标准\n- 实现 A\n- 实现 B',
        fallbackTitle: 'test',
        completionTarget: 'pr_ready',
      }),
    )
    const firstId = ledger.obligations[0]?.obligation_id
    expect(firstId).toBeDefined()
    if (firstId === undefined) return

    const reassigned = await reassignManagedWorkflowObligations({
      workflowId,
      obligationId: firstId,
      mode: 'waived',
      reason: 'out_of_scope_after_split',
    })
    expect(reassigned.ok).toBe(true)
    if (!reassigned.ok) return
    expect(reassigned.value.ledger_revision).toBe(ledger.ledger_revision + 1)
    const updated = reassigned.value.obligations.find((o) => o.obligation_id === firstId)
    expect(updated?.assignment_mode).toBe('waived')
    expect(updated?.reassignment_reason).toBe('out_of_scope_after_split')

    const latest = await asRole('keel_control', (c) =>
      readLatestObligationLedgerInTx(c, workflowId),
    )
    expect(latest?.obligations.find((o) => o.obligation_id === firstId)?.assignment_mode).toBe(
      'waived',
    )
    const events = await asOwner((c) =>
      c.query<{ type: string; payload: { obligation_id: string; next_mode: string } }>(
        `SELECT type, payload FROM managed_workflow_event
         WHERE workflow_id=$1 AND type='ManagedWorkflowObligationReassigned'`,
        [workflowId],
      ),
    )
    expect(events.rows).toHaveLength(1)
    expect(events.rows[0]?.payload).toMatchObject({
      obligation_id: firstId,
      next_mode: 'waived',
    })
  })
})
