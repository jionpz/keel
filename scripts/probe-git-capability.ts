#!/usr/bin/env tsx
/**
 * 探测真实 Git 二进制机械合并证明能力；当 `KEEL_REQUIRE_GIT_234=1` 时断言为 Git 2.34.1 预期矩阵。
 */

import { probeGitMergeProofCapability } from '../src/fact/git-merge-proof.js'

const cap = await probeGitMergeProofCapability({ forceRefresh: true })
console.log('git_capability:', JSON.stringify(cap))

if (!cap.ready || !cap.isolatedOrtSupported) {
  console.error('✗ Git isolated_ort_worktree 不可用')
  process.exit(1)
}
if (process.env.KEEL_REQUIRE_GIT_234 === '1' && cap.mergeTreeWriteTreeSupported) {
  console.error('✗ Git 2.34.1 不应报告支持 merge-tree --write-tree')
  process.exit(1)
}
