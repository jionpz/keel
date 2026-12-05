#!/bin/sh
# 校验 GitHub issue 正文，拦截内部信息泄漏。
#
# 用法:
#   sh scripts/lint-issue-body.sh /tmp/issue-body.md
#
# 退出码: 0 通过, 1 命中禁止项, 2 用法错误。
# 规则来源: docs/agents/issue-tracker.md 的「Issue 正文卫生」。

set -eu

if [ "$#" -ne 1 ]; then
  echo "用法: sh scripts/lint-issue-body.sh <body-file>" >&2
  exit 2
fi

file=$1
if [ ! -f "$file" ]; then
  echo "找不到文件: $file" >&2
  exit 2
fi

status=0

check() {
  label=$1
  pattern=$2
  hits=$(grep -nE "$pattern" "$file" || true)
  if [ -n "$hits" ]; then
    status=1
    printf '✗ %s\n' "$label"
    printf '%s\n' "$hits" | cut -c1-160 | sed 's/^/    /'
  fi
}

# 1. 内部协作痕迹: 正文只写问题本身，不写"这是谁准备、谁代发"。
check "内部协作备注（状态/代发账号/草稿说明）" \
  '(状态[:：][[:space:]]*\*\*待|正文已备好|老板的 GitHub|用[^ ]{0,20}的 GitHub 账号提)'

# 2. 真实主机标识: 用 runner-host / 生产主机 之类的占位符。
check "真实主机名或生产机标识" \
  '(pvg[0-9]+_[0-9]+|[0-9]{2,3}[[:space:]]*生产机)'

# 3. 本机绝对路径: 一律改写为 ~/。
check "本机绝对路径（应改用 ~/）" \
  '(/Users/[A-Za-z0-9._-]+|/home/[A-Za-z0-9._-]+|C:\\\\Users\\\\)'

# 4. 凭据、私钥与 webhook: 任何形态都不许进正文。
check "疑似凭据/私钥/webhook" \
  '(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{12,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|hooks\.slack\.com/|open\.feishu\.cn/open-apis/bot/v2/hook/)'

# 5. 凭据存在性描述: 说明"有真实 key"等同于给出攻击线索。
check "凭据存在性描述" \
  '(真实网关 key|真实密钥写进|apiKey 是真实)'

# 6. 内部网关形态与生产库标识。
check "内部网关形态或生产库标识" \
  '(bottlerocket/|CPA 回环网关|CPA 网关|keel_prod)'

# 提示项: 不阻断提交，但需要人工确认仓库名能否公开。
refs=$(grep -nEo '[a-z][a-z0-9-]{3,}#[0-9]{3,}' "$file" | sort -u || true)
if [ -n "$refs" ]; then
  echo "提示: 发现跨仓库引用，确认仓库名可公开；否则改用 repo-a / repo-b"
  printf '%s\n' "$refs" | cut -c1-120 | sed 's/^/    /'
fi

if [ "$status" -eq 0 ]; then
  echo "✓ issue 正文未命中禁止项"
fi

exit "$status"
