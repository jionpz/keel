import { describe, expect, it } from 'vitest'
import {
  commitPolicyFromRow,
  type RepoCommitPolicy,
  renderCommitMessage,
  renderMergeCommitMessage,
  validateCommitPolicy,
  validateManagedCommitList,
  validateStoredCommitMessage,
} from './commit-policy.js'

const policy: RepoCommitPolicy = {
  commit_message_template: '{type}({scope}): {summary}',
  commit_types: ['fix', 'feat'],
  commit_scopes: ['control', 'fact'],
}
const fields = { type: 'fix', scope: 'control', summary: '修复重试反馈' }
const run = '12345678-1234-4000-8000-123456789abc'

describe('仓库提交规范', () => {
  it('未配置的 header 逐字保持旧格式且没有正文', () => {
    expect(renderCommitMessage({}, 'develop', run, {})).toEqual({
      ok: true,
      value: 'develop: run 12345678',
    })
    expect(
      commitPolicyFromRow({ commit_author: null, commit_message_check: null, id: 'ignored' }),
    ).toEqual({ ok: true, value: {} })
  })
  it('模板保留中文并生成普通正文行；实际消息可再校验', () => {
    const message = `fix(control): 修复重试反馈\n\nKeel-Run: ${run} stage=develop`
    expect(renderCommitMessage(policy, 'develop', run, { commit_message: fields })).toEqual({
      ok: true,
      value: message,
    })
    expect(validateStoredCommitMessage(policy, message).ok).toBe(true)
    expect(validateStoredCommitMessage(policy, 'fix(control): 没有运行信息').ok).toBe(false)
    expect(validateStoredCommitMessage(policy, message.replace('fix(', 'other(')).ok).toBe(false)
  })
  it.each([
    {},
    { ...fields, type: 'chore' },
    { ...fields, scope: 'other' },
    { ...fields, summary: '' },
    { ...fields, summary: ' 首尾空白' },
    { ...fields, summary: 'a\nb' },
    { ...fields, summary: 'a\0b' },
    { ...fields, summary: '中'.repeat(73) },
  ])('缺字段、越过闭合枚举、非法 summary 均被拒绝：%j', (commit_message) => {
    expect(renderCommitMessage(policy, 'develop', run, { commit_message })).toMatchObject({
      ok: false,
      error: { detail: expect.stringContaining('commit_message_rejected:') },
    })
  })
  it('模板占位符相邻或含正则字符时仍可核对真实消息', () => {
    for (const template of ['{type}{scope}{summary}', '[{scope}] {summary} ({type})']) {
      const result = renderCommitMessage(
        { ...policy, commit_message_template: template },
        'develop',
        run,
        { commit_message: fields },
      )
      expect(result.ok).toBe(true)
      if (!result.ok) throw new Error(result.error.detail)
      expect(
        validateStoredCommitMessage({ ...policy, commit_message_template: template }, result.value),
      ).toEqual({ ok: true, value: undefined })
    }
  })
  it('相邻枚举存在后缀歧义时，合法的最长 summary 仍能回读', () => {
    const ambiguous: RepoCommitPolicy = {
      commit_message_template: '{summary}{scope}{type}',
      commit_types: ['fix'],
      commit_scopes: ['ab', 'b'],
    }
    const rendered = renderCommitMessage(ambiguous, 'develop', run, {
      commit_message: { type: 'fix', scope: 'ab', summary: 'x'.repeat(72) },
    })
    if (!rendered.ok) throw new Error(rendered.error.detail)
    expect(validateStoredCommitMessage(ambiguous, rendered.value)).toEqual({
      ok: true,
      value: undefined,
    })
  })
  it('按 Unicode 字符数限制 summary 与整个 header', () => {
    expect(
      renderCommitMessage(policy, 'develop', run, {
        commit_message: { ...fields, summary: '😀'.repeat(72) },
      }).ok,
    ).toBe(true)
    expect(
      renderCommitMessage(
        {
          ...policy,
          commit_message_template: `prefix-long-long-long-long-{type}({scope}): {summary}`,
        },
        'develop',
        run,
        { commit_message: { ...fields, summary: '中'.repeat(72) } },
      ).ok,
    ).toBe(false)
  })
  it.each([
    { commit_author: 'bad' },
    { commit_author: ' Bot <bot@example.com>' },
    { commit_author: 'Bot  <bot@example.com>' },
    { commit_author: '  <bot@example.com>' },
    { commit_author: 'Bot. <bot@example.com>' },
    { commit_author: '"Bot" <bot@example.com>' },
    { commit_author: 'Bot <bot@example.com.>' },
    { commit_author: 'X\nY <a@b>' },
    { commit_author: 'X\0Y <a@b>' },
    { commit_message_check: '[' },
    { ...policy, commit_message_template: '{type}: {summary}' },
    { ...policy, commit_message_template: '{type}({scope}): {summary} {other}' },
    { ...policy, commit_message_template: '{type}({scope}): {summary}{type}' },
    { commit_message_template: '{type}({scope}): {summary}' },
    { ...policy, commit_types: ['fix', 'fix'] },
    { ...policy, commit_scopes: [] },
  ])('非法配置不能注册：%j', (value) => {
    expect(validateCommitPolicy(value).ok).toBe(false)
  })
  it('支持有效 header 正则、hook 与指定身份', () => {
    for (const commit_message_check of ['hook', '^fix\\(control\\): .+$']) {
      expect(
        validateCommitPolicy({
          ...policy,
          commit_author: '机器人 <bot@example.com>',
          commit_message_check,
        }).ok,
      ).toBe(true)
    }
  })

  it('renderMergeCommitMessage 支持占位符替换并在不通过 commit_message_check 或缺少 issue 编号时拒绝', () => {
    const mergePolicy: RepoCommitPolicy = {
      commit_types: ['feat', 'fix'],
      commit_scopes: ['control', 'api'],
      commit_message_check: '^(feat|fix)\\((control|api)\\): .+ \\(#247\\)$',
      merge_commit_title_template: '{type}({scope}): {summary} (#{issue_number})',
      merge_commit_body_template: 'Closes #{issue_number}\n\nPR: #{pr_number} · Task: {task_id}',
    }
    const okRendered = renderMergeCommitMessage(mergePolicy, {
      issueNumber: 247,
      issueTitle: '合并提交模板闭环',
      prNumber: 91,
      prTitle: 'feat(api): add merge commit template validation',
      latestCommitSubject: 'feat(api): add merge commit template validation',
      taskId: 'task-abc',
      headSha: 'a'.repeat(40),
    })
    expect(okRendered).toEqual({
      ok: true,
      value: {
        commitTitle: 'feat(api): add merge commit template validation (#247)',
        commitMessage: 'Closes #247\n\nPR: #91 · Task: task-abc',
      },
    })

    // 缺少外部 issue 编号时拒绝
    const missingIssue = renderMergeCommitMessage(mergePolicy, {
      issueNumber: null,
      issueTitle: '无 issue 编号',
      prNumber: 91,
      prTitle: 'feat(api): something',
      taskId: 'task-abc',
      headSha: 'a'.repeat(40),
    })
    expect(missingIssue.ok).toBe(false)

    // 不通过 commit_message_check 正则时拒绝
    const regexMismatch = renderMergeCommitMessage(
      { ...mergePolicy, commit_message_check: '^\\[TICKET-\\d+\\] ' },
      {
        issueNumber: 247,
        issueTitle: '标题未带 TICKET 前缀',
        prNumber: 91,
        prTitle: 'feat(api): something',
        taskId: 'task-abc',
        headSha: 'a'.repeat(40),
      },
    )
    expect(regexMismatch.ok).toBe(false)
  })

  it('renderMergeCommitMessage 默认限制标题 <= 100 字符并在超长时只收缩描述而不砍掉尾部 (#issue)', () => {
    const templatePolicy: RepoCommitPolicy = {
      commit_types: ['feat', 'fix'],
      commit_scopes: ['control-plane', 'api'],
      merge_commit_title_template: '{type}({scope}): {summary} (#{issue_number})',
    }
    const longSummary = 'a'.repeat(95)
    const shrunk = renderMergeCommitMessage(templatePolicy, {
      issueNumber: 260,
      issueTitle: '短标题',
      prNumber: 12,
      prTitle: `feat(control-plane): ${longSummary}`,
      latestCommitSubject: `feat(control-plane): ${longSummary}`,
      taskId: 'task-len-1',
      headSha: 'a'.repeat(40),
    })
    expect(shrunk.ok).toBe(true)
    if (!shrunk.ok) throw new Error(shrunk.error.detail)
    const title = shrunk.value.commitTitle ?? ''
    expect([...title].length).toBeLessThanOrEqual(100)
    expect(title.endsWith(' (#260)')).toBe(true)
    expect(title.startsWith('feat(control-plane): ')).toBe(true)

    // 自定义上限 72 与 120 均生效
    const cap72 = renderMergeCommitMessage(
      { ...templatePolicy, merge_commit_title_max_length: 72 },
      {
        issueNumber: 260,
        issueTitle: '短标题',
        prNumber: 12,
        prTitle: `feat(control-plane): ${'x'.repeat(70)}`,
        latestCommitSubject: `feat(control-plane): ${'x'.repeat(70)}`,
        taskId: 'task-len-2',
        headSha: 'a'.repeat(40),
      },
    )
    expect(cap72.ok).toBe(true)
    if (!cap72.ok) throw new Error(cap72.error.detail)
    expect([...(cap72.value.commitTitle ?? '')].length).toBeLessThanOrEqual(72)
    expect(cap72.value.commitTitle?.endsWith(' (#260)')).toBe(true)

    // 固定模板骨架超限时直接拒绝，不破坏结构
    const unshrinkable = renderMergeCommitMessage(
      {
        commit_types: ['feat'],
        commit_scopes: ['very-long-scope-name-exceeds'],
        merge_commit_title_template: '{type}({scope}): #{issue_number}',
        merge_commit_title_max_length: 25,
      },
      {
        issueNumber: 123456,
        issueTitle: 'anything',
        prNumber: 1,
        prTitle: 'feat(very-long-scope-name-exceeds): ok',
        taskId: 'task-len-3',
        headSha: 'a'.repeat(40),
      },
    )
    expect(unshrinkable).toMatchObject({
      ok: false,
      error: {
        kind: 'SCHEMA_VIOLATION',
        detail: expect.stringContaining('commit_message_rejected'),
      },
    })

    // 仅配置 merge_commit_title_max_length（无模板）时，超长 PR 标题直接拒绝而不是静默截断
    const rawTooLong = renderMergeCommitMessage(
      { merge_commit_title_max_length: 40 },
      {
        issueNumber: 260,
        issueTitle: 'short',
        prNumber: 1,
        prTitle: 'x'.repeat(45),
        taskId: 'task-len-4',
        headSha: 'a'.repeat(40),
      },
    )
    expect(rawTooLong).toMatchObject({
      ok: false,
      error: {
        kind: 'SCHEMA_VIOLATION',
        detail: expect.stringContaining('commit_message_rejected'),
      },
    })

    // validateCommitPolicy 校验 merge_commit_title_max_length 范围 20..200 与整数类型
    expect(validateCommitPolicy({ merge_commit_title_max_length: 19 }).ok).toBe(false)
    expect(validateCommitPolicy({ merge_commit_title_max_length: 201 }).ok).toBe(false)
    expect(validateCommitPolicy({ merge_commit_title_max_length: 100.5 }).ok).toBe(false)
    expect(validateCommitPolicy({ merge_commit_title_max_length: 100 }).ok).toBe(true)
  })

  it('validateManagedCommitList 严格核验分支新增提交的 commit_author 与 header 规范', () => {
    const branchPolicy: RepoCommitPolicy = {
      commit_author: 'Keel Bot <bot@keel.test>',
      commit_message_template: '{type}({scope}): {summary}',
      commit_types: ['feat', 'fix'],
      commit_scopes: ['control'],
      commit_message_check: '^(feat|fix)\\(control\\): ',
    }
    const valid = validateManagedCommitList(branchPolicy, [
      {
        sha: '1'.repeat(40),
        authorName: 'Keel Bot',
        authorEmail: 'bot@keel.test',
        subject: 'feat(control): implement rule',
        body: '',
      },
    ])
    expect(valid).toEqual({ ok: true, value: null })

    const badAuthor = validateManagedCommitList(branchPolicy, [
      {
        sha: '2'.repeat(40),
        authorName: 'Other User',
        authorEmail: 'other@keel.test',
        subject: 'feat(control): implement rule',
        body: '',
      },
    ])
    expect(badAuthor.ok).toBe(false)

    const badScope = validateManagedCommitList(branchPolicy, [
      {
        sha: '3'.repeat(40),
        authorName: 'Keel Bot',
        authorEmail: 'bot@keel.test',
        subject: 'feat(unknown): implement rule',
        body: '',
      },
    ])
    expect(badScope.ok).toBe(false)
  })
})
