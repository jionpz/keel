import { expect, it } from 'vitest'
import type { PullRequestState } from '../../contracts/pull-request-state.js'
import { classifyMergedObservation } from './merge-observation.js'

const expected = { prNumber: 7, headSha: 'a'.repeat(40), baseBranch: 'main' }
const withoutBase: PullRequestState = {
  number: 7,
  url: 'https://github.invalid/example/fixture/pull/7',
  state: 'closed',
  merged: true,
  headSha: expected.headSha,
  baseSha: 'b'.repeat(40),
  mergeSha: 'c'.repeat(40),
  mergedAt: '2026-01-01T00:00:00Z',
  closedAt: '2026-01-01T00:00:00Z',
}
const observation = { ...withoutBase, baseBranch: 'main' }

it('准确观察能记录合并，不把会前移的 base SHA 当成合并结果证明', () => {
  expect(classifyMergedObservation(observation, expected)).toEqual({
    kind: 'exact',
    url: observation.url,
    mergeSha: observation.mergeSha,
  })
})

it.each([
  { label: '缺少目标分支', view: withoutBase },
  { label: '目标分支不同', view: { ...observation, baseBranch: 'other' } },
  { label: '缺少 head SHA', view: { ...observation, headSha: null } },
  { label: 'head SHA 非法', view: { ...observation, headSha: 'bad' } },
  {
    label: '不同目标分支的不同 head',
    view: { ...observation, baseBranch: 'other', headSha: 'd'.repeat(40) },
  },
  {
    label: '不同 PR 编号的不同 head',
    view: { ...observation, number: 8, headSha: 'd'.repeat(40) },
  },
  {
    label: '合并 SHA 缺失但有不同 head',
    view: { ...observation, mergeSha: null, headSha: 'd'.repeat(40) },
  },
  { label: 'PR 编号不同', view: { ...observation, number: 8 } },
  { label: '合并 SHA 不合法', view: { ...observation, mergeSha: 'bad' } },
  { label: '合并状态矛盾', view: { ...observation, state: 'open' as const } },
  { label: '关闭但未合并', view: { ...observation, merged: false } },
])('回执不能核销本意图：$label', ({ view }) => {
  expect(classifyMergedObservation(view, expected)).toMatchObject({ kind: 'unknown' })
})

it('同一 PR 和目标分支已确认合并另一个有效 head，明确否定本意图', () => {
  const headSha = 'd'.repeat(40)
  expect(classifyMergedObservation({ ...observation, headSha }, expected)).toEqual({
    kind: 'contradictory_head',
    detail: expect.stringContaining(headSha),
  })
})
