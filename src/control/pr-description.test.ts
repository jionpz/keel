import { describe, expect, it } from 'vitest'
import type { RepoCommitPolicy } from '../shared/commit-policy.js'
import {
  issueReferenceLines,
  prBodyWithIssueReferences,
  pullRequestBody,
  pullRequestTitle,
  renderPullRequestBody,
} from './pr-description.js'

const TEMPLATE: RepoCommitPolicy = {
  commit_message_template: '{type}({scope}): {summary}',
  commit_types: ['feat', 'fix'],
  commit_scopes: ['control', 'fact'],
}

describe('PR 标题生成', () => {
  it('缺少可用语义提交标题时沿用 issue 标题', () => {
    expect(pullRequestTitle({ issueTitle: '修复 PR 描述', policy: {} })).toBe('修复 PR 描述')
    expect(
      pullRequestTitle({
        issueTitle: '修复 PR 描述',
        policy: TEMPLATE,
      }),
    ).toBe('修复 PR 描述')
  })

  it('无标题规则时保留已合规票名，否则复用实际提交的 Conventional 首行', () => {
    expect(
      pullRequestTitle({
        issueTitle: '修复卡住的发布',
        commitMessage: 'fix(queue): 等待精确检查\n\n后续正文不进入标题',
      }),
    ).toBe('fix(queue): 等待精确检查')
    expect(
      pullRequestTitle({
        issueTitle: 'fix(queue): 保留既有标题',
        policy: {},
        commitMessage: 'fix(other): 不覆盖',
      }),
    ).toBe('fix(queue): 保留既有标题')
    expect(
      pullRequestTitle({
        issueTitle: '原工单',
        policy: {},
        commitMessage: '完成调度\n\nfix(queue): 不读取提交正文',
      }),
    ).toBe('原工单')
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

  it.each([
    { commit_message_check: '^修复：.+' },
    { commit_types: ['fix'], commit_scopes: ['queue'] },
  ])('只有标题约束时采用合规的提交首行', (policy) => {
    const header = 'commit_message_check' in policy ? '修复：队列' : 'fix(queue): 修复队列'
    expect(
      pullRequestTitle({
        issueTitle: '整理队列',
        policy,
        commitMessage: `${header}\n\n提交正文中的另一行`,
      }),
    ).toBe(header)
  })

  it('保留合规票名，截短后仍须同时通过枚举与正则', () => {
    const policy = { commit_types: ['fix'], commit_message_check: '完毕$' }
    const header = 'fix: 修复完毕'
    expect(
      pullRequestTitle({
        issueTitle: 'fix: 工单完毕',
        policy,
        commitMessage: header,
      }),
    ).toBe('fix: 工单完毕')
    expect(
      pullRequestTitle({
        issueTitle: 'chore: 工单完毕',
        policy,
        commitMessage: header,
      }),
    ).toBe(header)
    expect(
      pullRequestTitle({
        issueTitle: '工单',
        policy,
        commitMessage: `fix: ${'🌲'.repeat(100)}完毕`,
      }),
    ).toBe('工单')
    expect(
      pullRequestTitle({
        issueTitle: '工单',
        policy: { commit_types: ['fix'] },
        commitMessage: `fix: ${'🌲'.repeat(100)}`,
      }),
    ).toBe(`fix: ${'🌲'.repeat(95)}`)
  })

  it('无法从已注册规则选出标题时沿用来源，忽略提交正文', () => {
    for (const policy of [
      { commit_message_check: 'hook' },
      { commit_message_check: '[' },
      { commit_scopes: ['queue'] },
    ]) {
      expect(
        pullRequestTitle({
          issueTitle: '原工单',
          policy,
          commitMessage: 'fix(other): 错误范围\n\nfix(queue): 正文',
        }),
      ).toBe('原工单')
    }
  })
})

describe('PR 正文兼容契约', () => {
  it('保留 Keel Task、Closes 与 keel:v1 标记', () => {
    const body = pullRequestBody({
      taskId: 'task-1',
      sections: [
        {
          heading: '问题',
          content: '来源 issue 标题',
          source: 'managed-ticket:task-1',
        },
        {
          heading: '改动',
          content: '分支事实',
          source: 'git:task-1',
        },
      ],
      remoteUrl: 'https://github.com/acme/keel.git',
      externalRefs: ['acme/keel#129'],
    })
    expect(body.startsWith('Keel Task task-1\n\n## 问题')).toBe(true)
    expect(body).toContain('来源：managed-ticket:task-1')
    expect(body.endsWith('Closes #129\n<!-- keel:v1 task=task-1 -->')).toBe(true)
  })

  it('空内容章节不会渲染占位块', () => {
    const body = renderPullRequestBody({
      taskId: 'task-1',
      sections: [
        { heading: '问题', content: '来源 issue 标题', source: 'managed-ticket:task-1' },
        { heading: '根因', content: '   ', source: 'unused' },
      ],
    })
    expect(body).toContain('## 问题')
    expect(body).not.toContain('## 根因')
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

  it('#545 closingMode=refs 时同仓根单写 Refs 不写 Closes，且支持独立子单 Closes 与根单 Refs 并存', () => {
    expect(issueReferenceLines(['acme/keel#545', '#545'], REMOTE, 'refs')).toEqual(['Refs #545'])
    expect(
      issueReferenceLines(
        [
          { ref: 'acme/keel#546', closingMode: 'closes' },
          { ref: 'acme/keel#545', closingMode: 'refs' },
        ],
        REMOTE,
      ),
    ).toEqual(['Closes #546', 'Refs #545'])
    expect(
      prBodyWithIssueReferences({
        body: BASE,
        taskId: 'task-545',
        remoteUrl: REMOTE,
        externalRefs: ['acme/keel#545'],
        closingMode: 'refs',
      }),
    ).toBe(`${BASE}\n\nRefs #545\n<!-- keel:v1 task=task-545 -->`)
  })

  it('正文触发 maxBodyLength 截断时闭合未结束代码块且保留尾部 Closes 与标记', () => {
    const result = pullRequestBody({
      taskId: 'task-trunc',
      sections: [
        {
          heading: '改动',
          content: `\`\`\`ts\n${'const x = 1\n'.repeat(40)}\`\`\``,
          source: 'managed-ticket:task-trunc',
        },
      ],
      remoteUrl: REMOTE,
      externalRefs: ['acme/keel#129'],
      maxBodyLength: 120,
    })
    expect(result.endsWith('Closes #129\n<!-- keel:v1 task=task-trunc -->')).toBe(true)
    const fenceCount = (result.match(/```/g) ?? []).length
    expect(fenceCount % 2).toBe(0)
    expect(result).toContain('正文过长已截断')
  })

  it('截断支持 4 反引号、波浪线围栏及 Emoji 代理对安全切分', () => {
    const fourTick = pullRequestBody({
      taskId: 'task-fence4',
      sections: [
        {
          heading: '嵌套代码',
          content: `\`\`\`\`md\n🚀🔥${'line\n'.repeat(40)}\`\`\`\``,
          source: 'managed-ticket:task-fence4',
        },
      ],
      remoteUrl: REMOTE,
      externalRefs: ['acme/keel#200'],
      maxBodyLength: 110,
    })
    expect(fourTick).toContain('\n````\n\n…（正文过长已截断）')
    expect(fourTick.endsWith('Closes #200\n<!-- keel:v1 task=task-fence4 -->')).toBe(true)
    // 不得产生孤立 UTF-16 代理码元
    expect(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(fourTick),
    ).toBe(false)

    const tildeFence = pullRequestBody({
      taskId: 'task-tilde',
      sections: [
        {
          heading: '波浪线块',
          content: `~~~\n${'abc\n'.repeat(40)}~~~`,
          source: 'managed-ticket:task-tilde',
        },
      ],
      remoteUrl: REMOTE,
      externalRefs: ['acme/keel#201'],
      maxBodyLength: 100,
    })
    expect(tildeFence).toContain('\n~~~\n\n…（正文过长已截断）')
    expect(tildeFence.endsWith('Closes #201\n<!-- keel:v1 task=task-tilde -->')).toBe(true)
  })
})
