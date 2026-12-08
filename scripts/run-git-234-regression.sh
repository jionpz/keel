#!/bin/sh
# 真实 Git 2.34.1 + PostgreSQL 16 确定性回归门禁（#391）。
set -eu

git_ver=$(git --version)
echo "Git 版本探测: $git_ver"

if [ "${KEEL_REQUIRE_GIT_234:-0}" = "1" ]; then
  if ! printf '%s\n' "$git_ver" | grep -Eq '^git version 2\.34\.1\b'; then
    echo "✗ 期望真实 Git 2.34.1，实际为: $git_ver" >&2
    exit 1
  fi
fi

# 先确认能力矩阵精确识别 Git 2.34.1（isolated_ort_worktree 就绪，merge-tree --write-tree 不可用或 >=2.38 可用）
pnpm exec tsx scripts/probe-git-capability.ts

pnpm exec vitest run \
  src/fact/git-merge-proof.test.ts \
  src/control/managed/head-drift.test.ts \
  src/control/managed/merge-queue-integration.test.ts \
  src/control/managed/readiness-preflight.test.ts \
  src/control/managed/checkpoint-recovery.test.ts \
  src/control/managed/ticket-recovery.test.ts \
  src/cli/doctor.test.ts
