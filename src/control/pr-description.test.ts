import { describe, expect, it } from 'vitest'
import type { RepoCommitPolicy } from '../shared/commit-policy.js'
import {
  issueReferenceLines,
  prBodyWithIssueReferences,
  pullRequestBody,
  pullRequestSections,
  pullRequestTitle,
  renderPullRequestBody,
} from './pr-description.js'

const TEMPLATE: RepoCommitPolicy = {
  commit_message_template: '{type}({scope}): {summary}',
  commit_types: ['feat', 'fix'],
  commit_scopes: ['control', 'fact'],
}

function headings(body: string): string[] {
  return [...body.matchAll(/^## (.+)$/gm)].map((match) => match[1] as string)
}

describe('PR 标题生成', () => {
  it('未配置提交模板时沿用 issue 标题', () => {
    expect(pullRequestTitle({ issueTitle: '修复 PR 描述', policy: {} })).toBe('修复 PR 描述')
    expect(
      pullRequestTitle({
        issueTitle: '修复 PR 描述',
        policy: TEMPLATE,
      }),
    ).toBe('修复 PR 描述')
  })

  it('配置模板后按同一模板渲染 header', () => {
    expect(
      pullRequestTitle({
        issueTitle: '来源 issue 标题',
        policy: TEMPLATE,
        commitMessage: { type: 'fix', scope: 'fact', summary: '修复 PR 描述' },
      }),
    ).toBe('fix(fact): 修复 PR 描述')
  })

  it('先压缩空白再截断到 header 上限', () => {
    const policy: RepoCommitPolicy = {
      ...TEMPLATE,
      commit_message_template: '{type}({scope}): [固定前缀固定前缀固定前缀固定前缀] {summary}',
    }
    const title = pullRequestTitle({
      issueTitle: '来源 issue 标题',
      policy,
      commitMessage: { type: 'fix', scope: 'fact', summary: ` 修复   PR\n描述 ${'长'.repeat(80)}` },
    })
    expect([...title].length).toBe(100)
    expect(title.startsWith('fix(fact): [固定前缀固定前缀固定前缀固定前缀] 修复 PR 描述 ')).toBe(
      true,
    )
    expect(title).not.toContain('\n')
  })

  it('header 正则不通过时退回 issue 标题', () => {
    expect(
      pullRequestTitle({
        issueTitle: '来源 issue 标题',
        policy: { ...TEMPLATE, commit_message_check: '^feat\\(' },
        commitMessage: { type: 'fix', scope: 'fact', summary: '修复 PR 描述' },
      }),
    ).toBe('来源 issue 标题')
  })
})

describe('PR 正文章节', () => {
  const facts = {
    rfc: {
      ref: 'artifact:rfc@2',
      body: {
        problem: '根因文本',
        proposed_change: {
          summary: '摘要文本',
          approach: '方案文本',
          affected_areas: ['control'],
        },
      },
    },
    develop: {
      ref: 'artifact:stage_outcome/develop@1',
      body: { reason: '实现了 PR 描述' },
    },
    qa: {
      ref: 'artifact:stage_outcome/qa@1',
      body: { verdict: 'pass', reason: '测试通过' },
    },
    review: {
      ref: 'artifact:stage_outcome/review@1',
      body: { verdict: 'pass', reason: '评审通过' },
    },
    state: {
      ref: 'artifact:state@4',
      body: { risks: [{ text: '风险 A', severity: 'low', mitigation: '缓解 A' }] },
    },
  } as const

  it('从落库产物生成问题、根因、改动、验证与风险', () => {
    const sections = pullRequestSections({
      issueTitle: '来源 issue 标题',
      issueSource: 'ticket:task-1',
      facts,
      fallbackChanges: '分支事实',
      fallbackChangesSource: 'git:task-1',
    })
    const body = renderPullRequestBody({ taskId: 'task-1', sections })
    expect(headings(body)).toEqual(['问题', '根因', '改动', '验证', '风险与未做'])
    expect(body).toContain('来源：ticket:task-1')
    expect(body).toContain('来源：artifact:rfc@2')
    expect(body).toContain('来源：artifact:stage_outcome/qa@1, artifact:stage_outcome/review@1')
    expect(body).toContain('来源：artifact:state@4')
    expect(body).toContain('实现了 PR 描述')
    expect(body).toContain('风险 A')
  })

  it('缺少产物的章节整节省略，不写占位文字', () => {
    const sections = pullRequestSections({
      issueTitle: '来源 issue 标题',
      issueSource: 'ticket:task-1',
      facts: {},
      fallbackChanges: '分支事实',
      fallbackChangesSource: 'git:task-1',
    })
    const body = renderPullRequestBody({ taskId: 'task-1', sections })
    expect(headings(body)).toEqual(['问题', '改动'])
    expect(body).not.toContain('根因')
    expect(body).not.toContain('验证')
    expect(body).not.toContain('占位')
  })

  it('Review 未处理风险进入风险与未做', () => {
    const sections = pullRequestSections({
      issueTitle: '来源 issue 标题',
      issueSource: 'ticket:task-1',
      facts: {
        review: {
          ref: 'artifact:stage_outcome/review@2',
          body: {
            verdict: 'fail',
            reason: '仍有风险',
            details: { failed_criteria: ['AC1'] },
          },
        },
      },
      fallbackChanges: '分支事实',
      fallbackChangesSource: 'git:task-1',
    })
    const body = renderPullRequestBody({ taskId: 'task-1', sections })
    // 失败结论同样属于验证事实，照实写进「验证」，未处理的风险再进「风险与未做」。
    expect(headings(body)).toEqual(['问题', '改动', '验证', '风险与未做'])
    expect(body).toContain('- Review：fail — 仍有风险')
    expect(body).toContain('Review 未通过：仍有风险')
    expect(body).toContain('未通过标准：AC1')
  })
})

describe('PR 正文兼容契约', () => {
  it('保留 Keel Task、Closes 与 keel:v1 标记', () => {
    const body = pullRequestBody({
      taskId: 'task-1',
      sections: pullRequestSections({
        issueTitle: '来源 issue 标题',
        issueSource: 'ticket:task-1',
        facts: {},
        fallbackChanges: '分支事实',
        fallbackChangesSource: 'git:task-1',
      }),
      remoteUrl: 'https://github.com/acme/keel.git',
      externalRefs: ['acme/keel#129'],
    })
    expect(body.startsWith('Keel Task task-1\n\n## 问题')).toBe(true)
    expect(body.endsWith('Closes #129\n<!-- keel:v1 task=task-1 -->')).toBe(true)
  })
})

describe('PR 正文来源 issue 引用', () => {
  const REMOTE = 'https://github.com/acme/keel.git'
  const BASE = 'Keel Task task-1\n\nAutomated PR.'

  it('无 Feedback 时正文保持原样', () => {
    expect(
      prBodyWithIssueReferences({
        body: BASE,
        taskId: 'task-1',
        remoteUrl: REMOTE,
        externalRefs: [],
      }),
    ).toBe(BASE)
  })

  it('单个同仓 issue 写 Closes 与机器标记', () => {
    expect(
      prBodyWithIssueReferences({
        body: BASE,
        taskId: 'task-1',
        remoteUrl: REMOTE,
        externalRefs: ['acme/keel#129'],
      }),
    ).toBe(`${BASE}\n\nCloses #129\n<!-- keel:v1 task=task-1 -->`)
  })

  it('多个 issue 每个一行并按 external_ref 去重', () => {
    expect(
      issueReferenceLines(['acme/keel#129', 'acme/keel#130', 'acme/keel#129'], REMOTE),
    ).toEqual(['Closes #129', 'Closes #130'])
  })

  it('跨仓 issue 只写 Refs', () => {
    expect(issueReferenceLines(['other/repo#7'], REMOTE)).toEqual(['Refs other/repo#7'])
  })

  it('managed 的相对 issue 引用按当前仓库写 Closes', () => {
    expect(issueReferenceLines(['#42'], REMOTE)).toEqual(['Closes #42'])
  })

  it('非法 external_ref 不进入正文', () => {
    expect(issueReferenceLines(['not-an-issue', 'acme/keel#0'], REMOTE)).toEqual([])
  })

  it('相对引用与完整同仓引用合并去重，未知仓库不能关闭相对 issue', () => {
    expect(issueReferenceLines(['#42', 'acme/keel#42'], REMOTE)).toEqual(['Closes #42'])
    expect(issueReferenceLines(['#42'], null)).toEqual([])
  })

  it('完整 URL 按 host 与仓库判断，跨 host 只保留完整引用', () => {
    const enterprise = 'https://github.example.com/acme/keel.git'
    expect(
      issueReferenceLines(['https://github.example.com/acme/keel/issues/42'], enterprise),
    ).toEqual(['Closes #42'])
    expect(issueReferenceLines(['https://github.com/acme/keel/issues/42'], enterprise)).toEqual([
      'Refs https://github.com/acme/keel/issues/42',
    ])
  })
})
