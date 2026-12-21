import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '../../contracts/types.js'
import type { ManagedTicketStageResult } from '../../generated/managed.js'
import {
  extractExplicitRepoFilePaths,
  extractStageObligationSnapshot,
  findMissingDeliverableFiles,
  validateStageObligationVerifications,
} from './requirement-obligations.js'
import { extractReviewFindingPaths } from './ticket-gates.js'

const tempDirs: string[] = []

function createTempMonorepo(): { readonly repoDir: string; readonly headSha: string } {
  const repoDir = mkdtempSync(join(tmpdir(), 'keel-monorepo-obligations-'))
  tempDirs.push(repoDir)
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repoDir, ...args], {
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
  mkdirSync(join(repoDir, 'apps/web3/src/components'), { recursive: true })
  mkdirSync(join(repoDir, 'apps/web3/src/app/[id]'), { recursive: true })
  mkdirSync(join(repoDir, 'apps/admin/src'), { recursive: true })
  writeFileSync(join(repoDir, 'apps/web3/package.json'), '{"name":"@repo/web3"}\n')
  writeFileSync(
    join(repoDir, 'apps/web3/src/components/Wallet.tsx'),
    'export const Wallet = () => null\n',
  )
  writeFileSync(
    join(repoDir, 'apps/web3/src/app/[id]/page.tsx'),
    'export default function Page() { return null }\n',
  )
  writeFileSync(join(repoDir, 'apps/admin/package.json'), '{"name":"@repo/admin"}\n')
  writeFileSync(join(repoDir, 'apps/admin/src/Dashboard.tsx'), 'export const Dashboard = 1\n')
  git('add', '.')
  git('commit', '-m', 'chore: init monorepo fixture')
  const headSha = git('rev-parse', 'HEAD')
  return { repoDir, headSha }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('monorepo 验收路径前缀提取与校验（问题 #5 回归）', () => {
  it('能准确提取 apps/web3/... 完整路径、中文标点无反引号路径与动态路由路径，且不误报 URL', () => {
    const text = [
      '交付文件包括 `apps/web3/src/components/Wallet.tsx`、`apps/web3/package.json`、',
      '`apps/web3/src/app/[id]/page.tsx` 与 services/api/src/main.ts、clients/mobile/src/App.tsx。',
      '参考文档 https://example.com/apps/web3/fake.ts 不应提取。',
    ].join('')
    expect(extractExplicitRepoFilePaths(text)).toEqual([
      'apps/web3/src/components/Wallet.tsx',
      'apps/web3/package.json',
      'apps/web3/src/app/[id]/page.tsx',
      'services/api/src/main.ts',
      'clients/mobile/src/App.tsx',
    ])
  })

  it('monorepo 子应用工单的裸 src/... 路径在对应 scope 子应用下存在时通过 review 门禁，且完整路径精确核对', async () => {
    const { repoDir, headSha } = createTempMonorepo()
    const baseResult: ManagedTicketStageResult = {
      schema_version: '1.0',
      stage: 'review',
      status: 'completed',
      summary: '评审通过',
      worktree_head: headSha,
      review: {
        reviewed_commit: headSha,
        diff_digest: 'a'.repeat(64),
        findings: [],
      },
      obligation_verifications: [
        {
          obligation_id: 'obl-bare',
          status: 'satisfied',
          basis: '已在 apps/web3/src/components/Wallet.tsx 完成实现',
        },
        {
          obligation_id: 'obl-full',
          status: 'satisfied',
          basis: '已在 apps/web3/src/app/[id]/page.tsx 完成实现',
        },
      ],
    }

    const context: Context = {
      context_id: 'ctx-test',
      recipe_id: 'recipe-test',
      recipe_version: '1',
      total_tokens: 100,
      dropped: [],
      sections: [
        {
          id: 'facts',
          source_ref: 'test',
          source_kind: 'derived',
          priority: 'required',
          tokens: 100,
          content: JSON.stringify({
            requirement_ledger_revision: 1,
            workflow_node: {
              scope_paths: ['apps/web3'],
            },
            requirement_obligations: [
              {
                obligation_id: 'obl-bare',
                text: '新增组件 `src/components/Wallet.tsx` 并导出 Wallet',
                min_valid_ledger_revision: 1,
              },
              {
                obligation_id: 'obl-full',
                text: '实现路由页面 `apps/web3/src/app/[id]/page.tsx`',
                min_valid_ledger_revision: 1,
              },
            ],
          }),
        },
      ],
    }

    const snapshot = extractStageObligationSnapshot(context)
    const validated = await validateStageObligationVerifications({
      stage: 'review',
      result: baseResult,
      afterHead: headSha,
      worktreePath: repoDir,
      projectResults: null,
      snapshot,
      openReviewFindingsCount: 0,
    })
    expect(validated.ok).toBe(true)
    if (validated.ok) {
      expect(validated.value.satisfied.map((s) => s.obligationId)).toEqual(['obl-bare', 'obl-full'])
    }
  })

  it('防假绿：缺失文件或跨子应用 scope 不匹配时依然严格拒绝 satisfied', async () => {
    const { repoDir, headSha } = createTempMonorepo()
    const reviewResult = (obligationId: string): ManagedTicketStageResult => ({
      schema_version: '1.0',
      stage: 'review',
      status: 'completed',
      summary: '评审通过',
      worktree_head: headSha,
      review: {
        reviewed_commit: headSha,
        diff_digest: 'a'.repeat(64),
        findings: [],
      },
      obligation_verifications: [
        {
          obligation_id: obligationId,
          status: 'satisfied',
          basis: '自称已完成',
        },
      ],
    })

    // 1. 完整路径 apps/web3/src/components/Missing.tsx 缺失 -> 必须报错 STAGE_GATE_FAILED
    const missingFull = await validateStageObligationVerifications({
      stage: 'review',
      result: reviewResult('obl-missing-full'),
      afterHead: headSha,
      worktreePath: repoDir,
      projectResults: null,
      scopePaths: ['apps/web3'],
      snapshot: {
        ledgerRevision: 1,
        obligations: [
          {
            obligation_id: 'obl-missing-full',
            text: '交付 `apps/web3/src/components/Missing.tsx`',
            min_valid_ledger_revision: 1,
          },
        ],
      },
      openReviewFindingsCount: 0,
    })
    expect(missingFull.ok).toBe(false)
    if (!missingFull.ok) {
      expect(missingFull.error.kind).toBe('STAGE_GATE_FAILED')
      expect(missingFull.error.detail).toContain('apps/web3/src/components/Missing.tsx')
    }

    // 2. 跨子应用不匹配（含 contextTexts 污染）：工单 scope 在 apps/admin，即使上下文提及 apps/web3，
    //    但文件只在 apps/web3 下而不在 apps/admin 下 -> 必须严格拒绝假绿
    const crossApp = await validateStageObligationVerifications({
      stage: 'review',
      result: reviewResult('obl-cross-app'),
      afterHead: headSha,
      worktreePath: repoDir,
      projectResults: null,
      scopePaths: ['apps/admin'],
      snapshot: {
        ledgerRevision: 1,
        contextTexts: ['参考 apps/web3/src/components/Wallet.tsx 的实现风格'],
        obligations: [
          {
            obligation_id: 'obl-cross-app',
            text: '交付 `src/components/Wallet.tsx`',
            min_valid_ledger_revision: 1,
          },
        ],
      },
      openReviewFindingsCount: 0,
    })
    expect(crossApp.ok).toBe(false)
    if (!crossApp.ok) {
      expect(crossApp.error.kind).toBe('STAGE_GATE_FAILED')
      expect(crossApp.error.detail).toContain('src/components/Wallet.tsx')
    }

    // 3. findMissingDeliverableFiles 在工单正文显式点名 apps/web3 且 scope=* 时可准确匹配
    const treeFiles = new Set([
      'apps/web3/package.json',
      'apps/web3/src/components/Wallet.tsx',
      'apps/admin/src/Dashboard.tsx',
    ])
    expect(
      findMissingDeliverableFiles({
        requiredFiles: ['src/components/Wallet.tsx'],
        treeFiles,
        scopePaths: ['*'],
        contextTexts: ['针对 apps/web3 子应用新增 src/components/Wallet.tsx'],
      }),
    ).toEqual([])
  })

  it('extractReviewFindingPaths 支持结合 monorepo scope_paths 解析裸 src/... 路径（即使仓库根存在同名空 src/ 目录）', () => {
    const { repoDir } = createTempMonorepo()
    // 即使仓库根也存在 src/components 目录，精确存在的文件在 apps/web3/src/components/Wallet.tsx，必须优先精确命中子应用文件
    mkdirSync(join(repoDir, 'src/components'), { recursive: true })
    const paths = extractReviewFindingPaths(
      [
        {
          summary: '请修复 src/components/Wallet.tsx 中的空值处理',
          reason: '并检查 apps/web3/package.json 依赖声明',
        },
      ],
      repoDir,
      ['apps/web3'],
    )
    expect(paths).toEqual(['apps/web3/src/components/Wallet.tsx', 'apps/web3/package.json'])
  })
})
